// Model-adapter smoke test. Run with DSH's Electron-as-Node runtime:
//   $env:ELECTRON_RUN_AS_NODE='1'; & 'D:\DeepSeek Harness\DeepSeek Harness.exe' test\model-adapter-smoke.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostModelAdapter } from '../lib/model-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const adapter = new AgentHostModelAdapter({ dataDir: path.join(here, '..', '.scratch', 'adapter-smoke') });
const cases = [
  { provider: 'agenthost-doubao', model: 'seed-2-2-preview', text: '只回复 ADAPTER_OK，不要使用任何工具。' },
  { provider: 'agenthost-workbuddy', model: 'hy4.1-flash', text: '只回复 ADAPTER_WB_OK，不要使用任何工具。' },
  { provider: 'agenthost-workbuddy-cn', model: 'fast-model', text: '只回复 ADAPTER_CN_OK，不要使用任何工具。' },
];
let failed = false;
try {
  for (const item of cases) {
    const events = [];
    const started = Date.now();
    try {
      for await (const chunk of adapter.stream({
        provider: item.provider,
        model: item.model,
        sessionId: `adapter-smoke-${item.provider}`,
        messages: [{ role: 'user', content: [{ type: 'text', text: item.text }] }],
        reasoningEffort: 'high',
        signal: new AbortController().signal,
      })) {
        events.push(chunk);
      }
      const text = events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('');
      const finish = events.find((event) => event.type === 'finish');
      console.log(`\n===== ${item.provider} (${Date.now() - started}ms) =====`);
      console.log('events:', events.map((event) => event.type).join(','));
      console.log('text:', text.trim());
      console.log('finish:', JSON.stringify(finish?.reason));
      if (!text.trim() || finish?.reason?.kind !== 'stop') failed = true;
    } catch (error) {
      failed = true;
      console.log(`\n===== ${item.provider} FAILED =====`);
      console.log(error?.stack || String(error));
    }
  }
} finally {
  adapter.dispose();
}
process.exit(failed ? 1 : 0);
