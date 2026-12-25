'use strict';

// Patterns are deliberately conservative: they catch the shapes people
// paste by accident (keys, cards, emails), not every possible secret.
const PATTERNS = [
  { kind: 'api-key', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g },
  { kind: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._-]{16,}/g },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: 'card', re: /\b(?:\d[ -]?){13,19}\b/g },
  { kind: 'phone', re: /(?<!\d)(?:\+?\d{1,3}[ -]?)?(?:\(?\d{3}\)?[ -]?)\d{3}[ -]?\d{4}(?!\d)/g },
];

function luhnOk(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

/** Scan one string. Returns { text (redacted), findings: [{kind, count}] }. */
function scanText(text) {
  let out = String(text);
  const findings = [];
  for (const { kind, re } of PATTERNS) {
    let count = 0;
    out = out.replace(re, (match) => {
      if (kind === 'card' && !luhnOk(match.replace(/\D/g, ''))) return match;
      count++;
      return `[redacted:${kind}]`;
    });
    if (count) findings.push({ kind, count });
  }
  return { text: out, findings };
}

/**
 * Apply guardrails to a chat request.
 * Returns { ok, status, error, messages, findings } — messages is a
 * (possibly redacted) copy; the caller's objects are never mutated.
 */
function applyGuardrails(messages, guardrails) {
  const findings = [];
  let totalChars = 0;
  const out = messages.map((m) => {
    if (!m || typeof m.content !== 'string') return m;
    totalChars += m.content.length;
    const lower = m.content.toLowerCase();
    for (const term of guardrails.blockedTerms) {
      if (term && lower.includes(term.toLowerCase())) {
        findings.push({ kind: 'blocked-term', count: 1 });
      }
    }
    if (!guardrails.redactPii && !guardrails.blockOnPii) return { ...m };
    const scanned = scanText(m.content);
    findings.push(...scanned.findings);
    return { ...m, content: guardrails.redactPii ? scanned.text : m.content };
  });

  if (findings.some((f) => f.kind === 'blocked-term')) {
    return { ok: false, status: 400, error: 'request contains a blocked term', messages: out, findings };
  }
  if (totalChars > guardrails.maxInputChars) {
    return { ok: false, status: 413, error: `input is ${totalChars} chars, limit is ${guardrails.maxInputChars}`, messages: out, findings };
  }
  const pii = findings.filter((f) => f.kind !== 'blocked-term');
  if (guardrails.blockOnPii && pii.length) {
    return { ok: false, status: 400, error: `request contains ${pii.map((f) => f.kind).join(', ')} and blockOnPii is on`, messages: out, findings };
  }
  return { ok: true, messages: out, findings };
}

module.exports = { scanText, applyGuardrails, luhnOk };
