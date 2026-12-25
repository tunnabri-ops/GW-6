# GW-6

One OpenAI-compatible endpoint in front of every model you use — with
virtual keys, per-key budgets, guardrails, load balancing and fallbacks.
Zero dependencies, one folder, Node.js 18+.

Point your app at GW-6 instead of a provider. Clients ask for a model
*alias* (`fast`, `smart`, `local`); GW-6 picks a deployment behind that
alias, translates if needed, enforces the caller's budget and rate limit,
redacts secrets people paste into prompts, and records what it cost.

Inspired by [BerriAI/litellm](https://github.com/BerriAI/litellm). This is
an original, much smaller implementation — not a port, and not affiliated.

## Quick start

```sh
git clone https://github.com/tunnabri-ops/GW-6.git
cd GW-6
node bin/gw6.js demo          # offline mock call, no keys needed
node bin/gw6.js init          # writes gw6.json (mock + local Ollama)
node bin/gw6.js serve         # gateway + studio on http://127.0.0.1:4106
```

Then call it exactly like the OpenAI API, with a GW-6 virtual key
(the starter config's demo key is `gw6-demo-key` — change it):

```sh
curl http://127.0.0.1:4106/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer gw6-demo-key' \
  -d '{"model":"smart","messages":[{"role":"user","content":"Hello"}]}'
```

Every response is a standard `chat.completion` plus a `gw6` block naming
the deployment that served it, the attempts made, the cost in USD and any
guardrail findings — so you can see routing and spend without a dashboard.

## What it does

- **Model aliases with several deployments each.** Weighted round-robin
  load balancing; a deployment that fails cools down for 30 s instead of
  failing every Nth request.
- **Fallback chains.** `smart → fast → local`: if every deployment behind
  an alias fails (5xx, timeout, quota), the next alias is tried. A plain
  upstream 400 stops the chain — it would fail everywhere.
- **Providers:** any OpenAI-compatible endpoint (OpenAI, Ollama, vLLM,
  LM Studio, …), Anthropic's Messages API (translated both ways,
  including the system prompt), and a deterministic `mock` deployment for
  demos, CI and pipeline tests with no keys at all.
- **Virtual keys.** Callers get a GW-6 key, never your provider key.
  Keys are stored as SHA-256 hashes, compared in constant time, and can
  carry a USD budget, a requests-per-minute limit and a model allowlist.
  Budget and rate checks happen *before* any upstream spend.
- **Guardrails.** Emails, API-key shapes, bearer tokens, phone numbers and
  Luhn-valid card numbers are redacted before the prompt leaves the
  gateway (or blocked outright with `blockOnPii`). Blocked terms, a
  maximum input size and a maximum output-token cap are configurable.
- **Cost tracking.** Per-key, per-model and per-day spend, tokens,
  errors and latency in one atomic JSON ledger. Prompt and completion
  text are never stored. Prices are per-deployment config
  (`inputPer1k` / `outputPer1k`), so the numbers are yours to keep honest.
- **Studio.** A local page to try calls, estimate cost, test guardrails
  and validate a config before you deploy it.
- **MCP server (read-only).** Agents can validate configs, list models,
  estimate cost, test guardrails and read usage. There is deliberately
  no MCP tool that sends a chat request or spends money.

## Configuration

See [`examples/gateway.json`](examples/gateway.json) for OpenAI +
Anthropic + local Ollama behind three aliases. Upstream keys are read
from environment variables named in the config (`apiKeyEnv`) — never put
a provider key in the file. The example's `keyHash` is the hash of
`change-me-team-key`; replace it with your own before serving.

```sh
node bin/gw6.js hash-key 'my-team-key'   # -> put the hash in keyHash
OPENAI_API_KEY=… ANTHROPIC_API_KEY=… node bin/gw6.js serve --config examples/gateway.json
```

| Command | What it does |
| --- | --- |
| `gw6 init [file]` | write a starter config (mock + Ollama, demo key) |
| `gw6 validate --config gw6.json` | check a config, list warnings |
| `gw6 serve --config gw6.json` | gateway + studio (default `127.0.0.1:4106`) |
| `gw6 models` | aliases, deployments, weights, prices |
| `gw6 estimate --model fast --prompt "…"` | price one call before making it |
| `gw6 guardrails "text"` | show what would be redacted or blocked |
| `gw6 usage` | spend per key / model / day |
| `gw6 hash-key <key>` | SHA-256 for `keyHash` |
| `gw6 demo` | one offline mock call end to end |
| `gw6 mcp --config gw6.json` | read-only MCP stdio server |

HTTP surface: `POST /v1/chat/completions`, `GET /v1/models`,
`GET /health`, `GET /admin/usage`, `GET /admin/health`, plus studio
helpers `POST /api/validate`, `/api/estimate`, `/api/guardrails`.

## Honest limits

- **No streaming yet.** `stream: true` gets a clear 400 instead of a
  fake buffered stream. Non-streaming chat completions only.
- Chat completions only — no embeddings, images, audio or tool-call
  translation. Anthropic translation covers text turns and the system
  prompt.
- Token counts come from the upstream response; estimates (mock calls,
  `gw6 estimate`) use ~4 chars/token and are labelled as estimates.
- The usage ledger is one JSON file: right for a team gateway on one
  machine, not a multi-instance billing system. Budgets are checked
  before a call, so one in-flight call can overshoot by its own cost.
- Guardrail patterns catch common accidental pastes; they are not a
  DLP product and will miss obfuscated secrets.
- Binds to `127.0.0.1` by default. If you change `host`, virtual keys
  are the only gate — put a real reverse proxy with TLS in front.

## Tests

```sh
node --test   # 24 tests: config, guardrails, routing, budgets,
              # fallbacks, Anthropic translation, HTTP surface, MCP
```

MIT licensed.
