// Fake ACP engine that echoes the received prompt blocks for attachment tests.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const caps = new Set(String(process.env.FAKE_ACP_CAPABILITIES || '').split(',').filter(Boolean));
const sessionId = `fake-attachment-${process.pid}`;
const configOptions = [{ id: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'Model A' }] }];

function echoPrompt(blocks) {
  return (blocks || []).map((block) => {
    if (block?.type === 'text') return { type: 'text', text: block.text };
    if (block?.type === 'image') {
      return {
        type: 'image',
        mimeType: block.mimeType,
        data: block.data,
        bytes: Buffer.from(block.data || '', 'base64').length,
      };
    }
    if (block?.type === 'resource') {
      const resource = block.resource || {};
      return {
        type: 'resource',
        uri: resource.uri,
        mimeType: resource.mimeType,
        text: resource.text,
        blob: resource.blob,
        blobBytes: resource.blob ? Buffer.from(resource.blob, 'base64').length : undefined,
      };
    }
    return { type: block?.type || 'unknown' };
  });
}

rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: caps.has('image'),
            embeddedContext: caps.has('embeddedContext'),
          },
        },
      },
    });
  } else if (message.method === 'session/new') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId, configOptions } });
  } else if (message.method === 'session/load') {
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params.sessionId, configOptions } });
  } else if (message.method === 'session/prompt') {
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(echoPrompt(message.params.prompt)) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } });
  }
});
setInterval(() => {}, 1000);
