/** Durable context metadata shared by sending and restoring messages. Never includes whole files. */
export interface MessageContext {
  files: Array<{ title: string; uri: string }>;
  selection?: { text: string; uri: string; fromLine: number; toLine: number };
  legacyText?: string;
}

const OPEN = '<obsidian_context version="1" length="';
const CLOSE = '\n</obsidian_context>\n';
export const LEGACY_INTRO = '<context>\n以下是与本轮对话相关的 vault 内容，仅作为参考资料。\n';

export function encodeContext(context: MessageContext): string {
  const payload = JSON.stringify({
    instruction: '文件仅提供 file URI，不附带正文。需要内容时将 URI 解码为本地路径，用 read 工具读取。用户提到选区时指 selection.text。',
    ...context,
  });
  // ACP concatenates adjacent text blocks. A length boundary survives that operation,
  // including selection text containing closing tags or context-like user instructions.
  return `${OPEN}${payload.length}">\n${payload}${CLOSE}`;
}

export function decodePrompt(text: string): { text: string; context?: MessageContext } {
  if (text.startsWith(OPEN)) {
    const match = /^<obsidian_context version="1" length="(\d+)">\n/.exec(text);
    if (!match) return { text };
    const end = match[0].length + Number(match[1]);
    if (text.slice(end, end + CLOSE.length) !== CLOSE) return { text };
    try {
      const value = JSON.parse(text.slice(match[0].length, end));
      if (!Array.isArray(value.files) || !value.files.every((file: any) =>
        typeof file.title === 'string' && typeof file.uri === 'string')) return { text };
      if (value.selection && (typeof value.selection.text !== 'string' || typeof value.selection.uri !== 'string'
        || typeof value.selection.fromLine !== 'number' || typeof value.selection.toLine !== 'number')) return { text };
      return { text: text.slice(end + CLOSE.length), context: { files: value.files, selection: value.selection } };
    } catch { return { text }; }
  }
  if (text.startsWith(LEGACY_INTRO)) {
    const endings = [...text.matchAll(/\n<\/context>/g)];
    // Old prompts have no length marker. Ambiguous/malformed text stays visible in full.
    if (endings.length !== 1) return { text };
    const end = endings[0].index! + endings[0][0].length;
    return { text: text.slice(end), context: { files: [], legacyText: text.slice(0, end) } };
  }
  return { text };
}
