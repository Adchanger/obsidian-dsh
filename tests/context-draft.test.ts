import { describe, expect, it } from 'vitest';
import { decodePrompt } from '../src/context/prompt-format';
import { ContextDraft } from '../src/context/context-draft';
import { buildPromptBlocks, type ActiveNoteContext } from '../src/context/context-builder';

const note = (): ActiveNoteContext => ({
  path: 'a.md', title: 'A', content: 'full note',
  selection: { text: '选中的正文', fromLine: 3, toLine: 4, fromCh: 1, toCh: 5 },
});
const prompt = (draft: ContextDraft, active: ActiveNoteContext | undefined, auto = true) =>
  buildPromptBlocks({ ...draft.snapshot(active, auto), instruction: '解释这段', maxChars: 20000, vaultRoot: '/vault' })
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text');

describe('composer context → harness prompt', () => {
  it('consumes files and selection once, without re-adding the same highlighted selection on refresh', () => {
    const draft = new ContextDraft();
    const active = note();
    draft.add({ path: 'b.md', title: 'B' });
    const sent = draft.snapshot(active, true);
    draft.consume(sent);
    expect(prompt(draft, active)).toEqual([{ type: 'text', text: '解释这段' }]);
    expect(prompt(draft, { ...active, content: 'edited note' })).toEqual([{ type: 'text', text: '解释这段' }]);
    expect(sent.references).toHaveLength(1);
    expect(sent.selection?.text).toBe('选中的正文');
    draft.add({ path: 'a.md', title: 'A' });
    draft.snapshot({ ...active, selection: undefined }, true);
    const next = draft.snapshot(active, true);
    expect(next.activeNote?.path).toBe('a.md');
    expect(next.selection?.text).toBe('选中的正文');
  });

  it('does not clear a new file or selection chosen while the previous turn was preparing', () => {
    const draft = new ContextDraft();
    const active = note();
    const sent = draft.snapshot(active, true);
    draft.add({ path: 'next.md', title: 'Next' });
    const changed = { ...active, selection: { ...active.selection!, text: '下一轮选区' } };
    draft.snapshot(changed, true);
    draft.consume(sent);
    const next = draft.snapshot(changed, true);
    expect(next.activeNote).toBeUndefined();
    expect(next.references.map(ref => ref.path)).toEqual(['next.md']);
    expect(next.selection?.text).toBe('下一轮选区');
  });

  it('attaches the current file by default and removes only that file on request', () => {
    const draft = new ContextDraft();
    const active = note();
    expect(decodePrompt(prompt(draft, active)[0].text).context?.files).toEqual([{ title: 'A', uri: 'file:///vault/a.md' }]);
    draft.remove(active.path);
    const result = prompt(draft, active)[0].text;
    expect(result).not.toContain('full note');
    expect(result).toContain('选中的正文');
    expect(decodePrompt(result).context?.selection).toMatchObject({ fromLine: 3, toLine: 4 });
    expect(decodePrompt(result).context?.files).toEqual([]);
    expect(result).toContain('/vault/a.md');
    expect(draft.snapshot({ ...active, content: 'edited' }, true).activeNote).toBeUndefined();
  });

  it('supports multiple files, de-duplication, removal and re-adding the current note', () => {
    const draft = new ContextDraft();
    draft.add({ path: 'b.md', title: 'B' });
    draft.add({ path: 'b.md', title: 'B' });
    draft.add({ path: 'c.md', title: 'C' });
    expect(draft.snapshot(note(), true).references).toHaveLength(2);
    draft.remove('b.md');
    expect(prompt(draft, note())[0].text).not.toContain('/vault/b.md');
    expect(prompt(draft, note())[0].text).toContain('/vault/c.md');
    draft.remove('a.md');
    draft.add({ path: 'a.md', title: 'A' });
    expect(draft.snapshot(note(), true).activeNote?.path).toBe('a.md');
    expect(draft.snapshot(note(), true).references).toHaveLength(1);
  });

  it('keeps explicit attachments when the active note changes and excludes removed files on return', () => {
    const draft = new ContextDraft();
    draft.remove('a.md');
    draft.add({ path: 'c.md', title: 'C' });
    const b = { ...note(), path: 'b.md', title: 'B', selection: undefined };
    expect(draft.snapshot(b, true).activeNote?.path).toBe('b.md');
    expect(draft.snapshot(b, true).references[0].path).toBe('c.md');
    expect(draft.snapshot(note(), true).activeNote).toBeUndefined();
  });

  it('selection appears, clears on deselection and can be selected again', () => {
    const draft = new ContextDraft();
    const active = note();
    expect(draft.snapshot(active, true).selection?.text).toBe('选中的正文');
    expect(draft.snapshot({ ...active, selection: undefined }, true).selection).toBeUndefined();
    expect(draft.snapshot(active, true).selection?.text).toBe('选中的正文');
  });

  it('dismissed selection stays dismissed across refreshes, until the actual selection changes', () => {
    const draft = new ContextDraft();
    const active = note();
    draft.snapshot(active, true);
    draft.dismissSelection(active);
    expect(draft.snapshot({ ...active }, true).selection).toBeUndefined();
    expect(prompt(draft, active)[0].text).not.toContain('选中的正文');
    const changed = { ...active, selection: { ...active.selection!, fromCh: 2 } };
    expect(draft.snapshot(changed, true).selection).toBeDefined();
    draft.dismissSelection(changed);
    draft.snapshot({ ...changed, selection: undefined }, true);
    expect(draft.snapshot(changed, true).selection).toBeDefined();
  });

  it('explicit selection and attachments work with auto-include disabled', () => {
    const draft = new ContextDraft();
    expect(prompt(draft, note(), false)[0].text).not.toContain('full note');
    expect(prompt(draft, note(), false)[0].text).toContain('选中的正文');
    draft.add({ path: 'a.md', title: 'A' });
    expect(decodePrompt(prompt(draft, note(), false)[0].text).context?.files).toHaveLength(1);
  });

  it('removing all context sends only the instruction', () => {
    const draft = new ContextDraft();
    const active = note();
    draft.snapshot(active, true);
    draft.remove('a.md');
    draft.dismissSelection(active);
    expect(prompt(draft, active)).toEqual([{ type: 'text', text: '解释这段' }]);
  });

  it('a captured turn is not changed by later editor changes or attachment removals', () => {
    const draft = new ContextDraft();
    const active = note();
    draft.add({ path: 'b.md', title: 'B' });
    const snapshot = draft.snapshot(active, true);
    active.content = 'changed after send';
    active.selection!.text = 'different selection';
    draft.remove('b.md');
    expect(snapshot.activeNote?.content).toBe('full note');
    expect(snapshot.selection?.text).toBe('选中的正文');
    expect(snapshot.references[0].path).toBe('b.md');
    expect(snapshot.notePath).toBe('a.md');
  });

  it('handles renames and resets choices for a new conversation', () => {
    const draft = new ContextDraft();
    draft.add({ path: 'b.md', title: 'B' });
    draft.rename('b.md', { path: 'renamed.md', title: 'Renamed' });
    expect(draft.snapshot(note(), true).references[0].path).toBe('renamed.md');
    draft.remove('a.md');
    draft.rename('a.md', { path: 'moved.md', title: 'Moved' });
    expect(draft.snapshot({ ...note(), path: 'moved.md' }, true).activeNote).toBeUndefined();
    draft.reset();
    expect(draft.snapshot(note(), true).activeNote).toBeDefined();
    expect(draft.snapshot(note(), true).references).toHaveLength(0);
  });

  it('uses URI references for both Markdown and other files without embedding bodies', () => {
    const blocks = buildPromptBlocks({ instruction: 'compare', maxChars: 20000, vaultRoot: '/vault',
      references: [{ path: 'b.md', title: 'B', content: '正文 B' },
        { path: 'b.md', title: 'B', content: '正文 B' }, { path: 'image.png', title: 'Image' }],
      selection: { path: 'a.md', title: 'A', text: 'reading selection', fromLine: 0, toLine: 0 },
    });
    const first = blocks[0];
    if (first.type !== 'text') throw new Error('expected a context block');
    expect(first.text).not.toContain('正文 B');
    expect(decodePrompt(first.text).context?.files).toHaveLength(2);
    expect(first.text).toContain('/vault/image.png');
    expect(decodePrompt(first.text).context?.selection?.fromLine).toBe(0);
    const last = blocks.at(-1);
    expect(last?.type === 'text' ? last.text : undefined).toBe('compare');
  });
});
