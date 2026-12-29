// Fake ACP engine for context-window selection and prewarm adoption tests.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const modelOptions = [
  { value: 'model-a', name: 'Model A' },
  { value: 'model-b', name: 'Model B' },
];
const effortOptions = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
];
const contextForModel = (model) => (model === 'model-b'
  ? [128000, 256000]
  : [300000, 600000, 1000000]);

const state = { model: 'model-a', effort: 'medium', context: 300000 };
let promptCount = 0;
let setCalls = 0;
const initDelayMs = Number(process.env.FAKE_ACP_INIT_DELAY_MS || 0);
const scopedConfig = process.env.FAKE_ACP_SCOPED_CONFIG === '1';
const freshSessionId = scopedConfig ? `fake-fresh-${process.pid}` : 'fake-context-session';

function configOptions() {
  const allowed = contextForModel(state.model);
  if (!allowed.includes(state.context)) state.context = allowed[0];
  return [
    { id: 'model', currentValue: state.model, options: modelOptions },
    { id: 'effort', currentValue: state.effort, options: effortOptions },
    { id: 'context_window', currentValue: state.context, options: allowed.map((value) => ({ value, name: `${value / 1000}K` })) },
  ];
}

function applyOption(id, value) {
  if (id === 'model' && modelOptions.some((item) => item.value === value)) state.model = value;
  if (id === 'effort' && effortOptions.some((item) => item.value === value)) state.effort = value;
  if (id === 'context_window') {
    const allowed = contextForModel(state.model);
    if (allowed.includes(value)) state.context = value;
  }
}

const update = (sessionId, text) => send({
  jsonrpc: '2.0', method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') {
    const reply = () => send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    if (initDelayMs > 0) setTimeout(reply, initDelayMs);
    else reply();
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: freshSessionId, configOptions: configOptions() } });
  } else if (message.method === 'session/load') {
    if (scopedConfig && message.params.sessionId !== freshSessionId) {
      // Simulate a late config update from the prewarmed fresh session that
      // arrived after loadSession for the mapped session had already started.
      send({
        jsonrpc: '2.0', method: 'session/update',
        params: {
          sessionId: freshSessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              { id: 'model', currentValue: 'model-b', options: modelOptions },
              { id: 'effort', currentValue: 'low', options: effortOptions },
              { id: 'context_window', currentValue: 128000, options: [128000, 256000].map((value) => ({ value, name: `${value / 1000}K` })) },
            ],
          },
        },
      });
    }
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params.sessionId, configOptions: configOptions() } });
  } else if (message.method === 'session/set_config_option') {
    setCalls += 1;
    applyOption(message.params.configId, message.params.value);
    const options = configOptions();
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: options } } });
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: options } });
  } else if (message.method === 'session/prompt') {
    promptCount += 1;
    const text = message.params.prompt?.[0]?.text || '';
    update(message.params.sessionId, `pid=${process.pid} count=${promptCount} model=${state.model} effort=${state.effort} context=${state.context} sets=${setCalls} prompt=${text}`);
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } });
  }
});
setInterval(() => {}, 1000);
