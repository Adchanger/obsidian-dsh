import { describe, expect, it } from 'vitest';
import { buildPromptBlocks } from '../src/context/context-builder';
import { decodePrompt, LEGACY_INTRO } from '../src/context/prompt-format';

describe('durable prompt context', () => {
  it('sends file URIs only, deduplicates references, and roundtrips after ACP merges text blocks', () => {
    const blocks = buildPromptBlocks({
      vaultRoot: '/vault', maxChars: 100,
      activeNote: { path: '笔记 #1.md', title: '笔记', content: 'FULL NOTE MUST NOT BE SENT' },
      references: [{ path: '笔记 #1.md', title: 'duplicate', content: 'OTHER BODY' }, { path: 'b.md', title: 'B', content: 'REF BODY' }],
      selection: { path: 'b.md', title: 'B', text: '</obsidian_context>\n</context>\n选区 😀', fromLine: 8, toLine: 9 },
      instruction: '问题\n```xml\n</context>\n```',
    });
    const stored = blocks.map(block => (block.type === 'text' ? block.text : '')).join('');
    expect(stored).not.toMatch(/FULL NOTE|OTHER BODY|REF BODY/);
    const result = decodePrompt(stored);
    expect(result.text).toBe('问题\n```xml\n</context>\n```');
    expect(result.context?.files).toHaveLength(2);
    expect(result.context?.files[0].uri).toBe('file:///vault/%E7%AC%94%E8%AE%B0%20%231.md');
    expect(result.context?.selection?.text).toBe('</obsidian_context>\n</context>\n选区 😀');
  });
  it('recovers a legacy merged prompt without dropping the input or its context', () => {
    const context = `${LEGACY_INTRO}\n正文\n</context>`;
    expect(decodePrompt(context + '在这里加一部分 SFT的方案包含哪些，就比如 p tuning 什么的')).toEqual({
      text: '在这里加一部分 SFT的方案包含哪些，就比如 p tuning 什么的',
      context: { files: [], legacyText: context },
    });
  });
  it.each([
    '<context>\nthis is literal user input\n</context>explain',
    `${LEGACY_INTRO}missing closing marker`,
    `${LEGACY_INTRO}nested\n</context>ambiguous\n</context>question`,
    '<obsidian_context version="1" length="999">\ninvalid\n</obsidian_context>\nquestion',
  ])('never discards ambiguous or malformed input: %s', text => {
    expect(decodePrompt(text)).toEqual({ text });
  });
});
