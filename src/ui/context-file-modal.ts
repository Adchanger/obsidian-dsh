import { FuzzySuggestModal, type App, type FuzzyMatch, type TFile } from 'obsidian';

export class ContextFileModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly attached: Set<string>,
    private readonly choose: (file: TFile) => void) {
    super(app);
    this.setPlaceholder('搜索文件名或路径，Enter 添加');
    this.setInstructions([{ command: '↑ ↓', purpose: '选择文件' },
      { command: 'Enter', purpose: '添加到对话' }, { command: 'Esc', purpose: '关闭' }]);
  }

  getItems(): TFile[] {
    const recent = this.app.workspace.getLastOpenFiles();
    return this.app.vault.getFiles().filter(file => !this.attached.has(file.path))
      .sort((a, b) => {
        const rank = (path: string) => recent.includes(path) ? recent.indexOf(path) : Infinity;
        return rank(a.path) - rank(b.path) || a.path.localeCompare(b.path);
      });
  }

  getItemText(file: TFile): string { return file.path; }

  renderSuggestion(match: FuzzyMatch<TFile>, el: HTMLElement): void {
    el.createDiv({ text: match.item.name });
    el.createDiv({ cls: 'dsh-file-path', text: match.item.path });
  }

  onChooseItem(file: TFile): void { this.choose(file); }
}
