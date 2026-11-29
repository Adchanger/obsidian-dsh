import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  files: new Set<string>(),
  versions: new Map<string, string>(),
  directories: new Map<string, string[]>(),
  calls: [] as Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }>,
  dsh: '',
}));
vi.mock('os', () => ({ homedir: () => '/home/test' }));
vi.mock('fs', () => ({ promises: {
  access: async (file: string) => { if (!mock.files.has(file)) throw new Error('ENOENT'); },
  stat: async () => ({ isDirectory: () => false }),
  readdir: async (directory: string) => mock.directories.get(directory) ?? [],
} }));
vi.mock('child_process', () => ({
  execFile: (file: string, args: string[], options: { env?: NodeJS.ProcessEnv },
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    mock.calls.push({ file, args, env: options.env });
    if (file === 'which' && args[0] === 'node') return callback(null, '/old/bin/node\n', '');
    if (file === 'which' && args[0] === 'dsh') return callback(mock.dsh ? null : new Error('missing'), mock.dsh, '');
    if (file === 'npx') return callback(null, '11.0.0', '');
    const version = mock.versions.get(file);
    return callback(version ? null : new Error('cannot execute'), version ?? '', '');
  },
}));

import { isSupportedNode, locateDsh, resolveNodeBinary, readDshVersion } from '../src/dsh/locator';

const options = { nodePath: '', dshPath: '', dshSourcePath: '', npmFallbackPackage: '@deepseek-ai/dsh', cwd: '/vault' };
function install(file: string, version: string) {
  mock.files.add(file);
  mock.versions.set(file, version);
}
beforeEach(() => {
  mock.files.clear(); mock.versions.clear(); mock.directories.clear(); mock.calls.length = 0; mock.dsh = '';
  vi.stubEnv('PATH', '/old/bin:/usr/bin:/bin');
});
afterEach(() => vi.unstubAllEnvs());

describe('external Node detection', () => {
  it.each([['v24.8.9', false], ['v24.9.0', true], ['v24.18.1', true], ['v25.0.0', true], ['v22.22.3', false]])
    ('checks the required version boundary: %s', (version, supported) => {
      expect(isSupportedNode(version)).toBe(supported);
    });

  it('skips the first PATH result when it is too old and uses a compatible install', async () => {
    install('/old/bin/node', 'v22.22.3');
    install('/opt/homebrew/bin/node', 'v22.22.3');
    install('/usr/local/bin/node', 'v24.14.0');
    expect(await resolveNodeBinary('')).toBe('/usr/local/bin/node');
  });

  it('looks beyond the first node on PATH', async () => {
    vi.stubEnv('PATH', '/old/bin:/new/bin:/usr/bin');
    install('/old/bin/node', 'v22.0.0'); install('/new/bin/node', 'v24.9.0');
    expect(await resolveNodeBinary('')).toBe('/new/bin/node');
  });

  it('finds nvm versions when the GUI PATH does not contain them', async () => {
    install('/old/bin/node', 'v22.22.3');
    mock.directories.set('/home/test/.nvm/versions/node', ['v24.9.0', 'v24.18.1', 'v22.15.0']);
    install('/home/test/.nvm/versions/node/v24.9.0/bin/node', 'v24.9.0');
    install('/home/test/.nvm/versions/node/v24.18.1/bin/node', 'v24.18.1');
    expect(await resolveNodeBinary('')).toBe('/home/test/.nvm/versions/node/v24.18.1/bin/node');
  });

  it('does not silently override an explicit incompatible or missing path', async () => {
    install('/old/bin/node', 'v22.22.3'); install('/usr/local/bin/node', 'v24.14.0');
    const old = await locateDsh({ ...options, nodePath: '/old/bin/node' });
    expect(old.spec).toBeNull(); expect(old.detail).toContain('/old/bin/node');
    const missing = await locateDsh({ ...options, nodePath: '/missing/node' });
    expect(missing.spec).toBeNull(); expect(missing.detail).toContain('路径不存在');
  });

  it('reports that only unsupported runtimes are installed', async () => {
    install('/old/bin/node', 'v22.22.3');
    const result = await locateDsh(options);
    expect(result.spec).toBeNull(); expect(result.detail).toContain('已跳过低版本');
  });

  it('skips binaries that exist but cannot execute', async () => {
    mock.files.add('/old/bin/node'); install('/usr/local/bin/node', 'v24.14.0');
    expect(await resolveNodeBinary('')).toBe('/usr/local/bin/node');
  });

  it('pins the selected Node on PATH for dsh executables and version probes', async () => {
    install('/old/bin/node', 'v22.22.3'); install('/usr/local/bin/node', 'v24.14.0');
    mock.dsh = '/old/bin/dsh';
    const result = await locateDsh(options);
    expect(result.spec?.command).toBe('/old/bin/dsh');
    expect(result.spec?.env?.PATH).toBe('/usr/local/bin:/old/bin:/usr/bin:/bin');
    expect(result.nodeVersion).toBe('v24.14.0');
    await readDshVersion(result.spec!);
    expect(mock.calls.at(-1)?.env?.PATH).toBe(result.spec?.env?.PATH);
  });

  it('uses the validated Node for JavaScript entries', async () => {
    install('/usr/local/bin/node', 'v24.14.0'); mock.files.add('/dsh/bin.js');
    const result = await locateDsh({ ...options, dshPath: '/dsh/bin.js' });
    expect(result.spec?.command).toBe('/usr/local/bin/node');
    expect(result.spec?.args).toEqual(['/dsh/bin.js']);
  });

  it('probes and launches npx with the same validated runtime', async () => {
    install('/old/bin/node', 'v22.22.3'); install('/usr/local/bin/node', 'v24.14.0');
    const result = await locateDsh(options);
    expect(result.spec?.command).toBe('npx');
    const probe = mock.calls.find(call => call.file === 'npx');
    expect(probe?.env?.PATH).toBe(result.spec?.env?.PATH);
    expect(probe?.env?.PATH?.split(':')[0]).toBe('/usr/local/bin');
  });
});
