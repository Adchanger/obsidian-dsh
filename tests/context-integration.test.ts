import { describe, expect, it, vi } from 'vitest';
import type { ActiveNoteContext } from '../src/context/context-builder';
import { ContextDraft } from '../src/context/context-draft';

vi.mock('obsidian', () => {
  class Base {}
  return {
    Plugin: Base, ItemView: Base, MarkdownView: class {}, TFile: class {},
    Modal: Base, FuzzySuggestModal: Base, PluginSettingTab: Base,
    FileSystemAdapter: Base, Component: Base, Notice: Base, Setting: Base,
    setIcon: vi.fn(), editorInfoField: {},
  };
});

import DshPlugin from '../src/main';
import { ChatView } from '../src/ui/chat-view';
import { MarkdownView, TFile } from 'obsidian';

const active = (): ActiveNoteContext => ({ path: 'a.md', title: 'A', content: 'unsaved note',
  selection: { text: 'selected words', fromLine: 1, toLine: 1, fromCh: 0, toCh: 14 } });

function pluginFixture() {
  const plugin = Object.create(DshPlugin.prototype);
  Object.assign(plugin, {
    activeContext: active(), contextRevision: 0, disposed: false,
    settings: { autoIncludeNote: true, maxContextChars: 20000 },
    refreshContextChips: vi.fn(),
    app: { workspace: {
      getActiveViewOfType: () => null,
      getActiveFile: () => null,
      activeEditor: null,
      getLeavesOfType: () => [{ view: { file: { path: 'a.md' } } }],
    }, vault: { cachedRead: vi.fn() }, metadataCache: { getFirstLinkpathDest: vi.fn() } },
  });
  Object.defineProperty(plugin, 'vaultPath', { value: '/vault' });
  return plugin;
}

