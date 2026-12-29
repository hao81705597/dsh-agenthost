import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { discoverEngine } from './engines.js';

const execFileAsync = promisify(execFile);
const CONNECTOR_BASE = '/plugins/dsh-connect-workbuddy';
// The connector's cold /usage round-trip has been observed taking 5–9 seconds;
// leave enough headroom so the first readout does not fail before data arrives.
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_CACHE_TTL_MS = 30000;

export const USAGE_PROVIDERS = [
  { id: 'agenthost-workbuddy', kind: 'workbuddy', region: 'global' },
  { id: 'agenthost-workbuddy-cn', kind: 'workbuddy', region: 'cn' },
  { id: 'agenthost-doubao', kind: 'doubao' },
];

const PROVIDER_MAP = new Map(USAGE_PROVIDERS.map((entry) => [entry.id, entry]));

/** Metadata for one provider id, or undefined when the id is not an AgentHost provider. */
export function usageProvider(providerId) {
  return PROVIDER_MAP.get(String(providerId || ''));
}

function pickText(zh, en) {
  return typeof zh === 'string' && zh ? zh : typeof en === 'string' ? en : '';
}

function stripAnsi(value) {
  return String(value || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

function zonedMinutes(nowMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return hour * 60 + minute;
  } catch {
    return null;
  }
}

function promoActiveAt(promo, nowMs) {
  const schedule = promo?.schedule;
  if (!schedule) return true;
  if (typeof schedule.validFrom === 'number' && nowMs < schedule.validFrom) return false;
  if (typeof schedule.validUntil === 'number' && nowMs >= schedule.validUntil) return false;
  if (schedule.dailyUnusable === true) return false;
  if (!Array.isArray(schedule.daily) || schedule.daily.length === 0) return true;
  const minutes = zonedMinutes(nowMs, schedule.timezone);
  if (minutes === null) return false;
  return schedule.daily.some((window) => {
    const start = parseClock(window?.start);
    const end = parseClock(window?.end);
    if (start === null || end === null) return false;
    if (start === end) return true;
    if (end > start) return minutes >= start && minutes < end;
    return minutes >= start || minutes < end;
  });
}

/**
 * Resolve the multiplier a model shows right now. The catalog figure stays
 * authoritative; a running promotion only replaces it when it carries an
 * explicit replace/strikethrough discount. Promotions without a schedule may
 * still supply a badge, but never a price (same rule the connector UI uses).
 */
export function resolveModelPricing(model, nowMs) {
  const base = typeof model?.creditMultiplier === 'number' && Number.isFinite(model.creditMultiplier)
    ? model.creditMultiplier
    : null;
  const promos = (Array.isArray(model?.promos) ? [...model.promos] : []).sort((a, b) => {
    const priority = (Number(b?.priority) || 0) - (Number(a?.priority) || 0);
    if (priority !== 0) return priority;
    return (a?.source === 'promotion' ? 0 : 1) - (b?.source === 'promotion' ? 0 : 1);
  });
  let pricePromo = null;
  let badgePromo = null;
  for (const promo of promos) {
    if (!promoActiveAt(promo, nowMs)) continue;
    const discount = promo?.discount;
    if (!pricePromo
      && promo?.schedule
      && typeof discount?.multiplier === 'number'
      && Number.isFinite(discount.multiplier)
      && (discount.displayMode === 'replace' || discount.displayMode === 'strikethrough')) {
      pricePromo = promo;
    }
    if (!badgePromo && promo?.schedule && promo?.badge) badgePromo = promo;
  }
  if (!badgePromo) {
    badgePromo = promos.find((promo) => promoActiveAt(promo, nowMs)
      && promo?.badge
      && promo.badge.display !== 'activeOnly') || null;
  }
  const chosen = pricePromo || badgePromo;
  return {
    baseMultiplier: base,
    multiplier: pricePromo ? pricePromo.discount.multiplier : base,
    promoLabel: chosen?.badge ? pickText(chosen.badge.label, chosen.badge.labelEn) || null : null,
    promoHover: chosen?.hover ? pickText(chosen.hover.textZh, chosen.hover.textEn) || null : null,
  };
}

function normalizeAccounts(usage, creditsDoc) {
  const creditById = new Map();
  for (const account of Array.isArray(creditsDoc?.accounts) ? creditsDoc.accounts : []) {
    creditById.set(String(account?.id), account);
  }
  return (Array.isArray(usage?.accounts) ? usage.accounts : []).map((account) => {
    const credit = creditById.get(String(account?.id));
    const credits = typeof credit?.credits === 'number' && Number.isFinite(credit.credits)
      ? credit.credits
      : null;
    const expiringSoon = typeof credit?.expiringSoon === 'number' && credit.expiringSoon > 0
      ? credit.expiringSoon
      : null;
    const expiryAt = typeof credit?.nextExpiry?.atMs === 'number'
      ? credit.nextExpiry.atMs
      : typeof credit?.nearestExpiryMs === 'number'
        ? credit.nearestExpiryMs
        : null;
    return {
      name: String(account?.accountName || account?.name || '—'),
      selected: account?.selected === true,
      credits,
      expiringSoon,
      expiryAt: expiringSoon !== null ? expiryAt : null,
    };
  });
}

function normalizeModels(usage, nowMs) {
  return (Array.isArray(usage?.models) ? usage.models : []).map((model) => {
    const pricing = resolveModelPricing(model, nowMs);
    return {
      id: String(model?.id || ''),
      name: String(model?.name || model?.id || '—'),
      ...pricing,
    };
  }).filter((model) => model.id !== '');
}

function unavailable(meta, reason, nowMs, extra = {}) {
  return {
    ok: true,
    provider: meta.id,
    kind: meta.kind,
    ...(meta.region ? { region: meta.region } : {}),
    available: false,
    signedIn: false,
    reason,
    fetchedAt: nowMs,
    accounts: [],
    models: [],
    creditSupported: meta.kind === 'workbuddy',
    multiplierSupported: meta.kind === 'workbuddy',
    ...extra,
  };
}

async function fetchJson(fetchImpl, url, timeoutMs) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return { ok: false, status: response.status };
  return { ok: true, body: await response.json() };
}

