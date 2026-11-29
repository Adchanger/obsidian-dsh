import type { UsageInfo } from '../dsh/types';

const count = (value: number | undefined) => value === undefined || !Number.isFinite(value) ? '未知' : value.toLocaleString('zh-CN');

export class UsageStatus {
  private readonly summary: HTMLElement;
  private readonly details: HTMLElement;
  private readonly meter: HTMLProgressElement;
  constructor(host: HTMLElement) {
    host.addClass('dsh-usage');
    const disclosure = host.createEl('details');
    this.summary = disclosure.createEl('summary');
    this.meter = disclosure.createEl('progress', { attr: { 'aria-label': '上下文使用比例', max: '100' } });
    this.details = disclosure.createDiv({ cls: 'dsh-usage-details' });
    this.update();
  }
  update(info: UsageInfo = {}): void {
    const valid = info.used !== undefined && info.size !== undefined && info.size > 0;
    const percent = valid ? info.used! / info.size! * 100 : undefined;
    this.summary.setText(`上下文 ${count(info.used)} / ${count(info.size)} token${percent === undefined ? '' : ` · ${percent.toFixed(1)}%`}`);
    this.meter.hidden = !valid;
    this.meter.value = Math.min(percent ?? 0, 100);
    this.details.empty();
    const row = (label: string, value: string) => {
      const line = this.details.createDiv();
      line.createSpan({ text: label }); line.createSpan({ text: value });
    };
    row('模型', info.model ?? '等待 dsh 返回');
    if (info.provider) row('提供方', info.provider);
    row('已使用上下文（dsh 测量）', count(info.used));
    row('最长上下文', count(info.size));
    if (valid) row('剩余上下文', count(Math.max(0, info.size! - info.used!)));
    const tokens = info.tokens;
    if (tokens) {
      row('最近一次模型调用 · 非缓存输入', count(tokens.inputTokens));
      row('输出（含思考）', count(tokens.outputTokens));
      if (tokens.cacheReadTokens !== undefined) row('缓存读取', count(tokens.cacheReadTokens));
      if (tokens.cacheWriteTokens !== undefined) row('缓存写入', count(tokens.cacheWriteTokens));
      if (tokens.reasoningTokens !== undefined) row('其中思考', count(tokens.reasoningTokens));
      if (tokens.totalTokens !== undefined) row('本次调用总量', count(tokens.totalTokens));
    }
    if (info.cost) row('累计费用', `${info.cost.amount} ${info.cost.currency}`);
    if (info.measurement) {
      row('测量基准', ({ none: '尚无基准', estimated: '估算', usage: '模型返回用量' })[info.measurement.baseline] ?? info.measurement.baseline);
      row('基准 token', count(info.measurement.baselineTokens));
      row('当前内容估算', count(info.measurement.surfaceTokens));
      row('内容变化估算', count(info.measurement.surfaceDeltaTokens));
    }
    this.details.createEl('p', { text: '用量在 dsh 返回测量时更新；未返回的值显示未知。上下文占用与单次调用用量口径不同。' });
  }
}
