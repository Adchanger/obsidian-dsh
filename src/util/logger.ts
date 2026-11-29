export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

const RING_SIZE = 500;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const REDACTIONS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***'],
  [/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***'],
  [/(["']?(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, '$1***'],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Small leveled logger with a ring buffer used by the diagnostics panel.
 * Everything written here is redacted; credentials must never reach the UI.
 */
export class Logger {
  private readonly ring: string[] = [];
  private level: LogLevel;

  constructor(level: LogLevel = 'info') {
    this.level = level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  debug(message: string, ...rest: unknown[]): void {
    this.write('debug', message, rest);
  }

  info(message: string, ...rest: unknown[]): void {
    this.write('info', message, rest);
  }

  warn(message: string, ...rest: unknown[]): void {
    this.write('warn', message, rest);
  }

  error(message: string, ...rest: unknown[]): void {
    this.write('error', message, rest);
  }

  /** Appends pre-formatted child-process output (already redacted by the caller). */
  pushRaw(source: string, line: string): void {
    this.append(`[${source}] ${line}`);
  }

  /** Newest-last snapshot of buffered lines. */
  snapshot(limit = RING_SIZE): string[] {
    return this.ring.slice(Math.max(0, this.ring.length - limit));
  }

  clear(): void {
    this.ring.length = 0;
  }

  private write(level: LogLevel, message: string, rest: unknown[]): void {
    const suffix = rest.length > 0 ? ` ${rest.map(formatArg).join(' ')}` : '';
    const line = redact(`${message}${suffix}`);
    const stamped = `${new Date().toISOString()} ${level.toUpperCase()} ${line}`;
    this.append(stamped);

    if (LEVEL_WEIGHT[level] <= LEVEL_WEIGHT[this.level]) {
      const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      sink(`[obsidian-dsh] ${line}`);
    }
  }

  private append(line: string): void {
    this.ring.push(line);
    if (this.ring.length > RING_SIZE) {
      this.ring.splice(0, this.ring.length - RING_SIZE);
    }
  }
}

function formatArg(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const logger = new Logger();
