// Offline integration check against a local, built dsh checkout. All writes stay in a temporary vault.
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const source = process.env.DSH_SOURCE;
if (!source) {
  console.error('请先设置 DSH_SOURCE 为 deepseek-harness 仓库路径，例如：\n  DSH_SOURCE=/path/to/deepseek-harness node scripts/smoke-live.mjs');
  process.exit(1);
}
const temporary = await mkdtemp(join(tmpdir(), 'obsidian-dsh-live-'));
const vault = join(temporary, 'vault');
await mkdir(vault);
let child;
let client;
try {
  await build({ entryPoints: ['src/dsh/acp-client.ts'], bundle: true, platform: 'node', format: 'esm', outfile: join(temporary, 'client.mjs') });
  const fixture = join(temporary, 'fixture.mjs');
  await writeFile(fixture, `
import { LlmAdapter } from ${JSON.stringify(pathToFileURL(join(source, 'packages/llm/llm/lib/index.js')).href)};
class Fixture extends LlmAdapter {
  providerInfo(id) { return { id, name: 'Offline fixture' }; }
  async listModels(provider) { return [{ provider, id: 'demo', name: 'Demo', inputModalities: ['text'] }]; }
  async resolveModel(provider, model) { return { provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 8192 } }; }
  async *stream(options) {
    const current = options.messages.slice(options.messages.findLastIndex(m => m.role === 'user' && m.source?.kind === 'user'));
    const written = current.some(m => m.role === 'tool');
    const wait = () => new Promise(resolve => setTimeout(resolve, 250));
    if (!written) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      const args = JSON.stringify({ file_path: 'streamed.md', content: '# Title\\nStreamed document body\\n' });
      for (let i = 0; i < args.length; i += 12) {
        yield { type: 'tool-call-delta', index: 0, id: 'write-fixture', name: 'write', argumentsDelta: args.slice(i, i + 12) };
        await wait();
      }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'write-fixture', name: 'write', arguments: args } };
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      for (const text of ['First ', 'second ', 'third.']) {
        yield { type: 'text-delta', index: 0, text }; await wait();
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'First second third.' } };
      yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 12, cacheReadTokens: 8, reasoningTokens: 2, totalTokens: 60 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
}
export const name = 'obsidian-offline-fixture';
export const inject = ['llm'];
export function apply(ctx) { ctx.llm.registerAdapter(['offline-fixture'], new Fixture()); }
`);
  const patch = join(temporary, 'smoke.patch.json');
  await writeFile(patch, JSON.stringify([
    { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', disabled: true },
    { id: 'acp', name: '@deepseek-ai/dsh-acp', config: { provider: 'offline-fixture', model: 'demo' } },
    { id: 'session-persistence-jsonl', name: '@deepseek-ai/dsh-session-persistence-jsonl', config: { root: join(temporary, 'sessions'), compression: 'none' } },
    { insert: [{ id: 'offline-fixture', name: fixture }, { id: 'obsidian-history', name: resolve('harness-bridge.mjs'), config: { vaultPath: vault, live: true } }] },
  ]));
  child = spawn(process.execPath, [join(source, 'apps/cli/lib/bin.js'), '--profile', 'acp', '--patch', patch], {
    cwd: vault, stdio: 'pipe', env: { ...process.env, DSH_HOME: join(temporary, 'home'), DSH_TELEMETRY_DISABLED: '1' },
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-12000); });
  const { AcpClient } = await import(pathToFileURL(join(temporary, 'client.mjs')).href);
  client = AcpClient.create({ child, promptTimeoutMs: 15000, approvalHandler: async req => req.options.find(o => o.kind === 'allow_once')?.optionId ?? null });
  const watchdog = setTimeout(() => child.kill('SIGTERM'), 25000);
  try {
    await client.initialize();
    const { sessionId } = await client.newSession(vault);
    const events = [];
    let finished = false;
    const began = Date.now();
    client.onEvent(event => events.push({ event, time: Date.now() - began, finished }));
    const stop = await client.prompt(sessionId, [{ type: 'text', text: 'Write streamed.md, then answer.' }]);
    finished = true;
    assert.equal(stop, 'end_turn');
    const text = events.filter(x => x.event.type === 'message-delta');
    const previews = events.filter(x => x.event.type === 'tool-update' && x.event.preparing);
    assert.deepEqual(text.map(x => x.event.text), ['First ', 'second ', 'third.']);
    assert.ok(text[2].time - text[0].time >= 300, 'text must arrive across time, not in one committed batch');
    assert.ok(previews.length >= 3 && previews.every(x => !x.finished));
    assert.ok(events.some(x => x.event.type === 'usage' && x.event.size === 8192 && x.event.used > 0));
    assert.equal(await readFile(join(vault, 'streamed.md'), 'utf8'), '# Title\nStreamed document body\n');
    await client.closeSession(sessionId);
    console.log(JSON.stringify({ result: 'passed', textChunks: text.length, documentPreviews: previews.length,
      textSpanMs: text.at(-1).time - text[0].time, contextWindow: 8192, writtenFileVerified: true }));
  } catch (error) {
    throw new Error(`${error.message}\n${stderr}`, { cause: error });
  } finally { clearTimeout(watchdog); }
} finally {
  client?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited; clearTimeout(timer);
  }
  await rm(temporary, { recursive: true, force: true });
}