export async function readWorkBuddyUsage(meta, baseUrl, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return unavailable(meta, 'host-unavailable', nowMs);
  const region = meta.region === 'cn' ? 'cn' : 'global';
  let usage;
  let credits;
  try {
    [usage, credits] = await Promise.all([
      fetchJson(fetchImpl, `${base}${CONNECTOR_BASE}/usage?region=${region}`, timeoutMs),
      fetchJson(fetchImpl, `${base}${CONNECTOR_BASE}/account-credits?region=${region}`, timeoutMs).catch(() => ({ ok: false })),
    ]);
  } catch {
    return unavailable(meta, 'connector-unavailable', nowMs);
  }
  if (!usage.ok) {
    return unavailable(meta, usage.status === 404 ? 'connector-unavailable' : 'connector-error', nowMs, { status: usage.status });
  }
  const accounts = normalizeAccounts(usage.body, credits.ok ? credits.body : null);
  return {
    ok: true,
    provider: meta.id,
    kind: 'workbuddy',
    region,
    available: true,
    signedIn: accounts.length > 0,
    source: 'dsh-connect-workbuddy',
    fetchedAt: nowMs,
    accounts,
    models: normalizeModels(usage.body, nowMs),
    creditSupported: true,
    multiplierSupported: true,
    creditsUnavailable: !credits.ok,
  };
}

function maskUserId(value) {
  const id = String(value || '');
  if (!id) return null;
  if (id.length < 7) return '****';
  return `${id.slice(0, 3)}****${id.slice(-2)}`;
}

