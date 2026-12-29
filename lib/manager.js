import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openAcp } from './acp-client.js';
import { ENGINE_IDS, discoverEngine, publicEngineInfo } from './engines.js';

export const AGENTS = ENGINE_IDS;
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const STATUSES = ['running', 'done', 'error', 'cancelled', 'timeout', 'interrupted'];
const MAX_LOG = 64 * 1024;
const MAX_RESULT = 200 * 1024;
const DEFAULT_TIMEOUT_MINUTES = 20;
const MAX_TIMEOUT_MINUTES = 120;
const CHECK_OUTPUT_LIMIT = 16000;
const ERROR_LIMIT = 8000;
const CLIENT_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function nowIso() {
  return new Date().toISOString();
}

function clip(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars]`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertRunning(runtime) {
  if (runtime.settled || runtime.cancelled || runtime.timedOut || runtime.disposed) {
    const error = new Error('agenthost: turn is no longer active');
    error.name = 'AbortError';
    throw error;
  }
}

function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'agenthost');
}

function validateToken(value, field) {
  if (value === undefined || value === null || value === '') return '';
  const text = String(value).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(text)) {
    throw new Error(`agenthost: invalid ${field} "${text}"`);
  }
  return text;
}

function validatePermission(value) {
  if (value === undefined || value === null || value === '') return 'full';
  if (value !== 'full' && value !== 'ask') {
    throw new Error('agenthost: permission must be "full" or "ask"');
  }
  return value;
}

function validateTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_TIMEOUT_MINUTES;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('agenthost: timeout_minutes must be a positive number');
  }
  return Math.min(MAX_TIMEOUT_MINUTES, Math.max(1, minutes));
}

function validateEffort(value) {
  if (value === undefined || value === null || value === '') return '';
  const text = String(value).trim();
  if (!EFFORTS.includes(text)) {
    throw new Error(`agenthost: effort must be one of ${EFFORTS.join(', ')}`);
  }
  return text;
}

function resolveCwd(input, exec) {
  const agentCwd = exec?.agent?.cwd || exec?.agent?.session?.cwd || exec?.agent?.session?.metadata?.cwd;
  const candidate = input || agentCwd || process.env.DSH_WORKSPACE || process.cwd();
  const resolved = path.resolve(String(candidate));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`agenthost: cwd does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`agenthost: cwd is not a directory: ${resolved}`);
  return resolved;
}

