import { App, Component, MarkdownRenderer, Notice, TFile, setIcon, type Vault } from 'obsidian';
import type { ChatMessage, ToolView } from '../dsh/types';
import { createToolCard, updateToolCard } from './tool-card';
import { rafThrottle } from '../util/throttle';
import { appendPart, messageParts, upsertTranscriptTool } from '../dsh/transcript';
import { decodePrompt } from '../context/prompt-format';
import { parseImageEmbeds } from '../context/image-embeds';
import type { PromptBlock } from '../context/context-builder';

const MAX_RENDERED_MESSAGES = 200;
interface PartNode { root: HTMLElement; body: HTMLElement; rendered?: string }
interface MessageNode { root: HTMLElement; content: HTMLElement; parts: PartNode[]; toolsById: Map<string, HTMLElement> }

/** Append text/thought/tool segments in event order, updating each tool in place. */
export class MessageList {
  private readonly nodes = new Map<string, MessageNode>();
  private readonly dirty = new Set<string>();
  private readonly messages: ChatMessage[] = [];
  private earlier: ChatMessage[] = [];
  private renderLimit = MAX_RENDERED_MESSAGES;
  private earlierButton?: HTMLButtonElement;
  private following = true;
  private lastScrollTop = 0;
  private readonly scheduleFlush = rafThrottle(() => this.flush());

  constructor(private readonly app: App, private readonly host: HTMLElement,
    private readonly component: Component) {
    host.addEventListener('scroll', () => {
      if (host.scrollTop < this.lastScrollTop) this.following = false;
      else if (host.scrollHeight - host.scrollTop - host.clientHeight <= 4) this.following = true;
      this.lastScrollTop = host.scrollTop;
    });
    // Stop immediately, before another chunk can pull the reader back down.
    host.addEventListener('wheel', event => { if (event.deltaY < 0) this.following = false; }, { passive: true });
  }

  get items(): readonly ChatMessage[] { return [...this.earlier, ...this.messages]; }
  clear(): void {
    this.nodes.clear(); this.dirty.clear(); this.messages.length = 0;
    this.earlier = []; this.renderLimit = MAX_RENDERED_MESSAGES; this.earlierButton = undefined; this.host.empty();
    this.following = true; this.lastScrollTop = 0;
  }
  async restore(messages: ChatMessage[]): Promise<void> {
    this.clear();
    this.earlier = messages.slice(0, -this.renderLimit);
    for (const message of messages.slice(-this.renderLimit)) this.appendExisting({ ...message, streaming: false });
    this.updateEarlierButton();
    await Promise.all(this.messages.map(message => this.finish(message.id)));
  }

  appendExisting(message: ChatMessage): ChatMessage {
    const stored = structuredClone(message);
    stored.parts = messageParts(stored);
    const root = this.host.createDiv({ cls: `dsh-msg is-${stored.role}` });
    root.dataset.messageId = stored.id;
    const content = root.createDiv({ cls: 'dsh-msg-content' });
    const actions = root.createDiv({ cls: 'dsh-msg-actions' });
    const copy = actions.createEl('button', { cls: 'dsh-icon-button', attr: { 'aria-label': '复制消息', title: '复制消息' } });
    setIcon(copy, 'copy');
    copy.addEventListener('click', () => {
      const text = stored.role === 'user' ? stored.text : messageParts(stored).map(part => {
        if (part.type !== 'tool') return part.text;
        const tool = stored.tools.find(item => item.id === part.toolId);
        return tool ? [tool.title, tool.detail, tool.output].filter(Boolean).join('\n') : '';
      }).join('\n\n');
      void navigator.clipboard.writeText(text).then(() => new Notice('已复制'), () => new Notice('复制失败，请选中文字后复制'));
    });
    this.nodes.set(stored.id, { root, content, parts: [], toolsById: new Map() });
    this.messages.push(stored);
    if (stored.role === 'user') {
      content.createDiv({ cls: 'dsh-msg-body', text: stored.text });
      this.renderImageEmbeds(content, stored.text);
    } else this.renderParts(stored);
    if (stored.context) {
      const context = stored.context;
      const details = root.createEl('details', { cls: 'dsh-sent-context' });
      details.createEl('summary', { text: context.legacyText ? '本轮参考上下文' : [
        context.files.length ? `${context.files.length} 个文件` : '',
        context.selection ? '选中文字' : '',
      ].filter(Boolean).join(' · ') });
      for (const file of context.files) {
        details.createEl('a', { cls: 'dsh-sent-file', text: file.title,
          attr: { href: file.uri, title: file.uri } });
      }
      if (context.selection) {
        const selection = context.selection;
        details.createDiv({ cls: 'dsh-sent-file', text: `${selection.uri}${selection.fromLine > 0 ? ` · L${selection.fromLine}–${selection.toLine}` : ''}` });
        details.createEl('blockquote', { text: selection.text });
      }
      if (context.legacyText) details.createEl('pre', { cls: 'dsh-restored-context', text: context.legacyText });
    }
    if (stored.error) root.createDiv({ cls: 'dsh-msg-error', text: stored.error });
    this.trim();
    return stored;
  }

