'use strict';
const { applyGuardrails } = require('./guardrails');
const { Router, estimateTokens, costUsd } = require('./router');
const { findKey } = require('./store');
const { modelsOf } = require('./config');

class GatewayError extends Error {
  constructor(status, message, type = 'invalid_request_error') {
    super(message);
    this.status = status;
    this.type = type;
  }
  toBody() { return { error: { message: this.message, type: this.type, code: this.status } }; }
}

/**
 * The gateway core, transport-free: server.js is a thin HTTP shell and
 * tests drive this directly with a fake fetch. `fetchImpl` and `env`
 * are injectable; upstream keys are read from the environment by name
 * and never stored in config or logs.
 */
class Gateway {
  constructor(config, { store, fetchImpl = globalThis.fetch, env = process.env, now = () => Date.now() } = {}) {
    this.config = config;
    this.store = store;
    this.fetch = fetchImpl;
    this.env = env;
    this.now = now;
    this.router = new Router(config, { now });
  }

  models() {
    return {
      object: 'list',
      data: modelsOf(this.config).map((id) => ({ id, object: 'model', owned_by: 'gw6' })),
    };
  }

  authenticate(presentedKey) {
    if (!this.config.keys.length) return { id: 'anonymous', budgetUsd: null, rpm: null, models: null };
    const entry = findKey(this.config, presentedKey);
    if (!entry) throw new GatewayError(401, 'invalid or missing virtual key', 'authentication_error');
    return entry;
  }

