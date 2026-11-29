import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type DshPlugin from './main';
import type { ApprovalPolicy } from './dsh/types';
import { locateDsh, type LocateOptions } from './dsh/locator';
import type { LogLevel } from './util/logger';

export interface DshSettings {
  /** Explicit dsh path: executable, bin.js, or a directory containing the source tree. Empty = auto-detect. */
  dshPath: string;
  /** Local deepseek-harness checkout, used as a fallback when dsh is not on PATH. */
  dshSourcePath: string;
  /** External node binary. dsh needs >= 24.9; Obsidian's bundled runtime is too old. */
  nodePath: string;
  /** npm package used by the last-resort npx fallback. */
  npmFallbackPackage: string;
  approvalPolicy: ApprovalPolicy;
  autoIncludeNote: boolean;
  maxContextChars: number;
  logLevel: LogLevel;
  /** Persisted model config value; the option id comes from the agent's session config. */
  modelId: string;
  modelValue: string;
  promptTimeoutMs: number;
}

export const DEFAULT_SETTINGS: DshSettings = {
  dshPath: '',
  dshSourcePath: '',
  nodePath: '',
  npmFallbackPackage: '@deepseek-ai/dsh',
  approvalPolicy: 'ask',
  autoIncludeNote: true,
  maxContextChars: 20000,
  logLevel: 'info',
  modelId: 'model',
  modelValue: '',
  promptTimeoutMs: 180000,
};

export class DshSettingTab extends PluginSettingTab {
  // Avoid shadowing PluginSettingTab's inherited `plugin` field.
  private readonly dshPlugin: DshPlugin;

  constructor(app: App, plugin: DshPlugin) {
    super(app, plugin);
    this.dshPlugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('dsh-settings');

    this.renderConnectionSection(containerEl);
    this.renderModelSection(containerEl);
    this.renderContextSection(containerEl);
    this.renderDiagnosticsSection(containerEl);
  }

  private locateOptions(dshPath = this.dshPlugin.settings.dshPath): LocateOptions {
    return {
      dshPath,
      dshSourcePath: this.dshPlugin.settings.dshSourcePath,
      nodePath: this.dshPlugin.settings.nodePath,
      npmFallbackPackage: this.dshPlugin.settings.npmFallbackPackage,
      cwd: this.dshPlugin.vaultPath || process.cwd(),
    };
  }

  private renderConnectionSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('连接').setHeading();

    const card = containerEl.createDiv({ cls: 'dsh-connect' });
    const statusRow = card.createDiv({ cls: 'dsh-connect-status' });
    const badge = statusRow.createSpan({ cls: 'dsh-badge is-neutral', text: '检测中…' });
    const detail = statusRow.createSpan({ cls: 'dsh-connect-detail' });
    const refresh = (): void => {
      badge.setText('检测中…');
      badge.className = 'dsh-badge is-neutral';
      detail.setText('');
      void this.dshPlugin.describeKernel().then((info) => {
        badge.setText(info.ok ? '已连接' : '未连接');
        badge.className = `dsh-badge ${info.ok ? 'is-ok' : 'is-bad'}`;
        detail.setText(info.detail);
      });
    };
    card.createEl('p', {
      cls: 'dsh-connect-hint',
      text: '填写 dsh 的安装位置后自动连接。留空时按 PATH → 全局 npm 安装 → 本地源码 → npx 的顺序探测。',
    });
    refresh();

