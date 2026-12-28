// Fake ACP engine: every prompt asks to run a tool. An allow executes it;
// a reject or cancelled permission ends the prompt the way WorkBuddy does.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Map();
let mode = 'default';
const options = () => [
  { id: 'model', currentValue: 'fake-model', options: [{ value: 'fake-model', name: 'Fake' }] },
  { id: 'mode', currentValue: mode, options: [{ value: 'default', name: 'Default' }, { value: 'fullAccess', name: 'Full access' }] },
];
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const update = (sessionId, text) => send({
  jsonrpc: '2.0', method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-permission-session', configOptions: options() } });
  } else if (message.method === 'session/set_config_option') {
    if (message.params.configId === 'mode') mode = message.params.value;
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: options() } });
  } else if (message.method === 'session/prompt') {
    send({
      jsonrpc: '2.0', id: 'permission-1', method: 'session/request_permission',
      params: {
        sessionId: message.params.sessionId,
        options: [
          { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
          { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
          { kind: 'reject_once', name: 'Reject', optionId: 'reject' },
        ],
        toolCall: { toolCallId: 'tool-1', rawInput: { command: 'ls' } },
      },
    });
    pending.set('permission-1', (response) => {
      const outcome = response.result?.outcome;
      if (outcome?.outcome === 'selected' && /^allow/.test(outcome.optionId)) {
        update(message.params.sessionId, '工具已获准执行。');
        send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      } else {
        send({
          jsonrpc: '2.0', id: message.id,
          result: { stopReason: 'cancelled', _meta: { 'codebuddy.ai/errorMessage': 'Permission denied for tool(s): unknown', 'codebuddy.ai/outcome': 'PERMISSION_DENIED' } },
        });
      }
    });
  } else if (message.id !== undefined && pending.has(message.id)) {
    const respond = pending.get(message.id);
    pending.delete(message.id);
    respond(message);
  } else if (message.id !== undefined && message.method) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } });
  }
});
setInterval(() => {}, 1000);
