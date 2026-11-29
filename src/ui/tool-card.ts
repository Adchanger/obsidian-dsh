import { setIcon } from 'obsidian';
import type { ToolDiff, ToolView } from '../dsh/types';
import { partialStringArgument } from '../dsh/partial-arguments';
import { diffFromArguments, formatSummary, lineDiff, renderDiff, type DiffSummary } from './diff';

const KIND_LABEL: Record<string, string> = {
  read: '读取',
  edit: '编辑',
  delete: '删除',
  move: '移动',
  search: '检索',
  execute: '执行',
  think: '思考',
  fetch: '抓取',
  switch_mode: '切换',
  other: '工具',
};

export function createToolCard(tool: ToolView): HTMLElement {
  const card = createDiv({ cls: 'dsh-tool' });
  card.dataset.toolId = tool.id;

  const head = card.createDiv({ cls: 'dsh-tool-head' });
  head.createSpan({ cls: 'dsh-tool-dot' });
  head.createSpan({ cls: 'dsh-tool-title' });
  head.createSpan({ cls: 'dsh-tool-kind' });
  head.createSpan({ cls: 'dsh-tool-diffstat' });
  head.createSpan({ cls: 'dsh-tool-status' });
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'false');
  const chevron = head.createSpan({ cls: 'dsh-tool-chevron' });
  setIcon(chevron, 'chevron-right');

  const body = card.createDiv({ cls: 'dsh-tool-body' });
  body.createDiv({ cls: 'dsh-tool-preview-label' });
  body.createEl('pre', { cls: 'dsh-tool-preview' });
  body.createDiv({ cls: 'dsh-diff dsh-tool-diff' });
  body.createDiv({ cls: 'dsh-tool-locations' });
  body.createDiv({ cls: 'dsh-tool-input-label', text: '参数' });
  body.createEl('pre', { cls: 'dsh-tool-detail' });
  body.createDiv({ cls: 'dsh-tool-output-label', text: '结果' });
  body.createEl('pre', { cls: 'dsh-tool-output dsh-tool-detail' });

  const toggle = () => {
    card.toggleClass('is-open', !card.hasClass('is-open'));
    head.setAttribute('aria-expanded', String(card.hasClass('is-open')));
  };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
  });

  updateToolCard(card, tool);
  if (tool.preparing) {
    card.addClass('is-open');
    head.setAttribute('aria-expanded', 'true');
  }
  return card;
}

/** Structured changes when the agent sends them, otherwise recovered from the arguments. */
function changesOf(tool: ToolView): ToolDiff[] {
  if (tool.diffs?.length) return tool.diffs;
  if (tool.preparing) return [];
  const recovered = diffFromArguments(tool.detail);
  if (!recovered) return [];
  return [{ path: tool.locations?.[0] ?? '', oldText: recovered.oldText, newText: recovered.newText }];
}

function signatureOf(tool: ToolView, changes: ToolDiff[]): string {
  return [tool.status, tool.preparing ? 'p' : 'd', tool.detail?.length ?? 0,
    changes.map(change => `${change.path}:${change.oldText?.length ?? 0}:${change.newText.length}`).join('|')]
    .join('/');
}

function renderChanges(host: HTMLElement, changes: ToolDiff[]): DiffSummary {
  host.empty();
  const total: DiffSummary = { added: 0, removed: 0 };
  for (const change of changes) {
    const block = host.createDiv({ cls: 'dsh-diff-file' });
    if (change.path) block.createDiv({ cls: 'dsh-diff-path', text: change.path });
    const lines = block.createDiv({ cls: 'dsh-diff-body' });
    const summary = renderDiff(lines, lineDiff(change.oldText ?? '', change.newText));
    total.added += summary.added;
    total.removed += summary.removed;
  }
  return total;
}

export function updateToolCard(card: HTMLElement, tool: ToolView): void {
  card.dataset.status = tool.status;

  card.querySelector('.dsh-tool-status')?.setText(tool.preparing ? '生成参数中' : ({ pending: '等待', running: '执行中', done: '成功', error: '失败' })[tool.status]);
  const preview = partialStringArgument(tool.detail ?? '', ['content', 'file_text', 'new_string', 'new_str', 'patch']);
  const previewEl = card.querySelector<HTMLElement>('.dsh-tool-preview');
  const label = card.querySelector<HTMLElement>('.dsh-tool-preview-label');
  if (previewEl) {
    previewEl.toggleClass('is-hidden', preview === undefined);
    if (preview !== undefined && previewEl.textContent !== preview) previewEl.setText(preview);
  }
  if (label) {
    label.toggleClass('is-hidden', preview === undefined);
    label.setText(tool.preparing ? '正在生成文档内容（尚未写入）' : tool.status === 'done' ? '文档内容' : '待写入内容');
  }

  const changes = changesOf(tool);
  const diffHost = card.querySelector<HTMLElement>('.dsh-tool-diff');
  const diffStat = card.querySelector<HTMLElement>('.dsh-tool-diffstat');
  if (diffHost) {
    const signature = signatureOf(tool, changes);
    if (diffHost.dataset.signature !== signature) {
      diffHost.dataset.signature = signature;
      const summary = changes.length > 0 ? renderChanges(diffHost, changes) : null;
      diffStat?.setText(summary && (summary.added || summary.removed) ? formatSummary(summary) : '');
      diffStat?.toggleClass('is-hidden', !summary || (!summary.added && !summary.removed));
    }
    diffHost.toggleClass('is-hidden', changes.length === 0);
    // A rendered diff replaces the raw "待写入内容" preview for editors.
    previewEl?.toggleClass('is-hidden', changes.length > 0 || preview === undefined);
    label?.toggleClass('is-hidden', changes.length > 0 || preview === undefined);
  }

  const title = card.querySelector<HTMLElement>('.dsh-tool-title');
  if (title) title.setText(tool.title || 'tool');

  const kind = card.querySelector<HTMLElement>('.dsh-tool-kind');
  if (kind) {
    const kindLabel = tool.kind ? (KIND_LABEL[tool.kind] ?? tool.kind) : '';
    kind.setText(kindLabel);
    kind.toggleClass('is-hidden', kindLabel.length === 0);
  }

  const locations = card.querySelector<HTMLElement>('.dsh-tool-locations');
  if (locations) {
    locations.empty();
    for (const path of (tool.locations ?? []).slice(0, 4)) {
      locations.createSpan({ cls: 'dsh-tool-path', text: path });
    }
  }

  const detail = card.querySelector<HTMLElement>('.dsh-tool-detail');
  if (detail) {
    const text = tool.detail?.trim() ?? '';
    if (detail.textContent !== text) detail.setText(text);
    detail.toggleClass('is-hidden', text.length === 0);
    card.querySelector('.dsh-tool-input-label')?.toggleClass('is-hidden', text.length === 0);
  }
  const output = card.querySelector<HTMLElement>('.dsh-tool-output');
  const result = tool.output ?? (tool.status === 'running' || tool.status === 'pending' ? '等待工具返回…' : '工具未返回正文');
  if (output && output.textContent !== result) output.setText(result);
}
