// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('obsidian', () => ({
  setIcon: vi.fn(), Notice: class {},
  MarkdownRenderer: { render: vi.fn(async (_app, text, target) => { target.textContent = text; }) },
}));
import { MessageList } from '../src/ui/message-list';

// Only the Obsidian DOM convenience methods are mocked; nodes and selection are real DOM.
function create(parent: HTMLElement, tag: string, opts: any = {}) {
  const node = document.createElement(tag);
  if (opts.cls) node.className = opts.cls;
  if (opts.text) node.textContent = opts.text;
  for (const [key, value] of Object.entries(opts.attr ?? {})) node.setAttribute(key, String(value));
  parent.append(node);
  return node;
}
beforeEach(() => {
  Object.assign(HTMLElement.prototype, {
    createEl(this: HTMLElement, tag: string, opts: any) { return create(this, tag, opts); },
    createDiv(this: HTMLElement, opts: any) { return create(this, 'div', opts); },
    createSpan(this: HTMLElement, opts: any) { return create(this, 'span', opts); },
    empty(this: HTMLElement) { this.replaceChildren(); },
    setText(this: HTMLElement, text: string) { this.textContent = text; },
    appendText(this: HTMLElement, text: string) { this.append(document.createTextNode(text)); },
    addClass(this: HTMLElement, cls: string) { this.classList.add(cls); },
    hasClass(this: HTMLElement, cls: string) { return this.classList.contains(cls); },
    toggleClass(this: HTMLElement, cls: string, value: boolean) { this.classList.toggle(cls, value); },
  });
  vi.stubGlobal('createDiv', (opts: any) => create(document.createElement('div'), 'div', opts));
  document.body.replaceChildren();
});
function fixture() {
  const host = document.createElement('div'); document.body.append(host);
  return { host, list: new MessageList({} as never, host, {} as never) };
}
describe('transcript DOM', () => {
  it('keeps replies and tool cards in arrival order and updates results in their original card', async () => {
    const { host, list } = fixture();
    const m = list.beginAssistant();
    list.appendText(m.id, 'first answer');
    list.upsertTool(m.id, { id: 'tool1', title: 'read', status: 'running', detail: '/note.md' });
    (list as any).flush();
    const card = host.querySelector<HTMLElement>('.dsh-tool')!;
    card.querySelector<HTMLElement>('.dsh-tool-head')!.click();
    list.appendText(m.id, 'second answer');
    list.upsertTool(m.id, { id: 'tool1', title: 'read', status: 'done', detail: '/note.md', output: 'long result '.repeat(200) });
    await list.finish(m.id);
    const children = Array.from(host.querySelector('.dsh-msg-content')!.children);
    expect(children.map(node => node.className)).toEqual(['dsh-msg-body', 'dsh-tool is-open', 'dsh-msg-body']);
    expect(children[0].textContent).toBe('first answer');
    expect(children[2].textContent).toBe('second answer');
    expect(children[1]).toBe(card);
    expect(card.querySelector('.dsh-tool-output')!.textContent).toBe('long result '.repeat(200));
    expect(card.querySelector('.dsh-tool-detail')!.textContent).toBe('/note.md');
  });
  it('preserves an existing text selection when another stream delta arrives', () => {
    const { host, list } = fixture();
    const m = list.beginAssistant();
    list.appendText(m.id, 'select this');
    (list as any).flush();
    const body = host.querySelector('.dsh-msg-body')!;
    const original = body.firstChild!;
    const range = document.createRange(); range.selectNodeContents(original);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    list.appendText(m.id, ' and more'); (list as any).flush();
    expect(body.firstChild).toBe(original);
    expect(selection.toString()).toBe('select this');
  });
  it('restores the same ordered content and copies full parameters and results', async () => {
    const { host, list } = fixture();
    const m = list.beginAssistant(); list.appendText(m.id, 'before');
    list.upsertTool(m.id, { id: 't', title: 'read', status: 'done', detail: 'parameters', output: 'result' });
    list.appendText(m.id, 'after');
    const saved = structuredClone([...list.items]);
    await list.restore(saved);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    host.querySelector<HTMLButtonElement>('[aria-label="复制消息"]')!.click();
    expect(writeText).toHaveBeenCalledWith('before\n\nread\nparameters\nresult\n\nafter');
    expect(host.querySelectorAll('.dsh-tool')).toHaveLength(1);
  });
});

