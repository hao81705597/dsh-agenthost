import assert from 'node:assert/strict';
import {
  UsageService,
  isLoopbackRequest,
  resolveModelPricing,
} from '../lib/usage.js';

const at = (iso) => Date.parse(iso);

const active = resolveModelPricing({
  creditMultiplier: 0.03,
  promos: [{
    badge: { label: '限时免费' },
    discount: { multiplier: 0, displayMode: 'replace' },
    schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '08:00', end: '24:00' }] },
    priority: 1,
  }],
}, at('2026-12-27T22:00:00+08:00'));
assert.equal(active.baseMultiplier, 0.03);
assert.equal(active.multiplier, 0);
assert.equal(active.promoLabel, '限时免费');

const inactive = resolveModelPricing({
  creditMultiplier: 0.03,
  promos: [{
    badge: { label: '早鸟' },
    discount: { multiplier: 0.5, displayMode: 'replace' },
    schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '08:00', end: '09:00' }] },
    priority: 1,
  }],
}, at('2026-12-27T22:00:00+08:00'));
assert.equal(inactive.multiplier, 0.03);
assert.equal(inactive.promoLabel, null);

const unscheduled = resolveModelPricing({
  creditMultiplier: 0.03,
  promos: [{
    badge: { label: '活动' },
    discount: { multiplier: 0, displayMode: 'replace' },
    priority: 1,
  }],
}, at('2026-12-27T22:00:00+08:00'));
assert.equal(unscheduled.multiplier, 0.03, 'unscheduled promo must not change price');
assert.equal(unscheduled.promoLabel, '活动');

assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:64391' } }), true);
assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: 'localhost:64391' } }), true);
assert.equal(isLoopbackRequest({ socket: { remoteAddress: '10.0.0.4' }, headers: { host: '127.0.0.1:64391' } }), false);
assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'example.com' } }), false);
assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:64391', origin: 'https://example.com' } }), false);

let calls = 0;
const fetchImpl = async (url) => {
  calls += 1;
  if (String(url).includes('/account-credits')) {
    return {
      ok: true,
      json: async () => ({
        accounts: [{
          id: 'acc-1',
          accountName: 'Test Account',
          selected: true,
          credits: 674.59,
          expiringSoon: 10,
          nearestExpiryMs: Date.UTC(2027, 0, 2),
        }],
      }),
    };
  }
  return {
    ok: true,
    json: async () => ({
      accounts: [{ id: 'acc-1', accountName: 'Test Account', selected: true }],
      models: [{ id: 'm1', name: 'Model One', creditMultiplier: 0.03 }],
    }),
  };
};
let clock = at('2026-12-27T22:00:00+08:00');
const service = new UsageService({
  config: {},
  fetchImpl,
  now: () => clock,
  cacheTtlMs: 30000,
});
const first = await service.get('agenthost-workbuddy', { baseUrl: 'http://127.0.0.1:1' });
assert.equal(first.available, true);
assert.equal(first.region, 'global');
assert.equal(first.accounts.length, 1);
assert.equal(first.accounts[0].credits, 674.59);
assert.equal(first.accounts[0].expiringSoon, 10);
assert.equal(first.accounts[0].expiryAt, Date.UTC(2027, 0, 2));
assert.equal(first.models[0].multiplier, 0.03);
assert.equal(calls, 2);

await service.get('agenthost-workbuddy', { baseUrl: 'http://127.0.0.1:1' });
assert.equal(calls, 2, 'second read inside TTL must use cache');
await service.get('agenthost-workbuddy', { baseUrl: 'http://127.0.0.1:1', force: true });
assert.equal(calls, 4, 'force must bypass cache');

const missing = new UsageService({
  config: {},
  fetchImpl: async () => ({ ok: false, status: 404 }),
  now: () => clock,
});
const unavailable = await missing.get('agenthost-workbuddy-cn', { baseUrl: 'http://127.0.0.1:1' });
assert.equal(unavailable.available, false);
assert.equal(unavailable.reason, 'connector-unavailable');

console.log('usage-smoke: PASS (pricing windows, promo rules, loopback guard, credits merge, cache, unavailable state)');
