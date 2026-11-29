import type { ToolCallContent, ToolCall, ToolCallUpdate } from '@agentclientprotocol/sdk';
import type { ToolView } from './types';

export function formatValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

export function toolContentText(items: ToolCallContent[]): string {
  return items.map(item => {
    if (item.type === 'diff') return `${item.path}\n--- 原文\n${item.oldText ?? ''}\n+++ 修改后\n${item.newText}`;
    if (item.type === 'terminal') return `终端：${item.terminalId}`;
    const block = item.content;
    switch (block.type) {
      case 'text': return block.text;
      case 'resource': return 'text' in block.resource
        ? `${block.resource.uri}\n${block.resource.text}` : `资源：${block.resource.uri}`;
      case 'resource_link': return `${block.name}：${block.uri}`;
      case 'image': return `[图片 ${block.mimeType}]`;
      case 'audio': return `[音频 ${block.mimeType}]`;
      default: return '';
    }
  }).filter(Boolean).join('\n\n');
}

export function projectTool(update: ToolCall | ToolCallUpdate, previous?: ToolView): ToolView {
  const output = update.content != null ? toolContentText(update.content) : formatValue(update.rawOutput);
  const diffs = update.content
    ?.filter((item): item is Extract<ToolCallContent, { type: 'diff' }> => item.type === 'diff')
    .map(item => ({ path: item.path, oldText: item.oldText ?? undefined, newText: item.newText }));
  return {
    preparing: false,
    id: update.toolCallId,
    title: update.title ?? previous?.title ?? 'tool',
    kind: update.kind ?? previous?.kind,
    status: update.status == null ? (previous?.status ?? 'pending')
      : update.status === 'completed' ? 'done' : update.status === 'failed' ? 'error'
        : update.status === 'in_progress' ? 'running' : 'pending',
    detail: formatValue(update.rawInput) ?? previous?.detail,
    output: output ?? previous?.output,
    locations: update.locations?.map(location => location.path) ?? previous?.locations,
    diffs: diffs && diffs.length > 0 ? diffs : previous?.diffs,
  };
}
