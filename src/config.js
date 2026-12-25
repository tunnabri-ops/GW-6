'use strict';
const crypto = require('node:crypto');

const PROVIDERS = new Set(['openai', 'anthropic', 'mock']);

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

/**
 * Validate a gateway config. Returns { ok, errors, warnings, config }
 * where config is a normalised copy (defaults filled, keys hashed).
 * Plaintext virtual keys in the file are accepted for local use but
 * flagged; `keyHash` (sha256 hex) is the recommended form.
 */
function validateConfig(raw) {
  const errors = [];
  const warnings = [];
  if (!isObj(raw)) return { ok: false, errors: ['config must be a JSON object'], warnings, config: null };

  const config = {
    host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
    port: Number.isInteger(raw.port) ? raw.port : 4106,
    usageFile: typeof raw.usageFile === 'string' ? raw.usageFile : 'gw6-usage.json',
    deployments: [],
    fallbacks: isObj(raw.fallbacks) ? raw.fallbacks : {},
    keys: [],
    guardrails: {
      redactPii: raw.guardrails?.redactPii !== false,
      blockOnPii: raw.guardrails?.blockOnPii === true,
      blockedTerms: Array.isArray(raw.guardrails?.blockedTerms) ? raw.guardrails.blockedTerms.map(String) : [],
      maxInputChars: Number.isInteger(raw.guardrails?.maxInputChars) ? raw.guardrails.maxInputChars : 200000,
      maxOutputTokens: Number.isInteger(raw.guardrails?.maxOutputTokens) ? raw.guardrails.maxOutputTokens : 8192,
    },
  };
  if (config.port < 0 || config.port > 65535) errors.push('port must be 0-65535');
  if (config.host !== '127.0.0.1' && config.host !== 'localhost') {
    warnings.push(`host is ${config.host}: the gateway will be reachable beyond this machine — virtual keys are the only gate`);
  }

  if (!Array.isArray(raw.deployments) || raw.deployments.length === 0) {
    errors.push('deployments must be a non-empty array');
  } else {
    const ids = new Set();
    raw.deployments.forEach((d, i) => {
      const at = `deployments[${i}]`;
      if (!isObj(d)) { errors.push(`${at} must be an object`); return; }
      const dep = {
        id: String(d.id || ''),
        model: String(d.model || ''),
        provider: String(d.provider || 'openai'),
        upstreamModel: String(d.upstreamModel || d.model || ''),
        baseUrl: typeof d.baseUrl === 'string' ? d.baseUrl.replace(/\/$/, '') : '',
        apiKeyEnv: typeof d.apiKeyEnv === 'string' ? d.apiKeyEnv : '',
        weight: Number.isFinite(d.weight) && d.weight > 0 ? d.weight : 1,
        inputPer1k: Number.isFinite(d.inputPer1k) && d.inputPer1k >= 0 ? d.inputPer1k : 0,
        outputPer1k: Number.isFinite(d.outputPer1k) && d.outputPer1k >= 0 ? d.outputPer1k : 0,
        timeoutMs: Number.isInteger(d.timeoutMs) && d.timeoutMs > 0 ? d.timeoutMs : 60000,
      };
      if (!dep.id) errors.push(`${at}.id is required`);
      if (ids.has(dep.id)) errors.push(`${at}.id "${dep.id}" is duplicated`);
      ids.add(dep.id);
      if (!dep.model) errors.push(`${at}.model (the alias clients ask for) is required`);
      if (!PROVIDERS.has(dep.provider)) errors.push(`${at}.provider must be openai, anthropic or mock`);
      if (dep.provider !== 'mock') {
        if (!/^https?:\/\//.test(dep.baseUrl)) errors.push(`${at}.baseUrl must be an http(s) URL`);
        if (!dep.apiKeyEnv && !/localhost|127\.0\.0\.1/.test(dep.baseUrl)) {
          warnings.push(`${at} (${dep.id}) has no apiKeyEnv — upstream calls will be unauthenticated`);
        }
      }
      config.deployments.push(dep);
    });
  }

  const aliases = new Set(config.deployments.map((d) => d.model));
  for (const [from, to] of Object.entries(config.fallbacks)) {
    if (!aliases.has(from)) warnings.push(`fallbacks.${from}: no deployment serves alias "${from}"`);
    const list = Array.isArray(to) ? to : [to];
    for (const target of list) {
      if (!aliases.has(target)) errors.push(`fallbacks.${from} points at unknown alias "${target}"`);
      if (target === from) errors.push(`fallbacks.${from} points at itself`);
    }
    config.fallbacks[from] = list.map(String);
  }

  if (raw.keys !== undefined && !Array.isArray(raw.keys)) errors.push('keys must be an array');
  (raw.keys || []).forEach((k, i) => {
    const at = `keys[${i}]`;
    if (!isObj(k)) { errors.push(`${at} must be an object`); return; }
    let keyHash = typeof k.keyHash === 'string' ? k.keyHash.toLowerCase() : '';
    if (!keyHash && typeof k.key === 'string' && k.key) {
      keyHash = hashKey(k.key);
      warnings.push(`${at} (${k.id || '?'}) stores a plaintext key — replace it with keyHash (gw6 hash-key)`);
    }
    if (!/^[0-9a-f]{64}$/.test(keyHash)) errors.push(`${at} needs keyHash (sha256 hex) or key`);
    const entry = {
      id: String(k.id || `key-${i + 1}`),
      keyHash,
      budgetUsd: Number.isFinite(k.budgetUsd) && k.budgetUsd >= 0 ? k.budgetUsd : null,
      rpm: Number.isInteger(k.rpm) && k.rpm > 0 ? k.rpm : null,
      models: Array.isArray(k.models) ? k.models.map(String) : null,
    };
    if (entry.models) {
      for (const m of entry.models) if (!aliases.has(m)) warnings.push(`${at}.models includes unknown alias "${m}"`);
    }
    config.keys.push(entry);
  });
  if (config.keys.length === 0) {
    warnings.push('no virtual keys configured — every caller who can reach the port can spend your upstream quota');
  }
  return { ok: errors.length === 0, errors, warnings, config: errors.length ? null : config };
}

function modelsOf(config) {
  return [...new Set(config.deployments.map((d) => d.model))].sort();
}

module.exports = { validateConfig, hashKey, modelsOf, PROVIDERS };
