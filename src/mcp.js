'use strict';
const readline = require('node:readline');
const { validateConfig, modelsOf } = require('./config');
const { applyGuardrails } = require('./guardrails');
const { estimateTokens, costUsd } = require('./router');

/**
 * Read-only MCP stdio server: agents can inspect a gateway config,
 * price a call and test guardrails. It deliberately has no tool that
 * sends a chat request or spends money.
 */
function tools(config, store) {
  return [
    {
      name: 'validate_config',
      description: 'Validate a GW-6 gateway config object; returns errors and warnings.',
      inputSchema: { type: 'object', properties: { config: { type: 'object' } }, required: ['config'] },
      run: ({ config: candidate }) => {
        const r = validateConfig(candidate);
        return { ok: r.ok, errors: r.errors, warnings: r.warnings };
      },
    },
    {
      name: 'list_models',
      description: 'List model aliases and deployments in the loaded config (no keys, ever).',
      inputSchema: { type: 'object', properties: {} },
      run: () => ({
        models: modelsOf(config),
        deployments: config.deployments.map((d) => ({
          id: d.id, model: d.model, provider: d.provider, upstreamModel: d.upstreamModel,
          weight: d.weight, inputPer1k: d.inputPer1k, outputPer1k: d.outputPer1k,
        })),
        fallbacks: config.fallbacks,
      }),
    },
    {
      name: 'estimate_cost',
      description: 'Estimate the USD cost of one call for a model alias from prompt text and expected output tokens.',
      inputSchema: {
        type: 'object',
        properties: { model: { type: 'string' }, prompt: { type: 'string' }, outputTokens: { type: 'integer' } },
        required: ['model', 'prompt'],
      },
      run: ({ model, prompt, outputTokens }) => {
        const dep = config.deployments.find((d) => d.model === model);
        if (!dep) return { error: `unknown model "${model}"` };
        const inputTokens = estimateTokens(prompt);
        const out = Number.isInteger(outputTokens) ? outputTokens : 500;
        return { model, deployment: dep.id, inputTokens, outputTokens: out, costUsd: costUsd(dep, inputTokens, out) };
      },
    },
    {
      name: 'check_guardrails',
      description: 'Run the configured guardrails over text; returns the redacted text and findings.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      run: ({ text }) => {
        const r = applyGuardrails([{ role: 'user', content: String(text) }], config.guardrails);
        return { ok: r.ok, error: r.error || null, redacted: r.messages[0].content, findings: r.findings };
      },
    },
    {
      name: 'usage_summary',
      description: 'Spend and request totals per virtual key, model and day from the usage ledger.',
      inputSchema: { type: 'object', properties: {} },
      run: () => (store ? store.summary() : { error: 'no usage store loaded' }),
    },
  ];
}

function handleMessage(config, store, msg) {
  const list = tools(config, store);
  if (msg.method === 'initialize') {
    return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'gw6', version: '1.0.0' } } };
  }
  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { tools: list.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
  }
  if (msg.method === 'tools/call') {
    const tool = list.find((t) => t.name === msg.params?.name);
    if (!tool) return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `unknown tool ${msg.params?.name}` } };
    try {
      const result = tool.run(msg.params.arguments || {});
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: String(err.message || err) }] } };
    }
  }
  if (msg.id === undefined) return null; // notification
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
}

function serveMcp(config, store, input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const reply = handleMessage(config, store, msg);
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  });
}

module.exports = { serveMcp, handleMessage, tools };
