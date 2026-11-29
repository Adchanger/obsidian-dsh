/**
 * Maps vault-relative note paths to persisted dsh ACP session ids.
 *
 * dsh owns the transcript; this store only remembers which session belongs to
 * which note so a restart can call `session/resume` instead of starting over.
 */
export class SessionStore {
  private readonly map: Record<string, string>;

  constructor(
    initial: Record<string, string> | undefined,
    private readonly persist: (next: Record<string, string>) => Promise<void>,
  ) {
    this.map = { ...(initial ?? {}) };
  }

  get(notePath: string): string | undefined {
    return this.map[notePath];
  }

  /** Returns the most recently used session id, if any. */
  latest(): string | undefined {
    return Object.values(this.map).pop();
  }

  async set(notePath: string, sessionId: string): Promise<void> {
    this.map[notePath] = sessionId;
    await this.persist({ ...this.map });
  }

  async forget(notePath: string): Promise<void> {
    if (!(notePath in this.map)) return;
    delete this.map[notePath];
    await this.persist({ ...this.map });
  }

  async clear(): Promise<void> {
    for (const key of Object.keys(this.map)) delete this.map[key];
    await this.persist({});
  }

  /** Drops entries whose notes no longer exist, keeping data.json small. */
  async prune(existingPaths: Set<string>): Promise<void> {
    let changed = false;
    for (const key of Object.keys(this.map)) {
      if (!existingPaths.has(key)) {
        delete this.map[key];
        changed = true;
      }
    }
    if (changed) await this.persist({ ...this.map });
  }

  toJSON(): Record<string, string> {
    return { ...this.map };
  }
}
