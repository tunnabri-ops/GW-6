'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig, hashKey, modelsOf } = require('../src/config');
const { scanText, applyGuardrails, luhnOk } = require('../src/guardrails');

const base = () => ({
  deployments: [
    { id: 'a', model: 'fast', provider: 'mock', upstreamModel: 'm1' },
    { id: 'b', model: 'smart', provider: 'anthropic', upstreamModel: 'c1', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  ],
  fallbacks: { smart: ['fast'] },
  keys: [{ id: 'app', keyHash: hashKey('secret-key'), budgetUsd: 10, rpm: 30 }],
});

test('valid config passes and fills defaults', () => {
  const r = validateConfig(base());
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.config.host, '127.0.0.1');
  assert.equal(r.config.port, 4106);
  assert.equal(r.config.deployments[0].weight, 1);
  assert.deepEqual(modelsOf(r.config), ['fast', 'smart']);
});

test('duplicate deployment ids and unknown providers are errors', () => {
  const cfg = base();
  cfg.deployments.push({ id: 'a', model: 'x', provider: 'nope' });
  const r = validateConfig(cfg);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('duplicated')));
  assert.ok(r.errors.some((e) => e.includes('provider')));
});

test('fallback to an unknown alias is an error, self-fallback too', () => {
  const cfg = base();
  cfg.fallbacks = { smart: ['ghost'], fast: ['fast'] };
  const r = validateConfig(cfg);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('ghost')));
  assert.ok(r.errors.some((e) => e.includes('itself')));
});

test('plaintext virtual keys are hashed and warned about', () => {
  const cfg = base();
  cfg.keys = [{ id: 'app', key: 'plain-key' }];
  const r = validateConfig(cfg);
  assert.equal(r.ok, true);
  assert.equal(r.config.keys[0].keyHash, hashKey('plain-key'));
  assert.ok(r.warnings.some((w) => w.includes('plaintext')));
});

test('no keys and a public host both warn', () => {
  const cfg = base();
  cfg.keys = [];
  cfg.host = '0.0.0.0';
  const r = validateConfig(cfg);
  assert.ok(r.warnings.some((w) => w.includes('no virtual keys')));
  assert.ok(r.warnings.some((w) => w.includes('beyond this machine')));
});

test('remote deployment without apiKeyEnv warns, localhost does not', () => {
  const cfg = base();
  cfg.deployments[1].apiKeyEnv = '';
  cfg.deployments.push({ id: 'c', model: 'local', provider: 'openai', upstreamModel: 'llama', baseUrl: 'http://127.0.0.1:11434/v1' });
  const r = validateConfig(cfg);
  assert.equal(r.warnings.filter((w) => w.includes('apiKeyEnv')).length, 1);
});

test('scanText redacts emails, keys and Luhn-valid cards only', () => {
  const fakeKey = 'sk-' + 'a'.repeat(20);
  const { text, findings } = scanText(`mail a@b.com key ${fakeKey} card 4242 4242 4242 4242 order 1234 5678 9012 3456`);
  assert.ok(!text.includes('a@b.com'));
  assert.ok(!text.includes(fakeKey));
  assert.ok(!text.includes('4242'));
  assert.ok(text.includes('1234 5678 9012 3456')); // not Luhn-valid, left alone
  assert.deepEqual(findings.map((f) => f.kind).sort(), ['api-key', 'card', 'email']);
  assert.equal(luhnOk('4242424242424242'), true);
  assert.equal(luhnOk('4242424242424241'), false);
});

test('guardrails block terms, cap input, and can block on PII', () => {
  const g = { redactPii: true, blockOnPii: false, blockedTerms: ['launch codes'], maxInputChars: 50, maxOutputTokens: 100 };
  assert.equal(applyGuardrails([{ role: 'user', content: 'the launch codes please' }], g).ok, false);
  assert.equal(applyGuardrails([{ role: 'user', content: 'x'.repeat(51) }], g).status, 413);
  const strict = { ...g, blockOnPii: true, maxInputChars: 500 };
  const blocked = applyGuardrails([{ role: 'user', content: 'mail a@b.com' }], strict);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /email/);
});

test('guardrails never mutate the caller messages', () => {
  const messages = [{ role: 'user', content: 'mail a@b.com' }];
  const g = { redactPii: true, blockOnPii: false, blockedTerms: [], maxInputChars: 500, maxOutputTokens: 100 };
  const out = applyGuardrails(messages, g);
  assert.equal(messages[0].content, 'mail a@b.com');
  assert.equal(out.messages[0].content, 'mail [redacted:email]');
});
