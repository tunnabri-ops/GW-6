'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Usage ledger: one atomic JSON file. Records spend per virtual key,
 * per model alias and per day, plus a bounded recent-request log that
 * never stores prompt or completion text.
 */
class UsageStore {
  constructor(file) {
    this.file = file || null; // null = in-memory only
    this.data = { keys: {}, models: {}, days: {}, recent: [] };
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (parsed && typeof parsed === 'object') this.data = { ...this.data, ...parsed };
      } catch { /* a corrupt ledger must not take the gateway down */ }
    }
    this.hits = new Map(); // keyId -> [timestamps] for rpm windows
  }

  save() {
    if (!this.file) return;
    const dir = path.dirname(path.resolve(this.file));
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  spentByKey(keyId) { return this.data.keys[keyId]?.costUsd || 0; }

  /** Sliding one-minute window. Returns true when the call may proceed. */
  allowRequest(keyId, rpm, now = Date.now()) {
    if (!rpm) return true;
    const list = (this.hits.get(keyId) || []).filter((t) => now - t < 60000);
    if (list.length >= rpm) { this.hits.set(keyId, list); return false; }
    list.push(now);
    this.hits.set(keyId, list);
    return true;
  }

  record(entry) {
    const day = new Date(entry.at).toISOString().slice(0, 10);
    const bump = (bucket, name) => {
      const b = bucket[name] || (bucket[name] = { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, errors: 0 });
      b.requests++;
      b.inputTokens += entry.inputTokens || 0;
      b.outputTokens += entry.outputTokens || 0;
      b.costUsd = round6(b.costUsd + (entry.costUsd || 0));
      if (entry.error) b.errors++;
    };
    bump(this.data.keys, entry.keyId || 'anonymous');
    bump(this.data.models, entry.model || 'unknown');
    bump(this.data.days, day);
    this.data.recent.push({
      at: new Date(entry.at).toISOString(),
      keyId: entry.keyId || 'anonymous',
      model: entry.model,
      deployment: entry.deployment || null,
      inputTokens: entry.inputTokens || 0,
      outputTokens: entry.outputTokens || 0,
      costUsd: round6(entry.costUsd || 0),
      latencyMs: entry.latencyMs ?? null,
      error: entry.error || null,
      fallbacks: entry.fallbacks || 0,
    });
    if (this.data.recent.length > 200) this.data.recent = this.data.recent.slice(-200);
    this.save();
  }

  summary() {
    const total = Object.values(this.data.keys).reduce(
      (acc, b) => ({
        requests: acc.requests + b.requests,
        inputTokens: acc.inputTokens + b.inputTokens,
        outputTokens: acc.outputTokens + b.outputTokens,
        costUsd: round6(acc.costUsd + b.costUsd),
        errors: acc.errors + b.errors,
      }),
      { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, errors: 0 },
    );
    return { total, keys: this.data.keys, models: this.data.models, days: this.data.days, recent: this.data.recent.slice(-20).reverse() };
  }
}

function round6(n) { return Math.round(n * 1e6) / 1e6; }

/** Constant-time check of a presented key against the configured hashes. */
function findKey(config, presented) {
  if (!presented) return null;
  const digest = crypto.createHash('sha256').update(String(presented)).digest();
  for (const entry of config.keys) {
    const expected = Buffer.from(entry.keyHash, 'hex');
    if (expected.length === digest.length && crypto.timingSafeEqual(expected, digest)) return entry;
  }
  return null;
}

module.exports = { UsageStore, findKey, round6 };
