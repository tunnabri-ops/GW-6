'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateConfig, hashKey } = require('../src/config');
const { Router, estimateTokens, costUsd } = require('../src/router');
const { UsageStore, findKey } = require('../src/store');

function config() {
  return validateConfig({
    deployments: [
      { id: 'heavy', model: 'fast', provider: 'mock', upstreamModel: 'm1', weight: 3, inputPer1k: 1, outputPer1k: 2 },
      { id: 'light', model: 'fast', provider: 'mock', upstreamModel: 'm2', weight: 1 },
      { id: 'backup', model: 'slow', provider: 'mock', upstreamModel: 'm3' },
    ],
    fallbacks: { fast: ['slow'] },
    keys: [{ id: 'app', keyHash: hashKey('k1') }],
  }).config;
}

test('weighted round-robin favours the heavier deployment 3:1', () => {
  const router = new Router(config());
  const picks = { heavy: 0, light: 0 };
  for (let i = 0; i < 40; i++) picks[router.candidates('fast')[0].id]++;
  assert.equal(picks.heavy, 30);
  assert.equal(picks.light, 10);
});

test('a failed deployment cools down and stops being picked first', () => {
  let now = 1000;
  const router = new Router(config(), { cooldownMs: 5000, now: () => now });
  const heavy = config().deployments[0];
  router.report(heavy, false, 10);
  for (let i = 0; i < 5; i++) assert.equal(router.candidates('fast')[0].id, 'light');
  now += 5001;
  const firsts = new Set(Array.from({ length: 8 }, () => router.candidates('fast')[0].id));
  assert.ok(firsts.has('heavy'));
});

test('plan walks alias candidates then fallback aliases, deduped', () => {
  const router = new Router(config());
  const plan = router.plan('fast');
  assert.deepEqual(plan.map((p) => p.alias), ['fast', 'fast', 'slow']);
  assert.equal(new Set(plan.map((p) => p.deployment.id)).size, 3);
  assert.deepEqual(router.plan('ghost'), []);
});

test('cost and token estimates are plain arithmetic', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('a'.repeat(41)), 11);
  assert.equal(costUsd({ inputPer1k: 1, outputPer1k: 2 }, 1000, 500), 2);
});

test('usage store persists atomically and summarises per key/model/day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw6-'));
  const file = path.join(dir, 'usage.json');
  const store = new UsageStore(file);
  store.record({ at: Date.UTC(2026, 11, 25, 10), keyId: 'app', model: 'fast', deployment: 'heavy', inputTokens: 100, outputTokens: 50, costUsd: 0.2, latencyMs: 12 });
  store.record({ at: Date.UTC(2026, 11, 25, 11), keyId: 'app', model: 'fast', error: 'boom', latencyMs: 5 });
  const reopened = new UsageStore(file);
  const summary = reopened.summary();
  assert.equal(summary.total.requests, 2);
  assert.equal(summary.total.costUsd, 0.2);
  assert.equal(summary.total.errors, 1);
  assert.equal(summary.days['2026-12-25'].requests, 2);
  assert.equal(reopened.spentByKey('app'), 0.2);
  assert.equal(reopened.spentByKey('nobody'), 0);
  assert.ok(!JSON.stringify(summary).includes('prompt'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rpm window allows up to the limit then refuses', () => {
  const store = new UsageStore(null);
  assert.equal(store.allowRequest('app', 2, 1000), true);
  assert.equal(store.allowRequest('app', 2, 2000), true);
  assert.equal(store.allowRequest('app', 2, 3000), false);
  assert.equal(store.allowRequest('app', 2, 62000), true);
  assert.equal(store.allowRequest('app', null, 3000), true);
});

test('findKey matches by hash and rejects everything else', () => {
  const cfg = config();
  assert.equal(findKey(cfg, 'k1').id, 'app');
  assert.equal(findKey(cfg, 'k2'), null);
  assert.equal(findKey(cfg, ''), null);
  assert.equal(findKey(cfg, undefined), null);
});
