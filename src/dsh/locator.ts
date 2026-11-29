import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DshLaunchSpec } from './types';
import { logger } from '../util/logger';

export interface LocateOptions {
  dshPath: string;
  dshSourcePath: string;
  nodePath: string;
  npmFallbackPackage: string;
  cwd: string;
}

export const MIN_NODE = { major: 24, minor: 9 } as const;

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], timeoutMs = 5000, env?: NodeJS.ProcessEnv): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, env }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException).code === 'number'
        ? (error as NodeJS.ErrnoException).code as unknown as number
        : error
          ? 1
          : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export function parseNodeVersion(raw: string): { major: number; minor: number } | null {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function isSupportedNode(raw: string): boolean {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  if (parsed.major > MIN_NODE.major) return true;
  return parsed.major === MIN_NODE.major && parsed.minor >= MIN_NODE.minor;
}

/** Honor explicit paths; auto-detection must skip installed but incompatible runtimes. */
export async function resolveNodeBinary(configured: string): Promise<string | null> {
  const explicit = configured.trim();
  if (explicit) {
    const target = expandHome(explicit);
    if (await exists(target)) return target;
    logger.warn(`配置的 Node 路径不存在: ${explicit}`);
    return null;
  }

  const probe = await run(process.platform === 'win32' ? 'where' : 'which', ['node']);
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [
    ...(probe.code === 0 ? probe.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []),
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
      .map(directory => path.join(directory, executable)),
    path.join('/opt/homebrew/opt/node@24/bin', 'node'),
    path.join('/opt/homebrew/bin', 'node'),
    path.join('/usr/local/opt/node@24/bin', 'node'),
    path.join('/usr/local/bin', 'node'),
  ];
  const checked = new Set<string>();
  const findSupported = async (paths: string[]): Promise<string | null> => {
    for (const candidate of paths) {
      if (checked.has(candidate)) continue;
      checked.add(candidate);
      if (!(await exists(candidate))) continue;
      const version = await run(candidate, ['--version']);
      if (version.code === 0 && isSupportedNode(version.stdout)) return candidate;
      logger.debug(`跳过不兼容的 Node：${candidate} (${version.stdout.trim() || '无法运行'})`);
    }
    return null;
  };
  const onPath = await findSupported(candidates);
  if (onPath) return onPath;

  // GUI applications often do not inherit shell initialization (nvm/fnm/local Node).
  const home = os.homedir();
  const roots = [
    { directory: path.join(home, '.nvm', 'versions', 'node'), suffix: ['bin', executable] },
    { directory: path.join(home, '.local', 'share', 'fnm', 'node-versions'), suffix: ['installation', 'bin', executable] },
    { directory: path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), suffix: ['installation', 'bin', executable] },
    { directory: path.join(home, '.volta', 'tools', 'image', 'node'), suffix: ['bin', executable] },
    { directory: path.join(home, 'local'), suffix: ['bin', executable] },
  ];
  for (const root of roots) {
    const entries = await fs.readdir(root.directory).catch(() => [] as string[]);
    const paths = entries.filter(entry => /^(?:node-)?v?\d+\.\d+\.\d+/.test(entry))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(entry => path.join(root.directory, entry, ...root.suffix));
    const found = await findSupported(paths);
    if (found) return found;
  }
  return null;
}

/** Make env-node shebangs, npx and tools launched by harness use the validated runtime too. */
export function nodeEnvironment(node: string): Record<string, string> {
  return { PATH: [path.dirname(node), process.env.PATH ?? ''].filter(Boolean).join(path.delimiter) };
}

async function whichDsh(env: NodeJS.ProcessEnv): Promise<string | null> {
  const probe = await run(process.platform === 'win32' ? 'where' : 'which', ['dsh'], 5000, env);
  const first = probe.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return probe.code === 0 && first ? first : null;
}

