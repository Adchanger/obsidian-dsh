import { ItemView, Notice, setIcon, type TFile, type WorkspaceLeaf } from 'obsidian';
import type DshPlugin from '../main';
import type { DshEvent } from '../dsh/types';
import { ContextDraft, type ContextSnapshot } from '../context/context-draft';
import { ContextFileModal } from './context-file-modal';
import { MessageList } from './message-list';
import { RunStatus } from './run-status';
import { UsageStatus } from './usage-status';
import { DSH_ICON } from './icons';
import { imageFiles, saveClipboardImage } from '../util/image-paste';

export const VIEW_TYPE_DSH_CHAT = 'dsh-chat';

export class ChatView extends ItemView {
  private list: MessageList | null = null;
  private messagesEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private sendButton: HTMLButtonElement | null = null;
  private contextBar: HTMLElement | null = null;
  private selectionEl: HTMLElement | null = null;
  private readonly draft = new ContextDraft();
  private contextSignature = '';
  private modelSelect: HTMLSelectElement | null = null;
  // Do NOT name this `titleEl`: ItemView already owns `titleEl` for the
  // view header. With `useDefineForClassFields` the subclass field is defined
  // over the inherited one, nulling the element ItemView.load() later writes to.
  private headerTitleEl: HTMLElement | null = null;
  private kernelBadge: HTMLElement | null = null;

  private streaming = false;
  private loadingHistory = false;

