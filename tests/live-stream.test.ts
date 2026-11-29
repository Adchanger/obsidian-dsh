import { describe, expect, it } from 'vitest';
import { attachLiveBridge, type LiveNotification, type RuntimeSession } from '../src/dsh/live-protocol';
import { partialStringArgument } from '../src/dsh/partial-arguments';
import { mergeUsage, historyUsage } from '../src/dsh/usage';

function fixture() {
  const listeners = new Map<string, (...args: any[]) => void>();
  const notifications: LiveNotification[] = [];
  const session: RuntimeSession = { id: 's', header: { id: 's', cwd: '/vault' },
    requestContext: () => ({ provider: 'fixture', model: 'demo', contextWindow: 2048 }) };
  attachLiveBridge({ on: (name, callback) => listeners.set(name, callback),
    get: () => ({ measure: () => ({ totalTokens: 23, baseline: { kind: 'usage', tokens: 20 }, surfaceTokens: 18, surfaceDeltaTokens: 3 }) }) },
  '/vault', value => notifications.push(value));
  const frame = (data: object) => listeners.get('agent/assistant-stream')!({ agent: { session }, frame: { attemptId: 'a1', ...data } });
  const chunk = (data: object) => frame({ type: 'chunk', chunk: data });
  const commit = (data: any) => listeners.get('session/event')!(session, { type: 'assistant/message', data: { message: { id: 'm1', content: [] }, ...data } });
  const events = () => notifications.flatMap(n => n.kind === 'event' ? [n.event] : []);
  return { frame, chunk, commit, events, session, notifications };
}

describe('native dsh stream bridge', () => {
  it('publishes text, thoughts and document arguments before a committed message exists', () => {
    const f = fixture();
    f.frame({ type: 'start' });
    f.chunk({ type: 'reasoning-delta', index: 0, text: 'thinking' });
    f.chunk({ type: 'text-delta', index: 1, text: 'first ' });
    f.chunk({ type: 'text-delta', index: 1, text: 'second' });
    f.chunk({ type: 'tool-call-delta', index: 2, id: 'write', name: 'write', argumentsDelta: '{"content":"# Title' });
    f.chunk({ type: 'tool-call-delta', index: 2, id: 'write', argumentsDelta: '\\nBody"}' });
    expect(f.events().filter(e => e.type === 'message-delta').map(e => e.text)).toEqual(['first ', 'second']);
    expect(f.notifications.filter(n => n.kind === 'tool-argument').map(n => n.text).join('')).toBe('{"content":"# Title\\nBody"}');
    expect(f.notifications.some(e => e.kind === 'committed')).toBe(false);
    f.commit({ message: { id: 'm1', content: [{ type: 'tool-call', id: 'write' }] } });
    expect(f.notifications.some(e => e.kind === 'committed' && e.messageId === 'm1')).toBe(true);
  });
  it('does not replay deltas at block end, and supports providers that only return complete blocks', () => {
    const f = fixture(); f.frame({ type: 'start' });
    f.chunk({ type: 'text-delta', index: 0, text: 'hello' });
    f.chunk({ type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } });
    f.chunk({ type: 'block-end', index: 1, block: { type: 'text', text: 'complete' } });
    expect(f.events().filter(e => e.type === 'message-delta').map(e => e.text)).toEqual(['hello', 'complete']);
  });
  it('marks an interrupted document preview as not executed', () => {
    const f = fixture(); f.frame({ type: 'start' });
    f.chunk({ type: 'tool-call-delta', index: 0, id: 'w', name: 'write', argumentsDelta: '{"content":"partial' });
    f.commit({ interrupted: true });
    f.frame({ type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message' } });
    expect(f.events().filter(e => e.type === 'tool-update').at(-1)).toMatchObject({ status: 'error', output: '生成已中断，工具未执行' });
  });
  it('reports model, capacity, measured occupancy and every provider token counter', () => {
    const f = fixture(); f.frame({ type: 'start' });
    const tokens = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 1, totalTokens: 10 };
    f.chunk({ type: 'usage', usage: tokens });
    expect(f.events().at(-1)).toMatchObject({ type: 'usage', used: 23, size: 2048, provider: 'fixture', model: 'demo', tokens });
  });
  it('ignores other vaults and subagent streams', () => {
    const f = fixture(); f.session.header.origin = 'subagent'; f.frame({ type: 'start' });
    f.session.header.origin = undefined; f.session.header.cwd = '/other'; f.frame({ type: 'start' });
    expect(f.notifications).toEqual([]);
  });
});

describe('document argument previews', () => {
  it('decodes incomplete strings, unicode and escaped quotes without inventing missing text', () => {
    expect(partialStringArgument('{"path":"a.md","content":"# Title\\nHello \\"world\\"\\u4f60\\u59', ['content']))
      .toBe('# Title\nHello "world"你');
    expect(partialStringArgument('{"content":"a\\', ['content'])).toBe('a');
  });
  it('does not mistake quoted document contents for a property name', () => {
    expect(partialStringArgument('{"other":"\\"content\\":\\"wrong\\"","new_str":"right', ['content', 'new_str'])).toBe('right');
  });
});

describe('usage merging and restoration', () => {
  it('preserves optional facts when ACP sends only occupancy and keeps real zeros', () => {
    expect(mergeUsage({ used: 20, model: 'm', tokens: { inputTokens: 1, outputTokens: 2 } }, { used: 0, size: 1024, tokens: undefined }))
      .toEqual({ used: 0, size: 1024, model: 'm', tokens: { inputTokens: 1, outputTokens: 2 } });
  });
  it('restores route and last call counters without fabricating current context occupancy', () => {
    expect(historyUsage({ session: { id: 's', cwd: '/v', createdAt: 0 }, events: [
      { type: 'request/context', time: 1, data: { model: 'm', provider: 'p', contextWindow: 128000 } },
      { type: 'assistant/message', time: 2, data: { usage: { inputTokens: 20, outputTokens: 5 } } },
    ] })).toEqual({ model: 'm', provider: 'p', size: 128000, tokens: { inputTokens: 20, outputTokens: 5 } });
  });
});