  async chat(request, presentedKey) {
    const started = this.now();
    const key = this.authenticate(presentedKey);
    if (!request || typeof request !== 'object') throw new GatewayError(400, 'request body must be a JSON object');
    const model = String(request.model || '');
    if (!model) throw new GatewayError(400, 'model is required');
    if (!Array.isArray(request.messages) || !request.messages.length) {
      throw new GatewayError(400, 'messages must be a non-empty array');
    }
    if (request.stream) {
      throw new GatewayError(400, 'streaming is not supported by GW-6 yet; send stream:false');
    }
    if (key.models && !key.models.includes(model)) {
      throw new GatewayError(403, `key "${key.id}" may not use model "${model}"`, 'permission_error');
    }
    const plan = this.router.plan(model);
    if (!plan.length) throw new GatewayError(404, `unknown model "${model}" — see GET /v1/models`);

    if (this.store && !this.store.allowRequest(key.id, key.rpm, started)) {
      throw new GatewayError(429, `key "${key.id}" is over its ${key.rpm} requests/minute limit`, 'rate_limit_error');
    }
    if (key.budgetUsd !== null && this.store && this.store.spentByKey(key.id) >= key.budgetUsd) {
      throw new GatewayError(402, `key "${key.id}" has spent its $${key.budgetUsd} budget`, 'budget_exceeded');
    }

    const guarded = applyGuardrails(request.messages, this.config.guardrails);
    if (!guarded.ok) throw new GatewayError(guarded.status, guarded.error, 'guardrail_error');
    const maxTokens = Math.min(
      Number.isInteger(request.max_tokens) && request.max_tokens > 0 ? request.max_tokens : this.config.guardrails.maxOutputTokens,
      this.config.guardrails.maxOutputTokens,
    );

    let lastError = null;
    let attempts = 0;
    for (const { alias, deployment } of plan) {
      attempts++;
      const t0 = this.now();
      try {
        const result = await this.callUpstream(deployment, guarded.messages, {
          temperature: request.temperature,
          maxTokens,
        });
        const latencyMs = this.now() - t0;
        this.router.report(deployment, true, latencyMs);
        const cost = costUsd(deployment, result.inputTokens, result.outputTokens);
        this.store?.record({
          at: started, keyId: key.id, model, deployment: deployment.id,
          inputTokens: result.inputTokens, outputTokens: result.outputTokens,
          costUsd: cost, latencyMs, fallbacks: attempts - 1,
        });
        return {
          id: `chatcmpl-gw6-${started.toString(36)}${attempts}`,
          object: 'chat.completion',
          created: Math.floor(started / 1000),
          model,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: result.content },
            finish_reason: result.finishReason || 'stop',
          }],
          usage: {
            prompt_tokens: result.inputTokens,
            completion_tokens: result.outputTokens,
            total_tokens: result.inputTokens + result.outputTokens,
          },
          gw6: {
            deployment: deployment.id,
            served_model: deployment.upstreamModel,
            alias_used: alias,
            attempts,
            cost_usd: cost,
            latency_ms: latencyMs,
            guardrail_findings: guarded.findings,
          },
        };
      } catch (err) {
        this.router.report(deployment, false, this.now() - t0);
        lastError = err;
        // A 4xx from upstream (bad request, auth) will fail everywhere
        // the same way only for request-shape problems; auth/quota on
        // one deployment is exactly what fallbacks are for, so keep
        // going except on a plain 400.
        if (err instanceof GatewayError && err.status === 400) break;
      }
    }
    const message = lastError ? lastError.message : 'no deployment could serve the request';
    this.store?.record({
      at: started, keyId: key.id, model, error: message,
      latencyMs: this.now() - started, fallbacks: Math.max(0, attempts - 1),
    });
    throw new GatewayError(502, `all ${attempts} deployment(s) failed; last error: ${message}`, 'upstream_error');
  }

  async callUpstream(deployment, messages, { temperature, maxTokens }) {
    if (deployment.provider === 'mock') return mockReply(deployment, messages);
    const apiKey = deployment.apiKeyEnv ? this.env[deployment.apiKeyEnv] : '';
    if (deployment.apiKeyEnv && !apiKey) {
      throw new GatewayError(500, `environment variable ${deployment.apiKeyEnv} is not set for deployment "${deployment.id}"`, 'configuration_error');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deployment.timeoutMs);
    try {
      if (deployment.provider === 'anthropic') {
        return await this.callAnthropic(deployment, messages, { temperature, maxTokens, apiKey, signal: controller.signal });
      }
      return await this.callOpenAi(deployment, messages, { temperature, maxTokens, apiKey, signal: controller.signal });
    } catch (err) {
      if (err.name === 'AbortError') throw new GatewayError(504, `deployment "${deployment.id}" timed out after ${deployment.timeoutMs}ms`, 'upstream_error');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async callOpenAi(deployment, messages, { temperature, maxTokens, apiKey, signal }) {
    const res = await this.fetch(`${deployment.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: deployment.upstreamModel,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        max_tokens: maxTokens,
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new GatewayError(res.status, body?.error?.message || `upstream ${deployment.id} returned ${res.status}`, 'upstream_error');
    }
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new GatewayError(502, `upstream ${deployment.id} returned no message content`, 'upstream_error');
    return {
      content,
      finishReason: body.choices[0].finish_reason,
      inputTokens: body.usage?.prompt_tokens ?? estimateTokens(messages.map((m) => m.content).join('\n')),
      outputTokens: body.usage?.completion_tokens ?? estimateTokens(content),
    };
  }

  async callAnthropic(deployment, messages, { temperature, maxTokens, apiKey, signal }) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const turns = messages.filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '') }));
    const res = await this.fetch(`${deployment.baseUrl}/v1/messages`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey || '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: deployment.upstreamModel,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        messages: turns.length ? turns : [{ role: 'user', content: '' }],
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new GatewayError(res.status, body?.error?.message || `upstream ${deployment.id} returned ${res.status}`, 'upstream_error');
    }
    const content = (body?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (!content) throw new GatewayError(502, `upstream ${deployment.id} returned no text block`, 'upstream_error');
    return {
      content,
      finishReason: body.stop_reason === 'max_tokens' ? 'length' : 'stop',
      inputTokens: body.usage?.input_tokens ?? estimateTokens(messages.map((m) => m.content).join('\n')),
      outputTokens: body.usage?.output_tokens ?? estimateTokens(content),
    };
  }
}

/** Deterministic offline deployment for demos, CI and pipeline tests. */
function mockReply(deployment, messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const prompt = String(lastUser?.content ?? '');
  const content = `[mock:${deployment.upstreamModel}] You said: ${prompt.slice(0, 280)}`;
  return {
    content,
    finishReason: 'stop',
    inputTokens: estimateTokens(messages.map((m) => m.content).join('\n')),
    outputTokens: estimateTokens(content),
  };
}

module.exports = { Gateway, GatewayError, mockReply };
