'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Gateway, GatewayError } = require('./gateway');
const { validateConfig } = require('./config');
const { applyGuardrails } = require('./guardrails');
const { estimateTokens, costUsd } = require('./router');

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new GatewayError(413, 'request body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new GatewayError(400, 'request body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function bearer(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-api-key'] || '');
}

/**
 * HTTP shell. OpenAI-compatible surface:
 *   POST /v1/chat/completions   GET /v1/models   GET /health
 * Local admin/studio surface (same virtual-key gate when keys exist):
 *   GET /admin/usage  GET /admin/health
 *   POST /api/validate  POST /api/estimate  POST /api/guardrails
 */
function createServer(config, { store, fetchImpl, env } = {}) {
  const gateway = new Gateway(config, { store, fetchImpl, env });
  const studio = path.join(__dirname, '..', 'public', 'index.html');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/studio')) {
        const html = fs.readFileSync(studio, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'gw6', models: gateway.models().data.map((m) => m.id) });
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        gateway.authenticate(bearer(req));
        return sendJson(res, 200, gateway.models());
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = await readBody(req);
        return sendJson(res, 200, await gateway.chat(body, bearer(req)));
      }
      if (req.method === 'GET' && url.pathname === '/admin/usage') {
        gateway.authenticate(bearer(req));
        return sendJson(res, 200, store ? store.summary() : { total: null, note: 'usage store disabled' });
      }
      if (req.method === 'GET' && url.pathname === '/admin/health') {
        gateway.authenticate(bearer(req));
        return sendJson(res, 200, { deployments: gateway.router.health() });
      }
      if (req.method === 'POST' && url.pathname === '/api/validate') {
        const body = await readBody(req);
        const result = validateConfig(body.config ?? body);
        return sendJson(res, 200, { ok: result.ok, errors: result.errors, warnings: result.warnings });
      }
      if (req.method === 'POST' && url.pathname === '/api/estimate') {
        const body = await readBody(req);
        const dep = config.deployments.find((d) => d.model === body.model) || config.deployments[0];
        const inputTokens = estimateTokens(body.prompt || '');
        const outputTokens = Number.isInteger(body.outputTokens) ? body.outputTokens : 500;
        return sendJson(res, 200, {
          model: dep.model, deployment: dep.id, inputTokens, outputTokens,
          costUsd: costUsd(dep, inputTokens, outputTokens),
          note: 'input tokens estimated at ~4 chars/token; real usage comes from the upstream response',
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/guardrails') {
        const body = await readBody(req);
        const result = applyGuardrails([{ role: 'user', content: String(body.text || '') }], config.guardrails);
        return sendJson(res, 200, { ok: result.ok, error: result.error || null, redacted: result.messages[0].content, findings: result.findings });
      }
      return sendJson(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}`, type: 'not_found', code: 404 } });
    } catch (err) {
      if (err instanceof GatewayError) return sendJson(res, err.status, err.toBody());
      return sendJson(res, 500, { error: { message: String(err.message || err), type: 'internal_error', code: 500 } });
    }
  });
  server.gateway = gateway;
  return server;
}

module.exports = { createServer };
