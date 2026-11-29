import { describe, expect, it } from 'vitest';
import { decodePrompt } from '../src/context/prompt-format';
import {
  absolutePath,
  buildPromptBlocks,
  buildSearchInstruction,
  extractOutline,
  truncateNote,
  type PromptBlock,
} from '../src/context/context-builder';

const vaultRoot = '/vault';
const textAt = (blocks: PromptBlock[], index = 0): string => {
  const block = blocks[index];
  if (block.type !== 'text') throw new Error(`expected a text block at ${index}`);
  return block.text;
};

describe('absolutePath', () => {
  it('joins vault root and relative path', () => {
    expect(absolutePath(vaultRoot, 'notes/a.md')).toBe('/vault/notes/a.md');
  });

  it('normalizes leading slashes and backslashes', () => {
    expect(absolutePath('/vault/', '/notes\\b.md')).toBe('/vault/notes/b.md');
  });
});

describe('extractOutline', () => {
  it('collects atx headings with indentation', () => {
    const outline = extractOutline('# Title\n\n## Section\n### Detail');
    expect(outline).toEqual(['- Title', '  - Section', '    - Detail']);
  });

  it('falls back to bullet lines when there are no headings', () => {
    const outline = extractOutline('- one\n- two\nplain');
    expect(outline).toEqual(['- one', '- two']);
  });
});

describe('truncateNote', () => {
  it('returns short notes unchanged', () => {
    const content = 'short note';
    expect(truncateNote(content, 100)).toBe(content);
  });

  it('degrades long notes to outline plus head and tail', () => {
    const content = `# Heading\n\n${'x'.repeat(5000)}\n\nTAIL-MARKER`;
    const result = truncateNote(content, 1000);
    expect(result).toContain('笔记过长');
    expect(result).toContain('大纲');
    expect(result).toContain('- Heading');
    expect(result).toContain('TAIL-MARKER');
  });
});

describe('buildPromptBlocks', () => {
  it('uses the selection instead of the full note', () => {
    const blocks = buildPromptBlocks({
      activeNote: {
        path: 'notes/a.md',
        title: 'A',
        content: 'full content that should not appear',
        selection: { text: 'selected text', fromLine: 3, toLine: 5 },
      },
      references: [],
      instruction: 'rewrite this',
      maxChars: 20000,
      vaultRoot,
    });

    const context = textAt(blocks);
    expect(context).toContain('/vault/notes/a.md');
    expect(decodePrompt(context).context?.selection).toMatchObject({ fromLine: 3, toLine: 5 });
    expect(context).toContain('selected text');
    expect(context).not.toContain('full content that should not appear');
    expect(blocks[1]).toEqual({ type: 'text', text: 'rewrite this' });
  });

  it('lists referenced notes as absolute paths', () => {
    const blocks = buildPromptBlocks({
      references: [{ path: 'other/b.md', title: 'B' }],
      instruction: 'compare',
      maxChars: 20000,
      vaultRoot,
    });
    expect(decodePrompt(textAt(blocks)).context?.files).toEqual([{ title: 'B', uri: 'file:///vault/other/b.md' }]);
  });

  it('omits the context block when there is nothing to attach', () => {
    const blocks = buildPromptBlocks({
      references: [],
      instruction: 'hello',
      maxChars: 20000,
      vaultRoot,
    });
    expect(blocks).toHaveLength(1);
    expect(textAt(blocks)).toBe('hello');
  });
});

describe('buildSearchInstruction', () => {
  it('asks the agent to use grep and glob without editing', () => {
    const text = buildSearchInstruction('DeepSeek');
    expect(text).toContain('grep');
    expect(text).toContain('glob');
    expect(text).toContain('DeepSeek');
    expect(text).toContain('不要修改任何文件');
  });
});
