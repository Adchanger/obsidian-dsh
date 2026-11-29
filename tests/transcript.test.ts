import { describe, expect, it } from 'vitest';
import { appendPart, upsertTranscriptTool } from '../src/dsh/transcript';
import { projectTool } from '../src/dsh/tool-content';
import { historyTranscript, historyTitle } from '../src/dsh/history-transcript';
import type { ChatMessage } from '../src/dsh/types';
import type { HistorySnapshot } from '../src/dsh/history-client';

const assistant = (): ChatMessage => ({ id: 'a', role: 'assistant', text: '', tools: [], parts: [], streaming: true, createdAt: 0 });
export const snapshot: HistorySnapshot = {
  session: { id: 'session', cwd: '/vault', createdAt: 0 },
  events: [
    { type: 'turn/start', time: 1, data: { turn: 0 } },
    { type: 'user/message', time: 2, data: { id: 'u', source: { kind: 'user' }, content: [
      { type: 'text', text: '<context>\n以下是与本轮对话相关的 vault 内容，仅作为参考资料。\nhidden context\n</context>' }, { type: 'text', text: '请检查文件' }] } },
    { type: 'assistant/message', time: 3, data: { message: { id: 'm1', content: [
      { type: 'reasoning', text: '先读文件' }, { type: 'text', text: '我来检查。' }] } } },
    { type: 'tool/call', time: 4, data: { callId: 't', name: 'read', arguments: '{"path":"a.md"}' } },
    { type: 'tool/result', time: 5, data: { message: { toolCallId: 't', content: [{ type: 'text', text: '完整正文' }] } } },
    { type: 'assistant/message', time: 6, data: { message: { id: 'm2', content: [{ type: 'text', text: '检查完成。' }] } } },
    { type: 'turn/end', time: 7, data: { turn: 0, reason: 'end_turn' } },
  ],
};

describe('ordered transcript', () => {
  it('keeps text before tools and places later replies after tools', () => {
    const message = assistant();
    appendPart(message, 'text', 'before', 'm1');
    upsertTranscriptTool(message, { id: 't', title: 'read', status: 'running' });
    appendPart(message, 'text', 'after', 'm2');
    upsertTranscriptTool(message, { id: 't', title: 'read', status: 'done', output: 'result' });
    expect(message.parts).toEqual([{ type: 'text', text: 'before', messageId: 'm1' },
      { type: 'tool', toolId: 't' }, { type: 'text', text: 'after', messageId: 'm2' }]);
    expect(message.tools).toHaveLength(1);
    expect(message.tools[0].output).toBe('result');
  });
  it('only merges adjacent deltas belonging to the same message', () => {
    const message = assistant();
    appendPart(message, 'text', 'a', 'm1'); appendPart(message, 'text', 'b', 'm1');
    appendPart(message, 'thought', 'thinking', 'm1'); appendPart(message, 'text', 'c', 'm2');
    expect(message.parts?.map(part => part.type)).toEqual(['text', 'thought', 'text']);
    expect(message.text).toBe('abc');
  });
});

describe('ACP tool result projection', () => {
  it('reads the content returned by harness without truncating it to 400 characters', () => {
    const start = projectTool({ toolCallId: 't', title: 'read', status: 'in_progress', rawInput: { path: 'a.md' } });
    const output = `${'正文'.repeat(500)}\n最后一行`;
    const done = projectTool({ toolCallId: 't', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: output } }] }, start);
    expect(done.title).toBe('read'); expect(done.detail).toContain('a.md');
    expect(done.output).toBe(output); expect(done.status).toBe('done');
    expect(projectTool({ toolCallId: 't', title: 'Read file' }, done).output).toBe(output);
  });
  it('retains raw output, errors, diffs and resources in the same tool', () => {
    expect(projectTool({ toolCallId: 't', status: 'failed', rawOutput: { error: 'permission denied' } }).output).toContain('permission denied');
    const diff = projectTool({ toolCallId: 't', content: [
      { type: 'diff', path: 'a.md', oldText: 'before', newText: 'after' },
      { type: 'content', content: { type: 'resource', resource: { uri: 'file:///a.md', text: 'resource body' } } },
    ] });
    expect(diff.output).toContain('before'); expect(diff.output).toContain('after'); expect(diff.output).toContain('resource body');
  });
});

