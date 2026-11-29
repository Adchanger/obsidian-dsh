export type RunPhase = 'preparing' | 'waiting' | 'thinking' | 'responding' | 'tool' | 'approval' | 'saving' | 'cancelling' | 'complete' | 'cancelled' | 'error' | 'timeout';
const LABELS: Record<RunPhase, string> = {
  preparing: '正在准备会话', waiting: '等待模型响应', thinking: '正在思考', responding: '正在生成回答',
  tool: '正在执行工具', approval: '等待你的确认', saving: '正在保存会话', cancelling: '正在停止',
  complete: '本轮已完成', cancelled: '本轮已停止', error: '本轮异常结束', timeout: '等待超时，已停止',
};
const TERMINAL = new Set<RunPhase>(['complete', 'cancelled', 'error', 'timeout']);

/** Persistent, accessible activity status; elapsed time alone never claims backend progress. */
export class RunStatus {
  private phase: RunPhase = 'preparing';
  private started = 0;
  private lastActivity = 0;
  private finished?: number;
  private timer?: ReturnType<typeof setInterval>;
  private readonly label: HTMLElement;
  private readonly clock: HTMLElement;
  constructor(private readonly host: HTMLElement) {
    host.className = 'dsh-run-status'; host.hidden = true;
    const dot = document.createElement('span'); dot.className = 'dsh-run-dot'; dot.setAttribute('aria-hidden', 'true');
    this.label = document.createElement('span'); this.label.setAttribute('role', 'status'); this.label.setAttribute('aria-live', 'polite');
    this.clock = document.createElement('span'); this.clock.className = 'dsh-run-clock';
    host.append(dot, this.label, this.clock);
  }
  start(): void {
    this.dispose(); this.started = this.lastActivity = Date.now(); this.finished = undefined;
    this.host.hidden = false; this.set('preparing');
    this.timer = setInterval(() => this.renderClock(), 1000);
  }
  set(phase: RunPhase, detail?: string): void {
    this.phase = phase;
    this.label.textContent = detail ? `${LABELS[phase]}：${detail}` : LABELS[phase];
    this.host.dataset.phase = phase;
    this.host.classList.toggle('is-running', !TERMINAL.has(phase));
    if (TERMINAL.has(phase)) { this.finished = Date.now(); this.dispose(); }
    this.renderClock();
  }
  activity(phase: RunPhase, detail?: string): void {
    if (this.finished !== undefined) return;
    this.lastActivity = Date.now(); this.set(phase, detail);
  }
  /** Hides the bar again, e.g. after the transcript is replaced by a new session. */
  reset(): void {
    this.dispose();
    this.started = 0;
    this.lastActivity = 0;
    this.finished = undefined;
    this.phase = 'preparing';
    this.host.hidden = true;
    this.host.classList.remove('is-running');
    delete this.host.dataset.phase;
    this.label.textContent = '';
    this.clock.textContent = '';
  }
  private renderClock(): void {
    const now = this.finished ?? Date.now();
    const elapsed = Math.max(0, Math.floor((now - this.started) / 1000));
    const idle = Math.max(0, Math.floor((now - this.lastActivity) / 1000));
    this.clock.textContent = `${elapsed} 秒${this.finished === undefined && idle >= 15 && this.phase !== 'approval'
      ? ` · ${idle} 秒未收到新输出` : ''}`;
  }
  dispose(): void { if (this.timer !== undefined) clearInterval(this.timer); this.timer = undefined; }
}
