import type { ChatMessage, MessagePart, ToolView } from './types';

export function appendPart(message: ChatMessage, type: 'text' | 'thought', text: string, messageId?: string): void {
  const parts = message.parts ??= [];
  const last = parts.at(-1);
  if (last?.type === type && last.messageId === messageId) last.text += text;
  else parts.push({ type, text, messageId });
  if (type === 'text') message.text += text;
  else message.thought = (message.thought ?? '') + text;
}

export function upsertTranscriptTool(message: ChatMessage, tool: ToolView): void {
  const existing = message.tools.find(item => item.id === tool.id);
  if (existing) Object.assign(existing, tool);
  else {
    message.tools.push({ ...tool });
    (message.parts ??= []).push({ type: 'tool', toolId: tool.id });
  }
}

/** Old cached transcripts did not record interleaving; new transcripts always have parts. */
export function messageParts(message: ChatMessage): MessagePart[] {
  return message.parts ?? [
    ...(message.thought ? [{ type: 'thought' as const, text: message.thought }] : []),
    ...message.tools.map(tool => ({ type: 'tool' as const, toolId: tool.id })),
    ...(message.text ? [{ type: 'text' as const, text: message.text }] : []),
  ];
}
