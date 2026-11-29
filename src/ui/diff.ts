export type DiffKind = 'add' | 'del' | 'same';

export interface DiffLine {
  kind: DiffKind;
  text: string;
}

export interface DiffSummary {
  added: number;
  removed: number;
}

/** Line-based diff: trims the common head/tail, then runs LCS on the remainder. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const left = before.split('\n');
  const right = after.split('\n');
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let endLeft = left.length;
  let endRight = right.length;
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft--;
    endRight--;
  }

  const lines: DiffLine[] = left.slice(0, start).map(text => ({ kind: 'same' as const, text }));
  const middleLeft = left.slice(start, endLeft);
  const middleRight = right.slice(start, endRight);

  if (middleLeft.length === 0) {
    lines.push(...middleRight.map(text => ({ kind: 'add' as const, text })));
  } else if (middleRight.length === 0) {
    lines.push(...middleLeft.map(text => ({ kind: 'del' as const, text })));
  } else if (middleLeft.length * middleRight.length > 250_000) {
    // Too large for LCS: degrade to a readable replacement block instead of hanging.
    lines.push(...middleLeft.map(text => ({ kind: 'del' as const, text })));
    lines.push(...middleRight.map(text => ({ kind: 'add' as const, text })));
  } else {
    lines.push(...lcs(middleLeft, middleRight));
  }

  lines.push(...left.slice(endLeft).map(text => ({ kind: 'same' as const, text })));
  return lines;
}

function lcs(left: string[], right: string[]): DiffLine[] {
  const rows = left.length + 1;
  const columns = right.length + 1;
  const table = new Uint32Array(rows * columns);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i * columns + j] = left[i] === right[j]
        ? table[(i + 1) * columns + j + 1] + 1
        : Math.max(table[(i + 1) * columns + j], table[i * columns + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      lines.push({ kind: 'same', text: left[i] });
      i++; j++;
    } else if (table[(i + 1) * columns + j] >= table[i * columns + j + 1]) {
      lines.push({ kind: 'del', text: left[i++] });
    } else {
      lines.push({ kind: 'add', text: right[j++] });
    }
  }
  while (i < left.length) lines.push({ kind: 'del', text: left[i++] });
  while (j < right.length) lines.push({ kind: 'add', text: right[j++] });
  return lines;
}

export function diffSummary(lines: readonly DiffLine[]): DiffSummary {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'add') added++;
    else if (line.kind === 'del') removed++;
  }
  return { added, removed };
}

const OLD_KEYS = ['old_string', 'old_str', 'oldText', 'old_text', 'before', 'original'];
const NEW_KEYS = ['new_string', 'new_str', 'newText', 'new_text', 'after', 'content', 'file_text', 'replacement'];

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * Recovers a before/after pair from tool arguments alone. Used when the agent
 * reports no ACP `diff` content but still sends `old_string`/`content` fields.
 */
export function diffFromArguments(detail: string | undefined): { oldText: string; newText: string } | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const source = parsed as Record<string, unknown>;
  const newText = firstString(source, NEW_KEYS);
  if (newText === undefined) return null;
  return { oldText: firstString(source, OLD_KEYS) ?? '', newText };
}

const MAX_RENDERED_LINES = 400;

/** Renders a compact diff block; returns the applied line summary. */
export function renderDiff(container: HTMLElement, lines: readonly DiffLine[]): DiffSummary {
  container.empty();
  const summary = diffSummary(lines);
  const relevant = lines.filter(line => line.kind !== 'same' || line.text.trim().length > 0);
  const shown = relevant.slice(0, MAX_RENDERED_LINES);
  for (const line of shown) {
    const row = container.createDiv({ cls: `dsh-diff-line is-${line.kind}` });
    row.createSpan({ cls: 'dsh-diff-sign', text: line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ' });
    row.createSpan({ cls: 'dsh-diff-text', text: line.text.length > 0 ? line.text : ' ' });
  }
  if (relevant.length > shown.length) {
    container.createDiv({
      cls: 'dsh-diff-more',
      text: `…还有 ${relevant.length - shown.length} 行差异未展开`,
    });
  }
  return summary;
}

export function formatSummary(summary: DiffSummary): string {
  return `+${summary.added} −${summary.removed}`;
}
