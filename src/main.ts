import {
  FileSystemAdapter,
  editorInfoField,
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  type WorkspaceLeaf,
} from 'obsidian';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { Buffer } from 'buffer';
import { HistoryClient } from './dsh/history-client';
import { historyTranscript, historyTitle } from './dsh/history-transcript';
import { EditorView } from '@codemirror/view';
import type { ContextSnapshot } from './context/context-draft';
import { AcpClient, type EventListener } from './dsh/acp-client';
import { locateDsh, type LocateResult } from './dsh/locator';
import { DshProcess } from './dsh/process';
import { SessionStore } from './dsh/session-store';
import type {
  ApprovalRequest,
  DshLaunchSpec,
  DshVersionInfo,
} from './dsh/types';
import {
  absolutePath,
  buildPromptBlocks as assemblePromptBlocks,
  buildSearchInstruction,
  type ActiveNoteContext,
  type PromptBlock,
  type PromptImage,
  type ReferenceNote,
} from './context/context-builder';
import { isImagePath, parseImageEmbeds } from './context/image-embeds';
import { ChatView, VIEW_TYPE_DSH_CHAT } from './ui/chat-view';
import { DSH_ICON, registerDshIcons } from './ui/icons';
import { ApprovalModal, isDangerousKind, isProtectedPath, isReadOnlyTool } from './ui/approval-modal';
import { DiagnosticsModal, type DiagnosticsInfo } from './ui/diagnostics-modal';
import { SessionHistoryModal } from './ui/session-history-modal';
import { DEFAULT_SETTINGS, DshSettingTab, type DshSettings } from './settings';
import { logger, type LogLevel } from './util/logger';
import { debounce } from './util/throttle';
import { registerNoteActions } from './commands/note-actions';
import type { UsageInfo } from './dsh/types';
import { historyUsage, mergeUsage } from './dsh/usage';

interface Kernel {
  client: AcpClient;
  process: DshProcess;
  spec: DshLaunchSpec;
  nodeVersion: string;
  history: HistoryClient;
}

interface PersistedData {
  settings?: Partial<DshSettings>;
  sessions?: Record<string, string>;
}

const VAULT_SCOPE = '__vault__';
/** Base64 payloads travel over JSON-RPC, so refuse absurdly large pastes. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** One image pasted or embedded in the composer, resolved to vault data. */
export interface PromptImageAttachment {
  data: string;
  mimeType: string;
  uri: string;
  path: string;
  name: string;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml',
};

export default class DshPlugin extends Plugin {
  settings: DshSettings = { ...DEFAULT_SETTINGS };
  readonly logger = logger;
  sessionStore!: SessionStore;

  private kernel: Kernel | null = null;
  private starting: Promise<Kernel> | null = null;
  private readonly kernelListeners = new Set<EventListener>();
  private readonly liveSessions = new Set<string>();
  private readonly usageBySession = new Map<string, UsageInfo>();
  private readonly sessionByNote = new Map<string, string>();
  private readonly autoApprovedKinds = new Set<string>();
  private modelOptions: Array<{ value: string; name: string }> = [];
  private activeContext: ActiveNoteContext | undefined;
  private contextRevision = 0;
  private dataSessions: Record<string, string> = {};
  private disposed = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.logger.setLevel(this.settings.logLevel);
    this.sessionStore = new SessionStore(this.dataSessions, async (next) => {
      this.dataSessions = next;
      await this.persist();
    });