export class AgentHostManager {
  constructor({ dataDir, config = {}, warn = console.warn } = {}) {
    this.config = config;
    this.warn = warn;
    this.disposed = false;
    this.dataDir = dataDir ? path.resolve(String(dataDir)) : defaultDataDir();
    this.stateFile = path.join(this.dataDir, 'threads.json');
    this.threads = new Map();
    this.runtimes = new Map();
    this.loadState();
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload = JSON.stringify({ version: 2, threads: [...this.threads.values()] }, null, 2);
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      try {
        fs.renameSync(tmp, this.stateFile);
      } catch {
        fs.copyFileSync(tmp, this.stateFile);
        fs.unlinkSync(tmp);
      }
    } catch (error) {
      // Persistence is best-effort; the live thread remains usable in memory.
      this.warn('[agenthost] failed to persist threads:', error?.message || error);
    }
  }

  loadState() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.warn('[agenthost] failed to read persisted threads:', error?.message || error);
      }
      return;
    }
    if (!parsed || !Array.isArray(parsed.threads)) return;
    for (const raw of parsed.threads) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      const thread = raw;
      thread.turns = Array.isArray(thread.turns) ? thread.turns : [];
      thread.model = thread.model || '';
      thread.effort = thread.effort || '';
      thread.permission = thread.permission === 'ask' ? 'ask' : 'full';
      thread.timeoutMinutes = Number(thread.timeoutMinutes) > 0 ? Number(thread.timeoutMinutes) : DEFAULT_TIMEOUT_MINUTES;
      thread.sessionId = thread.sessionId || '';
      thread.error = thread.error || '';
      thread.logsTail = thread.logsTail || '';
      thread.lastTool = '';
      if (thread.status === 'running') {
        thread.status = 'interrupted';
        thread.error = 'DSH restarted or the plugin reloaded while this thread was running. Use agenthost_message to continue on its saved session when available.';
        const lastTurn = thread.turns[thread.turns.length - 1];
        if (lastTurn && lastTurn.status === 'running') {
          lastTurn.status = 'interrupted';
          lastTurn.error = thread.error;
          lastTurn.finishedAt = nowIso();
        }
      }
      this.threads.set(thread.id, thread);
    }
  }

  getThread(id) {
    const thread = this.threads.get(String(id || ''));
    if (!thread) throw new Error(`agenthost: unknown thread_id "${id}". Use agenthost_list to see known threads.`);
    return thread;
  }

  applyOverrides(thread, args) {
    const next = {};
    if (args.model !== undefined) next.model = validateToken(args.model, 'model');
    if (args.effort !== undefined) next.effort = validateEffort(args.effort);
    if (args.permission !== undefined) next.permission = validatePermission(args.permission);
    if (args.timeout_minutes !== undefined) next.timeoutMinutes = validateTimeout(args.timeout_minutes);
    Object.assign(thread, next);
  }

  engineFor(id) {
    return discoverEngine(id, this.config);
  }

  delegate(args, exec) {
    if (this.disposed) throw new Error('agenthost: plugin is disposed');
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) throw new Error('agenthost: prompt must not be empty');
    let requested = String(args.agent || 'auto');
    if (requested === 'auto') {
      const ready = AGENTS.map((id) => this.engineFor(id)).find((engine) => engine.available && engine.auth !== 'login-required');
      requested = ready?.id || 'doubao';
    }
    if (!AGENTS.includes(requested)) throw new Error(`agenthost: agent must be one of ${AGENTS.join(', ')}`);
    const engine = this.engineFor(requested);
    if (!engine.available) throw new Error(`agenthost: ${engine.name} 不可用：${engine.reason}`);
    if (engine.auth === 'login-required') throw new Error(`agenthost: ${engine.name} 尚未登录。${engine.hint || '请先在桌面端登录后重试。'}`);
    const thread = {
      id: `ag-${crypto.randomBytes(4).toString('hex')}`,
      agent: requested,
      cwd: resolveCwd(args.cwd, exec),
      model: '',
      effort: '',
      permission: 'full',
      timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
      sessionId: '',
      status: 'running',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      error: '',
      logsTail: '',
      lastTool: '',
      title: '',
      turns: [],
    };
    this.applyOverrides(thread, args);
    this.threads.set(thread.id, thread);
    this.startTurn(thread, prompt);
    return thread;
  }

  message(args) {
    if (this.disposed) throw new Error('agenthost: plugin is disposed');
    const thread = this.getThread(args.thread_id);
    if (thread.status === 'running') {
      throw new Error(`agenthost: thread ${thread.id} is still running. Wait with agenthost_check or cancel it first.`);
    }
    if (!thread.sessionId) {
      throw new Error(`agenthost: thread ${thread.id} has no saved ACP session to resume (the first run may have failed before creating one). Start a new thread instead.`);
    }
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) throw new Error('agenthost: prompt must not be empty');
    this.applyOverrides(thread, args);
    this.startTurn(thread, prompt);
    return thread;
  }

  startTurn(thread, prompt) {
    const turn = {
      prompt,
      startedAt: nowIso(),
      finishedAt: '',
      status: 'running',
      result: '',
      error: '',
      model: thread.model,
      effort: thread.effort,
    };
    thread.turns.push(turn);
    thread.status = 'running';
    thread.error = '';
    thread.lastTool = '';
    thread.updatedAt = nowIso();
    const runtime = {
      turn,
      settled: false,
      timedOut: false,
      cancelled: false,
      disposed: false,
      text: '',
      lastTool: '',
      toolCount: 0,
      sessionId: '',
      acp: null,
      child: null,
      timer: null,
      getStderr: null,
      done: null,
      resolveDone: null,
    };
    runtime.done = new Promise((resolve) => { runtime.resolveDone = resolve; });
    this.runtimes.set(thread.id, runtime);
    runtime.timer = setTimeout(() => {
      if (runtime.settled) return;
      runtime.timedOut = true;
      void this.abortRuntime(thread, runtime);
    }, Math.round(thread.timeoutMinutes * 60_000));
    runtime.timer.unref?.();
    this.saveState();
    void this.runTurn(thread, runtime, prompt);
  }

  async runTurn(thread, runtime, prompt) {
    let acp = null;
    try {
      assertRunning(runtime);
      const engine = this.engineFor(thread.agent);
      if (!engine.available) throw new Error(`agenthost: ${engine.name} 不可用：${engine.reason}`);
      acp = await openAcp({
        engine,
        cwd: thread.cwd,
        onUpdate: (update) => this.handleUpdate(thread, runtime, update),
        onPermission: (params) => this.handlePermission(thread, runtime, params),
      });
      runtime.acp = acp;
      runtime.child = acp.child;
      runtime.getStderr = acp.getStderr;
      assertRunning(runtime);
      const init = await acp.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'dsh-agenthost', version: CLIENT_VERSION },
        clientCapabilities: engine.clientCapabilities || {},
      });
      assertRunning(runtime);
      if (Number(init?.protocolVersion) !== 1) {
        throw new Error(`agenthost: unsupported ACP protocol version ${init?.protocolVersion}`);
      }
      runtime.agentCapabilities = init.agentCapabilities || {};
      let session;
      if (thread.sessionId) {
        if (!runtime.agentCapabilities.loadSession) {
          throw new Error('agenthost: 该引擎不支持续聊（loadSession=false），请新建线程。');
        }
        session = await acp.loadSession({ cwd: thread.cwd, sessionId: thread.sessionId, mcpServers: [] });
        assertRunning(runtime);
        runtime.sessionId = session?.sessionId || thread.sessionId;
        // loadSession replays the previous conversation as session updates.
        // Keep those out of this turn's output; only the new prompt counts.
        runtime.text = '';
        runtime.lastTool = '';
        runtime.toolCount = 0;
        thread.lastTool = '';
      } else {
        session = await acp.newSession({ cwd: thread.cwd, mcpServers: [] });
        assertRunning(runtime);
        runtime.sessionId = session?.sessionId || '';
        if (!runtime.sessionId) throw new Error('agenthost: 引擎没有返回 sessionId');
        thread.sessionId = runtime.sessionId;
      }
      // Some ACP engines return a provisional configOptions list in the
      // session/new response and push the real model list moments later via
      // config_option_update. Keep the update if it already arrived.
      if (Array.isArray(session?.configOptions) && session.configOptions.length && !runtime.configOptions?.length) {
        runtime.configOptions = session.configOptions;
      }
      await this.applyConfig(engine, thread, runtime, session);
      assertRunning(runtime);
      const result = await acp.prompt({
        sessionId: runtime.sessionId,
        prompt: [{ type: 'text', text: prompt }],
      });
      if (!runtime.settled) this.finishTurn(thread, runtime, { stopReason: result?.stopReason });
    } catch (error) {
      if (!runtime.settled) this.finishTurn(thread, runtime, { error });
    } finally {
      try { await acp?.close(); } catch { /* already closed */ }
    }
  }

  async waitForConfig(runtime, session, requestedModel) {
    if (Array.isArray(session?.configOptions) && session.configOptions.length && !runtime.configOptions?.length) {
      runtime.configOptions = session.configOptions;
    }
    for (let i = 0; i < 50 && !runtime.settled && !runtime.cancelled && !runtime.timedOut && !runtime.disposed; i += 1) {
      const model = runtime.configOptions?.find((item) => item.id === 'model');
      const allowed = Array.isArray(model?.options) ? model.options.map((item) => item.value) : [];
      if (model && (!requestedModel || !allowed.length || allowed.includes(requestedModel))) return;
      await delay(50);
    }
  }

  async applyConfig(engine, thread, runtime, session) {
    await this.waitForConfig(runtime, session, thread.model);
    assertRunning(runtime);
    const options = runtime.configOptions?.length ? runtime.configOptions : (session?.configOptions || []);
    runtime.configOptions = options;
    const desired = [];
    if (thread.model) desired.push({ id: 'model', value: thread.model, label: 'model' });
    if (thread.effort) {
      if (engine.id === 'doubao') desired.push({ id: 'effort', value: thread.effort, label: 'effort' });
      else desired.push({ id: 'thought_level', value: thread.effort === 'none' ? 'disabled' : thread.effort, label: 'effort' });
    }
    if (engine.id === 'doubao') {
      desired.push({ id: '_permissions', value: thread.permission === 'full' ? 'always_allow' : 'ask_risky', label: 'permission' });
    } else {
      desired.push({ id: 'mode', value: thread.permission === 'full' ? 'fullAccess' : 'default', label: 'permission' });
    }
    for (const { id, value, label } of desired) {
      const option = options.find((item) => item.id === id);
      if (!option) {
        throw new Error(`agenthost: ${engine.name} 没有提供 ${label} 配置项（${id}），为避免权限或模型设置悄悄失效，已停止本次运行。`);
      }
      const allowed = Array.isArray(option.options) ? option.options.map((item) => item.value) : [];
      if (allowed.length && !allowed.includes(value)) {
        throw new Error(`agenthost: ${engine.name} 不支持 ${label}="${value}"。可用值: ${allowed.join(', ')}`);
      }
      if (option.currentValue === value) continue;
      const updated = await runtime.acp.setSessionConfigOption({ sessionId: runtime.sessionId, configId: id, value });
      assertRunning(runtime);
      if (Array.isArray(updated?.configOptions)) runtime.configOptions = updated.configOptions;
      const after = (runtime.configOptions || []).find((item) => item.id === id);
      if (after && after.currentValue !== value) {
        throw new Error(`agenthost: ${engine.name} 没有接受 ${label}="${value}"（当前为 "${after.currentValue}"）`);
      }
    }
  }

  handleUpdate(thread, runtime, update) {
    if (!update || runtime.settled) return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content?.type === 'text' && typeof update.content.text === 'string') {
          runtime.text += update.content.text;
        }
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const tool = update.title || update.toolCallId || update.kind || 'tool';
        runtime.lastTool = String(tool);
        if (update.sessionUpdate === 'tool_call') runtime.toolCount += 1;
        thread.lastTool = runtime.lastTool;
        break;
      }
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) runtime.configOptions = update.configOptions;
        break;
      case 'session_info_update':
        if (update.title && !thread.title) thread.title = String(update.title);
        break;
      default:
        break;
    }
  }

  async handlePermission(thread, runtime, params) {
    if (runtime.cancelled || runtime.timedOut || runtime.disposed || runtime.settled) {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (thread.permission !== 'full') return { outcome: { outcome: 'cancelled' } };
    const options = Array.isArray(params?.options) ? params.options : [];
    const selected = options.find((option) => option.kind === 'allow_once')
      || options.find((option) => option.kind === 'allow_always')
      || options.find((option) => /allow|approve|允许/i.test(String(option.name || '')));
    if (!selected?.optionId) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: selected.optionId } };
  }

  formatError(error, thread, runtime) {
    let message = error?.message || String(error);
    if (/Authentication required/i.test(message)) {
      if (thread.agent === 'workbuddy-cn') message += '\n提示：请先在 WorkBuddy CN 桌面端完成登录，然后重试。';
      else if (thread.agent === 'workbuddy') message += '\n提示：请先在 WorkBuddy 桌面端完成登录，然后重试。';
    }
    const stderr = runtime.getStderr?.() || '';
    if (stderr) message += `\nstderr:\n${clip(stderr, 2000)}`;
    return clip(message, ERROR_LIMIT);
  }

  finishTurn(thread, runtime, outcome = {}) {
    if (runtime.settled) return;
    runtime.settled = true;
    if (runtime.timer) clearTimeout(runtime.timer);
    this.runtimes.delete(thread.id);
    const turn = runtime.turn;
    turn.finishedAt = nowIso();
    let status;
    let error = '';
    if (runtime.disposed) {
      status = 'interrupted';
      error = 'DSH 已卸载插件或重启，本次运行已中断。';
    } else if (runtime.timedOut) {
      status = 'timeout';
      error = `超时（${thread.timeoutMinutes} 分钟）。`;
    } else if (runtime.cancelled) {
      status = 'cancelled';
      error = '已由用户取消。';
    } else if (outcome.error) {
      status = 'error';
      error = this.formatError(outcome.error, thread, runtime);
    } else if (outcome.stopReason === 'cancelled') {
      status = 'cancelled';
      error = '引擎取消了本次任务。';
    } else {
      status = 'done';
    }
    thread.status = status;
    thread.error = error;
    turn.status = status;
    turn.error = error;
    const text = runtime.text.trim();
    if (text) turn.result = clip(text, MAX_RESULT);
    if (runtime.getStderr) {
      const stderr = runtime.getStderr();
      if (stderr) thread.logsTail = clip(stderr, MAX_LOG);
    }
    thread.lastTool = '';
    thread.updatedAt = nowIso();
    this.saveState();
    runtime.resolveDone?.();
  }

  async abortRuntime(thread, runtime) {
    if (!runtime || runtime.settled) return;
    try {
      if (runtime.acp && runtime.sessionId) await runtime.acp.cancel({ sessionId: runtime.sessionId });
    } catch { /* best effort */ }
    await Promise.race([runtime.done, delay(1200)]);
    if (!runtime.settled) {
      try { await runtime.acp?.close(); } catch { /* already closed */ }
      this.finishTurn(thread, runtime, { error: runtime.timedOut ? 'timeout' : 'cancelled' });
    }
  }

  async cancel(id) {
    const thread = this.getThread(id);
    if (thread.status !== 'running') return `线程 ${thread.id} 当前状态为 ${thread.status}，无需取消。`;
    const runtime = this.runtimes.get(thread.id);
    if (!runtime) {
      const lastTurn = thread.turns[thread.turns.length - 1];
      if (lastTurn && lastTurn.status === 'running') {
        lastTurn.status = 'cancelled';
        lastTurn.error = '已由用户取消。';
        lastTurn.finishedAt = nowIso();
      }
      thread.status = 'cancelled';
      thread.error = '已由用户取消。';
      thread.updatedAt = nowIso();
      this.saveState();
      return `线程 ${thread.id} 当前没有运行中的引擎进程，已标记为取消。`;
    }
    runtime.cancelled = true;
    await this.abortRuntime(thread, runtime);
    return `已取消线程 ${thread.id}（${thread.agent}）。当前状态：${thread.status}。`;
  }

  async check(id, waitSeconds = 0) {
    const thread = this.getThread(id);
    const seconds = Math.min(30, Math.max(0, Number(waitSeconds) || 0));
    const started = Date.now();
    const deadline = started + seconds * 1000;
    while (thread.status === 'running' && Date.now() < deadline) {
      await delay(200);
    }
    const lines = [this.formatThreadBrief(thread, '线程')];
    lines.push(`turns: ${thread.turns.length}`);
    if (seconds > 0) lines.push(`waited_seconds: ${((Date.now() - started) / 1000).toFixed(1)}`);
    return lines.join('\n');
  }

  formatThreadBrief(thread, heading) {
    const lines = [
      `${heading} ${thread.id}`,
      `agent: ${thread.agent}`,
      `status: ${thread.status}`,
      `cwd: ${thread.cwd}`,
    ];
    if (thread.model) lines.push(`model: ${thread.model}`);
    if (thread.effort) lines.push(`effort: ${thread.effort}`);
    lines.push(`permission: ${thread.permission}`);
    if (thread.sessionId) lines.push(`session_id: ${thread.sessionId}`);
    if (thread.status === 'running') {
      lines.push('仍在运行。用 agenthost_check({ thread_id, wait_seconds: 30 }) 等待/查看结果。');
      const runtime = this.runtimes.get(thread.id);
      if (runtime?.lastTool) lines.push(`last_tool: ${clip(runtime.lastTool, 160)}`);
      if (runtime?.text?.trim()) lines.push(`partial_output:\n${clip(runtime.text.trim(), 1200)}`);
    } else if (['error', 'timeout', 'cancelled', 'interrupted'].includes(thread.status)) {
      if (thread.error) lines.push(`error: ${clip(thread.error, ERROR_LIMIT)}`);
      if (thread.logsTail) lines.push(`最近日志:\n${clip(thread.logsTail, 2000)}`);
    } else if (thread.status === 'done') {
      const last = thread.turns[thread.turns.length - 1];
      const output = clip(last?.result || '', CHECK_OUTPUT_LIMIT);
      lines.push(output ? `输出:\n${output}` : '(任务完成，但引擎没有返回文本输出)');
    }
    return lines.join('\n');
  }

  list(args = {}) {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
    const rows = [...this.threads.values()]
      .filter((thread) => (!args.status || thread.status === args.status) && (!args.agent || thread.agent === args.agent))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, limit)
      .map((thread) => {
        const lastPrompt = thread.turns[thread.turns.length - 1]?.prompt || '';
        const bits = [`${thread.id} | ${thread.agent} | ${thread.status} | turns=${thread.turns.length} | updated=${thread.updatedAt}`];
        if (thread.model) bits.push(`model=${thread.model}`);
        if (thread.effort) bits.push(`effort=${thread.effort}`);
        return [
          bits.join(' | '),
          `  cwd: ${thread.cwd}`,
          `  prompt: ${clip(lastPrompt.replace(/\s+/g, ' '), 140)}`,
        ].join('\n');
      });
    if (!rows.length) return '没有匹配的 agenthost 线程。';
    return `共 ${this.threads.size} 条线程，显示 ${rows.length} 条：\n${rows.join('\n')}`;
  }

  engines() {
    const lines = ['引擎状态（不会发起模型请求）：'];
    for (const id of ENGINE_IDS) {
      try {
        const info = publicEngineInfo(this.engineFor(id));
        const bits = [`${info.id} | ${info.name} | available=${info.available} | auth=${info.auth}`];
        if (info.version) bits.push(`version=${info.version}`);
        lines.push(bits.join(' | '));
        if (info.reason) lines.push(`  reason: ${info.reason}`);
        if (info.hint) lines.push(`  hint: ${info.hint}`);
      } catch (error) {
        lines.push(`${id} | error=${error?.message || error}`);
      }
    }
    return lines.join('\n');
  }

  dispose() {
    this.disposed = true;
    for (const [id, runtime] of [...this.runtimes]) {
      const thread = this.threads.get(id);
      runtime.disposed = true;
      if (runtime.timer) clearTimeout(runtime.timer);
      if (thread) {
        this.finishTurn(thread, runtime, {});
      } else {
        runtime.settled = true;
        runtime.resolveDone?.();
      }
      try { runtime.acp?.close(); } catch { /* already closed */ }
    }
    this.runtimes.clear();
  }
}
