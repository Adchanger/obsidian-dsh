import { pathToFileURL } from 'node:url';
import { encodeContext, type MessageContext } from './prompt-format';

export interface SelectionRange {
  text: string;
  fromLine: number;
  toLine: number;
  fromCh?: number;
  toCh?: number;
}

export interface ActiveNoteContext {
  /** Vault-relative path. */
  path: string;
  title: string;
  content: string;
  selection?: SelectionRange;
}

export interface ReferenceNote {
  /** Vault-relative path. */
  path: string;
  title: string;
  content?: string;
}

export interface ContextInput {
  activeNote?: ActiveNoteContext;
  selection?: SelectionRange & { path: string; title: string };
  references: ReferenceNote[];
  instruction: string;
  maxChars: number;
  vaultRoot: string;
  /** Inline images the agent accepted through ACP `promptCapabilities.image`. */
  images?: PromptImage[];
  /** Local absolute paths for the same images when the model cannot take images inline. */
  imagePaths?: string[];
}

export interface PromptImage {
  data: string;
  mimeType: string;
  uri?: string;
}

export type PromptBlock =
  | { type: 'text'; text: string }
  | ({ type: 'image' } & PromptImage);

const HEAD_CHARS = 1600;
const TAIL_CHARS = 1200;
const MAX_OUTLINE_ENTRIES = 60;

export function absolutePath(vaultRoot: string, notePath: string): string {
  const root = vaultRoot.replace(/[\\/]+$/, '');
  const relative = notePath.replace(/^[\\/]+/, '').replace(/\\/g, '/');
  return `${root}/${relative}`;
}

/** Extracts ATX headings plus leading bullet list lines as a cheap outline. */
export function extractOutline(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const outline: string[] = [];
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      outline.push(`${'  '.repeat(heading[1].length - 1)}- ${heading[2].trim()}`);
      if (outline.length >= MAX_OUTLINE_ENTRIES) break;
    }
  }
  if (outline.length > 0) return outline;
  return lines
    .filter((line) => /^[-*+]\s+/.test(line))
    .slice(0, MAX_OUTLINE_ENTRIES)
    .map((line) => `- ${line.replace(/^[-*+]\s+/, '').trim()}`);
}

export function truncateNote(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;

  const outline = extractOutline(content);
  const head = content.slice(0, HEAD_CHARS);
  const tail = content.slice(Math.max(HEAD_CHARS, content.length - TAIL_CHARS));

  return [
    `[笔记过长，共 ${content.length} 字符，以下为大纲与首尾片段，完整内容请用 read 工具读取]`,
    outline.length > 0 ? `\n大纲：\n${outline.join('\n')}` : '',
    `\n开头片段：\n${head}`,
    `\n结尾片段：\n${tail}`,
  ].join('');
}

/**
 * Builds the `ContentBlock[]` sent as one prompt turn.
 *
 * Order matters: reference material first, the concrete instruction last, so
 * the model treats the user request as the task rather than part of the dump.
 */
export function buildPromptBlocks(input: ContextInput): PromptBlock[] {
  const notes = [...(input.activeNote ? [input.activeNote] : []), ...input.references];
  const files = [...new Map(notes.map(note => [note.path, {
    title: note.title, uri: pathToFileURL(absolutePath(input.vaultRoot, note.path)).href,
  }])).values()];
  const selection = input.selection ?? (input.activeNote?.selection
    ? { ...input.activeNote.selection, path: input.activeNote.path } : undefined);
  const context: MessageContext = {
    files,
    selection: selection?.text.trim() ? {
      text: selection.text, uri: pathToFileURL(absolutePath(input.vaultRoot, selection.path)).href,
      fromLine: selection.fromLine, toLine: selection.toLine,
    } : undefined,
  };
  const images = input.images ?? [];
  const imagePaths = input.imagePaths ?? [];
  const imageHint: PromptBlock[] = images.length > 0
    ? [{ type: 'text', text: `本轮附带 ${images.length} 张图片，顺序与上面的图片引用一致。` }]
    : imagePaths.length > 0
      ? [{ type: 'text', text: [
        '本轮引用了图片，但当前模型未声明内联图片支持，请按需读取：',
        ...imagePaths.map(path => `- ${path}`),
      ].join('\n') }]
      : [];

  return [
    ...(files.length || context.selection ? [{ type: 'text' as const, text: encodeContext(context) }] : []),
    { type: 'text', text: input.instruction },
    ...imageHint,
    ...images.map(image => ({ type: 'image' as const, ...image })),
  ];
}

/** Prompt used by the `/search` quick action; dsh greps the vault with its own tools. */
export function buildSearchInstruction(keyword: string): string {
  return [
    `请在当前 vault 中检索关键词「${keyword}」。`,
    '使用 grep 工具搜索笔记内容，必要时用 glob 定位文件。',
    '然后汇总：命中的笔记路径、相关上下文，以及一句话结论。不要修改任何文件。',
  ].join('\n');
}
