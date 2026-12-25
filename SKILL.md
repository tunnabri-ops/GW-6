---
name: gw6
description: Run or inspect a GW-6 LLM gateway — validate configs, list model aliases, estimate call cost, test prompt guardrails and read spend per virtual key. Use when an app should call several model providers through one OpenAI-compatible endpoint with budgets and fallbacks.
---

# GW-6

One OpenAI-compatible endpoint in front of every model you use, with
virtual keys, budgets, guardrails, load balancing and fallbacks.

## Safe inspection (no spend)

- `node bin/gw6.js validate --config gw6.json` — config errors/warnings.
- `node bin/gw6.js models --config gw6.json` — aliases and deployments.
- `node bin/gw6.js estimate --model fast --prompt "…"` — price a call.
- `node bin/gw6.js guardrails --config gw6.json "text"` — redaction check.
- `node bin/gw6.js usage --config gw6.json` — spend per key/model/day.
- MCP: `node bin/gw6.js mcp --config gw6.json` (read-only tools only).

## Serving

- `node bin/gw6.js init` writes a starter config; `gw6 serve` starts
  the gateway and studio on 127.0.0.1:4106.
- Upstream provider keys come from environment variables named by
  `apiKeyEnv` in the config. Never write a provider key into the
  config file, and store virtual keys as `keyHash`
  (`gw6 hash-key <key>`), not plaintext.
- Clients call `POST /v1/chat/completions` with a virtual key and a
  model alias. Streaming is not supported; send `stream: false`.
