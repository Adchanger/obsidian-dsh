import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface, type Interface } from 'readline';
import type { DshLaunchSpec } from './types';
import type { Logger } from '../util/logger';

export interface DshProcessOptions {
  spec: DshLaunchSpec;
  logger: Logger;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

const GRACEFUL_EXIT_MS = 3000;

/**
 * Owns the `dsh --profile acp` child process.
 *
 * stdout is reserved for ACP frames and is handed to the protocol layer;
 * stderr is line-split into the diagnostics ring buffer.
 */
export class DshProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stderrReader: Interface | null = null;
  private stopping = false;

  constructor(private readonly options: DshProcessOptions) {}

  get process(): ChildProcessWithoutNullStreams | null {
    return this.child;
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;

    const { spec, logger } = this.options;
    const argv = [...spec.args, '--profile', 'acp'];
    logger.info(`spawn ${spec.command} ${argv.join(' ')} (cwd=${spec.cwd})`);

    const child = spawn(spec.command, argv, {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        TERM: 'dumb',
        ...spec.env,
      },
    });

    this.child = child;

    this.stderrReader = createInterface({ input: child.stderr, crlfDelay: Infinity });
    this.stderrReader.on('line', (line) => {
      if (line.trim()) logger.pushRaw('dsh', line);
    });

    child.on('error', (error) => {
      logger.error('dsh 进程启动失败', error);
      this.cleanup();
    });

    child.on('exit', (code, signal) => {
      const expected = this.stopping;
      this.cleanup();
      if (expected) {
        logger.info(`dsh 已退出 (code=${code ?? 'null'})`);
      } else {
        logger.warn(`dsh 意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      }
      this.options.onExit?.(code, signal);
    });

    return child;
  }

  /** Sends SIGTERM, then SIGKILL if the child does not exit in time. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        resolve();
      }, GRACEFUL_EXIT_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.cleanup();
  }

  private cleanup(): void {
    this.stderrReader?.close();
    this.stderrReader = null;
    this.child = null;
  }
}