describe('history restoration in the actual message renderer', () => {
  it('renders the missing user input, its reference context, and all tool results', async () => {
    const { historyTranscript } = await import('../src/dsh/history-transcript');
    const snapshot = (await import('./fixtures/complex-history.json')).default;
    const { host, list } = fixture();
    await list.restore(historyTranscript(snapshot));
    expect(host.querySelector('.is-user .dsh-msg-body')?.textContent)
      .toBe('在这里加一部分 SFT的方案包含哪些，就比如 p tuning 什么的');
    expect(host.querySelector('.is-user .dsh-restored-context')?.textContent).toContain('# 二、SFT（指令微调）');
    expect(host.querySelectorAll('.dsh-tool-output')).toHaveLength(27);
    expect(Array.from(host.querySelectorAll('.dsh-tool-output')).every(node => node.textContent!.includes('完整结果。'))).toBe(true);
  });
  it('renders identical file links and selections before and after ACP history restoration', async () => {
    const { buildPromptBlocks } = await import('../src/context/context-builder');
    const { historyTranscript } = await import('../src/dsh/history-transcript');
    const blocks = buildPromptBlocks({ vaultRoot: '/vault', maxChars: 100, instruction: 'question',
      references: [{ path: 'file.md', title: 'File', content: 'do not send this' }],
      selection: { path: 'file.md', title: 'File', text: 'selected text', fromLine: 1, toLine: 2 } });
    const { host, list } = fixture();
    list.addUser('question', blocks);
    const before = host.querySelector('.dsh-sent-context')!.innerHTML;
    await list.restore(historyTranscript({ session: { id: 's', cwd: '/vault', createdAt: 0 }, events: [
      { type: 'user/message', time: 1, data: { id: 'u', source: { kind: 'user' },
        content: [{ type: 'text', text: blocks.map(b => (b.type === 'text' ? b.text : '')).join('') }] } },
    ] }));
    expect(host.querySelector('.dsh-sent-context')!.innerHTML).toBe(before);
    expect(host.querySelector('a')!.getAttribute('href')).toBe('file:///vault/file.md');
    expect(host.textContent).not.toContain('do not send this');
  });
  it('keeps older turns available instead of silently losing messages beyond 200', async () => {
    const { host, list } = fixture();
    const messages = Array.from({ length: 202 }, (_, i) => ({ id: `u${i}`, role: 'user' as const,
      text: `message ${i}`, tools: [], streaming: false, createdAt: i }));
    await list.restore(messages);
    expect(list.items).toHaveLength(202);
    expect(host.querySelectorAll('.dsh-msg')).toHaveLength(200);
    host.querySelector<HTMLButtonElement>('.dsh-load-earlier')!.click();
    await vi.waitFor(() => expect(host.querySelectorAll('.dsh-msg')).toHaveLength(202));
    expect(host.querySelector('.dsh-msg-body')!.textContent).toBe('message 0');
  });
});

describe('visible run status', () => {
  it('shows waiting, elapsed silence, activity and completion distinctly', async () => {
    const { RunStatus } = await import('../src/ui/run-status');
    vi.useFakeTimers();
    const host = document.createElement('div');
    const status = new RunStatus(host);
    try {
      status.start(); status.set('waiting');
      await vi.advanceTimersByTimeAsync(127000);
      expect(host.textContent).toContain('等待模型响应');
      expect(host.textContent).toContain('127 秒未收到新输出');
      expect(host.classList.contains('is-running')).toBe(true);
      status.activity('responding');
      expect(host.textContent).not.toContain('未收到新输出');
      status.set('complete');
      expect(host.textContent).toContain('本轮已完成');
      expect(host.classList.contains('is-running')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { status.dispose(); vi.useRealTimers(); }
  });
  it('hides a finished run when the transcript is replaced', async () => {
    const { RunStatus } = await import('../src/ui/run-status');
    const host = document.createElement('div');
    const status = new RunStatus(host);
    status.start();
    status.set('complete');
    expect(host.textContent).toContain('本轮已完成');
    status.reset();
    expect(host.hidden).toBe(true);
    expect(host.textContent).toBe('');
    expect(host.classList.contains('is-running')).toBe(false);
    expect(host.dataset.phase).toBeUndefined();
  });
});

describe('streaming and scroll regression', () => {
  it('renders deltas before finish, follows large updates, and stops following when the user scrolls up', async () => {
    const { host, list } = fixture();
    let height = 500;
    Object.defineProperties(host, { scrollHeight: { get: () => height }, clientHeight: { value: 200 } });
    const m = list.beginAssistant();
    list.appendText(m.id, 'visible before finish');
    await vi.waitFor(() => expect(host.querySelector('.is-streaming')?.textContent).toBe('visible before finish'));
    expect(m.streaming).toBe(true);
    expect(host.scrollTop).toBe(500);
    height = 1500;
    list.appendText(m.id, 'large chunk'); (list as any).flush();
    expect(host.scrollTop).toBe(1500);
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    host.scrollTop = 200; host.dispatchEvent(new Event('scroll'));
    list.appendText(m.id, 'more'); (list as any).flush();
    await list.finish(m.id);
    expect(host.scrollTop).toBe(200);
    expect(host.textContent).toContain('visible before finish');
  });
  it('retains earlier turns and shows readable document content while arguments are incomplete', async () => {
    const { host, list } = fixture();
    list.addUser('question 1'); const first = list.beginAssistant();
    list.appendText(first.id, 'answer 1'); await list.finish(first.id);
    list.addUser('follow-up'); const second = list.beginAssistant();
    list.upsertTool(second.id, { id: 'w', title: 'write', status: 'pending', preparing: true, detail: '{"path":"a.md","content":"# Live\\nStill writing' });
    await vi.waitFor(() => expect(host.querySelector('.dsh-tool-preview')?.textContent).toBe('# Live\nStill writing'));
    expect(host.querySelector('.dsh-tool')?.classList.contains('is-open')).toBe(true);
    expect(host.querySelector('.dsh-tool-status')?.textContent).toBe('生成参数中');
    expect(host.textContent).toContain('answer 1');
    expect(list.items).toHaveLength(4);
  });
  it('shows context occupancy, remaining capacity, token details and missing values accurately', async () => {
    const { UsageStatus } = await import('../src/ui/usage-status');
    const host = document.createElement('div'); const status = new UsageStatus(host);
    expect(host.textContent).toContain('未知 / 未知');
    status.update({ used: 256, size: 1024, model: 'demo', tokens: { inputTokens: 10, outputTokens: 20, reasoningTokens: 5, cacheReadTokens: 40 } });
    expect(host.querySelector('summary')?.textContent).toContain('25.0%');
    expect(host.textContent).toContain('768');
    expect(host.textContent).toContain('缓存读取40');
    expect(host.textContent).toContain('其中思考5');
    status.update({ used: 0 });
    expect(host.querySelector('summary')?.textContent).toContain('0 / 未知');
    expect(host.querySelector('progress')!.hidden).toBe(true);
  });
});
