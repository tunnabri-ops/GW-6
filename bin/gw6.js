#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { validateConfig, hashKey, modelsOf } = require('../src/config');
const { UsageStore } = require('../src/store');
const { Gateway } = require('../src/gateway');
const { createServer } = require('../src/server');
const { serveMcp } = require('../src/mcp');
const { estimateTokens, costUsd } = require('../src/router');
const { applyGuardrails } = require('../src/guardrails');

const DEMO_CONFIG = {
  host: '127.0.0.1',
  port: 4106,
  usageFile: 'gw6-usage.json',
  deployments: [
    { id: 'mock-fast', model: 'fast', provider: 'mock', upstreamModel: 'mock-fast-1', weight: 3, inputPer1k: 0.0005, outputPer1k: 0.0015 },
    { id: 'mock-smart', model: 'smart', provider: 'mock', upstreamModel: 'mock-smart-1', weight: 1, inputPer1k: 0.003, outputPer1k: 0.015 },
    {
      id: 'local-ollama', model: 'local', provider: 'openai',
      upstreamModel: 'llama3.1', baseUrl: 'http://127.0.0.1:11434/v1',
      inputPer1k: 0, outputPer1k: 0,
    },
  ],
  fallbacks: { smart: ['fast'], fast: ['local'] },
  keys: [
    { id: 'demo', keyHash: hashKey('gw6-demo-key'), budgetUsd: 5, rpm: 60 },
  ],
  guardrails: { redactPii: true, blockedTerms: [], maxInputChars: 200000, maxOutputTokens: 8192 },
};

function loadConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = validateConfig(raw);
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
  if (!result.ok) {
    for (const error of result.errors) console.error(`error: ${error}`);
    process.exit(1);
  }
  return result.config;
}

function flag(args, name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const configFile = flag(args, '--config', 'gw6.json');

  switch (command) {
    case 'init': {
      const target = args.find((a) => !a.startsWith('--')) || 'gw6.json';
      if (fs.existsSync(target)) { console.error(`${target} already exists — not overwriting`); process.exit(1); }
      fs.writeFileSync(target, `${JSON.stringify(DEMO_CONFIG, null, 2)}\n`);
      console.log(`wrote ${target}`);
      console.log('demo virtual key: gw6-demo-key (change it: gw6 hash-key <your-key>)');
      console.log('next: gw6 serve --config ' + target);
      break;
    }
    case 'validate': {
      const config = loadConfig(configFile);
      console.log(`ok: ${config.deployments.length} deployment(s), models: ${modelsOf(config).join(', ')}, ${config.keys.length} virtual key(s)`);
      break;
    }
    case 'hash-key': {
      if (!args[0]) { console.error('usage: gw6 hash-key <key>'); process.exit(1); }
      console.log(hashKey(args[0]));
      break;
    }
    case 'models': {
      const config = loadConfig(configFile);
      for (const d of config.deployments) {
        console.log(`${d.model}\t${d.id}\t${d.provider}\t${d.upstreamModel}\tweight ${d.weight}\t$${d.inputPer1k}/$${d.outputPer1k} per 1k in/out`);
      }
      break;
    }
    case 'estimate': {
      const config = loadConfig(configFile);
      const model = flag(args, '--model', modelsOf(config)[0]);
      const prompt = flag(args, '--prompt', 'Hello, world');
      const outputTokens = parseInt(flag(args, '--output-tokens', '500'), 10);
      const dep = config.deployments.find((d) => d.model === model);
      if (!dep) { console.error(`unknown model "${model}"`); process.exit(1); }
      const inputTokens = estimateTokens(prompt);
      console.log(JSON.stringify({ model, deployment: dep.id, inputTokens, outputTokens, costUsd: costUsd(dep, inputTokens, outputTokens) }, null, 2));
      break;
    }
    case 'guardrails': {
      const config = loadConfig(configFile);
      const text = args.filter((a) => !a.startsWith('--')).join(' ');
      const result = applyGuardrails([{ role: 'user', content: text }], config.guardrails);
      console.log(JSON.stringify({ ok: result.ok, error: result.error || null, redacted: result.messages[0].content, findings: result.findings }, null, 2));
      break;
    }
    case 'usage': {
      const config = loadConfig(configFile);
      const store = new UsageStore(path.resolve(path.dirname(path.resolve(configFile)), config.usageFile));
      console.log(JSON.stringify(store.summary(), null, 2));
      break;
    }
    case 'demo': {
      const { config } = validateConfig(DEMO_CONFIG);
      const store = new UsageStore(null);
      const gateway = new Gateway(config, { store });
      const reply = await gateway.chat(
        { model: 'smart', messages: [{ role: 'user', content: 'Say hello to the gateway. My email is demo@example.com' }] },
        'gw6-demo-key',
      );
      console.log(JSON.stringify(reply, null, 2));
      console.log('usage:', JSON.stringify(store.summary().total));
      break;
    }
    case 'serve':
    case 'studio': {
      const config = loadConfig(configFile);
      const port = parseInt(flag(args, '--port', String(config.port)), 10);
      const store = new UsageStore(path.resolve(path.dirname(path.resolve(configFile)), config.usageFile));
      const server = createServer(config, { store });
      server.listen(port, config.host, () => {
        console.log(`GW-6 listening on http://${config.host}:${port}`);
        console.log(`  OpenAI-compatible: POST /v1/chat/completions   GET /v1/models`);
        console.log(`  studio: http://${config.host}:${port}/`);
        console.log(`  models: ${modelsOf(config).join(', ')}`);
      });
      break;
    }
    case 'mcp': {
      const config = loadConfig(configFile);
      const store = new UsageStore(path.resolve(path.dirname(path.resolve(configFile)), config.usageFile));
      serveMcp(config, store);
      break;
    }
    default:
      console.log(`GW-6 — one OpenAI-compatible endpoint in front of every model you use.

Usage:
  gw6 init [gw6.json]                 write a starter config (mock + local Ollama)
  gw6 validate --config gw6.json      check a config
  gw6 serve --config gw6.json         start the gateway + studio (127.0.0.1:4106)
  gw6 models --config gw6.json        list aliases and deployments
  gw6 estimate --model fast --prompt "…" [--output-tokens 500]
  gw6 guardrails --config gw6.json "text to scan"
  gw6 usage --config gw6.json         spend per key/model/day
  gw6 hash-key <key>                  sha256 for keyHash in config
  gw6 demo                            offline mock call, no keys needed
  gw6 mcp --config gw6.json           read-only MCP stdio server`);
      if (command && command !== 'help' && command !== '--help') process.exit(1);
  }
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
