import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AcpClient } from '../src/dsh/acp-client';

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers(); });
function fixture() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const requests: any[] = [];
  let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk.toString();
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      requests.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1);
    }
  });
  const client = AcpClient.create({ child: child as never, approvalHandler: async () => null, promptTimeoutMs: 1000 });
  cleanup.push(() => { client.close(); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); });
  const receive = (message: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return { client, child, requests, receive };
}
describe('ACP turn lifecycle with real SDK transport', () => {
  it('does not cancel a long turn while model output continues', async () => {
    vi.useFakeTimers();
    const { client, requests, receive } = fixture();
    const events: string[] = []; client.onEvent(event => events.push(event.type));
    const result = client.prompt('s', [{ type: 'text', text: 'question' }]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(700);
      receive({ method: 'session/update', params: { sessionId: 's', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still working' },
      } } });
      await vi.waitFor(() => expect(events.filter(type => type === 'message-delta')).toHaveLength(i + 1));
    }
    expect(requests.some(r => r.method === 'session/cancel')).toBe(false);
    receive({ id: requests[0].id, result: { stopReason: 'end_turn' } });
    await expect(result).resolves.toBe('end_turn');
  });
  it('immediately rejects an outstanding turn when the child process exits', async () => {
    const { client, child, requests } = fixture();
    const result = client.prompt('s', []);
    const checked = expect(result).rejects.toThrow('内核连接已断开');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    child.emit('exit', 1, null);
    await checked;
  });
  it('settles a silent turn even if the backend never acknowledges cancellation', async () => {
    vi.useFakeTimers();
    const { client, requests } = fixture();
    const result = client.prompt('s', []);
    const checked = expect(result).resolves.toBe('timeout');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(13000);
    await checked;
    expect(requests.some(r => r.method === 'session/cancel')).toBe(true);
  });
  it('bounds session-close waiting instead of leaving the UI stuck saving forever', async () => {
    vi.useFakeTimers();
    const { client } = fixture();
    const checked = expect(client.closeSession('s')).rejects.toThrow('保存并关闭会话超时');
    await vi.advanceTimersByTimeAsync(15001);
    await checked;
  });
  it('bounds an explicit stop when the backend ignores cancellation', async () => {
    vi.useFakeTimers();
    const { client, requests } = fixture();
    (client as any).options.promptTimeoutMs = 180000;
    const checked = expect(client.prompt('s', [])).rejects.toThrow('内核超过 10 秒未结束');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await client.cancel('s');
    await vi.advanceTimersByTimeAsync(10001);
    await checked;
  });
});

describe('native stream over ACP transport', () => {
  it('delivers native chunks before prompt completion and suppresses the later ACP full-text duplicate', async () => {
    const { client, requests, receive } = fixture();
    const events: any[] = []; client.onEvent(event => events.push(event));
    const result = client.prompt('s', []);
    let completed = false; void result.then(() => { completed = true; });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const live = (params: object) => receive({ method: '_obsidian/live', params: { sessionId: 's', ...params } });
    live({ kind: 'event', event: { type: 'message-delta', text: 'first ', messageId: 'attempt:0' } });
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'message-delta', text: 'first ', messageId: 'attempt:0' }));
    expect(completed).toBe(false);
    live({ kind: 'event', event: { type: 'message-delta', text: 'second', messageId: 'attempt:0' } });
    live({ kind: 'committed', messageId: 'message' });
    receive({ method: 'session/update', params: { sessionId: 's', update: {
      sessionUpdate: 'agent_message_chunk', messageId: 'message', content: { type: 'text', text: 'first second' },
    } } });
    // A message from a provider without native frames must still be displayed.
    receive({ method: 'session/update', params: { sessionId: 's', update: {
      sessionUpdate: 'agent_message_chunk', messageId: 'fallback', content: { type: 'text', text: 'fallback' },
    } } });
    receive({ id: requests[0].id, result: { stopReason: 'end_turn' } });
    await result;
    expect(events.filter(e => e.type === 'message-delta').map(e => e.text)).toEqual(['first ', 'second', 'fallback']);
  });
  it('merges streamed tool arguments with the committed tool result', async () => {
    const { client, requests, receive } = fixture();
    const events: any[] = []; client.onEvent(event => events.push(event));
    const result = client.prompt('s', []);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    receive({ method: '_obsidian/live', params: { sessionId: 's', kind: 'tool-argument', id: 'w', name: 'write', text: '{"content":"' } });
    receive({ method: '_obsidian/live', params: { sessionId: 's', kind: 'tool-argument', id: 'w', text: 'draft"}' } });
    receive({ method: 'session/update', params: { sessionId: 's', update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'written' } }],
    } } });
    receive({ id: requests[0].id, result: { stopReason: 'end_turn' } });
    await result;
    expect(events.filter(e => e.type === 'tool-update').at(-1)).toMatchObject({ title: 'write', detail: '{"content":"draft"}', preparing: false, status: 'done', output: 'written' });
  });
});