async function binFromSourceTree(sourceRoot: string): Promise<string | null> {
  const root = expandHome(sourceRoot.trim());
  if (!root) return null;
  const candidates = [
    path.join(root, 'apps', 'cli', 'lib', 'bin.js'),
    path.join(root, 'apps', 'cli', 'lib', 'bin.mjs'),
    path.join(root, 'lib', 'bin.js'),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

/** Resolves the CLI entry inside an installed npm package, honoring its `bin` field. */
async function binFromPackage(packageRoot: string): Promise<string | null> {
  const candidates = [
    'apps/cli/lib/bin.js', 'apps/cli/lib/bin.mjs', 'lib/bin.js', 'bin/dsh.js', 'dist/bin.js',
  ];
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const declared = typeof manifest.bin === 'string'
      ? manifest.bin
      : manifest.bin?.dsh ?? (manifest.bin ? Object.values(manifest.bin)[0] : undefined);
    if (declared) candidates.unshift(declared);
  } catch {
    // No readable manifest: keep probing the standard layout.
  }
  for (const candidate of candidates) {
    const resolved = path.join(packageRoot, candidate);
    if (await exists(resolved)) return resolved;
  }
  return null;
}

/** Global `node_modules` roots: npm's own answer first, then common install layouts. */
async function globalPackageRoots(node: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const roots = new Set<string>();
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const probe = await run(npm, ['root', '-g'], 8000, env);
  if (probe.code === 0) {
    for (const line of probe.stdout.split(/\r?\n/)) {
      if (line.trim()) roots.add(line.trim());
    }
  }
  const home = os.homedir();
  const nodeDir = path.dirname(node);
  for (const root of [
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
    path.join(home, '.npm-global', 'lib', 'node_modules'),
    path.join(home, '.local', 'share', 'pnpm', 'global', '5', 'node_modules'),
    path.join(home, 'Library', 'pnpm', 'global', '5', 'node_modules'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules'),
  ]) {
    roots.add(root);
  }
  return [...roots];
}

async function globalDshBin(packageName: string, node: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const trimmed = packageName.trim();
  if (!trimmed) return null;
  for (const root of await globalPackageRoots(node, env)) {
    const bin = await binFromPackage(path.join(root, trimmed));
    if (bin) return bin;
  }
  return null;
}

/**
 * Turns a user-supplied path into a launch spec. Accepts an executable,
 * a bin.js entry, or a checkout directory.
 */
async function specFromPath(raw: string, node: string, cwd: string): Promise<DshLaunchSpec | null> {
  const target = expandHome(raw.trim());
  if (!target) return null;

  if (await isDirectory(target)) {
    const bin = await binFromSourceTree(target) ?? await binFromPackage(target);
    return bin === null ? null : { command: node, args: [bin], cwd, source: `目录: ${target}` };
  }
  if (!(await exists(target))) return null;

  if (target.endsWith('.js') || target.endsWith('.mjs') || target.endsWith('.cjs')) {
    return { command: node, args: [target], cwd, source: `入口: ${target}` };
  }
  return { command: target, args: [], cwd, source: `可执行: ${target}` };
}

export interface LocateResult {
  spec: DshLaunchSpec | null;
  nodeVersion: string | null;
  /** Concrete path that was detected, so the settings UI can persist it. */
  detectedPath: string | null;
  /** Human readable reason used by diagnostics when detection fails. */
  detail: string;
}

/**
 * Detection order: explicit setting -> PATH -> global npm -> local source checkout -> npx fallback.
 * Never throws: callers render `detail` instead.
 */
export async function locateDsh(options: LocateOptions): Promise<LocateResult> {
  const node = await resolveNodeBinary(options.nodePath);
  const nodeVersion = node === null ? null : (await run(node, ['--version'])).stdout.trim();

  if (node === null) {
    return { spec: null, nodeVersion: null, detectedPath: null, detail: options.nodePath.trim()
      ? `配置的 Node 路径不存在：${options.nodePath}。请指定 Node >= 24.9 的可执行文件，或清空路径以自动探测。`
      : '未找到可用的 Node >= 24.9；已跳过低版本。请安装新版本或在设置中指定 Node 路径。' };
  }
  if (!isSupportedNode(nodeVersion ?? '')) {
    return {
      spec: null,
      nodeVersion,
      detectedPath: null,
      detail: `配置的 Node 不可用或版本过低 (${nodeVersion || '未知'})：${node}。dsh 需要 >= ${MIN_NODE.major}.${MIN_NODE.minor}，请更换路径或清空以自动探测。`,
    };
  }

  const env = nodeEnvironment(node);
  const probeEnv = { ...process.env, ...env };

  if (options.dshPath.trim()) {
    const spec = await specFromPath(options.dshPath, node, options.cwd);
    if (spec) {
      return {
        spec: { ...spec, env },
        nodeVersion,
        detectedPath: expandHome(options.dshPath.trim()),
        detail: `使用配置路径 (${spec.source}) · Node ${nodeVersion}`,
      };
    }
    logger.warn(`配置的 dsh 路径不可用: ${options.dshPath}`);
  }

  const onPath = await whichDsh(probeEnv);
  if (onPath) {
    return {
      spec: { command: onPath, args: [], cwd: options.cwd, source: `PATH: ${onPath}`, env },
      nodeVersion,
      detectedPath: onPath,
      detail: `使用 PATH 中的 dsh (${onPath}) · Node ${nodeVersion}`,
    };
  }

  const globalBin = await globalDshBin(options.npmFallbackPackage, node, probeEnv);
  if (globalBin) {
    return {
      spec: { command: node, args: [globalBin], cwd: options.cwd, source: `全局安装: ${globalBin}`, env },
      nodeVersion,
      detectedPath: globalBin,
      detail: `使用全局安装的 dsh (${globalBin}) · Node ${nodeVersion}`,
    };
  }

  const sourceBin = await binFromSourceTree(options.dshSourcePath);
  if (sourceBin) {
    return {
      spec: { command: node, args: [sourceBin], cwd: options.cwd, source: `源码: ${sourceBin}`, env },
      nodeVersion,
      detectedPath: sourceBin,
      detail: `使用本地源码 (${sourceBin}) · Node ${nodeVersion}`,
    };
  }

  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const npxProbe = await run(npx, ['--version'], 5000, probeEnv);
  if (npxProbe.code === 0) {
    return {
      spec: {
        command: npx,
        args: ['-y', options.npmFallbackPackage],
        cwd: options.cwd,
        source: `npx: ${options.npmFallbackPackage}`,
        env,
      },
      nodeVersion,
      detectedPath: null,
      detail: `未找到本地 dsh，将尝试 npx ${options.npmFallbackPackage}（首次启动较慢）`,
    };
  }

  return {
    spec: null,
    nodeVersion,
    detectedPath: null,
    detail: `未找到 dsh：请安装 ${options.npmFallbackPackage}，或在设置中指定 dsh 路径`,
  };
}

/** Reads `dsh --version` output. Returns 'unknown' when the CLI does not support the flag. */
export async function readDshVersion(spec: DshLaunchSpec): Promise<string> {
  const probe = await run(spec.command, [...spec.args, '--version'], 8000, { ...process.env, ...spec.env });
  const text = `${probe.stdout}${probe.stderr}`.trim();
  const match = /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(text);
  return match ? match[0] : 'unknown';
}
