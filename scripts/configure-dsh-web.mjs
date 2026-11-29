// Install only the web-side history registration plugin; preserve all existing profile settings.
import { readFile, writeFile, copyFile, mkdir, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
const vault = process.env.DSH_VAULT;
if (!vault) {
  console.error('请先设置 DSH_VAULT 为你的 vault 绝对路径，例如：\n  DSH_VAULT=/path/to/vault node scripts/configure-dsh-web.mjs');
  process.exit(1);
}
const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh');
const module = path.join(vault, '.obsidian/plugins/obsidian-dsh/harness-bridge.mjs');
await access(module);
const profile = path.join(home, 'profiles/web');
await mkdir(profile, { recursive: true });
const target = path.join(profile, 'cordis.patch.yml');
let original = '';
try { original = await readFile(target, 'utf8'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const start = '# BEGIN obsidian-dsh history';
const end = '# END obsidian-dsh history';
const pattern = /# BEGIN obsidian-dsh history[\s\S]*?# END obsidian-dsh history\n?/g;
const without = original.replace(pattern, '');
const content = without.split('\n').filter(line => line.trim() !== '[]').join('\n').trimEnd();
const block = `${start}\n- insert:\n    - id: obsidian-history\n      name: ${JSON.stringify(module)}\n      config:\n        vaultPath: ${JSON.stringify(vault)}\n        web: true\n${end}\n`;
const next = `${content}\n${block}`;
if (next !== original) {
  if (original) await copyFile(target, `${target}.obsidian-backup-${Date.now()}`);
  await writeFile(target, next);
}
console.log(`已配置 dsh web 会话登记：${target}`);