export async function readDoubaoUsage(meta, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = options.execFileImpl ?? execFileAsync;
  let engine;
  try {
    engine = discoverEngine('doubao', options.config || {});
  } catch {
    engine = null;
  }
  const entry = engine?.meta?.entry;
  if (!engine?.available || !entry) return unavailable(meta, 'cli-missing', nowMs);
  const native = Boolean(engine.meta?.native);
  const env = { ...process.env, ...(engine.env || {}) };
  if (native) delete env.ELECTRON_RUN_AS_NODE;
  else env.ELECTRON_RUN_AS_NODE = '1';
  let output;
  try {
    // Native doubao.exe takes the auth command directly; the npm wrapper is
    // a Node script and still needs run.cjs as its first argument.
    const result = await run(engine.command || process.execPath, native ? ['auth', 'status'] : [entry, 'auth', 'status'], {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    output = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  } catch (error) {
    output = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
    if (!/未登录|not logged in|请先登录|登录已过期|login required/i.test(stripAnsi(output))) {
      return unavailable(meta, 'cli-error', nowMs);
    }
  }
  const text = stripAnsi(output);
  if (/未登录|not logged in|请先登录|登录已过期|login required/i.test(text)) {
    return unavailable(meta, 'not-signed-in', nowMs, { available: true, source: 'doubao-cli' });
  }
  if (!/登录成功|已登录|logged in/i.test(text)) {
    return unavailable(meta, 'not-signed-in', nowMs, { available: true, source: 'doubao-cli' });
  }
  const idMatch = /用户\s*ID[：:]\s*([A-Za-z0-9_-]+)/i.exec(text);
  return {
    ok: true,
    provider: meta.id,
    kind: 'doubao',
    available: true,
    signedIn: true,
    source: 'doubao-cli',
    fetchedAt: nowMs,
    accounts: [{
      name: '豆包账号',
      selected: true,
      credits: null,
      accountMasked: maskUserId(idMatch?.[1]),
    }],
    models: [],
    creditSupported: false,
    multiplierSupported: false,
  };
}

/** Bounded, loopback-only guard for the usage endpoint. */
export function isLoopbackRequest(req) {
  const remote = String(req?.socket?.remoteAddress || '');
  const remoteOk = remote === '127.0.0.1'
    || remote === '::1'
    || remote === '::ffff:127.0.0.1';
  if (!remoteOk) return false;
  const hostHeader = String(req?.headers?.host || '');
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return false;
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)) return false;
  const origin = req?.headers?.origin;
  if (origin) {
    try {
      const originHost = new URL(String(origin)).hostname;
      if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(originHost)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Read-through cache over the three read-only usage sources. Only successful,
 * available answers are cached, so installing a missing connector or signing
 * in is visible on the next request (or immediately with ?refresh=1).
 */
export class UsageService {
  constructor(options = {}) {
    this.config = options.config || {};
    this.fetchImpl = options.fetchImpl;
    this.execFileImpl = options.execFileImpl;
    this.now = options.now || (() => Date.now());
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.cache = new Map();
    this.inflight = new Map();
  }

  clear() {
    this.cache.clear();
  }

  async get(providerId, options = {}) {
    const meta = usageProvider(providerId);
    if (!meta) return null;
    const nowMs = this.now();
    const cached = this.cache.get(meta.id);
    if (!options.force && cached && nowMs - cached.at < this.cacheTtlMs) return cached.data;
    if (this.inflight.has(meta.id)) return this.inflight.get(meta.id);
    const task = (async () => {
      const shared = {
        config: this.config,
        nowMs,
        fetchImpl: this.fetchImpl,
        execFileImpl: this.execFileImpl,
      };
      const data = meta.kind === 'doubao'
        ? await readDoubaoUsage(meta, shared)
        : await readWorkBuddyUsage(meta, options.baseUrl, shared);
      if (data?.ok && data.available) this.cache.set(meta.id, { at: this.now(), data });
      return data;
    })().finally(() => {
      this.inflight.delete(meta.id);
    });
    this.inflight.set(meta.id, task);
    return task;
  }
}
