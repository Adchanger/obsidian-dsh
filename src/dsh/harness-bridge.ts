/** Loaded by a supported dsh profile. Uses harness services, never parses or rewrites session logs. */
import { readFile, readdir, rename, unlink, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { attachLiveBridge, LIVE_METHOD, type RuntimeContext } from './live-protocol';

export const name = 'obsidian-history';
export const inject = ['sessions', 'sessionQuery'];
interface Header { id: string; cwd?: string; origin?: string; createdAt: number }
interface Snapshot { session: Header; events: Array<{ type: string; data: unknown; time: number }> }
interface Workspace {
  sessionIds: readonly string[];
  attachSession(id: string): Promise<void>;
  detachSession(id: string): Promise<void>;
}
interface Context {
  on?: RuntimeContext['on'];
  get?: RuntimeContext['get'];
  sessionQuery: { listSessions(): Promise<Array<{ header: Header }>>; readSession(id: string): Promise<Snapshot> };
  sessions: { get(id: string): { header: Header } | undefined; flush(session: object): Promise<void> };
  workspaceRegistry?: { create(path: string): Promise<Workspace>; archivedSessionIds: readonly string[] };
  inject(services: string[], callback: (ctx: Context) => void): void;
  effect(callback: () => () => void): void;
  logger: { warn(message: string): void };
}
interface Config { vaultPath: string; requestDir?: string; web?: boolean; live?: boolean }

export async function vaultSessions(ctx: Context, vaultPath: string): Promise<Header[]> {
  const canonical = await realpath(vaultPath);
  const headers = (await ctx.sessionQuery.listSessions()).map(record => record.header);
  const matches = await Promise.all(headers.map(async header => {
    if (!header.cwd || header.origin === 'subagent') return undefined;
    try { return await realpath(header.cwd) === canonical ? header : undefined; }
    catch { return undefined; } // Deleted workspaces cannot be attached.
  }));
  return matches.filter((header): header is Header => !!header).sort((a, b) => b.createdAt - a.createdAt);
}

async function populatedSessions(ctx: Context, headers: Header[], known: Set<string>): Promise<Header[]> {
  const populated: Header[] = [];
  for (const header of headers) {
    if (!known.has(header.id)) {
      const snapshot = await ctx.sessionQuery.readSession(header.id);
      if (snapshot.events.some(event => ['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type))) {
        known.add(header.id);
      }
    }
    if (known.has(header.id)) populated.push(header);
  }
  return populated;
}

/** Run in the web process so only the web-owned registry writes its durable account. */
export async function syncWorkspace(ctx: Context, vaultPath: string, known = new Set<string>()): Promise<void> {
  const registry = ctx.workspaceRegistry;
  if (!registry) return;
  const headers = await vaultSessions(ctx, vaultPath);
  if (!headers.length) return;
  const populated = new Set((await populatedSessions(ctx, headers, known)).map(header => header.id));
  const workspace = await registry.create(vaultPath);
  const existing = new Set(workspace.sessionIds);
  const archived = new Set(registry.archivedSessionIds);
  for (const header of [...headers].reverse()) {
    if (!populated.has(header.id)) {
      if (existing.has(header.id)) await workspace.detachSession(header.id);
    } else if (!existing.has(header.id) && !archived.has(header.id)) await workspace.attachSession(header.id);
  }
}

export function apply(ctx: Context, config: Config): void {
  if (config.live && !config.web && ctx.on) {
    attachLiveBridge({
      on: (name, listener) => ctx.on!(name, (...args) => {
        try { listener(...args); }
        catch (error) { ctx.logger.warn(`obsidian live: ${String(error)}`); }
      }),
      get: name => ctx.get?.(name),
    }, config.vaultPath, params => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: LIVE_METHOD, params }) + '\n');
    });
  }
  // Logs append events: cache only positive matches so an empty draft can become visible later.
  const populated = new Set<string>();
  let stopped = false;
  let busy = false;
  let lastFailure = '';
  const report = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastFailure) ctx.logger.warn(`obsidian-history: ${message}`);
    lastFailure = message;
  };
  const poll = async () => {
    if (stopped || busy || !config.requestDir) return;
    busy = true;
    try {
      const files = await readdir(config.requestDir);
      for (const file of files.filter(file => /^[a-f0-9-]+\.request\.json$/.test(file))) {
        const target = join(config.requestDir, file);
        let response: object;
        try {
          const request = JSON.parse(await readFile(target, 'utf8'));
          const headers = await vaultSessions(ctx, config.vaultPath);
          if (request.operation === 'list') {
            response = { ok: true, value: await populatedSessions(ctx, headers, populated) };
          } else if (['read', 'flush'].includes(request.operation) && typeof request.sessionId === 'string') {
            if (!headers.some(header => header.id === request.sessionId)) throw new Error('会话不属于当前 vault 或不存在');
            if (request.operation === 'flush') {
              const session = ctx.sessions.get(request.sessionId);
              if (session) await ctx.sessions.flush(session);
              response = { ok: true, value: null };
            } else response = { ok: true, value: await ctx.sessionQuery.readSession(request.sessionId) };
          } else throw new Error('不支持的历史请求');
        } catch (error) {
          response = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        const output = target.replace('.request.json', '.response.json');
        await writeFile(`${output}.tmp`, JSON.stringify(response), { mode: 0o600 });
        await rename(`${output}.tmp`, output);
        await unlink(target);
      }
      lastFailure = '';
    } catch (error) { if (!stopped) report(error); }
    finally { busy = false; }
  };
  if (config.requestDir) {
    const timer = setInterval(() => void poll(), 150);
    ctx.effect(() => () => { stopped = true; clearInterval(timer); });
  }
  if (config.web) ctx.inject(['workspaceRegistry'], web => {
    let syncing = false;
    const sync = async () => {
      if (stopped || syncing) return;
      syncing = true;
      try { await syncWorkspace(web, config.vaultPath, populated); lastFailure = ''; }
      catch (error) { report(error); }
      finally { syncing = false; }
    };
    const timer = setInterval(() => void sync(), 3000);
    void sync();
    web.effect(() => () => { stopped = true; clearInterval(timer); });
  });
}
