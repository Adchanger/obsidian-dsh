import type { ChatMessage } from './types';
import type { HistorySnapshot } from './history-client';
import { appendPart, upsertTranscriptTool } from './transcript';
import { formatValue } from './tool-content';
import { decodePrompt } from '../context/prompt-format';

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}
function blocks(value: unknown): RecordValue[] { return Array.isArray(value) ? value.map(record) : []; }
function blockText(block: RecordValue): string {
  if (typeof block.text === 'string') return block.text;
  if (block.type === 'tool-call') return '';
  // Preserve attachment references and unfamiliar blocks instead of silently dropping them.
  return formatValue(block) ?? '';
}

/** Project the official, replay-validated harness event log in its recorded order. */
export function historyTranscript(snapshot: HistorySnapshot): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let assistant: ChatMessage | undefined;
  let turn = 0;
  const tools = new Map<string, ChatMessage>();
  const ensureAssistant = (time: number) => {
    if (!assistant) {
      assistant = { id: `${snapshot.session.id}:assistant:${messages.length}`, role: 'assistant', text: '',
        thought: '', tools: [], parts: [], streaming: false, createdAt: time };
      messages.push(assistant);
    }
    return assistant;
  };
  for (const event of snapshot.events) {
    const data = record(event.data);
    if (event.type === 'turn/start') { turn = Number(data.turn ?? turn + 1); assistant = undefined; continue; }
    if (event.type === 'turn/end') {
      const reason = record(data.reason);
      const error = reason.kind === 'error' ? String(record(reason.error).message ?? '本轮执行失败')
        : reason.kind === 'interrupted' ? '本轮在完成前中断'
          : reason.kind === 'aborted' ? '本轮已停止' : undefined;
      if (error) ensureAssistant(event.time).error = error;
      assistant = undefined; continue;
    }
    if (['user/message', 'assistant/message', 'tool/result'].includes(event.type)
      && event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue;
    if (event.type === 'user/message') {
      if (record(data.source).kind !== 'user') continue;
      // ACP joins adjacent text blocks without a separator before storing them.
      const { text, context } = decodePrompt(blocks(data.content).map(blockText).join(''));
      messages.push({ id: String(data.id ?? `${snapshot.session.id}:user:${messages.length}`), role: 'user',
        text, context, tools: [], parts: [], streaming: false, createdAt: event.time });
      assistant = undefined;
    } else if (event.type === 'assistant/message') {
      const message = record(data.message);
      for (const block of blocks(message.content)) {
        if (block.type === 'tool-call') {
          const target = ensureAssistant(event.time);
          const id = String(block.id);
          upsertTranscriptTool(target, { id, title: String(block.name ?? 'tool'), status: 'pending', detail: formatArguments(block.arguments) });
          tools.set(`${data.turn ?? turn}:${id}`, target);
          continue;
        }
        const text = blockText(block);
        if (text) appendPart(ensureAssistant(event.time), block.type === 'reasoning' ? 'thought' : 'text', text, String(message.id ?? ''));
      }
    } else if (event.type === 'tool/call') {
      const id = String(data.callId);
      const key = `${data.turn ?? turn}:${id}`;
      const target = tools.get(key) ?? ensureAssistant(event.time);
      const previous = target.tools.find(tool => tool.id === id);
      upsertTranscriptTool(target, { ...previous, id, title: String(data.name ?? previous?.title ?? 'tool'),
        status: previous?.status ?? 'pending', detail: formatArguments(data.arguments) ?? previous?.detail });
      tools.set(key, target);
    } else if (event.type === 'tool/result') {
      const message = record(data.message);
      const id = String(message.toolCallId ?? record(message.source).callId);
      const target = tools.get(`${data.turn ?? turn}:${id}`) ?? ensureAssistant(event.time);
      const previous = target.tools.find(tool => tool.id === id);
      upsertTranscriptTool(target, { id, title: previous?.title ?? 'tool', detail: previous?.detail,
        status: message.isError === true ? 'error' : 'done',
        output: blocks(message.content).map(blockText).filter(Boolean).join('\n\n') });
    }
  }
  return messages;
}

function formatArguments(input: unknown): string | undefined {
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* Preserve malformed arguments. */ } }
  return formatValue(input);
}

export function historyTitle(snapshot: HistorySnapshot): string {
  for (const event of [...snapshot.events].reverse()) {
    if (event.type === 'session/title') {
      const title = record(event.data).title;
      if (typeof title === 'string' && title.trim()) return title;
    }
  }
  return historyTranscript(snapshot).find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 80)
    || '空会话';
}
