import { App, Modal, Notice } from 'obsidian';

export interface DiagnosticsInfo {
  source: string;
  command: string;
  nodeVersion: string;
  dshVersion: string;
  protocolVersion: number | string;
  sessionId: string;
  running: boolean;
  logs: string[];
}

export class DiagnosticsModal extends Modal {
  constructor(
    app: App,
    private readonly info: DiagnosticsInfo,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, info } = this;
    contentEl.addClass('dsh-diagnostics');
    contentEl.createEl('h2', { text: 'DeepSeek Harness 诊断' });

    const table = contentEl.createEl('table', { cls: 'dsh-diag-table' });
    const rows: Array<[string, string]> = [
      ['状态', info.running ? '运行中' : '未启动'],
      ['启动来源', info.source],
      ['命令行', info.command],
      ['Node', info.nodeVersion],
      ['dsh', info.dshVersion],
      ['协议版本', String(info.protocolVersion)],
      ['当前会话', info.sessionId || '—'],
    ];
    for (const [key, value] of rows) {
      const row = table.createEl('tr');
      row.createEl('th', { text: key });
      row.createEl('td', { text: value });
    }

    const logHeader = contentEl.createDiv({ cls: 'dsh-diag-log-header' });
    logHeader.createEl('h3', { text: '日志与 stderr' });
    const copy = logHeader.createEl('button', { text: '复制诊断信息' });
    copy.addEventListener('click', () => {
      const payload = [
        ...rows.map(([key, value]) => `${key}: ${value}`),
        '',
        ...info.logs,
      ].join('\n');
      void navigator.clipboard.writeText(payload).then(
        () => new Notice('已复制诊断信息'),
        () => new Notice('复制失败'),
      );
    });

    const logBox = contentEl.createEl('textarea', { cls: 'dsh-diag-logs' });
    logBox.readOnly = true;
    logBox.value = info.logs.length > 0 ? info.logs.join('\n') : '（暂无日志）';
    logBox.scrollTop = logBox.scrollHeight;
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
