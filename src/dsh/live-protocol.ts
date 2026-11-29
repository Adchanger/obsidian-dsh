import type { DshEvent, UsageInfo } from './types';

/** Private extension, carried on the same ordered NDJSON stream as ACP. */
export const LIVE_METHOD = '_obsidian/live';
export type LiveNotification = {
  sessionId: string;
} & (
  | { kind: 'event'; event: DshEvent }
  | { kind: 'committed'; messageId: string }
  | { kind: 'tool-argument'; id: string; name?: string; text: string }
);

export function parseLiveNotification(value: unknown): LiveNotification {
  const data = value as LiveNotification;
  if (!data || typeof data.sessionId !== 'string'
    || !['committed', 'event', 'tool-argument'].includes(data.kind)) throw new Error('Invalid live notification');
  if (data.kind === 'committed' && typeof data.messageId !== 'string') throw new Error('Invalid message id');
  if (data.kind === 'event' && (!data.event || typeof data.event.type !== 'string')) throw new Error('Invalid live event');
  if (data.kind === 'tool-argument' && (typeof data.id !== 'string' || typeof data.text !== 'string')) throw new Error('Invalid tool delta');
  return data;
}

export interface RuntimeSession {
  id: string;
  header: { id: string; cwd?: string; origin?: string };
  requestContext?(): { provider?: string; model?: string; contextWindow?: number } | undefined;
}
export interface RuntimeContext {
  on(name: string, listener: (...args: any[]) => void): unknown;
  get?(name: string): any;
}

/** Attach only in our ACP process, never in the web history-registration plugin. */
export function attachLiveBridge(ctx: RuntimeContext, vaultPath: string,
  send: (notification: LiveNotification) => void): void {
  // A Session reference survives a turn but is replaced when ACP resumes it.
  const attempts = new WeakMap<RuntimeSession, { id: string; blocks: Map<number, string>; tools: Map<string, { name: string; args: string }> }>();
  const owned = (session: RuntimeSession) => session.header.cwd === vaultPath && session.header.origin !== 'subagent';
  const emit = (session: RuntimeSession, event: DshEvent) => send({ sessionId: session.id, kind: 'event', event });
  const usage = (session: RuntimeSession, tokens?: UsageInfo['tokens']) => {
    const route = session.requestContext?.();
    const meter = ctx.get?.('tokenMeter');
    const measured = meter?.measure(session);
    emit(session, { type: 'usage', used: measured?.totalTokens, size: route?.contextWindow,
      provider: route?.provider, model: route?.model, tokens,
      measurement: measured ? { baseline: measured.baseline.kind, baselineTokens: measured.baseline.tokens,
        surfaceTokens: measured.surfaceTokens, surfaceDeltaTokens: measured.surfaceDeltaTokens } : undefined });
  };
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const session: RuntimeSession = agent.session;
    if (!owned(session)) return;
    if (frame.type === 'start') {
      attempts.set(session, { id: frame.attemptId, blocks: new Map(), tools: new Map() });
      usage(session);
      emit(session, { type: 'activity', phase: 'waiting' });
      return;
    }
    const attempt = attempts.get(session);
    if (!attempt || attempt.id !== frame.attemptId) return;
    if (frame.type === 'end') {
      // A partial call is only a preview; it has never been dispatched to a tool.
      for (const [id, tool] of attempt.tools) emit(session, { type: 'tool-update', id, title: tool.name,
        status: frame.outcome.kind === 'committed' && frame.outcome.eventType === 'assistant/message' ? 'pending' : 'error',
        detail: tool.args, output: frame.outcome.eventType === 'assistant/message' ? undefined : '生成已中断，工具未执行' });
      attempts.delete(session);
      return;
    }
    if (frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    const messageId = `${attempt.id}:${chunk.index}`;
    const append = (type: 'message-delta' | 'thought-delta', text: string) => {
      if (!text) return;
      attempt.blocks.set(chunk.index, (attempt.blocks.get(chunk.index) ?? '') + text);
      emit(session, { type, text, messageId });
    };
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      append(chunk.type === 'text-delta' ? 'message-delta' : 'thought-delta', chunk.text);
    } else if (chunk.type === 'tool-call-delta') {
      const tool = attempt.tools.get(chunk.id) ?? { name: 'tool', args: '' };
      tool.name = chunk.name ?? tool.name;
      tool.args += chunk.argumentsDelta;
      attempt.tools.set(chunk.id, tool);
      // Keep wire traffic linear in document size; the client accumulates the preview.
      send({ sessionId: session.id, kind: 'tool-argument', id: chunk.id, name: chunk.name, text: chunk.argumentsDelta });
    } else if (chunk.type === 'block-end') {
      const block = chunk.block;
      if (block.type === 'text' || block.type === 'reasoning') {
        // Providers may deliver a complete block without delta frames.
        const previous = attempt.blocks.get(chunk.index) ?? '';
        if (block.text.startsWith(previous)) append(block.type === 'text' ? 'message-delta' : 'thought-delta', block.text.slice(previous.length));
      }
    } else if (chunk.type === 'usage') usage(session, chunk.usage);
  });
  ctx.on('session/event', (session: RuntimeSession, event) => {
    if (!owned(session)) return;
    if (event.type === 'assistant/message' && attempts.has(session)) {
      // Sent synchronously before ACP's asynchronous committed-message projection.
      send({ sessionId: session.id, kind: 'committed', messageId: event.data.message.id });
      const attempt = attempts.get(session)!;
      const dispatched = new Set(event.data.message.content.filter((b: any) => b.type === 'tool-call').map((b: any) => b.id));
      for (const [id, tool] of attempt.tools) {
        if (!dispatched.has(id)) emit(session, { type: 'tool-update', id, title: tool.name,
          status: 'error', detail: tool.args, output: '生成已中断，工具未执行' });
      }
      // Only still-dispatchable calls get the pending state at stream end.
      for (const id of attempt.tools.keys()) if (!dispatched.has(id)) attempt.tools.delete(id);
    }
    if (['request/header', 'request/context', 'assistant/message', 'tool/result', 'turn/end'].includes(event.type)) usage(session, event.data.usage);
  });
}
