// Fake ACP engine used to prove that one warm process can answer several
// prompts for the same DSH session. Each reply includes this process's pid
// and how many prompts it has served.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptCount = 0;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const options = () => [
  { id: 'model', currentValue: 'fake-model', options: [{ value: 'fake-model', name: 'Fake' }] },
  { id: 'effort', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] },
];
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
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-keepalive-session', configOptions: options() } });
  } else if (message.method === 'session/load') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params.sessionId, configOptions: options() } });
  } else if (message.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: options() } });
  } else if (message.method === 'session/prompt') {
    promptCount += 1;
    const text = message.params.prompt?.[0]?.text || '';
    update(message.params.sessionId, `pid=${process.pid} count=${promptCount} prompt=${text}`);
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } });
  }
});
setInterval(() => {}, 1000);
