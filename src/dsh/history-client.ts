import { mkdtemp, readFile, writeFile, rename, rm, access } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

export interface HistoryHeader { id: string; cwd: string; createdAt: number }
export interface HistoryEvent { type: string; data: unknown; time: number; seq?: number; surfaceOp?: unknown }
export interface HistorySnapshot { session: HistoryHeader; events: HistoryEvent[] }

/** Private local IPC to a Cordis plugin in the same ACP process. */
export class HistoryClient {
  private disposed = false;
  private constructor(readonly directory: string, readonly patchPath: string) {}
  static async create(pluginDirectory: string, vaultPath: string): Promise<HistoryClient> {
    const module = join(pluginDirectory, 'harness-bridge.mjs');
    await access(module);
    const directory = await mkdtemp(join(tmpdir(), 'obsidian-dsh-history-'));
    const patchPath = join(directory, 'history.patch.json');
    await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'obsidian-history', name: module,
      config: { requestDir: directory, vaultPath, live: true } }] }]), { mode: 0o600 });
    return new HistoryClient(directory, patchPath);
  }
  async request<T>(operation: 'list' | 'read' | 'flush', sessionId?: string): Promise<T> {
    if (this.disposed) throw new Error('历史连接已关闭');
    const prefix = join(this.directory, randomUUID());
    await writeFile(`${prefix}.tmp`, JSON.stringify({ operation, sessionId }), { mode: 0o600 });
    await rename(`${prefix}.tmp`, `${prefix}.request.json`);
    try {
      const deadline = Date.now() + 30000;
      while (!this.disposed && Date.now() < deadline) {
        let text: string;
        try { text = await readFile(`${prefix}.response.json`, 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        const result = JSON.parse(text);
        if (!result.ok) throw new Error(result.error || '读取历史失败');
        return result.value as T;
      }
      throw new Error(this.disposed ? '历史连接已关闭' : '读取 harness 历史超时');
    } finally {
      await Promise.all(['.tmp', '.request.json', '.response.json'].map(suffix => rm(`${prefix}${suffix}`, { force: true })));
    }
  }
  list(): Promise<HistoryHeader[]> { return this.request('list'); }
  read(id: string): Promise<HistorySnapshot> { return this.request('read', id); }
  flush(id: string): Promise<void> { return this.request('flush', id); }
  async close(): Promise<void> { this.disposed = true; await rm(this.directory, { recursive: true, force: true }); }
}