describe('editor and prompt integration', () => {
  it('keeps follow-ups in the visible conversation after the active note changes', async () => {
    const plugin = pluginFixture();
    plugin.buildPromptBlocks = vi.fn().mockResolvedValue([{ type: 'text', text: 'question' }]);
    plugin.ensureSessionForActiveNote = vi.fn().mockResolvedValue('original');
    plugin.ensureSessionById = vi.fn().mockResolvedValue('original');
    plugin.readSessionMessages = vi.fn().mockResolvedValue([]);
    plugin.prompt = vi.fn().mockResolvedValue('end_turn');
    const list = { restore: vi.fn(), addUser: vi.fn(), beginAssistant: () => ({ id: 'a', text: '' }), fail: vi.fn(), finish: vi.fn() };
    const view = Object.create(ChatView.prototype);
    Object.assign(view, { plugin, draft: new ContextDraft(), streaming: false, activeSessionId: null,
      inputEl: null, sendButton: null, messagesEl: null, modelSelect: null, list });
    await view.runAndWait('first question');
    plugin.activeContext = { path: 'other.md', title: 'Other', content: 'other note' };
    await view.runAndWait('follow-up');
    expect(plugin.ensureSessionForActiveNote).toHaveBeenCalledTimes(1);
    expect(plugin.ensureSessionById).toHaveBeenCalledWith('original');
    expect(list.restore).toHaveBeenCalledTimes(1);
    expect(list.addUser.mock.calls.map((call: any[]) => call[0])).toEqual(['first question', 'follow-up']);
    expect(plugin.prompt.mock.calls.map((call: any[]) => call[0])).toEqual(['original', 'original']);
  });
  it('clears references when dispatching, before the answer finishes, but preserves them on preparation failure', async () => {
    const plugin = pluginFixture();
    const draft = new ContextDraft();
    draft.add({ path: 'b.md', title: 'B' });
    plugin.buildPromptBlocks = vi.fn().mockRejectedValueOnce(new Error('startup failed'))
      .mockResolvedValue([{ type: 'text', text: 'captured context' }]);
    plugin.ensureSessionForActiveNote = vi.fn().mockResolvedValue('s');
    plugin.readSessionMessages = vi.fn().mockResolvedValue([]);
    let finish!: (reason: string) => void;
    plugin.prompt = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const view = Object.create(ChatView.prototype);
    Object.assign(view, { plugin, draft, streaming: false, inputEl: null, sendButton: null,
      messagesEl: null, modelSelect: null, refreshContext: vi.fn(),
      list: { restore: vi.fn(), addUser: vi.fn(), beginAssistant: () => ({ id: 'a', text: '' }), fail: vi.fn(), finish: vi.fn() } });
    await view.runAndWait('question');
    expect(draft.snapshot(active(), true).selection).toBeDefined();
    expect(draft.snapshot(active(), true).references).toHaveLength(1);
    const sending = view.runAndWait('question');
    await vi.waitFor(() => expect(plugin.prompt).toHaveBeenCalledOnce());
    expect(draft.snapshot(active(), true)).toMatchObject({ activeNote: undefined, references: [], selection: undefined });
    expect(view.refreshContext).toHaveBeenCalledOnce();
    expect(plugin.buildPromptBlocks.mock.calls[1][1].selection.text).toBe('selected words');
    finish('end_turn');
    await sending;
  });

  it('preserves context when focus moves to the sidebar and clears it when the note is closed', async () => {
    const plugin = pluginFixture();
    await plugin.refreshActiveContext();
    expect(plugin.getActiveNoteContext()?.selection?.text).toBe('selected words');
    plugin.app.workspace.getLeavesOfType = () => [];
    await plugin.refreshActiveContext();
    expect(plugin.getActiveNoteContext()).toBeUndefined();
  });

  it('reads unsaved editor content and clears a collapsed editor selection', async () => {
    const plugin = pluginFixture();
    const view = Object.assign(new MarkdownView(null as never), {
      file: { path: 'a.md', basename: 'A' }, getMode: () => 'source',
      editor: { getValue: () => 'latest unsaved text', somethingSelected: () => false },
    });
    plugin.app.workspace.getActiveViewOfType = () => view;
    await plugin.refreshActiveContext();
    expect(plugin.getActiveNoteContext()).toMatchObject({ content: 'latest unsaved text', selection: undefined });
    expect(plugin.app.vault.cachedRead).not.toHaveBeenCalled();
  });

  it('does not let a slow read from a previous note overwrite a new selection', async () => {
    const plugin = pluginFixture();
    let finishRead!: (text: string) => void;
    const view = Object.assign(new MarkdownView(null as never), {
      file: { path: 'a.md', basename: 'A' }, getMode: () => 'preview',
    });
    plugin.app.workspace.getActiveViewOfType = () => view;
    plugin.app.vault.cachedRead.mockReturnValue(new Promise<string>(resolve => { finishRead = resolve; }));
    const reading = plugin.refreshActiveContext();
    plugin.contextRevision++;
    plugin.activeContext = { ...active(), path: 'b.md', content: 'new note' };
    finishRead('old disk content');
    await reading;
    expect(plugin.getActiveNoteContext()?.path).toBe('b.md');
  });

  it('passes file URIs and selected text without reading full notes, despite a later note switch', async () => {
    const plugin = pluginFixture();
    const file = Object.assign(new TFile(), { path: 'b.md', basename: 'B', extension: 'md' });
    plugin.app.vault.getAbstractFileByPath = () => file;
    plugin.app.vault.cachedRead.mockResolvedValue('extra note body');
    const draft = new ContextDraft();
    draft.add({ path: 'b.md', title: 'B' });
    let finishSession!: (id: string) => void;
    plugin.ensureSessionForActiveNote = vi.fn(() => new Promise<string>(resolve => { finishSession = resolve; }));
    plugin.prompt = vi.fn().mockResolvedValue('end_turn');
    plugin.readSessionMessages = vi.fn().mockResolvedValue([]);
    const assistant = { id: 'assistant', text: '' };
    const view = Object.create(ChatView.prototype);
    Object.assign(view, {
      plugin, draft, streaming: false, inputEl: null, sendButton: null,
      messagesEl: null, modelSelect: null,
      list: { restore: vi.fn(), addUser: vi.fn(), beginAssistant: () => assistant, fail: vi.fn(), finish: vi.fn() },
    });
    const run = view.runAndWait('explain this');
    await vi.waitFor(() => expect(plugin.ensureSessionForActiveNote).toHaveBeenCalledWith('a.md'));
    plugin.activeContext = { path: 'other.md', title: 'Other', content: 'WRONG CONTENT' };
    draft.remove('b.md');
    finishSession('session-for-a');
    await run;
    const [session, blocks] = plugin.prompt.mock.calls[0];
    expect(session).toBe('session-for-a');
    expect(blocks[0].text).toContain('selected words');
    expect(blocks[0].text).toContain('file:///vault/b.md');
    expect(blocks[0].text).not.toContain('extra note body');
    expect(plugin.app.vault.cachedRead).not.toHaveBeenCalled();
    expect(blocks[0].text).toContain('file:///vault/a.md');
    expect(blocks[0].text).not.toContain('unsaved note');
    expect(blocks[0].text).not.toContain('WRONG CONTENT');
    expect(blocks.at(-1).text).toBe('explain this');
  });
});

