import esbuild from 'esbuild';
import process from 'node:process';

const banner = `/*
obsidian-dsh — DeepSeek Harness bridge for Obsidian.
Bundled with esbuild. Do not edit main.js by hand.
*/`;

const prod = process.argv[2] === 'production';

const external = [
  'obsidian',
  '@codemirror/view',
  '@codemirror/state',
  'electron',
  'child_process',
  'fs',
  'path',
  'os',
  'crypto',
  'util',
  'events',
  'stream',
  'readline',
  'url',
  'http',
  'https',
  'zlib',
  'assert',
  'buffer',
  'process',
  'tty',
  'net',
  'node:*',
];

const context = await esbuild.context({
  banner: { js: banner },
  entryPoints: ['src/main.ts'],
  bundle: true,
  external,
  format: 'cjs',
  target: 'es2022',
  platform: 'node',
  logLevel: 'info',
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  outfile: 'main.js',
  minify: prod,
});

const bridge = await esbuild.context({
  entryPoints: ['src/dsh/harness-bridge.ts'], bundle: true, platform: 'node',
  target: 'node24', format: 'esm', outfile: 'harness-bridge.mjs', minify: prod,
});

if (prod) {
  await bridge.rebuild();
  await bridge.dispose();
  await context.rebuild();
  await context.dispose();
  process.stdout.write('built main.js (production)\n');
} else {
  await context.watch();
  await bridge.watch();
  process.stdout.write('watching src/ -> main.js\n');
}
