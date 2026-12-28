// Context-window selection and prewarm adoption regression proof.
// Run: node test/adapter-context-prewarm-smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostModelAdapter } from '../lib/model-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, 'fake-acp-context.mjs');
const dataDir = path.resolve(here, '..', '.scratch', 'context-prewarm-data');
fs.rmSync(dataDir, { recursive: true, force: true });

const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const assistant = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] });

async function collect(adapter, sessionId, messages, model = 'model-a') {
  const events = [];
  for await (const event of adapter.stream({
    provider: 'agenthost-doubao', model, reasoningEffort: 'medium', sessionId, messages,
  })) events.push(event);
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  return events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
}

async function waitFor(predicate, timeoutMs = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

const config = (extra = {}) => ({ doubaoEntry: fake, keepalive_ms: 60000, idle_timeout_ms: 0, prewarm_ms: 60000, ...extra });

{
  const adapter = new AgentHostModelAdapter({ config: config(), dataDir });
  try {
    const initial = adapter.peekContext('agenthost-doubao', 'model-a');
    assert.equal(initial.supported, false);
    assert.equal(initial.reason, 'unprobed');

    const probed = await adapter.getContextInfo('agenthost-doubao', 'model-a');
    assert.equal(probed.supported, true);
    assert.deepEqual(probed.options.map((item) => item.value), [300000, 600000, 1000000]);
    assert.equal(probed.currentValue, 300000);
    assert.equal(probed.preference, null);
    assert.equal((await adapter.resolveModel('agenthost-doubao', 'model-a')).context.contextWindow, 300000);

    const chosen = await adapter.setContextPreference('agenthost-doubao', 'model-a', 1000000);
    assert.equal(chosen.preference, 1000000);
    assert.equal(chosen.preferenceValid, true);
    assert.equal(chosen.currentValue, 1000000);
    assert.equal(chosen.contextWindow, 1000000);
    assert.equal((await adapter.resolveModel('agenthost-doubao', 'model-a')).context.contextWindow, 1000000);

    const first = await collect(adapter, 'context-smoke', [user('u1', 'first')]);
    assert.match(first, /model=model-a effort=medium context=1000000/);
    assert.match(first, /prompt=first/);

    const second = await collect(adapter, 'context-smoke', [user('u1', 'first'), assistant('a1', first), user('u2', 'second')], 'model-b');
    assert.match(second, /model=model-b effort=medium context=128000/);
    assert.doesNotMatch(second, /prompt=first/);

    const probedB = await adapter.getContextInfo('agenthost-doubao', 'model-b');
    assert.deepEqual(probedB.options.map((item) => item.value), [128000, 256000]);
    assert.equal(probedB.preference, 1000000);
    assert.equal(probedB.preferenceValid, false);
    assert.equal(probedB.contextWindow, 128000);
    await assert.rejects(() => adapter.setContextPreference('agenthost-doubao', 'model-b', 999), /不支持的上下文大小/);

    const cleared = await adapter.setContextPreference('agenthost-doubao', 'model-b', null);
    assert.equal(cleared.preference, null);
    assert.equal(cleared.contextWindow, 128000);
    assert.equal((await adapter.resolveModel('agenthost-doubao', 'model-b')).context.contextWindow, 128000);
    console.log('PASS context options probe, preference, model-specific fallback and clearing');
  } finally {
    adapter.dispose();
  }
}

{
  const adapter = new AgentHostModelAdapter({ config: config(), dataDir });
  try {
    const result = await adapter.prewarm('agenthost-doubao', 'model-a');
    assert.equal(result.ok, true);
    const entry = adapter.prewarmed.get('doubao');
    assert.ok(entry?.acp?.isAlive(), 'prewarmed process should be alive');
    const prewarmedAcp = entry.acp;

    const first = await collect(adapter, 'prewarm-smoke', [user('u1', 'hello')]);
    assert.match(first, /count=1/);
    assert.equal(adapter.prewarmed.has('doubao'), false, 'prewarmed process should be consumed');
    assert.equal(adapter.connections.get('prewarm-smoke')?.acp, prewarmedAcp, 'first prompt should adopt the prewarmed process');

    const skipped = await adapter.prewarm('agenthost-doubao', 'model-a');
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, 'warm', 'an active warm connection should make prewarm a no-op');
    console.log('PASS prewarm adopts its process on first prompt and skips while warm');
  } finally {
    adapter.dispose();
  }
}

{
  const adapter = new AgentHostModelAdapter({ config: config({ prewarm_ms: 150 }), dataDir });
  try {
    const result = await adapter.prewarm('agenthost-doubao', 'model-a');
    assert.equal(result.ok, true);
    const entry = adapter.prewarmed.get('doubao');
    assert.ok(entry?.acp?.isAlive());
    assert.ok(await waitFor(() => !adapter.prewarmed.has('doubao') && !entry.acp.isAlive()), 'unused prewarm process should close after its TTL');
    console.log('PASS unused prewarm process closes after TTL');
  } finally {
    adapter.dispose();
  }
}

console.log('done');