describe('history session lifecycle', () => {
  function sessionFixture() {
    const plugin = pluginFixture();
    const client = { resumeSession: vi.fn().mockResolvedValue({ sessionId: 'old', configOptions: [] }),
      newSession: vi.fn().mockResolvedValue({ sessionId: 'new', configOptions: [] }),
      prompt: vi.fn().mockResolvedValue('end_turn'), closeSession: vi.fn().mockResolvedValue(undefined), close: vi.fn() };
    const history = { read: vi.fn().mockResolvedValue({ session: { id: 'old' }, events: [] }), close: vi.fn() };
    Object.assign(plugin, {
      kernel: { client, history, process: { stop: vi.fn() } }, ensureKernel: vi.fn().mockResolvedValue(client),
      liveSessions: new Set<string>(), sessionByNote: new Map<string, string>(),
      sessionStore: { get: vi.fn().mockReturnValue('old'), set: vi.fn(), forget: vi.fn() },
      logger: { warn: vi.fn() },
    });
    return { plugin, client, history };
  }
  it('selects and displays history without attempting to resume a currently live session', async () => {
    const { plugin, client, history } = sessionFixture();
    plugin.liveSessions.add('old');
    await plugin.selectSession('old');
    expect(history.read).toHaveBeenCalledWith('old');
    expect(client.resumeSession).not.toHaveBeenCalled();
    expect(plugin.sessionStore.set).toHaveBeenCalledWith('a.md', 'old');
  });
  it('keeps new conversations local until the first prompt instead of saving empty sessions', async () => {
    const { plugin, client } = sessionFixture();
    await plugin.newSessionForActiveNote();
    await plugin.newSessionForActiveNote();
    expect(plugin.sessionStore.forget).toHaveBeenCalledWith('a.md');
    expect(plugin.ensureKernel).not.toHaveBeenCalled();
    expect(client.newSession).not.toHaveBeenCalled();
    expect(plugin.sessionStore.set).not.toHaveBeenCalled();
  });
  it('preserves the saved session when resume fails instead of silently replacing it', async () => {
    const { plugin, client } = sessionFixture();
    client.resumeSession.mockRejectedValue(new Error('locked'));
    await expect(plugin.ensureSessionForActiveNote()).rejects.toThrow('无法继续历史会话');
    expect(client.newSession).not.toHaveBeenCalled();
    expect(plugin.sessionStore.forget).not.toHaveBeenCalled();
  });
  it.each([false, true])('releases the session after a turn, including failure=%s', async failed => {
    const { plugin, client } = sessionFixture();
    plugin.liveSessions.add('old');
    if (failed) client.prompt.mockRejectedValue(new Error('model failed'));
    if (failed) await expect(plugin.prompt('old', [])).rejects.toThrow('model failed');
    else await expect(plugin.prompt('old', [])).resolves.toBe('end_turn');
    expect(client.closeSession).toHaveBeenCalledWith('old');
    expect(plugin.liveSessions.has('old')).toBe(false);
    await plugin.ensureSessionForActiveNote();
    expect(client.resumeSession).toHaveBeenCalledWith('old', '/vault');
  });
  it('closes all live sessions before stopping the kernel', async () => {
    const { plugin, client, history } = sessionFixture();
    plugin.liveSessions.add('old'); plugin.liveSessions.add('second');
    await plugin.disposeKernel();
    expect(client.closeSession.mock.calls).toEqual([['old'], ['second']]);
    expect(history.close).toHaveBeenCalledOnce();
    expect(plugin.liveSessions.size).toBe(0);
  });
});
