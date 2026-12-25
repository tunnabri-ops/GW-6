'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig, hashKey } = require('../src/config');
const { UsageStore } = require('../src/store');
const { Gateway, GatewayError } = require('../src/gateway');
const { createServer } = require('../src/server');
const { handleMessage } = require('../src/mcp');

function makeConfig(extra = {}) {
  const result = validateConfig({
    deployments: [
      { id: 'mock1', model: 'fast', provider: 'mock', upstreamModel: 'mock-1', inputPer1k: 1, outputPer1k: 2 },
      { id: 'mock2', model: 'smart', provider: 'mock', upstreamModel: 'mock-2' },
    ],
    fallbacks: { smart: ['fast'] },
    keys: [{ id: 'app', keyHash: hashKey('good-key'), budgetUsd: 10, rpm: 100 }],
    ...extra,
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  return result.config;
}

test('mock chat returns an OpenAI-shaped completion with cost and redaction', async () => {
  const store = new UsageStore(null);
  const gateway = new Gateway(makeConfig(), { store });
  const reply = await gateway.chat(
    { model: 'fast', messages: [{ role: 'user', content: 'hello, mail a@b.com' }] },
    'good-key',
  );
  assert.equal(reply.object, 'chat.completion');
  assert.ok(reply.choices[0].message.content.includes('[redacted:email]'));
  assert.ok(!reply.choices[0].message.content.includes('a@b.com'));
  assert.equal(reply.gw6.deployment, 'mock1');
  assert.ok(reply.gw6.cost_usd > 0);
  assert.equal(store.summary().total.requests, 1);
});

test('bad key, unknown model, streaming and model scope are refused clearly', async () => {
  const gateway = new Gateway(makeConfig(), { store: new UsageStore(null) });
  await assert.rejects(gateway.chat({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }, 'wrong'),
    (e) => e instanceof GatewayError && e.status === 401);
  await assert.rejects(gateway.chat({ model: 'ghost', messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 404);
  await assert.rejects(gateway.chat({ model: 'fast', stream: true, messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 400 && /streaming/.test(e.message));

  const scoped = new Gateway(makeConfig({
    keys: [{ id: 'app', keyHash: hashKey('good-key'), models: ['fast'] }],
  }), { store: new UsageStore(null) });
  await assert.rejects(scoped.chat({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 403);
});

test('budget and rpm limits stop calls before any upstream spend', async () => {
  const store = new UsageStore(null);
  store.record({ at: Date.now(), keyId: 'app', model: 'fast', costUsd: 10 });
  const broke = new Gateway(makeConfig(), { store });
  await assert.rejects(broke.chat({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 402);

  const limited = new Gateway(makeConfig({
    keys: [{ id: 'app', keyHash: hashKey('good-key'), rpm: 1 }],
  }), { store: new UsageStore(null) });
  await limited.chat({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }, 'good-key');
  await assert.rejects(limited.chat({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 429);
});

test('a failing upstream falls back to the next alias', async () => {
  const config = validateConfig({
    deployments: [
      { id: 'down', model: 'smart', provider: 'openai', upstreamModel: 'x', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'X_KEY' },
      { id: 'mock1', model: 'fast', provider: 'mock', upstreamModel: 'mock-1' },
    ],
    fallbacks: { smart: ['fast'] },
    keys: [{ id: 'app', keyHash: hashKey('good-key') }],
  }).config;
  const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({ error: { message: 'overloaded' } }) });
  const gateway = new Gateway(config, { store: new UsageStore(null), fetchImpl, env: { X_KEY: 'test' } });
  const reply = await gateway.chat({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }, 'good-key');
  assert.equal(reply.gw6.deployment, 'mock1');
  assert.equal(reply.gw6.alias_used, 'fast');
  assert.equal(reply.gw6.attempts, 2);
});

test('anthropic deployments are translated both ways', async () => {
  const config = validateConfig({
    deployments: [{ id: 'claude', model: 'smart', provider: 'anthropic', upstreamModel: 'claude-x', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'A_KEY' }],
    keys: [{ id: 'app', keyHash: hashKey('good-key') }],
  }).config;
  let seen;
  const fetchImpl = async (url, options) => {
    seen = { url, headers: options.headers, body: JSON.parse(options.body) };
    return {
      ok: true, status: 200,
      json: async () => ({
        content: [{ type: 'text', text: 'translated reply' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 11, output_tokens: 7 },
      }),
    };
  };
  const gateway = new Gateway(config, { store: new UsageStore(null), fetchImpl, env: { A_KEY: 'test-key' } });
  const reply = await gateway.chat({
    model: 'smart',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hello' },
    ],
  }, 'good-key');
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.headers['x-api-key'], 'test-key');
  assert.equal(seen.body.system, 'be brief');
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'hello' }]);
  assert.equal(reply.choices[0].message.content, 'translated reply');
  assert.equal(reply.usage.total_tokens, 18);
});

test('missing upstream env key is a named configuration error', async () => {
  const config = validateConfig({
    deployments: [{ id: 'oai', model: 'fast', provider: 'openai', upstreamModel: 'x', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'MISSING_KEY' }],
    keys: [{ id: 'app', keyHash: hashKey('good-key') }],
  }).config;
  const gateway = new Gateway(config, { store: new UsageStore(null), env: {} });
  await assert.rejects(gateway.chat({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }, 'good-key'),
    (e) => e.status === 502 && /MISSING_KEY/.test(e.message));
});

test('HTTP surface: models, chat, usage, studio, estimate, guardrails', async (t) => {
  const store = new UsageStore(null);
  const server = createServer(makeConfig(), { store });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: 'Bearer good-key', 'content-type': 'application/json' };

  const models = await (await fetch(`${base}/v1/models`, { headers: auth })).json();
  assert.deepEqual(models.data.map((m) => m.id), ['fast', 'smart']);
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);

  const chat = await (await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'fast', messages: [{ role: 'user', content: 'hi there' }] }),
  })).json();
  assert.match(chat.choices[0].message.content, /mock/);

  const usage = await (await fetch(`${base}/admin/usage`, { headers: auth })).json();
  assert.equal(usage.total.requests, 1);

  const studio = await (await fetch(`${base}/`)).text();
  assert.match(studio, /GW-6 studio/);

  const estimate = await (await fetch(`${base}/api/estimate`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'fast', prompt: 'abcd', outputTokens: 1000 }),
  })).json();
  assert.equal(estimate.costUsd, 2.001);

  const guard = await (await fetch(`${base}/api/guardrails`, {
    method: 'POST', headers: auth, body: JSON.stringify({ text: 'mail a@b.com' }),
  })).json();
  assert.equal(guard.redacted, 'mail [redacted:email]');
});

test('MCP tools are read-only and answer over JSON-RPC', () => {
  const config = makeConfig();
  const store = new UsageStore(null);
  const list = handleMessage(config, store, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name),
    ['validate_config', 'list_models', 'estimate_cost', 'check_guardrails', 'usage_summary']);
  const call = handleMessage(config, store, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'estimate_cost', arguments: { model: 'fast', prompt: 'abcd', outputTokens: 1000 } },
  });
  assert.equal(JSON.parse(call.result.content[0].text).costUsd, 2.001);
  const models = handleMessage(config, store, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_models', arguments: {} },
  });
  assert.ok(!models.result.content[0].text.includes('keyHash'));
});
