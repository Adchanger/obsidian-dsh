import { App, Modal } from 'obsidian';

export interface HistoryEntry {
  sessionId: string;
  title: string;
  cwd: string;
}

export class SessionHistoryModal extends Modal {
  constructor(
    app: App,
    private readonly entries: HistoryEntry[],
    private readonly onPick: (entry: HistoryEntry) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, entries } = this;
    contentEl.addClass('dsh-history');
    contentEl.createEl('h2', { text: '历史会话' });

    if (entries.length === 0) {
      contentEl.createEl('p', { cls: 'dsh-history-empty', text: '该 vault 还没有可恢复的会话。' });
      return;
    }

    const list = contentEl.createDiv({ cls: 'dsh-history-list' });
    for (const entry of entries) {
      const item = list.createDiv({ cls: 'dsh-history-item' });
      item.createDiv({ cls: 'dsh-history-title', text: entry.title || entry.sessionId });
      item.createDiv({ cls: 'dsh-history-meta', text: entry.sessionId });
      item.addEventListener('click', () => {
        this.onPick(entry);
        this.close();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
