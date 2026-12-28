// Warm-process regression proof for the AgentHost model adapter.
// Run: node test/adapter-keepalive-smoke.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostModelAdapter } from '../lib/model-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, 'fake-acp-keepalive.mjs');
const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const assistant = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] });

async function collect(adapter, sessionId, messages) {
  const events = [];
  for await (const event of adapter.stream({
    provider: 'agenthost-doubao', model: 'fake-model', reasoningEffort: 'medium', sessionId, messages,
  })) events.push(event);
  const text = events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  return text;
}

async function waitFor(predicate, timeoutMs = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return false;
}

{
  const adapter = new AgentHostModelAdapter({ config: { doubaoEntry: fake, keepalive_ms: 60000, idle_timeout_ms: 0 }, dataDir: '.scratch/keepalive-data' });
  try {
    const sessionId = 'keepalive-smoke';
    const first = await collect(adapter, sessionId, [user('u1', 'first')]);
    const firstPid = /pid=(\d+)/.exec(first)?.[1];
    assert.ok(firstPid, `missing pid in ${first}`);
    assert.match(first, /count=1/);
    assert.equal(adapter.sessions.get(sessionId)?.engine, 'doubao');
    const warm = adapter.connections.get(sessionId);
    assert.ok(warm?.acp?.isAlive(), 'connection should stay warm after a completed turn');

    const second = await collect(adapter, sessionId, [user('u1', 'first'), assistant('a1', first), user('u2', 'second')]);
    assert.match(second, new RegExp(`pid=${firstPid} count=2`));
    assert.doesNotMatch(second, /prompt=first/);
    assert.match(second, /prompt=second/);
    assert.equal(adapter.connections.get(sessionId)?.acp, warm.acp, 'second turn should reuse the same ACP process');
    console.log(`PASS warm process reused pid=${firstPid} across two prompts`);
  } finally {
    adapter.dispose();
  }
}

{
  const adapter = new AgentHostModelAdapter({ config: { doubaoEntry: fake, keepalive_ms: 120, idle_timeout_ms: 0 }, dataDir: '.scratch/keepalive-data' });
  const sessionId = 'keepalive-idle';
  const first = await collect(adapter, sessionId, [user('u1', 'idle')]);
  const warm = adapter.connections.get(sessionId);
  assert.ok(warm?.acp?.isAlive());
  assert.ok(await waitFor(() => !adapter.connections.has(sessionId) && !warm.acp.isAlive()), 'idle connection should close itself');
  assert.equal(adapter.sessions.has(sessionId), true, 'mapping survives so the next turn can load the ACP session');
  const second = await collect(adapter, sessionId, [user('u1', 'idle'), assistant('a1', first), user('u2', 'wake')]);
  assert.match(second, /count=1/);
  assert.notEqual(/pid=(\d+)/.exec(second)?.[1], /pid=(\d+)/.exec(first)?.[1]);
  console.log('PASS idle connection closed and next turn loaded a fresh process');
  adapter.dispose();
}

{
  const adapter = new AgentHostModelAdapter({ config: { doubaoEntry: fake, keepalive_ms: 60000, idle_timeout_ms: 0 }, dataDir: '.scratch/keepalive-data' });
  try {
    const sessionId = 'keepalive-image';
    const text = await collect(adapter, sessionId, [{
      id: 'u1', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '看图' }, { type: 'image', data: 'abc', mimeType: 'image/png' }],
    }]);
    assert.match(text, /cannot view images/);
    console.log('PASS image-only input produces an explicit capability notice');
  } finally {
    adapter.dispose();
  }
}

console.log('done');
