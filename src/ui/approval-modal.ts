import { App, Modal } from 'obsidian';
import type { ApprovalRequest } from '../dsh/types';

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const DANGEROUS_KINDS = new Set(['edit', 'delete', 'move', 'execute']);

/**
 * dsh reports some read-only tools (grep/glob) as kind `other`, so the tool
 * name is the reliable signal for "safe to auto-approve".
 */
const READ_ONLY_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'list', 'find', 'search']);

export function isReadOnlyKind(kind: string | undefined): boolean {
  return kind !== undefined && READ_ONLY_KINDS.has(kind);
}

export function isReadOnlyTool(kind: string | undefined, toolName: string): boolean {
  if (isReadOnlyKind(kind)) return true;
  return READ_ONLY_TOOLS.has(toolName.toLowerCase());
}

export function isDangerousKind(kind: string | undefined): boolean {
  return kind !== undefined && DANGEROUS_KINDS.has(kind);
}

/** `.obsidian` and `.git` are never writable by the agent. */
export function isProtectedPath(target: string): boolean {
  const normalized = target.replace(/\\/g, '/');
  return /(^|\/)\.obsidian(\/|$)/.test(normalized) || /(^|\/)\.git(\/|$)/.test(normalized);
}

const TIMEOUT_MS = 120_000;

export class ApprovalModal extends Modal {
  private settled = false;
  private timer: number | undefined;

  constructor(
    app: App,
    private readonly request: ApprovalRequest,
    private readonly onDecision: (optionId: string | null, rememberKind: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, request } = this;
    contentEl.addClass('dsh-approval');

    const dangerous = isDangerousKind(request.kind) || request.locations.some(isProtectedPath);
    const header = contentEl.createDiv({ cls: 'dsh-approval-header' });
    header.createSpan({
      cls: dangerous ? 'dsh-badge is-bad' : 'dsh-badge is-neutral',
      text: dangerous ? '写入/执行' : '只读',
    });
    header.createSpan({ cls: 'dsh-approval-tool', text: request.toolName });

    contentEl.createEl('p', {
      cls: 'dsh-approval-title',
      text: request.title,
    });

    if (request.locations.length > 0) {
      const list = contentEl.createDiv({ cls: 'dsh-approval-paths' });
      for (const path of request.locations) {
        const chip = list.createSpan({ cls: 'dsh-approval-path', text: path });
        if (isProtectedPath(path)) chip.addClass('is-protected');
      }
    }

    if (request.locations.some(isProtectedPath)) {
      contentEl.createEl('p', {
        cls: 'dsh-approval-warning',
        text: '该操作涉及 .obsidian 或 .git，插件会拒绝写入。',
      });
    }

    if (request.parameterSummary.trim()) {
      contentEl.createEl('pre', { cls: 'dsh-approval-params', text: request.parameterSummary });
    }

    const actions = contentEl.createDiv({ cls: 'dsh-approval-actions' });
    const allowOption =
      request.options.find((option) => option.kind === 'allow_once') ??
      request.options.find((option) => option.kind === 'allow_always');
    const alwaysOption = request.options.find((option) => option.kind === 'allow_always');
    const rejectOption =
      request.options.find((option) => option.kind === 'reject_once') ??
      request.options.find((option) => option.kind === 'reject_always');

    if (allowOption) {
      const button = actions.createEl('button', { cls: 'mod-cta', text: '允许一次' });
      button.addEventListener('click', () => this.decide(allowOption.optionId, false));
    }
    if (alwaysOption) {
      const button = actions.createEl('button', { text: '本会话始终允许' });
      button.addEventListener('click', () => this.decide(alwaysOption.optionId, true));
    }
    if (rejectOption) {
      const button = actions.createEl('button', { text: '拒绝' });
      button.addEventListener('click', () => this.decide(rejectOption.optionId, false));
    }
    const cancel = actions.createEl('button', { cls: 'mod-warning', text: '取消' });
    cancel.addEventListener('click', () => this.decide(null, false));

    contentEl.createEl('p', {
      cls: 'dsh-approval-hint',
      text: '120 秒未响应将自动取消本轮工具调用。',
    });

    this.timer = window.setTimeout(() => this.decide(null, false), TIMEOUT_MS);
  }

  onClose(): void {
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.settled) {
      this.settled = true;
      this.onDecision(null, false);
    }
    this.contentEl.empty();
  }

  private decide(optionId: string | null, rememberKind: boolean): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.onDecision(optionId, rememberKind);
    this.close();
  }
}