    new Setting(containerEl)
      .setName('dsh 路径')
      .setDesc('dsh 可执行文件、bin.js，或 deepseek-harness 仓库目录。留空自动探测。')
      .addText((text) =>
        text
          .setPlaceholder('自动探测，例如 /usr/local/bin/dsh')
          .setValue(this.dshPlugin.settings.dshPath)
          .onChange(async (value) => {
            this.dshPlugin.settings.dshPath = value.trim();
            await this.dshPlugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('Node 路径')
      .setDesc('dsh 需要外部 Node >= 24.9。留空会检查 PATH、Homebrew、nvm/fnm/Volta 并自动跳过低版本。')
      .addText((text) =>
        text
          .setPlaceholder('自动探测')
          .setValue(this.dshPlugin.settings.nodePath)
          .onChange(async (value) => {
            this.dshPlugin.settings.nodePath = value.trim();
            await this.dshPlugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('本地源码目录')
      .setDesc('可选。调试 deepseek-harness 仓库时使用，优先加载其中的 apps/cli/lib/bin.js。')
      .addText((text) =>
        text
          .setPlaceholder('/path/to/deepseek-harness')
          .setValue(this.dshPlugin.settings.dshSourcePath)
          .onChange(async (value) => {
            this.dshPlugin.settings.dshSourcePath = value.trim();
            await this.dshPlugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('自动连接')
      .setDesc('自动探测会写入检测到的路径并重启内核；测试连接只校验，不修改配置。')
      .addButton((button) =>
        button.setButtonText('自动探测').setCta().onClick(async () => {
          button.setDisabled(true);
          try {
            const located = await locateDsh(this.locateOptions(''));
            if (!located.detectedPath) {
              new Notice(located.spec
                ? `未找到本地安装，将回退到 npx：${located.detail}`
                : `未找到 dsh：${located.detail}`);
              refresh();
              return;
            }
            this.dshPlugin.settings.dshPath = located.detectedPath;
            this.dshPlugin.settings.dshSourcePath = '';
            await this.dshPlugin.saveSettings();
            await this.dshPlugin.restartKernel();
            new Notice(`已连接：${located.detectedPath}`);
            this.display();
          } finally {
            button.setDisabled(false);
          }
        }),
      )
      .addButton((button) =>
        button.setButtonText('测试连接').onClick(async () => {
          button.setDisabled(true);
          try {
            const info = await this.dshPlugin.describeKernel();
            new Notice(info.ok ? `连接正常：${info.detail}` : `连接失败：${info.detail}`);
            refresh();
          } finally {
            button.setDisabled(false);
          }
        }),
      )
      .addButton((button) =>
        button.setButtonText('重启内核').onClick(async () => {
          this.dshPlugin.invalidateKernel();
          await this.dshPlugin.restartKernel();
          new Notice('dsh 内核已重启');
          refresh();
        }),
      );
  }

  private renderModelSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('模型与权限').setHeading();

    new Setting(containerEl)
      .setName('审批策略')
      .setDesc('ask：每次写入/执行都询问；auto-allow-read：只读操作自动放行；never：全部放行。')
      .addDropdown((dropdown) =>
        dropdown
          .addOption('ask', '每次询问')
          .addOption('auto-allow-read', '只读自动放行')
          .addOption('never', '全部放行')
          .setValue(this.dshPlugin.settings.approvalPolicy)
          .onChange(async (value) => {
            this.dshPlugin.settings.approvalPolicy = value as ApprovalPolicy;
            await this.dshPlugin.saveSettings();
          }),
      );

    const models = this.dshPlugin.getModelOptions();
    const modelSetting = new Setting(containerEl)
      .setName('默认模型')
      .setDesc(models.length > 0 ? '选项来自当前 dsh 会话的配置。' : '启动内核并新建一次会话后，这里会列出可用模型。');

    if (models.length > 0) {
      modelSetting.addDropdown((dropdown) => {
        for (const model of models) dropdown.addOption(model.value, model.name);
        dropdown.setValue(this.dshPlugin.settings.modelValue || models[0].value).onChange(async (value) => {
          this.dshPlugin.settings.modelValue = value;
          await this.dshPlugin.saveSettings();
          await this.dshPlugin.applyModelToActiveSession(value);
        });
      });
    } else {
      modelSetting.addText((text) =>
        text
          .setPlaceholder('deepseek-v4-flash')
          .setValue(this.dshPlugin.settings.modelValue)
          .onChange(async (value) => {
            this.dshPlugin.settings.modelValue = value.trim();
            await this.dshPlugin.saveSettings();
          }),
      );
    }
  }

  private renderContextSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('上下文').setHeading();

    new Setting(containerEl)
      .setName('自动携带当前笔记')
      .setDesc('发送当前笔记的文件 URI，由 dsh 按需读取；选中文字仍直接发送。')
      .addToggle((toggle) =>
        toggle.setValue(this.dshPlugin.settings.autoIncludeNote).onChange(async (value) => {
          this.dshPlugin.settings.autoIncludeNote = value;
          await this.dshPlugin.saveSettings();
          this.dshPlugin.refreshContextChips();
        }),
      );
  }

  private renderDiagnosticsSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName('诊断').setHeading();

    new Setting(containerEl)
      .setName('日志级别')
      .setDesc('调试时可设为 debug。')
      .addDropdown((dropdown) =>
        dropdown
          .addOption('error', 'error')
          .addOption('warn', 'warn')
          .addOption('info', 'info')
          .addOption('debug', 'debug')
          .setValue(this.dshPlugin.settings.logLevel)
          .onChange(async (value) => {
            this.dshPlugin.settings.logLevel = value as LogLevel;
            this.dshPlugin.logger.setLevel(value as LogLevel);
            await this.dshPlugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('诊断信息')
      .setDesc('查看 dsh 与 Node 版本、stderr 日志。')
      .addButton((button) =>
        button.setButtonText('打开').onClick(() => this.dshPlugin.openDiagnostics()),
      );
  }
}
