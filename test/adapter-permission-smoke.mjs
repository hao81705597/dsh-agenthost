// Permission regression proof for the AgentHost model adapter.
// Run: node test/adapter-permission-smoke.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostModelAdapter } from '../lib/model-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, 'fake-acp-permission.mjs');
const human = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, id: 'u1' });

async function run(label, config) {
  const adapter = new AgentHostModelAdapter({ config: { doubaoEntry: fake, ...config } });
  const events = [];
  try {
    for await (const event of adapter.stream({
      provider: 'agenthost-doubao', model: 'fake-model', sessionId: `permission-${label}`,
      messages: [human('请列出当前目录的文件')],
    })) events.push(event);
  } finally {
    adapter.dispose();
  }
  return events;
}

{
  const events = await run('denied', { allow_nested_tools: false });
  const text = events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
  assert.match(text, /没有执行任何本地操作/);
  assert.match(text, /allow_nested_tools: true/);
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  console.log('PASS default policy explains the rejected tool as a normal reply');
}

{
  const events = await run('allowed', { allow_nested_tools: true });
  const text = events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
  assert.equal(text, '工具已获准执行。');
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  console.log('PASS opt-in policy permits the tool and returns its answer');
}

console.log('done');