  /** Shows pasted images as thumbnails instead of leaving only the raw embed text. */
  private renderImageEmbeds(parent: HTMLElement, text: string): void {
    const targets = parseImageEmbeds(text);
    if (targets.length === 0) return;
    const vault = this.app?.vault;
    if (!vault) return;
    const strip = parent.createDiv({ cls: 'dsh-msg-images' });
    for (const target of targets) {
      const file = this.resolveImage(target, vault);
      if (!file) continue;
      const image = strip.createEl('img', {
        cls: 'dsh-msg-image',
        attr: { src: vault.getResourcePath(file), alt: target, title: target },
      });
      image.addEventListener('click', () => void this.app.workspace.getLeaf(false).openFile(file));
    }
    if (strip.childElementCount === 0) strip.remove();
  }

  private resolveImage(target: string, vault: Vault): TFile | null {
    try {
      const linked = this.app.metadataCache?.getFirstLinkpathDest?.(target, '');
      if (linked instanceof TFile) return linked;
    } catch {
      // Metadata cache may not be ready yet; fall through to a direct lookup.
    }
    const direct = vault.getAbstractFileByPath(target);
    return direct instanceof TFile ? direct : null;
  }

  addUser(text: string, prompt?: PromptBlock[]): ChatMessage {
    this.following = true;
    const promptText = prompt?.filter(block => block.type === 'text')
      .map(block => (block.type === 'text' ? block.text : '')).join('') ?? '';
    return this.appendExisting({ id: crypto.randomUUID(), role: 'user', text,
      context: prompt ? decodePrompt(promptText).context : undefined,
      tools: [], parts: [], streaming: false, createdAt: Date.now() });
  }

  beginAssistant(): ChatMessage {
    return this.appendExisting({ id: crypto.randomUUID(), role: 'assistant', text: '', thought: '',
      tools: [], parts: [], streaming: true, createdAt: Date.now() });
  }
  appendText(id: string, text: string, messageId?: string): void { this.append(id, 'text', text, messageId); }
  appendThought(id: string, text: string, messageId?: string): void { this.append(id, 'thought', text, messageId); }
  private append(id: string, type: 'text' | 'thought', text: string, messageId?: string): void {
    const message = this.messages.find(item => item.id === id);
    if (!message) return;
    appendPart(message, type, text, messageId);
    this.dirty.add(id); this.scheduleFlush();
  }
  upsertTool(id: string, tool: ToolView): void {
    const message = this.messages.find(item => item.id === id);
    if (!message) return;
    upsertTranscriptTool(message, tool);
    this.dirty.add(id); this.scheduleFlush();
  }
  async finish(id: string, stopReason = 'end_turn'): Promise<void> {
    const message = this.messages.find(item => item.id === id);
    const node = this.nodes.get(id);
    if (!message || !node) return;
    message.streaming = false;
    for (const tool of message.tools) {
      if (tool.status === 'pending' || tool.status === 'running') {
        tool.status = 'error'; tool.preparing = false;
        tool.output ??= '本轮已结束，工具未返回完成结果';
      }
    }
    this.dirty.delete(id);
    this.renderParts(message);
    node.root.dataset.stopReason = stopReason;
    await Promise.all(messageParts(message).map(async (part, index) => {
      const target = node.parts[index]?.body;
      if (part.type !== 'text' || !target) return;
      target.empty();
      try { await MarkdownRenderer.render(this.app, part.text, target, '', this.component); }
      catch { target.setText(part.text); }
    }));
    this.autoScroll();
  }
  fail(id: string, error: string): void {
    const message = this.messages.find(item => item.id === id);
    const node = this.nodes.get(id);
    if (!message || !node) return;
    message.error = error;
    node.root.addClass('is-error');
    let banner = node.root.querySelector<HTMLElement>('.dsh-msg-error');
    banner ??= node.root.createDiv({ cls: 'dsh-msg-error' });
    banner.setText(error);
  }

