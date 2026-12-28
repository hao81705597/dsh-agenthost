// Abort/idle-timeout proof for the AgentHost model adapter.
// Run with Electron as Node:
//   ELECTRON_RUN_AS_NODE=1 "<DSH exe>" test/adapter-abort-smoke.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostModelAdapter } from '../lib/model-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.resolve(here, '../.scratch/fake-acp-stuck.mjs');
const human = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, id: 'u1' });

async function run({ label, idleTimeout, abortAfter, expected }) {
  const adapter = new AgentHostModelAdapter({ config: { doubaoEntry: fake, ...(idleTimeout !== undefined ? { idle_timeout_ms: idleTimeout } : {}) } });
  const controller = new AbortController();
  const started = Date.now();
  let timer;
  if (abortAfter) timer = setTimeout(() => controller.abort(), abortAfter);
  let error = null;
  try {
    for await (const event of adapter.stream({
      provider: 'agenthost-doubao', model: 'fake-model', sessionId: 'abort-smoke', messages: [human('hello')],
      signal: controller.signal,
    })) void event;
  } catch (caught) {
    error = caught;
  } finally {
    clearTimeout(timer);
  }
  const elapsed = Date.now() - started;
  const ok = Boolean(error) && expected.test(error.message) && elapsed < 2500;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label} elapsed=${elapsed}ms error=${error?.name}: ${error?.message}`);
  if (!ok) process.exitCode = 1;
}

await run({ label: 'user abort wakes a stuck stream', abortAfter: 200, expected: /请求已取消/ });
await run({ label: 'idle watchdog cancels a stuck stream', idleTimeout: 300, expected: /秒内没有任何输出或进度/ });
console.log('done');
