// Native ACP smoke test. Run with DSH's Electron-as-Node runtime:
//   $env:ELECTRON_RUN_AS_NODE='1'; & 'D:\DeepSeek Harness\DeepSeek Harness.exe' test\native-smoke.mjs doubao
// Optional second arg: "message-only" to skip the first turn.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHostManager } from '../lib/manager.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const agent = process.argv[2] || 'doubao';
const cwd = path.resolve(here, '..');
const manager = new AgentHostManager({
  dataDir: path.join(cwd, '.scratch', `native-smoke-${agent}`),
  warn: (message) => console.error(message),
});

function show(label, text) {
  console.log(`\n===== ${label} =====`);
  console.log(text);
}

try {
  show('engines', manager.engines());
  const args = {
    agent,
    prompt: '请记住数字 47。只回复 OK，不要使用任何工具。',
    cwd,
  };
  if (agent === 'doubao') Object.assign(args, { model: 'seed-2-2-preview', effort: 'high', permission: 'full' });
  if (agent === 'workbuddy') Object.assign(args, { model: 'hy4.1-flash', effort: 'high', permission: 'full' });
  if (agent === 'workbuddy-cn') Object.assign(args, { model: 'fast-model', effort: 'high', permission: 'full' });
  const thread = manager.delegate(args, { agent: { cwd } });
  show('delegate', manager.formatThreadBrief(thread, '已启动线程'));
  const first = await manager.check(thread.id, 30);
  show('first check', first);
  if (thread.status !== 'done') {
    show('first turn failed', manager.formatThreadBrief(thread, '线程'));
    process.exitCode = 2;
  } else {
    const follow = manager.message({
      thread_id: thread.id,
      prompt: '刚才让你记住的数字是多少？只回复那个数字，不要使用任何工具。',
    });
    show('message', manager.formatThreadBrief(follow, '已续发消息到线程'));
    const second = await manager.check(thread.id, 30);
    show('second check', second);
    if (follow.status !== 'done') process.exitCode = 3;
  }
  show('list', manager.list({ agent }));
} catch (error) {
  console.error(`\n===== error =====\n${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  manager.dispose();
  // Let taskkill/child exit events flush before exiting.
  setTimeout(() => process.exit(process.exitCode || 0), 1200).unref();
}
