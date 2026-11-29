import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const vault = process.env.DSH_VAULT;
if (!vault) {
  console.error('请先设置 DSH_VAULT 为你的 vault 绝对路径，例如：\n  DSH_VAULT=/path/to/vault npm run deploy');
  process.exit(1);
}
const target = path.join(vault, '.obsidian', 'plugins', 'obsidian-dsh');

await mkdir(target, { recursive: true });
for (const file of ['main.js', 'manifest.json', 'styles.css', 'harness-bridge.mjs']) {
  await copyFile(path.join(repoRoot, file), path.join(target, file));
}
process.stdout.write(`deployed to ${target}\n`);
