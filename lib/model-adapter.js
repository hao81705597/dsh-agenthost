import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverEngine } from './engines.js';
import { openAcp } from './acp-client.js';
import { FALLBACK_MODELS } from './catalog-fallback.js';
import {
  IMAGE_UNAVAILABLE_PLACEHOLDER,
  convertContentWithAttachments,
  dshFileHandleHistoryText,
  fileUnavailablePlaceholder,
  hasAttachmentInput,
  parseDshFileHandle,
  resolveAttachmentLimits,
} from './attachments.js';

export const MODEL_PROVIDERS = [
  { id: 'agenthost-doubao', engine: 'doubao', displayName: '豆包 AgentHost' },
  { id: 'agenthost-workbuddy', engine: 'workbuddy', displayName: 'WorkBuddy Global AgentHost' },
  { id: 'agenthost-workbuddy-cn', engine: 'workbuddy-cn', displayName: 'WorkBuddy CN AgentHost' },
];

const CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CATALOG_FAIL_TTL_MS = 60 * 1000;
const CATALOG_WAIT_MS = 10 * 1000;
const CONTEXT_INFO_TTL_MS = 10 * 60 * 1000;
const CONTEXT_FAIL_TTL_MS = 30 * 1000;
const CONTEXT_PROBE_WAIT_MS = 2500;
const PREWARM_TTL_MS = 90 * 1000;
const CLIENT_VERSION = '0.6.0';
// DSH needs a per-route context capacity for compaction and model switching.
// WorkBuddy exposes the real value through its ACP `context_window` option.
// These defaults apply before the engine reports that option (and for Doubao,
// which exposes no context option at all).
const CONTEXT_DEFAULTS = {
  doubao: 128000,
  workbuddy: 300000,
  'workbuddy-cn': 300000,
};

const EFFORTS = {
  doubao: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
  workbuddy: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'X-High' },
    { id: 'max', name: 'Max' },
  ],
  'workbuddy-cn': [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'X-High' },
    { id: 'max', name: 'Max' },
  ],
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function abortError() {
  const error = new Error('agenthost: 请求已取消。');
  error.name = 'AbortError';
  return error;
}

function waitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function prewarmScopeKey(engineId, sessionId) {
  return `${engineId}\u0000${sessionId}`;
}

function idleTimeoutMs(config) {
  const raw = config?.idle_timeout_ms ?? process.env.DSH_AGENTHOST_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return 300000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 300000;
}

function keepAliveMs(config) {
  const raw = config?.keepalive_ms ?? process.env.DSH_AGENTHOST_KEEPALIVE_MS;
  if (raw === undefined || raw === null || raw === '') return 120000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 120000;
}

function prewarmMs(config) {
  const raw = config?.prewarm_ms ?? process.env.DSH_AGENTHOST_PREWARM_MS;
  if (raw === undefined || raw === null || raw === '') return PREWARM_TTL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : PREWARM_TTL_MS;
}

