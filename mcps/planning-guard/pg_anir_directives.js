'use strict';

const DEFAULT_RECEIPT_MAX_LINES = 5;

const HARD_STOP_GATES = Object.freeze({
  INITIAL_REQ_SIGNOFF: 'INITIAL_REQ_SIGNOFF',
  IRREVERSIBLE_MUTATION: 'IRREVERSIBLE_MUTATION',
  CIRCUIT_BREAKER: 'CIRCUIT_BREAKER',
  ARCH_TRADEOFF: 'ARCH_TRADEOFF'
});

const HARD_STOP_GATE_SET = new Set(Object.values(HARD_STOP_GATES));

function sanitizeAnirField(value, maxLen = 140) {
  if (value === undefined || value === null) return '';
  let out = String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '/')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLen > 0 && out.length > maxLen) {
    out = out.slice(0, Math.max(1, maxLen - 3)).trimEnd() + '...';
  }
  return out;
}

function isHardHumanStopGate(gate) {
  if (typeof gate !== 'string') return false;
  const key = gate.trim().toUpperCase();
  if (!key) return false;
  return HARD_STOP_GATE_SET.has(key);
}

function formatAnirNextDirective(opts = {}) {
  const act = sanitizeAnirField(opts.act || opts.action || 'CONTINUE', 48) || 'CONTINUE';
  const model = sanitizeAnirField(opts.model || 'CURRENT', 40) || 'CURRENT';
  const cmd = sanitizeAnirField(opts.cmd || 'none', 80) || 'none';
  const parts = [`ACT:${act}`, `MODEL:${model}`, `CMD:${cmd}`];
  const step = sanitizeAnirField(opts.step, 16);
  if (step) parts.push(`STEP:${step}`);
  const gate = sanitizeAnirField(opts.gate, 32);
  if (gate) parts.push(`GATE:${gate}`);
  const ctx = sanitizeAnirField(opts.ctx, 24);
  if (ctx) parts.push(`CTX:${ctx}`);
  return `[NEXT|${parts.join('|')}]`;
}

function formatAnirStopGate(opts = {}) {
  const rawGate = sanitizeAnirField(opts.gate || '', 40).toUpperCase();
  const gate = isHardHumanStopGate(rawGate) ? rawGate : HARD_STOP_GATES.CIRCUIT_BREAKER;
  const reason = sanitizeAnirField(opts.reason || 'HUMAN_DECISION_REQUIRED', 120) || 'HUMAN_DECISION_REQUIRED';
  const parts = [`GATE:${gate}`, `REASON:${reason}`];
  const cmd = sanitizeAnirField(opts.cmd, 80);
  if (cmd) parts.push(`CMD:${cmd}`);
  const model = sanitizeAnirField(opts.model, 40);
  if (model) parts.push(`MODEL:${model}`);
  return `[STOP|${parts.join('|')}]`;
}

function formatCompactStepReceipt(input, maxLines = DEFAULT_RECEIPT_MAX_LINES) {
  if (input === undefined || input === null) return '';
  const floored = Math.floor(Number(maxLines));
  const limit = Number.isFinite(floored) && floored >= 1
    ? Math.min(floored, DEFAULT_RECEIPT_MAX_LINES)
    : DEFAULT_RECEIPT_MAX_LINES;
  const rawLines = Array.isArray(input) ? input : String(input).split(/\r?\n/);
  const cleaned = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = sanitizeAnirField(rawLines[i], 180);
    if (line) cleaned.push(line);
  }
  if (cleaned.length === 0) return '';
  if (cleaned.length <= limit) return cleaned.join('\n');
  const keep = Math.max(0, limit - 1);
  const head = cleaned.slice(0, keep);
  const dropped = cleaned.length - keep;
  head.push(`[TRUNCATED:${dropped}_LINES]`);
  return head.join('\n');
}

module.exports = {
  HARD_STOP_GATES,
  DEFAULT_RECEIPT_MAX_LINES,
  sanitizeAnirField,
  isHardHumanStopGate,
  formatAnirNextDirective,
  formatAnirStopGate,
  formatCompactStepReceipt
};