  private renderParts(message: ChatMessage): void {
    const node = this.nodes.get(message.id);
    if (!node || message.role !== 'assistant') return;
    const parts = messageParts(message);
    parts.forEach((part, index) => {
      let entry = node.parts[index];
      if (!entry) {
        if (part.type === 'tool') {
          const tool = message.tools.find(item => item.id === part.toolId)!;
          const card = createToolCard(tool);
          node.content.appendChild(card);
          node.toolsById.set(tool.id, card);
          entry = { root: card, body: card };
        } else if (part.type === 'thought') {
          const root = node.content.createEl('details', { cls: 'dsh-thought' });
          root.createEl('summary', { cls: 'dsh-thought-summary', text: '思考过程' });
          entry = { root, body: root.createDiv({ cls: 'dsh-thought-body' }) };
        } else {
          const body = node.content.createDiv({ cls: 'dsh-msg-body' });
          entry = { root: body, body };
        }
        node.parts.push(entry);
      }
      if (part.type === 'tool') {
        updateToolCard(entry.root, message.tools.find(tool => tool.id === part.toolId)!);
      } else {
        // Append only the new delta so existing text selection survives streaming updates.
        if (entry.rendered !== part.text) {
          if (entry.rendered !== undefined && part.text.startsWith(entry.rendered)) {
            entry.body.appendText(part.text.slice(entry.rendered.length));
          } else entry.body.setText(part.text);
          entry.rendered = part.text;
        }
        entry.body.toggleClass('is-streaming', message.streaming && part.type === 'text' && index === parts.length - 1);
      }
    });
  }
  private flush(): void {
    for (const id of this.dirty) {
      const message = this.messages.find(item => item.id === id);
      if (message?.streaming) this.renderParts(message);
    }
    this.dirty.clear(); this.autoScroll();
  }
  private autoScroll(): void {
    if (this.following) {
      this.host.scrollTop = this.host.scrollHeight;
      this.lastScrollTop = this.host.scrollTop;
    }
  }
  private trim(): void {
    while (this.messages.length > this.renderLimit) {
      const removed = this.messages.shift()!;
      this.earlier.push(removed);
      this.nodes.get(removed.id)?.root.remove(); this.nodes.delete(removed.id);
    }
    this.updateEarlierButton();
  }
  private updateEarlierButton(): void {
    if (!this.earlier.length) { this.earlierButton?.remove(); this.earlierButton = undefined; return; }
    if (!this.earlierButton) {
      this.earlierButton = this.host.createEl('button', { cls: 'dsh-load-earlier' });
      this.earlierButton.addEventListener('click', () => void this.loadEarlier());
      this.host.prepend(this.earlierButton);
    }
    this.earlierButton.setText(`加载更早的消息（${this.earlier.length}）`);
  }
  private async loadEarlier(): Promise<void> {
    const all = [...this.items];
    const limit = this.renderLimit + MAX_RENDERED_MESSAGES;
    const height = this.host.scrollHeight;
    const top = this.host.scrollTop;
    this.clear(); this.renderLimit = limit; this.following = false;
    this.earlier = all.slice(0, -limit);
    for (const message of all.slice(-limit)) this.appendExisting(message);
    this.updateEarlierButton();
    await Promise.all(this.messages.filter(message => !message.streaming).map(message => this.finish(message.id)));
    this.host.scrollTop = top + this.host.scrollHeight - height;
    this.lastScrollTop = this.host.scrollTop;
  }
}