function clip(value, limit) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars]`;
}

function engineByProvider(provider) {
  return MODEL_PROVIDERS.find((entry) => entry.id === provider) || null;
}

function providerByEngine(engine) {
  return MODEL_PROVIDERS.find((entry) => entry.engine === engine) || null;
}

function modelsFromOptions(options) {
  const model = Array.isArray(options) ? options.find((item) => item.id === 'model') : null;
  return (model?.options || [])
    .filter((item) => typeof item?.value === 'string' && item.value.length > 0)
    .map((item) => ({
      id: item.value,
      name: String(item.name || item.value),
      ...(item.description ? { description: String(item.description) } : {}),
    }));
}

function contextOptionOf(options) {
  return Array.isArray(options)
    ? options.find((item) => item.id === 'context_window' || item.id === 'contextWindow') || null
    : null;
}

// Keep the engine's raw option values (they are usually numbers) so they can
// be sent back verbatim, while exposing numeric token counts to the UI.
function normalizeContextOption(option) {
  if (!option || !Array.isArray(option.options)) return null;
  const options = option.options
    .filter((item) => item && Number.isFinite(Number(item.value)) && Number(item.value) > 0)
    .map((item) => ({ value: item.value, name: String(item.name || item.value) }));
  if (!options.length) return null;
  return {
    id: option.id,
    currentValue: option.currentValue,
    options,
  };
}

function contextKey(provider, model) {
  return `${provider}|${model || ''}`;
}

function multiplierFromText(text) {
  const value = String(text || '');
  const match = /\bx\s*([0-9]+(?:\.[0-9]+)?)/i.exec(value)
    || /\b([0-9]+(?:\.[0-9]+)?)\s*x\b/i.exec(value);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) ? rate : null;
}

// The ACP engines put the credit multiplier in `description` (for example
// "x0.11"), while DSH only renders `name` in the model picker. Fold the rate
// into the display name, matching the connector's "Name · x0.11" wording, but
// leave ids and the cached raw catalog untouched.
export function modelDisplayName(model) {
  const name = String(model?.name || model?.id || '');
  if (multiplierFromText(name) !== null) return name;
  const rate = multiplierFromText(model?.description);
  return rate === null ? name : `${name} · x${rate.toFixed(2)}`;
}

function extractText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const handle = parseDshFileHandle(block.text);
      parts.push(handle ? dshFileHandleHistoryText(handle) : block.text);
    }
    else if (block?.type === 'image') {
      parts.push(IMAGE_UNAVAILABLE_PLACEHOLDER);
    } else if (block?.type === 'file') {
      parts.push(fileUnavailablePlaceholder(block.attachment?.name));
    }
  }
  return parts.join('\n').trim();
}

/**
 * Build the text sent to the ACP agent. On a fresh ACP session, carry a short
 * transcript of earlier user/assistant text so a model switch or plugin reload
 * does not silently erase the DSH conversation. DSH's own system prompt and
 * tool schemas are intentionally not forwarded: the harness has its own.
 */

// DSH delivers harness reminders (time context, caveman instructions, skill
// catalogs, model-change notices, …) as user-role messages. Only a message
// typed in the composer is a real user turn; those reminders must never become
// the prompt or be replayed into the ACP session.
function isHumanUser(message) {
  if (!message || message.role !== 'user') return false;
  const kind = message.source?.kind;
  return kind === undefined || kind === 'user';
}

/** Index of the last human-typed user message that carries text. */
export function lastUserIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isHumanUser(messages[i]) && extractText(messages[i]?.content)) return i;
  }
  return -1;
}

/**
 * Whether a mapped ACP session can answer the turn at `currentUser`. It can
 * only when the turn it last answered is still in the transcript and no other
 * human turn happened in between (for example while another model was chosen).
 */
export function reusableSession(messages, currentUser, lastMessageId) {
  if (!Array.isArray(messages) || !lastMessageId || currentUser <= 0) return false;
  const lastIndex = messages.findIndex((m) => m?.id === lastMessageId);
  if (lastIndex < 0 || lastIndex >= currentUser) return false;
  return !messages.slice(lastIndex + 1, currentUser).some((m) => isHumanUser(m) && extractText(m?.content));
}

export function buildPrompt(options, includeHistory) {
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const lastUser = lastUserIndex(messages);
  const current = lastUser >= 0 ? extractText(messages[lastUser]?.content) : '';
  if (!current) {
    const lastMessage = messages[messages.length - 1];
    const fallback = lastMessage?.role === 'user' ? extractText(lastMessage.content) : '';
    if (!fallback) throw new Error('agenthost: 当前请求没有可发送的文本内容。');
    return fallback;
  }
  if (!includeHistory || lastUser <= 0) return current;
  const prefix = buildHistoryPrefix(messages, lastUser);
  return prefix ? `${prefix}${current}` : current;
}

function buildHistoryPrefix(messages, lastUser) {
  const lines = [];
  let budget = 18000;
  // Newest first, so a long conversation keeps the turns closest to the
  // current message; reversed below back into chronological order.
  for (let i = lastUser - 1; i >= 0; i -= 1) {
    if (budget <= 0) break;
    const message = messages[i];
    const role = message?.role;
    if (role === 'user') {
      const kind = message.source?.kind;
      // Keep real user turns and compaction checkpoints; drop reminders.
      if (kind !== undefined && kind !== 'user' && kind !== 'compact-checkpoint') continue;
    } else if (role !== 'assistant') continue;
    const text = extractText(message?.content);
    if (!text) continue;
    const clipped = clip(text, Math.min(4000, budget));
    lines.push(`${role === 'user' ? 'User' : 'Assistant'}: ${clipped}`);
    budget -= clipped.length;
  }
  lines.reverse();
  if (!lines.length) return '';
  return `Earlier conversation in this DSH session (for context):\n\n${lines.join('\n\n')}\n\nCurrent user message:\n`;
}

/**
 * Build ACP prompt blocks. Requests without image/file attachments keep the
 * legacy single text block; attachment requests carry the current message as
 * native ACP image/resource blocks (with an explicit text fallback when the
 * selected engine does not advertise support).
 */
export async function buildPromptParts(options, includeHistory, context = {}) {
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const lastUser = lastUserIndex(messages);
  const content = lastUser >= 0 ? messages[lastUser]?.content : null;
  if (!Array.isArray(content) || !hasAttachmentInput(content)) {
    return [{ type: 'text', text: buildPrompt(options, includeHistory) }];
  }
  const prefix = includeHistory && lastUser > 0 ? buildHistoryPrefix(messages, lastUser) : '';
  const converted = await convertContentWithAttachments(content, context);
  if (!converted.length) throw new Error('agenthost: 当前请求没有可发送的文本或附件内容。');
  return prefix ? [{ type: 'text', text: prefix }, ...converted] : converted;
}

export class AgentHostModelAdapter {
  constructor({ config = {}, dataDir, onCatalog, attachments } = {}) {
    this.config = config || {};
    this.attachments = attachments;
    this.dataDir = dataDir || path.join(os.homedir(), '.dsh-agenthost');
    this.catalogFile = path.join(this.dataDir, 'model-catalog.json');
    this.contextFile = path.join(this.dataDir, 'context-options.json');
    this.preferencesFile = path.join(this.dataDir, 'preferences.json');
    this.catalogs = new Map();
    this.catalogFailedAt = new Map();
    this.contextInfo = new Map();
    this.contextInflight = new Map();
    this.contextPreferences = {};
    this.sessions = new Map();
    this.connections = new Map();
    this.prewarmed = new Map();
    this.prewarming = new Map();
    this.inflight = new Set();
    this.activeAcps = new Set();
    this.onCatalog = onCatalog;
    this.disposed = false;
    this.loadCatalogCache();
    this.loadContextCache();
    this.loadPreferences();
  }

  loadCatalogCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.catalogFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || !raw.engines || typeof raw.engines !== 'object') return;
      if (Date.now() - Number(raw.at || 0) > CATALOG_TTL_MS) return;
      for (const [engine, models] of Object.entries(raw.engines)) {
        if (Array.isArray(models) && models.length) this.catalogs.set(engine, models);
      }
    } catch { /* no cache yet */ }
  }

  saveCatalogCache() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const engines = Object.fromEntries(this.catalogs.entries());
      fs.writeFileSync(this.catalogFile, JSON.stringify({ at: Date.now(), engines }, null, 2), 'utf8');
    } catch { /* cache is best effort */ }
  }

  loadPreferences() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.preferencesFile, 'utf8'));
      const values = raw?.contextWindows;
      if (!values || typeof values !== 'object') return;
      for (const [engine, value] of Object.entries(values)) {
        const size = Number(value);
        if (Number.isFinite(size) && size > 0) this.contextPreferences[engine] = size;
      }
    } catch { /* no preferences yet */ }
  }

  savePreferences() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.preferencesFile, JSON.stringify({ contextWindows: this.contextPreferences }, null, 2), 'utf8');
    } catch { /* preferences are best effort */ }
  }

  loadContextCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.contextFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || !raw.entries || typeof raw.entries !== 'object') return;
      for (const [key, entry] of Object.entries(raw.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const option = normalizeContextOption(entry.option);
        this.contextInfo.set(key, {
          at: Number(entry.at || 0),
          option,
          reason: option ? null : (entry.reason || 'no-option'),
          ...(entry.error ? { error: String(entry.error) } : {}),
        });
      }
    } catch { /* no context cache yet */ }
  }

  saveContextCache() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const entries = Object.fromEntries(this.contextInfo.entries());
      fs.writeFileSync(this.contextFile, JSON.stringify({ entries }, null, 2), 'utf8');
    } catch { /* cache is best effort */ }
  }

  storeContextInfo(key, value) {
    const option = normalizeContextOption(value?.option);
    const entry = {
      at: Date.now(),
      option,
      reason: option ? null : (value?.reason || 'no-option'),
      ...(value?.error ? { error: String(value.error) } : {}),
    };
    this.contextInfo.set(key, entry);
    this.saveContextCache();
  }

  contextWindowFor(engineId, provider, model) {
    const info = this.contextInfo.get(contextKey(provider, model));
    const option = info?.option;
    if (option?.options?.length) {
      const pref = this.contextPreferences[engineId];
      if (pref !== undefined && pref !== null && option.options.some((item) => Number(item.value) === pref)) return pref;
      const current = Number(option.currentValue);
      if (Number.isFinite(current) && current > 0) return current;
    }
    return CONTEXT_DEFAULTS[engineId] || 128000;
  }

  contextSnapshot(provider, model) {
    const def = engineByProvider(provider);
    if (!def) return null;
    const key = contextKey(provider, model);
    const info = this.contextInfo.get(key);
    const option = info?.option || null;
    const values = option?.options || [];
    const pref = Object.prototype.hasOwnProperty.call(this.contextPreferences, def.engine)
      ? this.contextPreferences[def.engine]
      : null;
    const prefValid = pref !== null && values.some((item) => Number(item.value) === pref);
    const current = option ? Number(option.currentValue) : NaN;
    return {
      ok: true,
      provider,
      engine: def.engine,
      model: model || '',
      supported: Boolean(option && values.length),
      loading: this.contextInflight.has(key),
      currentValue: prefValid ? pref : (Number.isFinite(current) && current > 0 ? current : null),
      defaultValue: Number.isFinite(current) && current > 0 ? current : null,
      preference: pref,
      preferenceValid: pref === null ? null : prefValid,
      options: values.map((item) => ({ value: Number(item.value), name: item.name })),
      contextWindow: this.contextWindowFor(def.engine, provider, model),
      reason: info?.reason || (info ? null : 'unprobed'),
      error: info?.error || null,
    };
  }

  peekContext(provider, model) {
    return this.contextSnapshot(provider, model);
  }

  async getContextInfo(provider, model) {
    const def = engineByProvider(provider);
    if (!def) return null;
    const target = model || '';
    const key = contextKey(provider, target);
    const cached = this.contextInfo.get(key);
    const ttl = cached?.option ? CONTEXT_INFO_TTL_MS : CONTEXT_FAIL_TTL_MS;
    if (cached && Date.now() - Number(cached.at || 0) < ttl) return this.contextSnapshot(provider, target);
    let task = this.contextInflight.get(key);
    if (!task) {
      task = this.probeContextInfo(def, target, key).catch(() => {}).finally(() => {
        if (this.contextInflight.get(key) === task) this.contextInflight.delete(key);
      });
      this.contextInflight.set(key, task);
    }
    await task;
    return this.contextSnapshot(provider, target);
  }

  async probeContextInfo(def, model, key) {
    let acp = null;
    try {
      const engine = discoverEngine(def.engine, this.config);
      if (!engine.available) {
        this.storeContextInfo(key, { option: null, reason: 'unavailable' });
        return;
      }
      if (engine.auth === 'login-required') {
        this.storeContextInfo(key, { option: null, reason: 'login-required' });
        return;
      }
      const cwd = this.cwd();
      let options = [];
      const onUpdate = (update) => {
        if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) options = update.configOptions;
      };
      acp = await openAcp({ engine, cwd, onUpdate, onPermission: () => ({ outcome: { outcome: 'cancelled' } }) });
      this.activeAcps.add(acp);
      if (this.disposed) return;
      const init = await acp.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'dsh-agenthost', version: CLIENT_VERSION },
        clientCapabilities: engine.clientCapabilities || {},
      });
      if (Number(init?.protocolVersion) !== 1) throw new Error(`unsupported ACP protocol version ${init?.protocolVersion}`);
      const session = await acp.newSession({ cwd, mcpServers: [] });
      if (Array.isArray(session?.configOptions) && session.configOptions.length) options = session.configOptions;
      const sessionId = session?.sessionId || '';
      const modelOption = options.find((item) => item.id === 'model');
      if (model && modelOption && modelOption.currentValue !== model) {
        const allowed = Array.isArray(modelOption.options) ? modelOption.options.map((item) => item.value) : [];
        if (!allowed.length || allowed.includes(model)) {
          try {
            const updated = await acp.setSessionConfigOption({ sessionId, configId: 'model', value: model });
            if (Array.isArray(updated?.configOptions)) options = updated.configOptions;
          } catch { /* keep provisional options */ }
        }
      }
      const started = Date.now();
      while (!contextOptionOf(options) && Date.now() - started < CONTEXT_PROBE_WAIT_MS) await delay(100);
      const option = normalizeContextOption(contextOptionOf(options));
      this.storeContextInfo(key, option ? { option } : { option: null, reason: 'no-option' });
    } catch (error) {
      this.storeContextInfo(key, { option: null, reason: 'probe-failed', error: error?.message || String(error) });
    } finally {
      if (acp) {
        this.activeAcps.delete(acp);
        try { await acp.close(); } catch { /* already closed */ }
      }
    }
  }

  async setContextPreference(provider, model, value) {
    const def = engineByProvider(provider);
    if (!def) throw new Error('agenthost: 未知模型提供方。');
    if (value === null || value === undefined || value === '' || value === 'default' || value === 'auto') {
      delete this.contextPreferences[def.engine];
      this.savePreferences();
      return this.contextSnapshot(provider, model || '');
    }
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) throw new Error('agenthost: 无效的上下文大小。');
    const snapshot = await this.getContextInfo(provider, model || '');
    if (!snapshot?.supported) throw new Error('agenthost: 当前模型没有提供上下文大小选项。');
    if (!snapshot.options.some((item) => item.value === size)) {
      throw new Error(`agenthost: 不支持的上下文大小 ${size}。可选值: ${snapshot.options.map((item) => item.value).join(', ')}`);
    }
    this.contextPreferences[def.engine] = size;
    this.savePreferences();
    return this.contextSnapshot(provider, model || '');
  }

  async closePrewarmed(key, entry) {
    const current = this.prewarmed.get(key);
    if (entry && current !== entry) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      try { await entry.acp?.close?.(); } catch { /* already closed */ }
      return;
    }
    if (!current) return;
    if (current.idleTimer) {
      clearTimeout(current.idleTimer);
      current.idleTimer = null;
    }
    this.prewarmed.delete(key);
    try { await current.acp?.close?.(); } catch { /* already closed */ }
  }

  // Initialize an ACP process and its first engine-side session ahead of the
  // first prompt. The next real request adopts both and skips the cold start;
  // if never used, the process closes after the short prewarm TTL.
  //
  // sessionId is optional for compatibility with older clients. When given
  // (including an empty string for a fresh conversation), another session's
  // warm connection no longer suppresses this prewarm.
  prewarm(provider, model, sessionId) {
    const def = engineByProvider(provider);
    if (!def) return Promise.resolve({ ok: false, reason: 'unknown-provider' });
    if (this.disposed) return Promise.resolve({ ok: false, reason: 'disposed' });
    if (prewarmMs(this.config) <= 0) return Promise.resolve({ ok: false, reason: 'disabled' });
    const scoped = sessionId !== null && sessionId !== undefined;
    const scopedSession = scoped ? String(sessionId) : '';
    const key = scoped ? prewarmScopeKey(def.engine, scopedSession) : def.engine;
    const isWarm = (engineId) => {
      if (scoped) {
        const own = scopedSession ? this.connections.get(scopedSession) : null;
        return Boolean(own && own.engine === engineId && own.acp?.isAlive?.());
      }
      for (const connection of this.connections.values()) {
        if (connection.engine === engineId && connection.acp?.isAlive?.()) return true;
      }
      return false;
    };
    if (isWarm(def.engine)) {
      return Promise.resolve({ ok: true, skipped: 'warm' });
    }
    const existing = this.prewarmed.get(key);
    if (existing) {
      if (existing.acp?.isAlive?.() && existing.cwd === this.cwd()) return Promise.resolve({ ok: true, skipped: 'already' });
      void this.closePrewarmed(key, existing);
    }
    const pending = this.prewarming.get(key);
    if (pending) return pending;
    const task = (async () => {
      let acp = null;
      try {
        const engine = discoverEngine(def.engine, this.config);
        if (!engine.available) return { ok: false, reason: 'unavailable' };
        if (engine.auth === 'login-required') return { ok: false, reason: 'login-required' };
        const cwd = this.cwd();
        const optionsRef = { current: [] };
        acp = await openAcp({
          engine,
          cwd,
          onUpdate: (update) => {
            if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
              optionsRef.current = update.configOptions;
            }
          },
          onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
        });
        this.activeAcps.add(acp);
        if (this.disposed) return { ok: false, reason: 'disposed' };
        const init = await acp.initialize({
          protocolVersion: 1,
          clientInfo: { name: 'dsh-agenthost', version: CLIENT_VERSION },
          clientCapabilities: engine.clientCapabilities || {},
        });
        if (Number(init?.protocolVersion) !== 1) throw new Error(`unsupported ACP protocol version ${init?.protocolVersion}`);
        if (this.disposed) return { ok: false, reason: 'disposed' };
        if (isWarm(engine.id)) return { ok: true, skipped: 'warm' };

        // Creating the session is part of the cold start. If it fails (or the
        // engine never returns an id), keep the initialized process so the
        // first prompt can retry session creation without paying initialize
        // again.
        let acpSessionId = '';
        try {
          const session = await acp.newSession({ cwd, mcpServers: [] });
          acpSessionId = session?.sessionId || '';
          if (Array.isArray(session?.configOptions) && session.configOptions.length && !optionsRef.current.length) {
            optionsRef.current = session.configOptions;
          }
        } catch { /* first prompt falls back to acp.newSession() */ }
        if (this.disposed) return { ok: false, reason: 'disposed' };

        const previous = this.prewarmed.get(key);
        if (previous && previous.acp !== acp) void this.closePrewarmed(key, previous);
        const entry = { acp, engine: engine.id, cwd, optionsRef, acpSessionId, idleTimer: null };
        const ttl = prewarmMs(this.config);
        entry.idleTimer = setTimeout(() => { void this.closePrewarmed(key, entry); }, ttl);
        entry.idleTimer.unref?.();
        this.prewarmed.set(key, entry);
        this.activeAcps.delete(acp);
        acp = null;
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      } finally {
        if (acp) {
          this.activeAcps.delete(acp);
          try { await acp.close(); } catch { /* already closed */ }
        }
      }
    })();
    this.prewarming.set(key, task);
    void task.then(() => { if (this.prewarming.get(key) === task) this.prewarming.delete(key); });
    return task;
  }

  providerInfo(provider) {
    const def = engineByProvider(provider);
    return { id: provider, name: def?.displayName || provider };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    };
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options) => this.stream(options),
    };
  }

  async listModels(provider) {
    if (this.disposed) return [];
    const def = engineByProvider(provider);
    if (!def) return [];
    let engine;
    try { engine = discoverEngine(def.engine, this.config); } catch { return []; }
    if (!engine.available) return [];
    if (engine.auth === 'login-required') {
      return [{
        provider,
        id: 'auto',
        name: `${def.displayName}（请先登录）`,
        description: `请先在 ${engine.name} 桌面端登录，再重新打开模型菜单。`,
      }];
    }
    const cached = this.catalogs.get(engine.id);
    if (cached?.length) return cached.map((model) => ({ provider, ...model, name: modelDisplayName(model) }));
    const failedAt = this.catalogFailedAt.get(engine.id) || 0;
    if (Date.now() - failedAt < CATALOG_FAIL_TTL_MS) {
      return (FALLBACK_MODELS[engine.id] || []).map((model) => ({ provider, ...model, name: modelDisplayName(model) }));
    }
    try {
      const models = await this.discoverCatalog(engine);
      if (this.disposed) return [];
      if (models.length) {
        this.catalogs.set(engine.id, models);
        this.saveCatalogCache();
        try { this.onCatalog?.(provider); } catch { /* observer must not break discovery */ }
        return models.map((model) => ({ provider, ...model, name: modelDisplayName(model) }));
      }
    } catch { /* fall back to captured catalog */ }
    this.catalogFailedAt.set(engine.id, Date.now());
    return (FALLBACK_MODELS[engine.id] || []).map((model) => ({ provider, ...model, name: modelDisplayName(model) }));
  }

  async discoverCatalog(engine) {
    if (this.disposed) return [];
    const cwd = this.cwd();
    let options = [];
    const acp = await openAcp({
      engine,
      cwd,
      onUpdate: (update) => {
        if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) options = update.configOptions;
      },
      onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    });
    if (this.disposed) {
      try { await acp.close(); } catch { /* already closed */ }
      return [];
    }
    this.activeAcps.add(acp);
    try {
      const init = await acp.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'dsh-agenthost', version: CLIENT_VERSION },
        clientCapabilities: engine.clientCapabilities || {},
      });
      if (this.disposed) return [];
      if (Number(init?.protocolVersion) !== 1) throw new Error(`unsupported ACP protocol version ${init?.protocolVersion}`);
      const session = await acp.newSession({ cwd, mcpServers: [] });
      if (this.disposed) return [];
      if (Array.isArray(session?.configOptions) && session.configOptions.length) options = session.configOptions;
      const started = Date.now();
      while (!this.disposed && !options.some((item) => item.id === 'model') && Date.now() - started < CATALOG_WAIT_MS) await delay(150);
      if (this.disposed) return [];
      return modelsFromOptions(options);
    } finally {
      this.activeAcps.delete(acp);
      try { await acp.close(); } catch { /* already closed */ }
    }
  }

  async resolveModel(provider, model) {
    const def = engineByProvider(provider);
    const engineId = def?.engine || 'doubao';
    const models = this.catalogs.get(engineId) || FALLBACK_MODELS[engineId] || [];
    const known = models.find((item) => item.id === model);
    const efforts = EFFORTS[engineId] || EFFORTS.doubao;
    return {
      provider,
      id: model,
      name: known ? modelDisplayName(known) : model,
      ...(known?.description ? { description: known.description } : {}),
      context: { contextWindow: this.contextWindowFor(engineId, provider, model) },
      reasoning: {
        efforts,
        defaultEffort: engineId === 'doubao' ? 'medium' : 'high',
      },
    };
  }

  cwd() {
    return path.resolve(String(this.config.model_cwd || process.env.DSH_AGENTHOST_CWD || process.cwd()));
  }

  allowNestedTools() {
    return this.config.allow_nested_tools === true || process.env.DSH_AGENTHOST_ALLOW_NESTED_TOOLS === '1';
  }

  closeConnection(sessionKey, connection) {
    if (!connection) return Promise.resolve();
    if (connection.idleTimer) {
      clearTimeout(connection.idleTimer);
      connection.idleTimer = null;
    }
    if (this.connections.get(sessionKey) === connection) this.connections.delete(sessionKey);
    return Promise.resolve(connection.acp?.close?.()).catch(() => {});
  }

  armConnectionIdle(sessionKey, connection, ms) {
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.acp.setHandlers?.({
      onUpdate: (update) => {
        if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          connection.optionsRef.current = update.configOptions;
        }
      },
      onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    });
    connection.idleTimer = setTimeout(() => {
      void this.closeConnection(sessionKey, connection);
    }, ms);
    connection.idleTimer.unref?.();
  }

  async waitForConfig(optionsRef, session, requestedModel, timeoutMs = 2500) {
    if ((!optionsRef.current || !optionsRef.current.length) && Array.isArray(session?.configOptions) && session.configOptions.length) {
      optionsRef.current = session.configOptions;
    }
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const model = optionsRef.current?.find((item) => item.id === 'model');
      const allowed = Array.isArray(model?.options) ? model.options.map((item) => item.value) : [];
      if (model && (!requestedModel || !allowed.length || allowed.includes(requestedModel))) return;
      await delay(50);
    }
  }

  async applyConfig(engine, optionsRef, session, acp, sessionId, requestedModel, requestedEffort, requestedContextWindow) {
    await this.waitForConfig(optionsRef, session, requestedModel);
    const apply = async (id, value, label) => {
      const option = optionsRef.current?.find((item) => item.id === id);
      if (!option) {
        if (label === 'permission') return;
        throw new Error(`agenthost: ${engine.name} 没有提供 ${label} 配置项（${id}）。`);
      }
      const allowed = Array.isArray(option.options) ? option.options.map((item) => item.value) : [];
      if (allowed.length && !allowed.includes(value)) {
        throw new Error(`agenthost: ${engine.name} 不支持 ${label}="${value}"。可用值: ${allowed.join(', ')}`);
      }
      if (option.currentValue === value) return;
      const updated = await acp.setSessionConfigOption({ sessionId, configId: id, value });
      if (Array.isArray(updated?.configOptions)) optionsRef.current = updated.configOptions;
    };

    await apply('model', requestedModel, 'model');

    // Effort choices can change after a model switch (for example WorkBuddy
    // exposes a different `thought_level` set per model). Read them from the
    // updated config instead of the provisional session options.
    const effortOption = optionsRef.current.find((item) => item.id === 'effort' || item.id === 'thought_level');
    if (requestedEffort && effortOption) {
      const allowed = Array.isArray(effortOption.options) ? effortOption.options.map((item) => item.value) : [];
      let value = requestedEffort;
      if (engine.id !== 'doubao') value = value === 'none' ? 'disabled' : value;
      if (allowed.length && !allowed.includes(value)) {
        const fallback = allowed.includes('high') ? 'high' : (allowed.includes('medium') ? 'medium' : allowed[0]);
        value = fallback;
      }
      if (value) await apply(effortOption.id, value, 'effort');
    }

    if (engine.id === 'doubao') {
      const permission = optionsRef.current.find((item) => item.id === '_permissions');
      if (permission) {
        const allowed = Array.isArray(permission.options) ? permission.options.map((item) => item.value) : [];
        const preferred = this.allowNestedTools() ? 'always_allow' : 'ask_always';
        const value = allowed.includes(preferred) ? preferred : (allowed.includes('ask_risky') ? 'ask_risky' : allowed[0]);
        if (value) await apply('_permissions', value, 'permission');
      }
    } else {
      const mode = optionsRef.current.find((item) => item.id === 'mode');
      if (mode) {
        const allowed = Array.isArray(mode.options) ? mode.options.map((item) => item.value) : [];
        const preferred = this.allowNestedTools() ? 'fullAccess' : 'default';
        const value = allowed.includes(preferred) ? preferred : allowed[0];
        if (value) await apply('mode', value, 'permission');
      }
    }

    // `context_window` choices also depend on the selected model. Send the
    // persisted choice only when that model still supports it; otherwise the
    // engine default stays in effect and the UI explains why.
    const contextOption = contextOptionOf(optionsRef.current);
    if (contextOption) {
      const allowed = Array.isArray(contextOption.options) ? contextOption.options : [];
      const wanted = requestedContextWindow !== undefined
        ? requestedContextWindow
        : this.contextPreferences[engine.id];
      if (wanted !== undefined && wanted !== null) {
        const size = Number(wanted);
        const match = allowed.find((item) => Number(item.value) === size);
        if (match) await apply(contextOption.id, match.value, 'context');
      }
    }
  }

  async *stream(options) {
    if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
    const def = engineByProvider(options.provider);
    if (!def) throw new Error(`agenthost: 未知模型提供方 "${options.provider}"`);
    const engine = discoverEngine(def.engine, this.config);
    if (!engine.available) throw new Error(`agenthost: ${engine.name} 不可用：${engine.reason || '未找到安装'}`);
    if (engine.auth === 'login-required') {
      throw new Error(`agenthost: ${engine.name} 需要登录。请先打开 ${engine.name} 桌面端并登录，然后重试。${engine.hint || ''}`);
    }
    if (!options.model || options.model === 'auto' && engine.auth === 'login-required') {
      throw new Error(`agenthost: 请选择 ${engine.name} 的模型。`);
    }
    const signal = options.signal;
    if (signal?.aborted) throw abortError();

    // Auxiliary calls (compaction, …) carry the same sessionId as the
    // conversation but are not user turns. Keep them off the mapped ACP
    // session entirely, and never let them clobber its state.
    const auxiliary = Boolean(options.purpose);
    const sessionKey = !auxiliary && options.sessionId ? String(options.sessionId) : '';
    const messages = Array.isArray(options.messages) ? options.messages : [];
    const currentUser = lastUserIndex(messages);
    const ownsKey = Boolean(sessionKey) && !this.inflight.has(sessionKey);
    if (ownsKey) this.inflight.add(sessionKey);
    let mapping = ownsKey ? this.sessions.get(sessionKey) : null;
    // Reuse the ACP session only while the DSH transcript still contains the
    // turn it last answered, with no other human turn in between. After
    // compaction, a rewind, or a turn answered by another model the ACP
    // session no longer matches, so start fresh with a transcript.
    const reusable = Boolean(mapping)
      && mapping.engine === engine.id
      && reusableSession(messages, currentUser, mapping.lastMessageId);
    if (!reusable) {
      mapping = null;
      if (ownsKey) {
        this.sessions.delete(sessionKey);
        const stale = this.connections.get(sessionKey);
        if (stale) void this.closeConnection(sessionKey, stale);
      }
    }

    const cwd = this.cwd();
    let warm = null;
    if (ownsKey && mapping) {
      const existing = this.connections.get(sessionKey);
      if (existing) {
        const usable = existing.acp?.isAlive?.()
          && existing.engine === engine.id
          && existing.cwd === cwd
          && existing.acpSessionId === mapping.acpSessionId;
        if (usable) {
          warm = existing;
          if (warm.idleTimer) {
            clearTimeout(warm.idleTimer);
            warm.idleTimer = null;
          }
        } else {
          void this.closeConnection(sessionKey, existing);
        }
      }
    }
    let prewarmed = null;
    if (!warm) {
      const keys = [];
      if (!auxiliary) {
        if (sessionKey) keys.push(prewarmScopeKey(engine.id, sessionKey));
        keys.push(prewarmScopeKey(engine.id, ''));
      }
      keys.push(engine.id);
      const uniqueKeys = [...new Set(keys)];
      // A request can arrive while prewarm is still initializing. Wait for
      // the matching session scope instead of spawning a second cold copy.
      let preparing = null;
      for (const key of uniqueKeys) {
        const pending = this.prewarming.get(key);
        if (pending) { preparing = pending; break; }
      }
      if (preparing) {
        try {
          await waitWithAbort(preparing, signal);
        } catch (error) {
          if (signal?.aborted) throw abortError();
          /* prewarm failed; fall through to a cold start */
        }
        if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
        if (signal?.aborted) throw abortError();
      }
      let readyKey = null;
      let ready = null;
      for (const key of uniqueKeys) {
        const entry = this.prewarmed.get(key);
        if (entry) { readyKey = key; ready = entry; break; }
      }
      if (ready) {
        if (ready.acp?.isAlive?.() && ready.cwd === cwd) {
          prewarmed = ready;
          this.prewarmed.delete(readyKey);
          if (ready.idleTimer) {
            clearTimeout(ready.idleTimer);
            ready.idleTimer = null;
          }
        } else {
          void this.closePrewarmed(readyKey, ready);
        }
      }
    }
    const queue = [];
    let notify = null;
    const wake = () => { const fn = notify; notify = null; fn?.(); };
    let phase = 'init';
    let configOptions = warm?.optionsRef?.current || [];
    let optionsRef = warm?.optionsRef || null;
    let configRevision = 0;
    let acp;
    let connection = warm;
    let activeSessionId = warm?.acpSessionId || mapping?.acpSessionId || '';
    let signalAborted = false;
    let timedOut = false;
    let completed = false;
    let keepConnectionAlive = false;
    let toolUseDenied = false;
    let idleTimer = null;
    let armIdle = () => {};
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const onUpdate = (update, updateSessionId) => {
      if (!update) return;
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        if (activeSessionId && updateSessionId && updateSessionId !== activeSessionId) return;
        configRevision += 1;
        configOptions = update.configOptions;
        if (optionsRef) optionsRef.current = configOptions;
        return;
      }
      if (phase !== 'prompt') return;
      armIdle();
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        queue.push({ kind: 'text', text: update.content.text });
        wake();
      } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        queue.push({ kind: 'reasoning', text: update.content.text });
        wake();
      }
    };
    const nestedToolsAllowed = this.allowNestedTools();
    const onPermission = (params) => {
      armIdle();
      const choices = Array.isArray(params?.options) ? params.options : [];
      if (!nestedToolsAllowed) {
        toolUseDenied = true;
        // ACP distinguishes "the user said no" from "the request was
        // cancelled". Some engines still end the prompt on a rejection, so
        // the cancelled result is handled separately below as well.
        const rejected = choices.find((item) => item.kind === 'reject_once')
          || choices.find((item) => item.kind === 'reject_always');
        return rejected?.optionId
          ? { outcome: { outcome: 'selected', optionId: rejected.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }
      const selected = choices.find((item) => item.kind === 'allow_once')
        || choices.find((item) => item.kind === 'allow_always')
        || choices.find((item) => /allow|approve|允许/i.test(String(item.name || '')));
      if (selected?.optionId) return { outcome: { outcome: 'selected', optionId: selected.optionId } };
      toolUseDenied = true;
      return { outcome: { outcome: 'cancelled' } };
    };

    let freshSession = false;
    let onAbort = null;
    const onEarlyAbort = () => {
      signalAborted = true;
      try { void acp?.close(); } catch { /* already closed */ }
    };
    signal?.addEventListener('abort', onEarlyAbort, { once: true });
    try {
      if (warm) {
        acp = warm.acp;
        this.activeAcps.add(acp);
        acp.setHandlers({ onUpdate, onPermission });
        optionsRef = warm.optionsRef;
        configOptions = optionsRef.current;
        activeSessionId = warm.acpSessionId || activeSessionId;
      } else {
        if (prewarmed) {
          acp = prewarmed.acp;
          this.activeAcps.add(acp);
          acp.setHandlers({ onUpdate, onPermission });
          optionsRef = prewarmed.optionsRef || { current: [] };
          configOptions = optionsRef.current;
        } else {
          acp = await openAcp({ engine, cwd, onUpdate, onPermission });
          this.activeAcps.add(acp);
          if (signal?.aborted) throw abortError();
          const init = await acp.initialize({
            protocolVersion: 1,
            clientInfo: { name: 'dsh-agenthost', version: CLIENT_VERSION },
            clientCapabilities: engine.clientCapabilities || {},
          });
          if (signal?.aborted) throw abortError();
          if (Number(init?.protocolVersion) !== 1) throw new Error(`agenthost: unsupported ACP protocol version ${init?.protocolVersion}`);
        }

        if (!optionsRef) optionsRef = { current: configOptions };
        configOptions = optionsRef.current;
        let session = null;
        if (mapping?.acpSessionId) {
          const loadRevision = configRevision;
          try {
            phase = 'loading';
            session = await acp.loadSession({ cwd, sessionId: mapping.acpSessionId, mcpServers: [] });
            activeSessionId = session?.sessionId || mapping.acpSessionId;
            if (signal?.aborted) throw abortError();
            // A prewarmed connection was created with a fresh session and
            // therefore holds that session's provisional config options.
            // After resuming a mapped session, its returned options win unless
            // a newer config_option_update already arrived during the load.
            if (configRevision === loadRevision) {
              if (Array.isArray(session?.configOptions) && session.configOptions.length) {
                optionsRef.current = session.configOptions;
              } else {
                optionsRef.current = optionsRef.current.map((item) => ({ ...item, currentValue: undefined }));
              }
            }
          } catch (error) {
            if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
            if (signal?.aborted) throw abortError();
            session = null;
            activeSessionId = '';
          }
        }
        freshSession = !session;
        if (!session && prewarmed?.acpSessionId) {
          // prewarm already created this fresh ACP session; adopt it.
          activeSessionId = prewarmed.acpSessionId;
          session = { sessionId: activeSessionId };
          // It has no engine-side history yet, so the first prompt must still
          // carry the DSH transcript (for example after a model switch or
          // compaction on an existing conversation).
          freshSession = true;
        }
        if (!session) {
          phase = 'loading';
          const newRevision = configRevision;
          session = await acp.newSession({ cwd, mcpServers: [] });
          if (signal?.aborted) throw abortError();
          activeSessionId = session?.sessionId || '';
          if (!activeSessionId) throw new Error('agenthost: 引擎没有返回 sessionId');
          // session/new may return provisional options (for example four
          // generic tiers). A config_option_update with the real model list
          // can arrive before newSession resolves, so never overwrite a newer
          // live update.
          if (configRevision === newRevision) {
            if (Array.isArray(session?.configOptions) && session.configOptions.length) {
              optionsRef.current = session.configOptions;
            } else {
              optionsRef.current = optionsRef.current.map((item) => ({ ...item, currentValue: undefined }));
            }
          }
        }
        configOptions = optionsRef.current;
      }
      await this.applyConfig(
        engine, optionsRef, { configOptions: optionsRef.current }, acp, activeSessionId,
        options.model, options.reasoningEffort,
        this.contextWindowFor(engine.id, options.provider, options.model),
      );
      configOptions = optionsRef.current;
      if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
      if (signal?.aborted) throw abortError();

      let promptParts;
      if (options.purpose) {
        promptParts = [{ type: 'text', text: buildPrompt(options, false) }];
      } else {
        const attachments = typeof this.attachments === 'function' ? this.attachments() : this.attachments;
        promptParts = await buildPromptParts(options, freshSession, {
          attachments,
          capabilities: acp.capabilities?.() || {},
          limits: resolveAttachmentLimits(this.config),
          signal,
        });
      }
      if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
      if (signal?.aborted) throw abortError();
      phase = 'prompt';
      signal?.removeEventListener('abort', onEarlyAbort);

      const idleTimeout = idleTimeoutMs(this.config);
      armIdle = () => {
        clearIdle();
        if (!idleTimeout || signalAborted || timedOut || settled) return;
        idleTimer = setTimeout(() => {
          timedOut = true;
          signalAborted = true;
          try { void acp?.cancel({ sessionId: activeSessionId }); } catch { /* best effort */ }
          wake();
        }, idleTimeout);
      };
      onAbort = () => {
        signalAborted = true;
        clearIdle();
        try { void acp?.cancel({ sessionId: activeSessionId }); } catch { /* best effort */ }
        wake();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      let settled = false;
      let result = null;
      let error = null;
      const promptPromise = acp.prompt({ sessionId: activeSessionId, prompt: promptParts });
      promptPromise.then((value) => { result = value; settled = true; clearIdle(); wake(); }, (reason) => { error = reason; settled = true; clearIdle(); wake(); });
      armIdle();

      let block = null;
      let nextIndex = 0;
      let hasText = false;
      const openBlock = function* (kind) {
        if (block && block.kind === kind) return;
        if (block) {
          yield { type: 'block-end', index: block.index, block: { type: block.kind, text: block.text } };
          block = null;
        }
        block = { kind, index: nextIndex++, text: '' };
        yield { type: 'block-start', index: block.index, blockType: kind };
      };
      const emitToolNotice = function* () {
        const notice = nestedToolsAllowed
          ? `${engine.name} 请求使用本地工具，但没有可自动允许的权限选项，因此本次没有执行工具操作。`
          : `${engine.name} 想使用文件或命令工具，但 AgentHost 的模型模式默认不允许嵌套工具，因此本次没有执行任何本地操作。要让模型直接操作文件，请在 DSH 的 agenthost 插件配置里设置 allow_nested_tools: true 后重试。`;
        yield* openBlock('text');
        block.text += notice;
        hasText = true;
        yield { type: 'text-delta', index: block.index, text: notice };
        yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } };
        block = null;
        yield { type: 'finish', reason: { kind: 'stop' } };
      };

      while ((!settled && !signalAborted) || queue.length) {
        if (!queue.length && !settled && !signalAborted) await new Promise((resolve) => { notify = resolve; });
        while (queue.length) {
          const event = queue.shift();
          if (!event?.text) continue;
          yield* openBlock(event.kind);
          block.text += event.text;
          if (event.kind === 'text') { hasText = true; yield { type: 'text-delta', index: block.index, text: event.text }; }
          else yield { type: 'reasoning-delta', index: block.index, text: event.text };
        }
      }
      clearIdle();
      if (block) {
        yield { type: 'block-end', index: block.index, block: { type: block.kind, text: block.text } };
        block = null;
      }
      signal?.removeEventListener('abort', onAbort);

      if (signalAborted || signal?.aborted) {
        if (timedOut) {
          const seconds = idleTimeout >= 1000 ? Math.round(idleTimeout / 1000) : (idleTimeout / 1000).toFixed(1);
          throw new Error(`agenthost: ${engine.name} 在 ${seconds} 秒内没有任何输出或进度，已自动取消。可在插件配置里调大 idle_timeout_ms，或设为 0 关闭空闲超时。`);
        }
        const abortError = new Error('agenthost: 请求已取消。');
        abortError.name = 'AbortError';
        throw abortError;
      }
      if (error) {
        const message = error?.message || String(error);
        const stderr = acp.getStderr?.() || '';
        throw new Error(`agenthost: ${engine.name} 请求失败：${message}${stderr ? `\n${clip(stderr, 2000)}` : ''}`);
      }
      if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
      if (result?.stopReason === 'cancelled') {
        // WorkBuddy ends the prompt as "cancelled / PERMISSION_DENIED" even
        // when the client explicitly selects reject_once. With nested tools
        // off that is the documented policy, not an engine failure: return a
        // normal assistant notice so the user can continue the conversation.
        if (toolUseDenied) {
          yield* emitToolNotice();
          return;
        }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '引擎取消了本次请求。', code: 'AGENTHOST_CANCELLED' } } };
        return;
      }
      // An engine may accept the rejection and end normally without any text.
      // That is still a policy notice to show the user, not missing output.
      if (!hasText && toolUseDenied) {
        yield* emitToolNotice();
        return;
      }
      if (!hasText) throw new Error(`agenthost: ${engine.name} 没有返回文本输出。`);
      // Only a completed turn becomes reusable state; aborted or failed turns
      // leave the next request to start from a clean ACP session.
      if (ownsKey) {
        const lastMessageId = currentUser >= 0 ? messages[currentUser]?.id : undefined;
        if (lastMessageId) {
          this.sessions.set(sessionKey, { engine: engine.id, acpSessionId: activeSessionId, lastMessageId });
          const keepAlive = keepAliveMs(this.config);
          if (keepAlive > 0) {
            if (!connection) {
              connection = {
                acp,
                engine: engine.id,
                cwd,
                acpSessionId: activeSessionId,
                optionsRef,
                idleTimer: null,
              };
            }
            connection.engine = engine.id;
            connection.cwd = cwd;
            connection.acpSessionId = activeSessionId;
            connection.optionsRef = optionsRef;
            this.connections.set(sessionKey, connection);
            this.armConnectionIdle(sessionKey, connection, keepAlive);
            keepConnectionAlive = true;
          }
        } else {
          this.sessions.delete(sessionKey);
        }
      }
      completed = true;
      yield { type: 'finish', reason: { kind: 'stop' } };
    } catch (error) {
      if (this.disposed) throw new Error('agenthost: model adapter 已卸载。');
      if (signal?.aborted) throw abortError();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onEarlyAbort);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (acp) this.activeAcps.delete(acp);
      if (ownsKey) {
        if (!completed) this.sessions.delete(sessionKey);
        this.inflight.delete(sessionKey);
      }
      clearIdle();
      if (this.disposed) {
        try { await acp?.close(); } catch { /* already closed */ }
      } else if (!keepConnectionAlive) {
        if (ownsKey && connection && this.connections.get(sessionKey) === connection) {
          await this.closeConnection(sessionKey, connection);
        } else {
          try { await acp?.close(); } catch { /* already closed */ }
        }
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const [sessionKey, connection] of [...this.connections]) {
      void this.closeConnection(sessionKey, connection);
    }
    for (const [key, entry] of [...this.prewarmed]) {
      void this.closePrewarmed(key, entry);
    }
    for (const acp of [...this.activeAcps]) {
      try { void acp?.close?.(); } catch { /* already closed */ }
    }
    this.activeAcps.clear();
    this.prewarmed.clear();
    this.prewarming.clear();
    this.sessions.clear();
    this.connections.clear();
    this.inflight.clear();
  }
}
