'use strict';

/**
 * Deployment selection for one model alias: smooth weighted round-robin
 * across healthy deployments, with a cooldown after failures so a dead
 * upstream stops receiving traffic for a while instead of failing
 * every Nth request forever.
 */
class Router {
  constructor(config, { cooldownMs = 30000, now = () => Date.now() } = {}) {
    this.config = config;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.current = new Map(); // deployment id -> smooth-WRR score
    this.cooldownUntil = new Map();
    this.stats = new Map(); // id -> { ok, failed, totalLatencyMs }
  }

  deploymentsFor(model) {
    return this.config.deployments.filter((d) => d.model === model);
  }

  healthy(dep) {
    return (this.cooldownUntil.get(dep.id) || 0) <= this.now();
  }

  /** Ordered candidates for an alias: weighted pick first, then the rest. */
  candidates(model) {
    const all = this.deploymentsFor(model);
    if (!all.length) return [];
    const healthy = all.filter((d) => this.healthy(d));
    const pool = healthy.length ? healthy : all; // all cooling down: try anyway
    const totalWeight = pool.reduce((s, d) => s + d.weight, 0);
    let best = null;
    for (const dep of pool) {
      const score = (this.current.get(dep.id) || 0) + dep.weight;
      this.current.set(dep.id, score);
      if (!best || score > this.current.get(best.id)) best = dep;
    }
    this.current.set(best.id, this.current.get(best.id) - totalWeight);
    const rest = pool.filter((d) => d !== best)
      .sort((a, b) => (this.stats.get(a.id)?.failed || 0) - (this.stats.get(b.id)?.failed || 0));
    const cooling = all.filter((d) => !pool.includes(d));
    return [best, ...rest, ...cooling];
  }

  /** Full attempt plan: alias candidates, then each fallback alias in turn. */
  plan(model) {
    const seen = new Set();
    const plan = [];
    for (const alias of [model, ...(this.config.fallbacks[model] || [])]) {
      for (const dep of this.candidates(alias)) {
        if (seen.has(dep.id)) continue;
        seen.add(dep.id);
        plan.push({ alias, deployment: dep });
      }
    }
    return plan;
  }

  report(dep, ok, latencyMs) {
    const s = this.stats.get(dep.id) || { ok: 0, failed: 0, totalLatencyMs: 0 };
    if (ok) { s.ok++; this.cooldownUntil.delete(dep.id); }
    else { s.failed++; this.cooldownUntil.set(dep.id, this.now() + this.cooldownMs); }
    if (Number.isFinite(latencyMs)) s.totalLatencyMs += latencyMs;
    this.stats.set(dep.id, s);
  }

  health() {
    return this.config.deployments.map((d) => {
      const s = this.stats.get(d.id) || { ok: 0, failed: 0, totalLatencyMs: 0 };
      const calls = s.ok + s.failed;
      return {
        id: d.id, model: d.model, provider: d.provider,
        healthy: this.healthy(d), ok: s.ok, failed: s.failed,
        avgLatencyMs: calls ? Math.round(s.totalLatencyMs / calls) : null,
      };
    });
  }
}

/** Rough token estimate (~4 chars/token) for budgeting before a call. */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function costUsd(deployment, inputTokens, outputTokens) {
  const cost = (inputTokens / 1000) * deployment.inputPer1k
    + (outputTokens / 1000) * deployment.outputPer1k;
  return Math.round(cost * 1e6) / 1e6;
}

module.exports = { Router, estimateTokens, costUsd };
