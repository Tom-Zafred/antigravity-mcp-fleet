/**
 * planning-guard v7.0.1 - Verifier Read-Only Probe Runner (pg_verifier_probes.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:child_process + directives/plan_parse/probe_parse)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { execFileSync } = require('node:child_process');
const { validateVerifyCmdSafe } = require('./pg_verifier_directives');
const { parsePlanStructure } = require('./pg_verifier_plan_parse');
const {
  hasUnsafeSubstOutsideSingleQuotes,
  extractUnquotedProbeText,
  splitUnquotedAnd,
  tokenizeProbeArgs,
  validateParsedProbeSegment
} = require('./pg_verifier_probe_parse');

function validateProbeReadOnly(cmd, stepNum = 1) {
  const raw = String(cmd || '').trim();
  const errors = [];
  if (!raw) return { ok: true, errors, parsedSegments: [] };

  if (/[\r\n]/.test(raw) || hasUnsafeSubstOutsideSingleQuotes(raw)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Subshell substitution or multiline command is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  const { unquoted, unclosedQuote } = extractUnquotedProbeText(raw);
  if (unclosedQuote) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Unclosed quote is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  if (/[;|<>]/.test(unquoted) || /(?:^|[^&])&(?:[^&]|$)/.test(unquoted)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Shell chaining, piping, or redirection is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }

  const segments = splitUnquotedAnd(raw);
  const parsedSegments = [];
  for (const seg of segments) {
    if (!seg) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const tokRes = tokenizeProbeArgs(seg);
    if (!tokRes.ok) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: ${tokRes.error}`);
      continue;
    }
    const tokens = tokRes.tokens;
    if (tokens.length === 0) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const bin = tokens[0];
    const args = tokens.slice(1);
    const segErr = validateParsedProbeSegment(bin, args, seg, stepNum);
    if (segErr) {
      errors.push(segErr);
      continue;
    }
    parsedSegments.push({ bin, args, raw: seg });
  }

  return { ok: errors.length === 0, errors, parsedSegments };
}

function probeBaselineVerifyCommands(mdText, workspaceRoot = '', opts = {}) {
  const steps = parsePlanStructure(mdText);
  const timeoutMs = Math.max(5000, Math.min(120000, Number(opts.timeoutMs) || 30000));
  const results = [];
  let allOk = true;

  for (const [stepNum, bucket] of steps.entries()) {
    for (const prb of bucket.probes) {
      const ro = validateProbeReadOnly(prb.cmd, stepNum);
      if (!ro.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: ro.errors.join('; ') });
        continue;
      }
      const safe = validateVerifyCmdSafe(prb.cmd, stepNum);
      if (!safe.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: safe.errors.join('; ') });
        continue;
      }
      let execError = null;
      for (const seg of ro.parsedSegments) {
        const exe = /^node(?:\.exe)?$/i.test(seg.bin) ? process.execPath : seg.bin;
        try {
          execFileSync(exe, seg.args, {
            cwd: workspaceRoot || process.cwd(),
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true
          });
        } catch (err) {
          execError = err;
          break;
        }
      }
      if (!execError) {
        results.push({ stepNum, cmd: prb.cmd, ok: true });
      } else {
        allOk = false;
        const msg = (execError && (execError.stderr || execError.stdout || execError.message))
          ? String(execError.stderr || execError.stdout || execError.message).trim().slice(0, 240)
          : 'Probe command failed';
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: msg });
      }
    }
  }

  return { ok: allOk, results };
}

module.exports = {
  validateProbeReadOnly,
  probeBaselineVerifyCommands
};
