import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { apply, syncWorkspace } from '../src/dsh/harness-bridge';
import { HistoryClient } from '../src/dsh/history-client';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const vault = await mkdtemp(join(tmpdir(), 'dsh-bridge-test-'));
  cleanups.push(() => rm(vault, { recursive: true, force: true }));
  await writeFile(join(vault, 'harness-bridge.mjs'), '');
  const client = await HistoryClient.create(vault, vault);
  cleanups.push(() => client.close());
  const header = { id: 's', cwd: vault, createdAt: 1 };
  const ctx = {
    sessionQuery: { listSessions: vi.fn().mockResolvedValue([{ header }]),
      readSession: vi.fn().mockResolvedValue({ session: header, events: [{ type: 'user/message', data: {}, time: 1 }] }) },
    sessions: { get: vi.fn().mockReturnValue({ header }), flush: vi.fn() },
    effect: (setup: () => () => void) => { cleanups.push(setup()); },
    inject: vi.fn(), logger: { warn: vi.fn() },
  };
  apply(ctx, { vaultPath: vault, requestDir: client.directory });
  return { vault, client, ctx, header };
}

describe('history bridge', () => {
  it('lists, reads and flushes via harness services without opening a writer session', async () => {
    const { client, ctx, header } = await fixture();
    expect(await client.list()).toEqual([header]);
    expect((await client.read('s')).session.id).toBe('s');
    await client.flush('s');
    expect(ctx.sessionQuery.readSession).toHaveBeenCalledWith('s');
    expect(ctx.sessions.flush).toHaveBeenCalledOnce();
  });
  it('rejects reads outside the vault and excludes subagents', async () => {
    const { client, ctx, header } = await fixture();
    ctx.sessionQuery.listSessions.mockResolvedValue([{ header }, { header: { ...header, id: 'child', origin: 'subagent' } }]);
    expect(await client.list()).toEqual([header]);
    ctx.sessionQuery.readSession.mockClear();
    await expect(client.read('other')).rejects.toThrow('不属于当前 vault');
    await expect(client.read('child')).rejects.toThrow('不属于当前 vault');
    expect(ctx.sessionQuery.readSession).not.toHaveBeenCalled();
  });
  it('registers only missing vault sessions in web and never unarchives sessions', async () => {
    const { vault, ctx, header } = await fixture();
    ctx.sessionQuery.listSessions.mockResolvedValue([
      { header }, { header: { ...header, id: 'old' } }, { header: { ...header, id: 'archived' } },
      { header: { ...header, id: 'child', origin: 'subagent' } },
    ]);
    const workspace = { sessionIds: ['old'], attachSession: vi.fn(), detachSession: vi.fn() };
    const web = { ...ctx, workspaceRegistry: { create: vi.fn().mockResolvedValue(workspace), archivedSessionIds: ['archived'] } };
    await syncWorkspace(web, vault);
    expect(workspace.attachSession).toHaveBeenCalledOnce();
    expect(workspace.attachSession).toHaveBeenCalledWith('s');
    expect(web.workspaceRegistry.create).toHaveBeenCalledWith(vault);
  });
  it('hides empty sessions but shows them after the first message is recorded', async () => {
    const { client, ctx, header } = await fixture();
    ctx.sessionQuery.readSession.mockResolvedValueOnce({ session: header, events: [] });
    expect(await client.list()).toEqual([]);
    expect(await client.list()).toEqual([header]);
  });
  it('removes old empty web entries without deleting logs, and registers them if a message arrives', async () => {
    const { vault, ctx, header } = await fixture();
    const workspace = { sessionIds: ['s'], attachSession: vi.fn(), detachSession: vi.fn() };
    const web = { ...ctx, workspaceRegistry: { create: vi.fn().mockResolvedValue(workspace), archivedSessionIds: [] } };
    const known = new Set<string>();
    ctx.sessionQuery.readSession.mockResolvedValueOnce({ session: header, events: [] });
    await syncWorkspace(web, vault, known);
    expect(workspace.detachSession).toHaveBeenCalledWith('s');
    expect(workspace.attachSession).not.toHaveBeenCalled();
    workspace.sessionIds = [];
    await syncWorkspace(web, vault, known);
    expect(workspace.attachSession).toHaveBeenCalledWith('s');
  });
});