    this.registerView(VIEW_TYPE_DSH_CHAT, (leaf) => new ChatView(leaf, this));
    registerDshIcons();
    this.addRibbonIcon(DSH_ICON, 'DeepSeek Harness', () => {
      void this.activateView();
    });
    this.addCommand({
      id: 'dsh-open-chat',
      name: '打开对话面板',
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: 'dsh-new-session',
      name: '新建会话',
      callback: () => void this.activateView().then(view => view?.newSession()),
    });
    registerNoteActions(this);
    this.addSettingTab(new DshSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => void this.refreshActiveContext()),
    );
    this.registerEvent(
      this.app.workspace.on('editor-change', debounce(() => void this.refreshActiveContext(), 150)),
    );
    this.registerEditorExtension(EditorView.updateListener.of((update) => {
      if ((!update.selectionSet && !update.docChanged) || !update.view.hasFocus) return;
      const info = update.state.field(editorInfoField, false);
      if (!info?.file) return;
      const { from, to } = update.state.selection.main;
      const fromLine = update.state.doc.lineAt(from);
      const toLine = update.state.doc.lineAt(to);
      ++this.contextRevision;
      this.activeContext = {
        path: info.file.path, title: info.file.basename,
        content: update.state.doc.toString(),
        selection: from !== to ? {
          text: update.state.sliceDoc(from, to),
          fromLine: fromLine.number,
          toLine: to > from && to === toLine.from ? toLine.number - 1 : toLine.number,
          fromCh: from - fromLine.from, toCh: to - toLine.from,
        } : undefined,
      };
      this.refreshContextChips();
    }));
    const watchDocument = (doc: Document) => {
      this.registerDomEvent(doc, 'selectionchange', () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file || view.getMode() !== 'preview') return;
        const selection = doc.getSelection();
        const root = view.previewMode.containerEl;
        if (!selection?.anchorNode || !selection.focusNode
          || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return;
        if (this.activeContext?.path !== view.file.path) return;
        ++this.contextRevision;
        this.activeContext = { ...this.activeContext, selection: selection.toString().trim()
          ? { text: selection.toString(), fromLine: 0, toLine: 0 } : undefined };
        this.refreshContextChips();
      });
    };
    watchDocument(document);
    this.registerEvent(this.app.workspace.on('window-open', (_win, win) => watchDocument(win.document)));
    this.registerEvent(this.app.workspace.on('file-open', () => void this.refreshActiveContext()));
    this.registerEvent(this.app.vault.on('modify', (file) => {
      if (file.path === this.activeContext?.path) void this.refreshActiveContext();
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (this.activeContext?.path === file.path) {
        ++this.contextRevision;
        this.activeContext = undefined;
      }
      this.getChatView()?.removeContextFile(file.path);
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (!(file instanceof TFile)) return;
      if (this.activeContext?.path === oldPath) {
        ++this.contextRevision;
        this.activeContext = { ...this.activeContext, path: file.path, title: file.basename };
      }
      this.getChatView()?.renameContextFile(oldPath, file);
    }));

    // Reading the active file before the workspace finishes restoring can
    // return stale/null state, so defer the first context read.
    this.app.workspace.onLayoutReady(() => {
      void this.refreshActiveContext();
    });
  }

  async onunload(): Promise<void> {
    this.disposed = true;
    await this.disposeKernel();
  }

  // ---------------------------------------------------------------- settings

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as PersistedData | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(data?.settings ?? {}) };
    this.dataSessions = data?.sessions ?? {};
  }

  async saveSettings(): Promise<void> {
    await this.persist();
  }

  private async persist(): Promise<void> {
    const payload: PersistedData = { settings: this.settings, sessions: this.dataSessions };
    await this.saveData(payload);
  }

  // ------------------------------------------------------------------ kernel

  get vaultPath(): string {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
  }

  onKernelEvent(listener: EventListener): () => void {
    this.kernelListeners.add(listener);
    return () => {
      this.kernelListeners.delete(listener);
    };
  }

  async ensureKernel(): Promise<AcpClient> {
    if (this.kernel && !this.kernel.client.isConnected) await this.disposeKernel();
    if (this.kernel) return this.kernel.client;
    if (this.starting) return (await this.starting).client;
    this.starting = this.startKernel();
    try {
      const kernel = await this.starting;
      return kernel.client;
    } finally {
      this.starting = null;
    }
  }

  private async startKernel(): Promise<Kernel> {
    const vaultPath = this.vaultPath;
    if (!vaultPath) throw new Error('无法获取 vault 绝对路径');

    const located = await locateDsh({
      dshPath: this.settings.dshPath,
      dshSourcePath: this.settings.dshSourcePath,
      nodePath: this.settings.nodePath,
      npmFallbackPackage: this.settings.npmFallbackPackage,
      cwd: vaultPath,
    });

    if (!located.spec) throw new Error(located.detail);

    const pluginDirectory = join(vaultPath, this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
    const history = await HistoryClient.create(pluginDirectory, vaultPath);
    const spec = { ...located.spec, args: [...located.spec.args, '--patch', history.patchPath] };
    const proc = new DshProcess({
      spec,
      logger: this.logger,
      onExit: (code) => { if (this.kernel?.process === proc) this.handleKernelExit(code); },
    });
    const child = proc.start();
    const client = AcpClient.create({
      child,
      approvalHandler: (request) => this.requestApproval(request),
      promptTimeoutMs: this.settings.promptTimeoutMs,
    });

    client.onEvent((event, sessionId) => {
      if (event.type === 'usage') this.usageBySession.set(sessionId, mergeUsage(this.usageBySession.get(sessionId), event));
      for (const listener of this.kernelListeners) {
        try {
          listener(event, sessionId);
        } catch (error) {
          this.logger.warn('UI 事件处理异常', error);
        }
      }
    });

    try { await client.initialize(); }
    catch (error) { client.close(); await proc.stop(); await history.close(); throw error; }
    const kernel: Kernel = { client, process: proc, spec, history, nodeVersion: located.nodeVersion ?? '未知' };
    this.kernel = kernel;
    this.logger.info(`内核就绪：${located.detail}`);
    return kernel;
  }

  invalidateKernel(): void {
    void this.disposeKernel();
  }

  async restartKernel(): Promise<void> {
    await this.disposeKernel();
    try {
      await this.ensureKernel();
    } catch (error) {
      this.logger.error('重启内核失败', error);
      new Notice(`重启失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleKernelExit(code: number | null): void {
    if (this.disposed) return;
    const history = this.kernel?.history;
    this.kernel = null;
    void history?.close();
    this.liveSessions.clear();
    this.sessionByNote.clear();
    this.logger.warn(`内核已退出 (code=${code ?? 'null'})，下次提问将重新启动`);
  }

  private async disposeKernel(): Promise<void> {
    const kernel = this.kernel;
    this.kernel = null;
    const sessionIds = [...this.liveSessions];
    this.liveSessions.clear();
    this.sessionByNote.clear();
    if (!kernel) return;

    for (const sessionId of sessionIds) {
      await kernel.client.closeSession(sessionId).catch(() => undefined);
    }
    kernel.client.close();
    await kernel.process.stop();
    await kernel.history.close();
  }

  async describeKernel(): Promise<{ ok: boolean; detail: string; nodeVersion?: string }> {
    if (this.kernel) {
      return { ok: true, detail: `运行中 · ${this.kernel.spec.source}` };
    }
    const located: LocateResult = await locateDsh({
      dshPath: this.settings.dshPath,
      dshSourcePath: this.settings.dshSourcePath,
      nodePath: this.settings.nodePath,
      npmFallbackPackage: this.settings.npmFallbackPackage,
      cwd: this.vaultPath || process.cwd(),
    });
    return {
      ok: located.spec !== null,
      detail: located.detail,
      nodeVersion: located.nodeVersion ?? undefined,
    };
  }

  // ---------------------------------------------------------------- sessions

  private async registerSession(
    notePath: string,
    sessionId: string,
    configOptions: Parameters<typeof this.updateModelOptions>[0],
  ): Promise<void> {
    this.liveSessions.add(sessionId);
    this.sessionByNote.set(notePath, sessionId);
    this.updateModelOptions(configOptions);

    const modelId = this.getModelConfigId();
    if (modelId && this.settings.modelValue) {
      await this.kernel?.client.setConfigOption(sessionId, modelId, this.settings.modelValue).catch((error) => {
        this.logger.warn('应用默认模型失败', error);
      });
    }
  }

  async ensureSessionForActiveNote(notePath = this.activeContext?.path ?? VAULT_SCOPE): Promise<string> {
    const cached = this.sessionByNote.get(notePath);
    if (cached && this.liveSessions.has(cached)) return cached;

    const client = await this.ensureKernel();
    const stored = this.sessionStore.get(notePath);
    if (stored) {
      try {
        const resumed = await client.resumeSession(stored, this.vaultPath);
        await this.registerSession(notePath, resumed.sessionId, resumed.configOptions);
        return resumed.sessionId;
      } catch (error) {
        this.logger.warn(`恢复会话失败：${stored}`, error);
        throw new Error(`无法继续历史会话：${error instanceof Error ? error.message : String(error)}。若已在 dsh web 中打开，请先在那里关闭；或点击新建会话。`);
      }
    }

    const created = await client.newSession(this.vaultPath);
    await this.sessionStore.set(notePath, created.sessionId);
    await this.registerSession(notePath, created.sessionId, created.configOptions);
    return created.sessionId;
  }

  async newSessionForActiveNote(): Promise<void> {
    const notePath = this.activeContext?.path ?? VAULT_SCOPE;
    const existing = this.sessionByNote.get(notePath);
    if (existing) {
      this.liveSessions.delete(existing);
      await this.kernel?.client.closeSession(existing).catch(() => undefined);
    }
    this.sessionByNote.delete(notePath);
    await this.sessionStore.forget(notePath);
    // Keep this as a local draft. The first submitted prompt creates the harness session.
  }

  /** Follow-up questions belong to the visible conversation even if the note changes. */
  async ensureSessionById(sessionId: string): Promise<string> {
    const client = await this.ensureKernel();
    if (!this.liveSessions.has(sessionId)) {
      const resumed = await client.resumeSession(sessionId, this.vaultPath);
      this.liveSessions.add(sessionId);
      this.updateModelOptions(resumed.configOptions);
      const modelId = this.getModelConfigId();
      if (modelId && this.settings.modelValue) await client.setConfigOption(sessionId, modelId, this.settings.modelValue)
        .catch(error => this.logger.warn('应用默认模型失败', error));
    }
    return sessionId;
  }

  getSessionUsage(sessionId: string): UsageInfo | undefined { return this.usageBySession?.get(sessionId); }

  async resumeSessionById(sessionId: string): Promise<void> {
    const view = this.getChatView();
    if (view?.isBusy) { new Notice('请等待当前回复结束再切换会话'); return; }
    try { await view?.restoreSession(sessionId); }
    catch (error) { new Notice(`恢复失败：${error instanceof Error ? error.message : String(error)}`); }
  }

  async selectSession(sessionId: string): Promise<void> {
    // Read-only history selection does not take a writer lease from dsh web.
    await this.ensureKernel();
    await this.kernel!.history.read(sessionId);
    const notePath = this.activeContext?.path ?? VAULT_SCOPE;
    await this.sessionStore.set(notePath, sessionId);
    this.sessionByNote.set(notePath, sessionId);
  }

  async readSessionMessages(sessionId: string) {
    await this.ensureKernel();
    const snapshot = await this.kernel!.history.read(sessionId);
    if (!this.usageBySession?.has(sessionId)) this.usageBySession?.set(sessionId, historyUsage(snapshot));
    return historyTranscript(snapshot);
  }

  async prompt(sessionId: string, blocks: PromptBlock[]): Promise<string> {
    const client = await this.ensureKernel();
    let failed = false;
    let stopReason: string | undefined;
    try { stopReason = await client.prompt(sessionId, blocks); return stopReason; }
    catch (error) { failed = true; throw error; }
    finally {
      // Flush and release the writer lease so the same session can be opened by dsh web.
      try { await this.releaseSession(sessionId); }
      catch (error) {
        this.logger.warn('保存并释放会话失败', error);
        if (!failed && stopReason !== 'timeout') throw new Error('会话保存或释放失败，请重启内核后再继续');
      }
    }
  }

  async releaseSession(sessionId: string): Promise<void> {
    if (!this.kernel || !this.liveSessions.has(sessionId)) return;
    await this.kernel.client.closeSession(sessionId);
    this.liveSessions.delete(sessionId);
  }

  async cancel(sessionId: string): Promise<void> {
    await this.kernel?.client.cancel(sessionId).catch((error) => this.logger.warn('取消失败', error));
  }

  // ------------------------------------------------------------------ models

  getModelOptions(): Array<{ value: string; name: string }> {
    return this.modelOptions;
  }

  private getModelConfigId(): string | null {
    return this.settings.modelId || null;
  }

  private updateModelOptions(configOptions: unknown): void {
    const options = Array.isArray(configOptions)
      ? (configOptions as Array<Record<string, unknown>>)
      : [];
    const modelOption = options.find(
      (option) => option.category === 'model' || option.id === 'model',
    );
    if (!modelOption || modelOption.type !== 'select') return;

    const raw = modelOption.options;
    if (!Array.isArray(raw)) return;

    const flat: Array<{ value: string; name: string }> = [];
    for (const entry of raw as Array<Record<string, unknown>>) {
      if (Array.isArray(entry.options)) {
        for (const child of entry.options as Array<Record<string, unknown>>) {
          if (typeof child.value === 'string') {
            flat.push({ value: child.value, name: String(child.name ?? child.value) });
          }
        }
      } else if (typeof entry.value === 'string') {
        flat.push({ value: entry.value, name: String(entry.name ?? entry.value) });
      }
    }
    if (flat.length > 0) {
      this.modelOptions = flat;
      if (!this.settings.modelValue) this.settings.modelValue = flat[0].value;
    }
  }

  async applyModelToActiveSession(value: string): Promise<void> {
    if (!value) return;
    this.settings.modelValue = value;
    await this.persist();
    const notePath = this.activeContext?.path ?? VAULT_SCOPE;
    const sessionId = this.sessionByNote.get(notePath);
    const configId = this.getModelConfigId();
    if (!sessionId || !configId || !this.liveSessions.has(sessionId)) return;
    await this.kernel?.client.setConfigOption(sessionId, configId, value).catch((error) => {
      this.logger.warn('切换模型失败', error);
      new Notice('切换模型失败，详见诊断日志');
    });
  }

  // --------------------------------------------------------------- approval

  private async requestApproval(request: ApprovalRequest): Promise<string | null> {
    if (isDangerousKind(request.kind) && request.locations.some(isProtectedPath)) {
      this.logger.warn(`拒绝受保护路径写入：${request.locations.join(', ')}`);
      new Notice('已拒绝写入 .obsidian 或 .git 目录');
      return null;
    }

    const policy = this.settings.approvalPolicy;
    if (policy === 'never') return firstAllowOption(request);
    if (policy === 'auto-allow-read' && isReadOnlyTool(request.kind, request.toolName)) {
      return firstAllowOption(request);
    }
    if (request.kind && this.autoApprovedKinds.has(request.kind)) return firstAllowOption(request);

    return new Promise<string | null>((resolve) => {
      new ApprovalModal(this.app, request, (optionId, remember) => {
        if (remember && request.kind) this.autoApprovedKinds.add(request.kind);
        resolve(optionId);
      }).open();
    });
  }

  // --------------------------------------------------------------- context

  getActiveNoteContext(): ActiveNoteContext | undefined {
    return this.activeContext;
  }

  async refreshActiveContext(): Promise<void> {
    // A sidebar taking focus must not erase the editor's context or selection.
    const view = this.app.workspace.getActiveViewOfType(MarkdownView)
      ?? (this.app.workspace.activeEditor instanceof MarkdownView
        ? this.app.workspace.activeEditor : null);
    const file = view?.file;
    if (!file) {
      const focusedFile = this.app.workspace.getActiveFile();
      const stillOpen = this.app.workspace.getLeavesOfType('markdown').some(leaf =>
        (leaf.view as MarkdownView).file?.path === this.activeContext?.path);
      if ((focusedFile && focusedFile.extension !== 'md') || !stillOpen) {
        ++this.contextRevision;
        this.activeContext = undefined;
        this.refreshContextChips();
      }
      return;
    }
    const revision = ++this.contextRevision;
    const editing = view.getMode() === 'source';
    let content: string;
    try {
      content = editing ? view.editor.getValue() : await this.app.vault.cachedRead(file);
    } catch {
      return;
    }
    if (revision !== this.contextRevision || this.disposed) return;
    let selection = !editing && this.activeContext?.path === file.path
      ? this.activeContext.selection : undefined;
    if (editing && view.editor.somethingSelected()) {
      const from = view.editor.getCursor('from');
      const to = view.editor.getCursor('to');
      selection = {
        text: view.editor.getSelection(), fromLine: from.line + 1,
        toLine: to.ch === 0 && to.line > from.line ? to.line : to.line + 1,
        fromCh: from.ch, toCh: to.ch,
      };
    }
    this.activeContext = { path: file.path, title: file.basename, content, selection };
    this.refreshContextChips();
  }

  refreshContextChips(): void {
    const view = this.getChatView();
    view?.refreshContext();
  }

  async buildPromptBlocks(
    instruction: string,
    snapshot?: ContextSnapshot,
    images: PromptImageAttachment[] = [],
  ): Promise<PromptBlock[]> {
    const context = snapshot ?? {
      notePath: this.activeContext?.path,
      activeNote: this.settings.autoIncludeNote ? this.activeContext : undefined,
      references: [],
    };
    const references = new Map<string, ReferenceNote>();
    for (const ref of [...context.references, ...this.parseReferences(instruction, context.notePath)]) {
      if (ref.path !== context.activeNote?.path) references.set(ref.path, ref);
    }
    const linked = [...references.values()].map(ref => {
      const file = this.app.vault.getAbstractFileByPath(ref.path);
      if (!(file instanceof TFile)) throw new Error(`引用的文件已不存在：${ref.path}`);
      return { path: ref.path, title: ref.title };
    });
    const trimmed = instruction.trim();
    const effective = trimmed.startsWith('/search ')
      ? buildSearchInstruction(trimmed.slice('/search '.length).trim())
      : instruction;

    // Only send image bytes when the agent advertised image prompts; otherwise
    // point it at the files so a file-reading tool can still open them.
    const inline = images.length > 0 && (await this.kernelAcceptsImages());
    const inlineImages: PromptImage[] = inline
      ? images.map(image => ({ data: image.data, mimeType: image.mimeType, uri: image.uri }))
      : [];

    return assemblePromptBlocks({
      activeNote: context.activeNote,
      selection: context.selection,
      references: linked,
      instruction: effective,
      maxChars: this.settings.maxContextChars,
      vaultRoot: this.vaultPath,
      images: inlineImages,
      imagePaths: inline ? [] : images.map(image => absolutePath(this.vaultPath, image.path)),
    });
  }

  private async kernelAcceptsImages(): Promise<boolean> {
    const client = this.kernel?.client ?? await this.ensureKernel().catch(() => null);
    return client?.supportsImagePrompts === true;
  }

  /** Reads every local image referenced by the prompt before the turn is sent. */
  async collectPromptImages(instruction: string, notePath?: string): Promise<PromptImageAttachment[]> {
    const targets = parseImageEmbeds(instruction);
    if (targets.length === 0) return [];
    const attachments: PromptImageAttachment[] = [];
    for (const target of targets) {
      const file = this.resolveVaultFile(target, notePath);
      if (!file) continue;
      try {
        const buffer = await this.app.vault.readBinary(file);
        if (buffer.byteLength > MAX_IMAGE_BYTES) {
          new Notice(`图片过大（>8MB），已跳过：${file.name}`);
          continue;
        }
        attachments.push({
          data: Buffer.from(buffer).toString('base64'),
          mimeType: MIME_BY_EXTENSION[file.extension.toLowerCase()] ?? 'image/png',
          uri: pathToFileURL(absolutePath(this.vaultPath, file.path)).href,
          path: file.path,
          name: file.name,
        });
      } catch (error) {
        this.logger.warn(`读取图片失败：${file.path}`, error);
      }
    }
    return attachments;
  }

  private resolveVaultFile(target: string, sourcePath?: string): TFile | null {
    const cleaned = target.replace(/^file:\/\//, '').replace(/^\/+/, '');
    if (!isImagePath(cleaned)) return null;
    const linked = this.app.metadataCache.getFirstLinkpathDest(cleaned, sourcePath ?? '');
    if (linked instanceof TFile) return linked;
    const direct = this.app.vault.getAbstractFileByPath(cleaned);
    return direct instanceof TFile ? direct : null;
  }

  /** Opens this plugin's settings tab; falls back to the notice when the API moves. */
  openSettings(): void {
    const host = this.app as unknown as {
      setting?: { open(): void; openTabById(id: string): void };
    };
    try {
      if (!host.setting) throw new Error('setting unavailable');
      host.setting.open();
      host.setting.openTabById(this.manifest.id);
    } catch {
      new Notice('请打开 设置 → 第三方插件 → DeepSeek Harness 配置 dsh 路径');
    }
  }

  private parseReferences(instruction: string, source = this.activeContext?.path ?? ''): ReferenceNote[] {
    const pattern = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;
    const found = new Map<string, ReferenceNote>();
    for (const match of instruction.matchAll(pattern)) {
      const linkpath = match[1].trim();
      const target = this.app.metadataCache.getFirstLinkpathDest(linkpath, source);
      if (target instanceof Object && 'path' in target) {
        const file = target as TFile;
        if (!found.has(file.path)) {
          found.set(file.path, { path: file.path, title: file.basename });
        }
      }
    }
    return Array.from(found.values());
  }

  // --------------------------------------------------------------------- UI

  getChatView(): ChatView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT)[0];
    return leaf?.view instanceof ChatView ? leaf.view : null;
  }

  async activateView(): Promise<ChatView | null> {
    let leaf: WorkspaceLeaf | null =
      this.app.workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT)[0] ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getRightLeaf(true);
      if (!leaf) return null;
      await leaf.setViewState({ type: VIEW_TYPE_DSH_CHAT, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    // revealLeaf expands the sidebar; setActiveLeaf guarantees this tab wins
    // focus when the sidebar already holds other views.
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    const view = leaf.view;
    return view instanceof ChatView ? view : null;
  }

  async openSessionHistory(): Promise<void> {
    try {
      await this.ensureKernel();
      const headers = await this.kernel!.history.list();
      const entries = [];
      for (const header of headers) {
        let title = '无法读取内容';
        try { title = historyTitle(await this.kernel!.history.read(header.id)); }
        catch (error) { this.logger.warn(`读取会话标题失败：${header.id}`, error); }
        entries.push({ sessionId: header.id, title, cwd: header.cwd });
      }
      new SessionHistoryModal(this.app, entries,
        entry => void this.resumeSessionById(entry.sessionId)).open();
    } catch (error) {
      new Notice(`读取历史会话失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async openDiagnostics(): Promise<void> {
    const located = await locateDsh({
      dshPath: this.settings.dshPath,
      dshSourcePath: this.settings.dshSourcePath,
      nodePath: this.settings.nodePath,
      npmFallbackPackage: this.settings.npmFallbackPackage,
      cwd: this.vaultPath || process.cwd(),
    });

    let versions: DshVersionInfo | undefined;
    if (this.kernel) {
      versions = await this.kernel.client.versions().catch(() => undefined);
    }

    const info: DiagnosticsInfo = {
      running: this.kernel !== null,
      source: this.kernel?.spec.source ?? located.detail,
      command: this.kernel
        ? `${this.kernel.spec.command} ${this.kernel.spec.args.join(' ')} --profile acp`
        : located.spec
          ? `${located.spec.command} ${located.spec.args.join(' ')} --profile acp`
          : '—',
      nodeVersion: this.kernel?.nodeVersion ?? located.nodeVersion ?? '未知',
      dshVersion: versions?.dshVersion ?? '未连接',
      protocolVersion: versions?.protocolVersion ?? '—',
      sessionId: this.sessionByNote.get(this.activeContext?.path ?? VAULT_SCOPE) ?? '',
      logs: this.logger.snapshot(),
    };
    new DiagnosticsModal(this.app, info).open();
  }

  setLogLevel(level: LogLevel): void {
    this.logger.setLevel(level);
  }
}

function firstAllowOption(request: ApprovalRequest): string | null {
  const option =
    request.options.find((candidate) => candidate.kind === 'allow_once') ??
    request.options.find((candidate) => candidate.kind === 'allow_always');
  return option?.optionId ?? null;
}
