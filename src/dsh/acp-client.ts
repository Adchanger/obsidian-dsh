import {
  client as createAcpClientApp,
  ndJsonStream,
  methods,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type ListSessionsResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionUpdate,
  type ToolCall,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { Readable, Writable } from 'stream';
import type {
  ApprovalRequest,
  DshEvent,
  DshVersionInfo,
  ToolView,
} from './types';
import { projectTool } from './tool-content';
import { LIVE_METHOD, parseLiveNotification } from './live-protocol';
import { logger, redact } from '../util/logger';

export type ApprovalHandler = (request: ApprovalRequest) => Promise<string | null>;
export type EventListener = (event: DshEvent, sessionId: string) => void;

export interface AcpClientOptions {
  child: ChildProcessWithoutNullStreams;
  approvalHandler: ApprovalHandler;
  promptTimeoutMs: number;
}

export interface InitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: { promptCapabilities?: { image?: boolean } };
}

/**
 * Thin, typed wrapper around the ACP client side.
 *
 * Responsibilities:
 * - own the JSON-RPC connection over the child's stdio
 * - normalise `session/update` variants into the plugin's `DshEvent`
 * - translate `session/request_permission` into an approval prompt
 */
export class AcpClient {
  private readonly app = createAcpClientApp({ name: 'obsidian-dsh' });
  private readonly listeners = new Set<EventListener>();
  private readonly toolStates = new Map<string, ToolView>();
  private readonly streamedMessages = new Set<string>();
  private connection: ClientConnection;
  private initialized = false;
  private imagePrompts = false;
  private closed = false;
  private readonly cancelTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private constructor(private readonly options: AcpClientOptions) {
    const writable = Writable.toWeb(options.child.stdin) as unknown as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(options.child.stdout) as unknown as ReadableStream<Uint8Array>;

    this.app
      .onNotification(LIVE_METHOD, parseLiveNotification, ({ params }) => {
        if (params.kind === 'committed') this.streamedMessages.add(`${params.sessionId}:${params.messageId}`);
        else if (params.kind === 'tool-argument') {
          const key = `${params.sessionId}:${params.id}`;
          const previous = this.toolStates.get(key);
          const tool: ToolView = { id: params.id, title: params.name ?? previous?.title ?? 'tool',
            status: 'pending', preparing: true, detail: (previous?.detail ?? '') + params.text };
          this.toolStates.set(key, tool);
          this.emit({ type: 'tool-update', ...tool }, params.sessionId);
        }
        else {
          if (params.event.type === 'tool-update') this.toolStates.set(`${params.sessionId}:${params.event.id}`, params.event);
          this.emit(params.event, params.sessionId);
        }
        return Promise.resolve();
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.handleUpdate(params.update, params.sessionId);
        return Promise.resolve();
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => this.handlePermission(params));

    this.connection = this.app.connect(ndJsonStream(writable, readable));
    options.child.once('error', error => this.connection.close(new Error(`内核进程异常：${error.message}`)));
    options.child.once('exit', (code, signal) => this.connection.close(
      new Error(`内核连接已断开（退出码 ${code ?? '无'}${signal ? `，${signal}` : ''}）`),
    ));
  }

  static create(options: AcpClientOptions): AcpClient {
    return new AcpClient(options);
  }

  get agent() {
    return this.connection.agent;
  }

  get isConnected(): boolean { return !this.closed && !this.connection.signal.aborted; }

  /** True when the agent advertised inline image prompt support at initialize. */
  get supportsImagePrompts(): boolean { return this.imagePrompts; }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async initialize(): Promise<InitializeResult> {
    if (this.initialized) {
      return { protocolVersion: PROTOCOL_VERSION };
    }
    const response = (await this.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      // Advertise no optional client capabilities: dsh-acp self-serves fs/terminal.
      clientCapabilities: {},
    })) as InitializeResult;
    this.initialized = true;
    this.imagePrompts = response.agentCapabilities?.promptCapabilities?.image === true;
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      logger.warn(`协议版本不一致: client=${PROTOCOL_VERSION} agent=${response.protocolVersion}`);
    }
    return response;
  }

  async versions(): Promise<DshVersionInfo> {
    const init = await this.initialize();
    return {
      dshVersion: init.agentInfo?.version ?? 'unknown',
      protocolVersion: init.protocolVersion,
    };
  }

  async newSession(cwd: string): Promise<{ sessionId: string; configOptions: SessionConfigOption[] }> {
    const response = await this.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    return {
      sessionId: response.sessionId,
      configOptions: response.configOptions ?? [],
    };
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
  ): Promise<{ sessionId: string; configOptions: SessionConfigOption[] }> {
    const response = await this.agent.request(methods.agent.session.resume, {
      sessionId,
      cwd,
      mcpServers: [],
    });
    return {
      // resume keeps the requested id; the response only carries config state.
      sessionId,
      configOptions: response.configOptions ?? [],
    };
  }

  async listSessions(cwd: string): Promise<SessionInfo[]> {
    const sessions = new Map<string, SessionInfo>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const response = await this.agent.request<ListSessionsResponse>(methods.agent.session.list, { cwd, cursor });
      for (const session of response.sessions) sessions.set(session.sessionId, session);
      cursor = response.nextCursor ?? undefined;
      if (cursor && seenCursors.has(cursor)) throw new Error('会话列表分页游标重复');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return [...sessions.values()];
  }

  async prompt(sessionId: string, blocks: ContentBlock[]): Promise<string> {
    this.toolStates.clear();
    this.streamedMessages.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resetTimeout!: () => void;
    const timeout = new Promise<never>((_, reject) => {
      resetTimeout = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => reject(new Error('prompt timeout')), this.options.promptTimeoutMs);
      };
      resetTimeout();
    });
    const unsubscribe = this.onEvent((event, id) => {
      if (id === sessionId && ['message-delta', 'thought-delta', 'tool-update', 'activity', 'usage'].includes(event.type)) resetTimeout();
    });
    const request = this.agent.request<PromptResponse>(methods.agent.session.prompt, { sessionId, prompt: blocks });

    try {
      const response = await Promise.race([request, timeout]);
      const stopReason = response.stopReason ?? 'end_turn';
      this.emit({ type: 'turn-end', stopReason }, sessionId);
      return stopReason;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'prompt timeout') {
        this.emit(
          { type: 'error', message: `连续 ${Math.round(this.options.promptTimeoutMs / 1000)} 秒没有收到模型或工具输出，正在停止本轮。`, stage: 'prompt' },
          sessionId,
        );
        await withTimeout(this.cancel(sessionId), 2000, '取消请求未送达').catch(() => undefined);
        // Do not wait forever for cancellation or enter an unbounded session/close.
        try { await withTimeout(request.catch(() => undefined), 10000, '内核取消超时'); }
        catch (error) { this.connection.close(error); }
        return 'timeout';
      }
      this.emit({ type: 'error', message: redact(message), stage: 'prompt' }, sessionId);
      throw error;
    } finally {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
      const cancellation = this.cancelTimers.get(sessionId);
      if (cancellation !== undefined) clearTimeout(cancellation);
      this.cancelTimers.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.cancelTimers.has(sessionId)) {
      this.cancelTimers.set(sessionId, setTimeout(() => {
        this.connection.close(new Error('停止请求已发送，但内核超过 10 秒未结束，连接已关闭。'));
      }, 10000));
    }
    await this.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.agent.request(methods.agent.session.setConfigOption, { sessionId, configId, value });
  }

  async closeSession(sessionId: string): Promise<void> {
    try {
      await withTimeout(this.agent.request(methods.agent.session.close, { sessionId }), 15000, '保存并关闭会话超时');
    } catch (error) {
      logger.warn('关闭会话失败', error);
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.cancelTimers.values()) clearTimeout(timer);
    this.cancelTimers.clear();
    this.listeners.clear();
    try {
      this.connection.close();
    } catch {
      /* already closed */
    }
  }

  private emit(event: DshEvent, sessionId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(event, sessionId);
      } catch (error) {
        logger.warn('事件监听器异常', error);
      }
    }
  }

  private handleUpdate(update: SessionUpdate, sessionId: string): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.messageId && this.streamedMessages.has(`${sessionId}:${update.messageId}`)) return;
        const text = textOf(update.content);
        if (text) this.emit({ type: 'message-delta', text, messageId: update.messageId ?? undefined }, sessionId);
        return;
      }
      case 'agent_thought_chunk': {
        if (update.messageId && this.streamedMessages.has(`${sessionId}:${update.messageId}`)) return;
        const text = textOf(update.content);
        if (text) this.emit({ type: 'thought-delta', text, messageId: update.messageId ?? undefined }, sessionId);
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const tool = update as ToolCall | ToolCallUpdate;
        const key = `${sessionId}:${tool.toolCallId}`;
        const view = projectTool(tool, this.toolStates.get(key));
        this.toolStates.set(key, view);
        this.emit({ type: 'tool-update', ...view }, sessionId);
        return;
      }
      case 'plan': {
        const entries = (update.entries ?? []).map((entry) => ({
          content: entry.content,
          status: entry.status,
        }));
        this.emit({ type: 'plan', entries }, sessionId);
        return;
      }
      case 'usage_update': {
        this.emit({ type: 'usage', used: update.used, size: update.size, cost: update.cost ?? undefined }, sessionId);
        return;
      }
      default:
        // Forward-compatible: newer agents may add variants we ignore on purpose.
        return;
    }
  }

  private async handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    this.emit({ type: 'activity', phase: 'approval' }, params.sessionId);
    const toolCall = params.toolCall;
    const request: ApprovalRequest = {
      sessionId: params.sessionId,
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.name ?? toolCall.kind ?? 'tool',
      kind: toolCall.kind ?? undefined,
      title: toolCall.title ?? toolCall.toolCallId,
      locations: toolCall.locations?.map((location) => location.path) ?? [],
      parameterSummary: summarize(toolCall.rawInput) ?? '',
      options: params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      resolve: () => undefined,
    };

    let selected: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      selected = await Promise.race([
        this.options.approvalHandler(request),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 120_000);
        }),
      ]);
    } catch (error) {
      logger.warn('审批处理异常', error);
      selected = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.emit({ type: 'activity', phase: 'waiting' }, params.sessionId);
    }

    if (selected === null) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return { outcome: { outcome: 'selected', optionId: selected } };
  }
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function textOf(content: { type: string; text?: string }): string {
  return content.type === 'text' && typeof content.text === 'string' ? content.text : '';
}

function summarize(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else {
    try {
      text = JSON.stringify(raw, null, 2);
    } catch {
      text = String(raw);
    }
  }
  const redacted = redact(text);
  return redacted.length > 400 ? `${redacted.slice(0, 400)}…` : redacted;
}
