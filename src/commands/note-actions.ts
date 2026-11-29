import { App, Editor, EditorPosition, MarkdownView, Modal, Notice, TFile } from 'obsidian';
import type DshPlugin from '../main';

interface NoteAction {
  id: string;
  name: string;
  /** Builds the instruction sent to the agent. */
  instruction: (selected: string, hasSelection: boolean) => string;
  requireSelection: boolean;
}

const ACTIONS: NoteAction[] = [
  {
    id: 'summarize',
    name: '总结当前笔记',
    requireSelection: false,
    instruction: () => '请总结当前笔记的核心要点，用简洁的 Markdown 列表输出，不要添加与笔记无关的内容。',
  },
  {
    id: 'rewrite',
    name: '改写选中内容',
    requireSelection: true,
    instruction: (selected) =>
      [
        '请改写下面的内容，保持原意，使表达更清晰、紧凑。',
        '只输出改写后的正文，不要解释、不要加代码块围栏。',
        '',
        '原文：',
        selected,
      ].join('\n'),
  },
  {
    id: 'polish',
    name: '润色选中内容',
    requireSelection: true,
    instruction: (selected) =>
      [
        '请润色下面的文字，修正语病与标点，保持原有风格与信息量。',
        '只输出润色后的正文，不要解释。',
        '',
        '原文：',
        selected,
      ].join('\n'),
  },
  {
    id: 'translate',
    name: '翻译选中内容',
    requireSelection: true,
    instruction: (selected) =>
      [
        '请翻译下面的内容：中文译为英文，其他语言译为中文。保留 Markdown 结构。',
        '只输出译文，不要解释。',
        '',
        '原文：',
        selected,
      ].join('\n'),
  },
  {
    id: 'expand',
    name: '扩写选中内容',
    requireSelection: true,
    instruction: (selected) =>
      [
        '请扩写下面的内容，补充必要的细节与例子，保持原有观点与语气。',
        '只输出扩写后的正文，不要解释。',
        '',
        '原文：',
        selected,
      ].join('\n'),
  },
  {
    id: 'explain',
    name: '解释选中内容',
    requireSelection: true,
    instruction: (selected) =>
      [
        '请解释下面的内容：说明它在讲什么、关键概念与潜在问题。',
        '用简洁的中文回答。',
        '',
        '内容：',
        selected,
      ].join('\n'),
  },
];

export function registerNoteActions(plugin: DshPlugin): void {
  for (const action of ACTIONS) {
    plugin.addCommand({
      id: `dsh-${action.id}`,
      name: action.name,
      checkCallback: (checking) => {
        const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (action.requireSelection && !view.editor.somethingSelected()) {
          if (!checking) new Notice('请先选中要处理的内容');
          return false;
        }
        if (!checking) void runAction(plugin, action, view);
        return true;
      },
    });
  }
}

async function runAction(plugin: DshPlugin, action: NoteAction, view: MarkdownView): Promise<void> {
  const editor = view.editor;
  const hasSelection = editor.somethingSelected();
  const selected = hasSelection ? editor.getSelection() : '';
  const instruction = action.instruction(selected, hasSelection);

  const from: EditorPosition = hasSelection ? editor.getCursor('from') : editor.getCursor();
  const to: EditorPosition = hasSelection ? editor.getCursor('to') : editor.getCursor();

  const chat = (await plugin.activateView()) ?? null;
  if (!chat) {
    new Notice('无法打开对话面板');
    return;
  }

  let answer = '';
  try {
    answer = await chat.runAndWait(instruction);
  } catch (error) {
    new Notice(`处理失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  if (!answer.trim()) {
    new Notice('agent 没有返回内容');
    return;
  }

  new WritebackModal(plugin.app, answer, editor, from, to, hasSelection).open();
}

class WritebackModal extends Modal {
  constructor(
    app: App,
    private readonly text: string,
    private readonly editor: Editor,
    private readonly from: EditorPosition,
    private readonly to: EditorPosition,
    private readonly hadSelection: boolean,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass('dsh-writeback');
    contentEl.createEl('h2', { text: '应用结果' });
    const preview = contentEl.createEl('pre', { cls: 'dsh-writeback-preview' });
    preview.setText(this.text.length > 4000 ? `${this.text.slice(0, 4000)}…` : this.text);

    const actions = contentEl.createDiv({ cls: 'dsh-writeback-actions' });

    const insert = actions.createEl('button', { cls: 'mod-cta', text: '插入光标处' });
    insert.addEventListener('click', () => {
      this.editor.replaceSelection(this.text);
      this.close();
    });

    if (this.hadSelection) {
      const replace = actions.createEl('button', { text: '替换选区' });
      replace.addEventListener('click', () => {
        this.editor.replaceRange(this.text, this.from, this.to);
        this.close();
      });
    }

    const create = actions.createEl('button', { text: '写入新笔记' });
    create.addEventListener('click', () => void this.createNote());

    const cancel = actions.createEl('button', { text: '取消' });
    cancel.addEventListener('click', () => this.close());

    contentEl.createEl('p', {
      cls: 'dsh-writeback-hint',
      text: this.hadSelection ? '插入不会覆盖原文；替换选区会覆盖发送时的选区。' : '当前没有选区。',
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async createNote(): Promise<void> {
    const firstLine = this.text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? 'dsh 结果';
    const title = firstLine.replace(/^#+\s*/, '').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 60) || 'dsh 结果';
    let path = `${title}.md`;
    let counter = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = `${title} ${counter}.md`;
      counter += 1;
    }
    try {
      const file = await this.app.vault.create(path, this.text);
      await this.app.workspace.getLeaf(true).openFile(file as TFile);
      new Notice(`已创建 ${path}`);
      this.close();
    } catch (error) {
      new Notice(`创建笔记失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