describe('restored harness history', () => {
  it('restores user, reasoning, text and tool results in their original order', () => {
    const messages = historyTranscript(snapshot);
    expect(messages).toHaveLength(2);
    expect(messages[0].text).toBe('请检查文件');
    expect(messages[1].parts?.map(part => part.type)).toEqual(['thought', 'text', 'tool', 'text']);
    expect(messages[1].tools[0]).toMatchObject({ title: 'read', output: '完整正文', status: 'done' });
    expect(historyTitle(snapshot)).toBe('请检查文件');
  });
  it('keeps multiple turns separate and uses a saved title', () => {
    const another = structuredClone(snapshot);
    another.events.push(...snapshot.events, { type: 'session/title', time: 10, data: { title: '文件检查' } });
    expect(historyTranscript(another)).toHaveLength(4);
    expect(historyTitle(another)).toBe('文件检查');
  });
  it('preserves a tool result arriving after later assistant text in its original card', () => {
    const delayed = structuredClone(snapshot);
    const result = delayed.events.splice(4, 1)[0];
    delayed.events.splice(5, 0, result);
    const messages = historyTranscript(delayed);
    expect(messages[1].parts?.map(part => part.type)).toEqual(['thought', 'text', 'tool', 'text']);
    expect(messages[1].tools[0].output).toBe('完整正文');
  });
});

describe('complex history regressions', () => {
  it('restores merged context + user input and all 27 tool results from a sanitized real 170-event session', async () => {
    const real = (await import('./fixtures/complex-history.json')).default;
    const messages = historyTranscript(real);
    expect(messages).toHaveLength(2);
    expect(messages[0].text).toBe('在这里加一部分 SFT的方案包含哪些，就比如 p tuning 什么的');
    expect(messages[0].context?.legacyText).toContain('# 二、SFT（指令微调）');
    expect(messages[1].tools).toHaveLength(27);
    expect(messages[1].tools.every(tool => tool.status === 'done' && tool.output!.endsWith('完整结果。'))).toBe(true);
    expect(messages[1].parts?.filter(part => part.type === 'tool')).toHaveLength(27);
    for (const event of real.events.filter(event => event.type === 'assistant/message')) {
      const msg = event.data as { message: { content: Array<{ type: string; text?: string }> } };
      for (const block of msg.message.content) {
        if (block.type === 'text') expect(messages[1].text).toContain(block.text);
        if (block.type === 'reasoning') expect(messages[1].thought).toContain(block.text);
      }
    }
  });
  it('preserves tool positions within an assistant message, steering inputs, and late results', () => {
    const s: HistorySnapshot = { ...snapshot, events: [
      { type: 'turn/start', time: 0, data: { turn: 1 } },
      { type: 'user/message', time: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
      { type: 'assistant/message', time: 2, data: { turn: 1, message: { id: 'a1', content: [
        { type: 'text', text: 'before' }, { type: 'tool-call', id: 't1', name: 'read', arguments: '{}' }, { type: 'text', text: 'after' },
      ] } } },
      { type: 'user/message', time: 3, data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer' }] } },
      { type: 'tool/call', time: 4, data: { turn: 1, callId: 't1', name: 'read', arguments: '{}' } },
      { type: 'tool/result', time: 5, data: { turn: 1, message: { source: { callId: 't1' }, content: [{ type: 'text', text: 'late result' }] } } },
      { type: 'turn/end', time: 6, data: { reason: { kind: 'error', error: { message: 'connection lost' } } } },
    ] };
    const messages = historyTranscript(s);
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[1].parts?.map(part => part.type)).toEqual(['text', 'tool', 'text']);
    expect(messages[1].tools).toHaveLength(1);
    expect(messages[1].tools[0].output).toBe('late result');
    expect(messages[2].text).toBe('steer');
    expect(messages[3].error).toBe('connection lost');
  });
});
