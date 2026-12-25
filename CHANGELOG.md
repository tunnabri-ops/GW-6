# Changelog

## 1.0.0

- OpenAI-compatible chat endpoint with model aliases, weighted
  round-robin load balancing, failure cooldowns and fallback chains.
- Providers: OpenAI-compatible endpoints, Anthropic Messages
  translation, deterministic mock deployment for offline use.
- Virtual keys (SHA-256 hashed) with USD budgets, per-minute rate
  limits and model allowlists, enforced before upstream spend.
- Guardrails: PII/secret redaction or blocking, blocked terms,
  input-size and output-token caps.
- Atomic JSON usage ledger (per key/model/day, no prompt text),
  local studio, CLI and a read-only MCP stdio server.
