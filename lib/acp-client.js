import { spawn } from 'node:child_process';
import readline from 'node:readline';

const STDERR_LIMIT = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

function appendTail(current, chunk, limit = STDERR_LIMIT) {
  const next = current + String(chunk);
  return next.length > limit ? next.slice(next.length - limit) : next;
}

function clip(value, limit) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars]`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function terminateTree(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* already gone */ }
      });
    } catch {
      try { child.kill(); } catch { /* already gone */ }
    }
  } else {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 3000);
    timer.unref?.();
  }
}

// Minimal ACP (JSON-RPC 2.0 over newline-delimited stdio) client. Keeping this
// local avoids depending on DSH's bundled @agentclientprotocol/sdk, which an
// external plugin cannot reliably import from inside app.asar.
//
// Starts one ACP child process. The model adapter may keep it warm across
// turns and swap the per-turn callbacks with setHandlers().
export async function openAcp({ engine, cwd, requestTimeoutMs = REQUEST_TIMEOUT_MS, onUpdate, onPermission }) {
  if (!engine?.command) throw new Error('agenthost: engine has no command');

  let child;
  try {
    child = spawn(engine.command, engine.args || [], {
      cwd,
      env: { ...process.env, ...(engine.env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(`agenthost: failed to start ${engine.name || engine.id}: ${error?.message || error}`);
  }

  let stderrTail = '';
  let exitInfo = { code: null, signal: null };
  let exited = false;
  let closed = false;
  let agentCapabilities = {};
  let resolveExited;
  const exitPromise = new Promise((resolve) => { resolveExited = resolve; });
  const pending = new Map();
  let nextId = 1;
  let updateHandler = onUpdate;
  let permissionHandler = onPermission;

  const failPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  child.stderr?.on('data', (chunk) => {
    stderrTail = appendTail(stderrTail, chunk);
  });
  child.once('error', (error) => {
    const message = `agenthost: failed to start ${engine.name || engine.id}: ${error?.message || error}`;
    exitInfo = { code: null, signal: null, error: message };
    exited = true;
    failPending(new Error(message));
    resolveExited();
  });
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    const tail = stderrTail.trim();
    const message = `agenthost: ${engine.name || engine.id} exited (code=${code}, signal=${signal})${tail ? `\n${clip(tail, 2000)}` : ''}`;
    exited = true;
    failPending(new Error(message));
    resolveExited();
  });
  child.stdin?.on('error', (error) => {
    if (exited) return;
    const message = `agenthost: ${engine.name || engine.id} stdin error: ${error?.message || error}`;
    exitInfo = { code: null, signal: null, error: message };
    exited = true;
    failPending(new Error(message));
    resolveExited();
  });

  function writeMessage(message) {
    if (closed || exited || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error(`agenthost: ${engine.name || engine.id} stdin is closed`);
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function replyResult(id, result) {
    try { writeMessage({ jsonrpc: '2.0', id, result }); } catch { /* process already gone */ }
  }

  function replyError(id, code, message) {
    try { writeMessage({ jsonrpc: '2.0', id, error: { code, message } }); } catch { /* process already gone */ }
  }

  async function handleAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      try {
        if (typeof permissionHandler !== 'function') {
          replyResult(message.id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        const result = await permissionHandler(message.params || {});
        replyResult(message.id, result && typeof result === 'object' ? result : { outcome: { outcome: 'cancelled' } });
      } catch {
        replyResult(message.id, { outcome: { outcome: 'cancelled' } });
      }
      return;
    }
    if (message.method === 'fs/read_text_file' || message.method === 'fs/write_text_file') {
      replyError(message.id, -32601, 'agenthost: client filesystem methods are not exposed');
      return;
    }
    replyError(message.id, -32601, `agenthost: unsupported agent request ${message.method}`);
  }

  // ACP notifications, agent requests and JSON-RPC responses all arrive on
  // stdout. WorkBuddy's gateway also prints its endpoint and password before
  // speaking ACP; ignore every line that is not a JSON object.
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('{')) return;
    let message;
    try { message = JSON.parse(trimmed); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message || `ACP error ${message.error.code}`);
        error.code = message.error.code;
        error.data = message.error.data;
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    if (message.id !== undefined) {
      void handleAgentRequest(message);
      return;
    }
    if (message.method === 'session/update') {
      try {
        void Promise.resolve(updateHandler?.(message.params?.update ?? message.params, message.params?.sessionId)).catch(() => {});
      } catch { /* progress callback must never break the turn */ }
    }
  });
  rl.on('error', () => { /* child exit reports the failure */ });

  function call(method, params, { timeoutMs = requestTimeoutMs, label = method } = {}) {
    if (closed || exited) return Promise.reject(new Error(`agenthost: ${engine.name || engine.id} is not running`));
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (fn) => (value) => {
        if (timer) clearTimeout(timer);
        fn(value);
      };
      pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(`agenthost: ${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function notify(method, params) {
    try {
      writeMessage({ jsonrpc: '2.0', method, params });
      return true;
    } catch {
      return false;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    try { rl.close(); } catch { /* already closed */ }
    try { child.stdin?.end(); } catch { /* already closed */ }
    terminateTree(child);
    failPending(new Error(`agenthost: ${engine.name || engine.id} connection closed`));
    await Promise.race([exitPromise, delay(1200)]);
  }

  return {
    child,
    pid: child.pid,
    getStderr: () => clip(stderrTail, STDERR_LIMIT),
    getExit: () => exitInfo,
    isAlive: () => !closed && !exited,
    setHandlers({ onUpdate: nextUpdate, onPermission: nextPermission } = {}) {
      if (nextUpdate !== undefined) updateHandler = nextUpdate;
      if (nextPermission !== undefined) permissionHandler = nextPermission;
    },
    initialize: async (params) => {
      const result = await call('initialize', params, { label: 'initialize' });
      agentCapabilities = result?.agentCapabilities && typeof result.agentCapabilities === 'object'
        ? result.agentCapabilities
        : {};
      return result;
    },
    capabilities: () => agentCapabilities,
    newSession: (params) => call('session/new', params, { label: 'session/new' }),
    loadSession: (params) => call('session/load', params, { label: 'session/load' }),
    setSessionConfigOption: (params) => call('session/set_config_option', params, { label: `session/set_config_option(${params?.configId || ''})` }),
    prompt: (params) => call('session/prompt', params, { timeoutMs: 0, label: 'session/prompt' }),
    cancel: (params) => {
      notify('session/cancel', params);
      return Promise.resolve();
    },
    close,
  };
}