  get isBusy(): boolean { return this.streaming || this.loadingHistory; }
  private currentAssistantId: string | null = null;
  private activeSessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private runStatus?: RunStatus;
  private usageStatus?: UsageStatus;
  private activeTools = new Set<string>();

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: DshPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_DSH_CHAT;
  }

  getDisplayText(): string {
    return 'DeepSeek Harness';
  }

  getIcon(): string {
    return DSH_ICON;
  }

  async onOpen(): Promise<void> {
    // `contentEl` is not reliable while Obsidian restores a deferred view:
    // emptying it can remove nodes Obsidian's own load path still touches,
    // which surfaces as `Failed to open view ... reading 'setText'`.
    // The stable entry point is the second child of the view container.
    const container = this.containerEl.children[1] as HTMLElement | undefined;
    const root: HTMLElement | undefined = container ?? this.contentEl;
    if (!root) {
      console.error('[obsidian-dsh] ChatView.onOpen: no content container available');
      return;
    }

    try {
      root.empty();
      root.addClass('dsh-chat');

      this.renderToolbar(root);

      this.messagesEl = root.createDiv({ cls: 'dsh-messages' });
      this.list = new MessageList(this.app, this.messagesEl, this.plugin);
      this.renderEmptyState();
      this.runStatus = new RunStatus(root.createDiv());
      this.renderComposer(root);

      this.unsubscribe = this.plugin.onKernelEvent((event, sessionId) =>
        this.handleEvent(event, sessionId),
      );
      this.refreshContext();
      this.refreshModelOptions();
      void this.refreshKernelStatus();
      this.inputEl?.focus();
    } catch (error) {
      // Never let a render error escape: Obsidian treats it as a failed view
      // and shows a blank pane with no explanation.
      console.error('[obsidian-dsh] ChatView.onOpen failed', error);
      try {
        root.empty();
        root.removeClass('dsh-chat');
        root.createDiv({
          cls: 'dsh-render-error',
          text: `面板渲染失败：${error instanceof Error ? error.message : String(error)}`,
        });
      } catch {
        /* container already gone */
      }
    }
  }

  async onClose(): Promise<void> {
    this.runStatus?.dispose();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.list?.clear();
    this.list = null;
  }

  /** Keep the composer preview and the actual prompt on the same context model. */
  refreshContext(): void {
    if (!this.contextBar || !this.selectionEl) return;
    const context = this.contextSnapshot();
    const signature = JSON.stringify([context.activeNote?.path, context.references, context.selection]);
    if (signature === this.contextSignature) return;
    this.contextSignature = signature;
    this.contextBar.empty();
    this.selectionEl.empty();
    const notes = [...(context.activeNote ? [context.activeNote] : []), ...context.references];
    for (const note of notes) {
      const chip = this.contextBar.createDiv({ cls: 'dsh-chip', attr: { title: note.path } });
      setIcon(chip.createSpan({ cls: 'dsh-chip-icon' }), 'file-text');
      chip.createSpan({ cls: 'dsh-chip-label', text: note.title });
      if (note.path === context.activeNote?.path) {
        chip.createSpan({ cls: 'dsh-chip-meta', text: '当前' });
      }
      const remove = chip.createEl('button', {
        cls: 'dsh-chip-remove', attr: { 'aria-label': `移除文件 ${note.title}`, title: '从本轮上下文中移除' },
      });
      setIcon(remove, 'x');
      remove.addEventListener('click', () => this.removeContextFile(note.path));
    }
    if (context.selection) {
      const selection = context.selection;
      const card = this.selectionEl.createDiv({ cls: 'dsh-selection-card' });
      const head = card.createDiv({ cls: 'dsh-selection-head' });
      setIcon(head.createSpan({ cls: 'dsh-chip-icon' }), 'text-quote');
      head.createSpan({ cls: 'dsh-selection-title', text: '已选文字' });
      head.createSpan({ cls: 'dsh-selection-source', text: selection.title,
        attr: { title: selection.path } });
      head.createSpan({ cls: 'dsh-chip-meta', text: selection.fromLine > 0
        ? `L${selection.fromLine}–${selection.toLine}` : '阅读视图' });
      const remove = head.createEl('button', { cls: 'dsh-chip-remove',
        attr: { 'aria-label': '移除选中文字' } });
      setIcon(remove, 'x');
      remove.addEventListener('click', () => {
        this.draft.dismissSelection(this.plugin.getActiveNoteContext());
        this.refreshContext();
      });
      card.createDiv({ cls: 'dsh-selection-text', text: selection.text });
    }
  }

  removeContextFile(path: string): void {
    this.draft.remove(path);
    this.refreshContext();
  }

  renameContextFile(oldPath: string, file: TFile): void {
    this.draft.rename(oldPath, { path: file.path, title: file.basename });
    this.refreshContext();
  }

  private contextSnapshot(): ContextSnapshot {
    return this.draft.snapshot(this.plugin.getActiveNoteContext(), this.plugin.settings.autoIncludeNote);
  }

  private openFilePicker(): void {
    const snapshot = this.contextSnapshot();
    const paths = new Set(snapshot.references.map(note => note.path));
    if (snapshot.activeNote) paths.add(snapshot.activeNote.path);
    new ContextFileModal(this.app, paths, file => {
      this.draft.add({ path: file.path, title: file.basename });
      this.refreshContext();
      this.inputEl?.focus();
    }).open();
  }

  /** Clipboard images become vault attachments and `![[...]]` embeds at the caret. */
  private async handlePaste(event: ClipboardEvent): Promise<void> {
    const files = imageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    await this.insertImages(files);
  }

  private async handleDrop(event: DragEvent): Promise<void> {
    const files = imageFiles(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    await this.insertImages(files);
  }

  private async insertImages(files: File[]): Promise<void> {
    const input = this.inputEl;
    if (!input) return;
    const sourcePath = this.plugin.getActiveNoteContext()?.path;
    for (const file of files) {
      try {
        const embed = await saveClipboardImage(this.app, file, sourcePath);
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        const gap = start > 0 && !/\s$/.test(input.value.slice(0, start)) ? ' ' : '';
        const inserted = `${gap}${embed} `;
        input.value = `${input.value.slice(0, start)}${inserted}${input.value.slice(end)}`;
        const caret = start + inserted.length;
        input.selectionStart = caret;
        input.selectionEnd = caret;
        input.dispatchEvent(new Event('input'));
      } catch (error) {
        new Notice(`图片保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.autoGrow();
    input.focus();
  }

  refreshModelOptions(): void {
    if (!this.modelSelect) return;
    const models = this.plugin.getModelOptions();
    this.modelSelect.empty();
    if (models.length === 0) {
      const option = document.createElement('option');
      option.textContent = '默认模型';
      option.value = '';
      this.modelSelect.appendChild(option);
      this.modelSelect.disabled = true;
      return;
    }
    this.modelSelect.disabled = false;
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.value;
      option.textContent = model.name;
      this.modelSelect.appendChild(option);
    }
    this.modelSelect.value = this.plugin.settings.modelValue || models[0].value;
  }

  /** Entry point used by commands: prefill and optionally auto-send. */
  async submitInstruction(instruction: string, autoSend = true): Promise<void> {
    if (!this.inputEl) return;
    this.inputEl.value = instruction;
    this.inputEl.dispatchEvent(new Event('input'));
    if (autoSend) await this.send();
  }

  private renderToolbar(root: HTMLElement): void {
    const bar = root.createDiv({ cls: 'dsh-toolbar' });
    const brand = bar.createDiv({ cls: 'dsh-brand' });
    setIcon(brand.createSpan({ cls: 'dsh-brand-icon' }), DSH_ICON);
    const titles = brand.createDiv({ cls: 'dsh-brand-text' });
    this.headerTitleEl = titles.createDiv({ cls: 'dsh-toolbar-title', text: 'DeepSeek Harness' });
    this.headerTitleEl.setAttribute('title', 'DeepSeek Harness');
    this.kernelBadge = titles.createDiv({ cls: 'dsh-kernel-badge', attr: { role: 'button', tabindex: '0', 'aria-live': 'polite' } });
    this.kernelBadge.setText('检测中…');
    const openSettings = () => this.plugin.openSettings();
    this.kernelBadge.addEventListener('click', openSettings);
    this.kernelBadge.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openSettings(); }
    });

    const actions = bar.createDiv({ cls: 'dsh-toolbar-actions' });

    const newChat = actions.createEl('button', { cls: 'dsh-icon-button', attr: { 'aria-label': '新建会话' } });
    setIcon(newChat, 'square-pen');
    newChat.addEventListener('click', () => void this.newSession());

    const history = actions.createEl('button', { cls: 'dsh-icon-button', attr: { 'aria-label': '历史会话' } });
    setIcon(history, 'history');
    history.addEventListener('click', () => void this.plugin.openSessionHistory());

    const settings = actions.createEl('button', { cls: 'dsh-icon-button', attr: { 'aria-label': '插件设置', title: '插件设置' } });
    setIcon(settings, 'settings');
    settings.addEventListener('click', () => this.plugin.openSettings());
  }

  /** Small readiness pill so a broken kernel path is visible before the first prompt. */
  async refreshKernelStatus(): Promise<void> {
    if (!this.kernelBadge) return;
    try {
      const info = await this.plugin.describeKernel();
      this.kernelBadge.toggleClass('is-ok', info.ok);
      this.kernelBadge.toggleClass('is-bad', !info.ok);
      this.kernelBadge.setText(info.ok ? '已连接' : '未连接 · 点击配置');
      this.kernelBadge.setAttribute('title', info.detail);
      this.kernelBadge.toggleClass('is-actionable', !info.ok);
    } catch {
      this.kernelBadge.setText('状态未知');
    }
  }

  private renderComposer(root: HTMLElement): void {
    const composer = root.createDiv({ cls: 'dsh-composer' });
    const box = composer.createDiv({ cls: 'dsh-composer-box' });
    this.selectionEl = box.createDiv({ cls: 'dsh-selection' });
    this.contextBar = box.createDiv({ cls: 'dsh-context' });

    this.inputEl = box.createEl('textarea', {
      cls: 'dsh-input',
      attr: { placeholder: '聊聊这篇笔记，或选一段文字来提问…', 'aria-label': '消息' },
    });
    this.inputEl.rows = 3;
    this.inputEl.addEventListener('input', () => this.autoGrow());
    this.inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.inputEl.addEventListener('paste', event => void this.handlePaste(event));
    this.inputEl.addEventListener('dragover', (event) => {
      if (imageFiles(event.dataTransfer).length > 0) event.preventDefault();
    });
    this.inputEl.addEventListener('drop', event => void this.handleDrop(event));

    const footer = box.createDiv({ cls: 'dsh-composer-footer' });
    const controls = footer.createDiv({ cls: 'dsh-composer-controls' });
    const add = controls.createEl('button', { cls: 'dsh-add-context',
      attr: { 'aria-label': '添加文件', title: '搜索并添加更多文件' } });
    setIcon(add.createSpan(), 'plus');
    add.createSpan({ text: '添加文件' });
    add.addEventListener('click', () => this.openFilePicker());
    this.modelSelect = controls.createEl('select', { cls: 'dsh-model-select',
      attr: { 'aria-label': '选择模型' } });
    this.modelSelect.addEventListener('change', () => {
      void this.plugin.applyModelToActiveSession(this.modelSelect?.value ?? '');
    });
    this.sendButton = footer.createEl('button', { cls: 'dsh-send-button',
      attr: { 'aria-label': '发送消息', title: '发送（Enter）' } });
    this.sendButton.disabled = true;
    setIcon(this.sendButton, 'arrow-up');
    this.sendButton.addEventListener('click', () => {
      if (this.streaming) void this.cancel();
      else void this.send();
    });
    // Context/token usage sits directly under the input box.
    this.usageStatus = new UsageStatus(composer.createDiv({ cls: 'dsh-usage-host' }));
  }

  private renderEmptyState(): void {
    if (!this.messagesEl) return;
    const empty = this.messagesEl.createDiv({ cls: 'dsh-empty' });
    const icon = empty.createDiv({ cls: 'dsh-empty-icon' });
    setIcon(icon, DSH_ICON);
    empty.createEl('h3', { text: '从笔记开始，展开思考' });
    empty.createEl('p', {
      text: '选中文字，附上相关文件，或直接粘贴图片。',
    });

    const suggestions = empty.createDiv({ cls: 'dsh-suggestions' });
    const ideas = [
      '总结当前笔记的要点',
      '对比所附笔记的异同',
      '把选区改写得更简洁',
    ];
    for (const idea of ideas) {
      const button = suggestions.createEl('button', { cls: 'dsh-suggestion' });
      setIcon(button.createSpan(), 'arrow-up-right');
      button.createSpan({ text: idea });
      button.addEventListener('click', () => {
        if (!this.inputEl) return;
        this.inputEl.value = idea;
        this.inputEl.dispatchEvent(new Event('input'));
        this.inputEl.focus();
      });
    }
  }

  /** Sends an instruction and resolves with the assistant's final text. */
  async runAndWait(instruction: string): Promise<string> {
    return this.run(instruction);
  }

  private async send(): Promise<void> {
    if (!this.inputEl) return;
    const text = this.inputEl.value.trim();
    if (!text) return;
    if (this.isBusy) {
      new Notice('正在生成中，请先停止或等待完成');
      return;
    }
    this.inputEl.value = '';
    this.autoGrow();
    await this.run(text);
  }

  private async run(text: string): Promise<string> {
    const list = this.list;
    if (!list) return '';
    if (this.isBusy) {
      new Notice('正在生成中，请先停止或等待完成');
      return '';
    }

    // Capture before asynchronous startup, but restore the old transcript before appending this turn.
    const snapshot = this.contextSnapshot();
    this.setStreaming(true);
    this.runStatus?.start();
    this.activeTools = new Set();
    let stopReason = 'error';
    let openedSession: string | undefined;
    let assistant: ReturnType<MessageList['beginAssistant']> | undefined;
    try {
      const images = await this.plugin.collectPromptImages(text, snapshot.notePath);
      const blocks = await this.plugin.buildPromptBlocks(text, snapshot, images);
      const sessionId = this.activeSessionId
        ? await this.plugin.ensureSessionById(this.activeSessionId)
        : await this.plugin.ensureSessionForActiveNote(snapshot.notePath ?? '__vault__');
      openedSession = sessionId;
      if (this.activeSessionId !== sessionId) {
        const messages = await this.plugin.readSessionMessages(sessionId);
        await list.restore(messages);
      }
      this.activeSessionId = sessionId;
      this.usageStatus?.update(this.plugin.getSessionUsage(sessionId));
      this.clearEmptyState();
      list.addUser(text, blocks);
      assistant = list.beginAssistant();
      this.currentAssistantId = assistant.id;
      this.draft.consume(snapshot);
      this.refreshContext();
      this.refreshModelOptions();
      this.runStatus?.set('waiting');
      stopReason = await this.plugin.prompt(sessionId, blocks);
      this.runStatus?.set(stopReason === 'timeout' ? 'timeout' : stopReason === 'cancelled' ? 'cancelled'
        : stopReason === 'end_turn' ? 'complete' : 'error',
        stopReason === 'max_tokens' ? '达到输出长度上限' : stopReason === 'refusal' ? '模型拒绝了请求' : undefined);
      return list.items?.find(item => item.id === assistant!.id)?.text ?? assistant.text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.runStatus?.set('error', message);
      if (assistant) list.fail(assistant.id, message);
      else new Notice(message);
      if (this.inputEl && !this.inputEl.value) { this.inputEl.value = text; this.autoGrow(); }
      return '';
    } finally {
      if (openedSession && !assistant) {
        await this.plugin.releaseSession(openedSession).catch(error => this.plugin.logger.warn('释放会话失败', error));
      }
      this.currentAssistantId = null;
      if (assistant) await list.finish(assistant.id, stopReason);
      this.setStreaming(false);
      this.refreshModelOptions();
      void this.refreshKernelStatus();
    }
  }

  async restoreSession(sessionId: string): Promise<void> {
    if (this.isBusy || !this.list) throw new Error('请等待当前操作结束');
    this.loadingHistory = true;
    try {
      this.runStatus?.reset();
      const messages = await this.plugin.readSessionMessages(sessionId);
      await this.plugin.selectSession(sessionId);
      await this.list.restore(messages);
      this.activeSessionId = sessionId;
      this.usageStatus?.update(this.plugin.getSessionUsage(sessionId));
      if (!messages.length) this.renderEmptyState();
      this.refreshModelOptions();
      new Notice('会话历史已恢复');
    } finally { this.loadingHistory = false; }
  }

  private async cancel(): Promise<void> {
    if (!this.activeSessionId) return;
    this.runStatus?.set('cancelling');
    await this.plugin.cancel(this.activeSessionId);
    new Notice('已请求停止，正在等待当前回复结束');
  }

  async newSession(): Promise<void> {
    if (this.isBusy) {
      new Notice('生成中无法新建会话');
      return;
    }
    this.list?.clear();
    this.runStatus?.reset();
    this.renderEmptyState();
    this.activeSessionId = null;
    this.usageStatus?.update();
    this.draft.reset();
    this.refreshContext();
    try {
      await this.plugin.newSessionForActiveNote();
      this.refreshModelOptions();
    } catch (error) {
      new Notice(`新建会话失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleEvent(event: DshEvent, sessionId: string): void {
    if (!this.list) return;
    if (this.activeSessionId !== null && sessionId !== this.activeSessionId) return;
    if (event.type === 'usage') {
      this.usageStatus?.update(this.plugin.getSessionUsage(sessionId));
      return;
    }
    const id = this.currentAssistantId;
    if (!id) return;

    switch (event.type) {
      case 'message-delta':
        this.runStatus?.activity('responding');
        this.list.appendText(id, event.text, event.messageId);
        return;
      case 'thought-delta':
        this.runStatus?.activity('thinking');
        this.list.appendThought(id, event.text, event.messageId);
        return;
      case 'tool-update':
        if (event.status === 'pending' || event.status === 'running') this.activeTools.add(event.id);
        else this.activeTools.delete(event.id);
        this.runStatus?.activity(this.activeTools.size ? 'tool' : 'waiting', this.activeTools.size ? event.title : undefined);
        this.list.upsertTool(id, {
          id: event.id,
          title: event.title,
          kind: event.kind,
          status: event.status,
          detail: event.detail,
          output: event.output,
          locations: event.locations,
          preparing: event.preparing,
        });
        return;
      case 'error':
        this.runStatus?.set('error', event.message);
        this.list.fail(id, event.message);
        return;
      case 'activity':
        this.runStatus?.activity(event.phase);
        return;
      case 'turn-end':
        this.runStatus?.set('saving');
        return;
      default:
        return;
    }
  }

  private setStreaming(value: boolean): void {
    this.streaming = value;
    if (this.sendButton) {
      setIcon(this.sendButton, value ? 'square' : 'arrow-up');
      this.sendButton.setAttribute('aria-label', value ? '停止生成' : '发送消息');
      this.sendButton.title = value ? '停止生成' : '发送（Enter）';
      this.sendButton.disabled = !value && !this.inputEl?.value.trim();
      this.sendButton.toggleClass('is-stop', value);
    }
    if (this.inputEl) this.inputEl.disabled = false;
  }

  private clearEmptyState(): void {
    this.messagesEl?.querySelector('.dsh-empty')?.remove();
  }

  private autoGrow(): void {
    if (!this.inputEl) return;
    this.inputEl.style.height = 'auto';
    this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 220)}px`;
    if (this.sendButton) this.sendButton.disabled = !this.streaming && !this.inputEl.value.trim();
  }
}
