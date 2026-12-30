/**
 * planning-guard v7.0.1 - L2 Compiler Token, Profile & Segment Helpers (pg_compiler_tokens.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { USER_HOME } = require('./pg_state');
const { decodePipeAnchorToken } = require('./pg_verifier_tokens');

const PATCH_DEFAULT_MAX_LINES = 15;

function formatStepDirectiveBlock(plan, stepNum) {
  if (!plan || !stepNum) return '';
  const parts = [];
  const c = plan.step_contracts && plan.step_contracts[stepNum];
  const a = plan.step_asserts && plan.step_asserts[stepNum];
  const v = plan.verify_cmd_by_step && plan.verify_cmd_by_step[stepNum];
  const cmds = (plan.step_cmds && Array.isArray(plan.step_cmds[stepNum])) ? plan.step_cmds[stepNum] : [];
  const dupVerify = Boolean(v && cmds.some(item => String((item && item.cmd) || item || '').trim() === String(v).trim()));
  const stepFlags = (plan.step_complete_flags && plan.step_complete_flags[stepNum]) || {};
  const autoVerifyEnabled = stepFlags.auto_verify === true;
  if (c) parts.push(`[CONTRACT_${stepNum}: ${c}]`);
  // Forward prior active [CONTRACT_*] signatures onto test/verify/integration steps (capped at 1200 chars)
  if (stepNum > 1 && plan.step_contracts && typeof plan.step_contracts === 'object') {
    const stepText = String((Array.isArray(plan.steps) && plan.steps[stepNum - 1]) || '');
    const stepOpsArr = (plan.anir_ops_by_step && Array.isArray(plan.anir_ops_by_step[stepNum])) ? plan.anir_ops_by_step[stepNum] : [];
    const isTestOrIntegStep = /\b(?:test|tests|verify|verification|integration|regression|e2e|spec)\b/i.test(stepText) ||
      stepOpsArr.some(op => /(?:^|[\\/:])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/:\]]*|[^\\/:\]]*[._-](?:test|spec))\.(?:js|ts|py|cs)/i.test(String(op || '')));
    if (isTestOrIntegStep) {
      const priorEntries = Object.keys(plan.step_contracts)
        .map(k => parseInt(k, 10))
        .filter(k => Number.isInteger(k) && k > 0 && k < stepNum && plan.step_contracts[k])
        .sort((x, y) => x - y)
        .map(k => `[CONTRACT_${k}: ${plan.step_contracts[k]}]`);
      if (priorEntries.length > 0) {
        let joined = priorEntries.join(' | ');
        if (joined.length > 1200) joined = joined.slice(0, 1197) + '...';
        parts.push(`[PRIOR_CONTRACTS: ${joined}]`);
      }
    }
  }
  if (a) parts.push(`[ASSERT_${stepNum}: ${a}]`);
  if (v) parts.push(dupVerify ? `[VERIFY_${stepNum}: ${v} | AUTO_VERIFY_DEDUP_WITH_CMD]` : `[VERIFY_${stepNum}: ${v}]`);
  if (autoVerifyEnabled) {
    parts.push(`[AUTO_VERIFY_HANDLES_CHECK: Step ${stepNum} auto_verify runs node --check / verify_cmd inside planning_step_complete; skip redundant manual node --check/verify commands]`);
  }
  return parts.length > 0 ? '\n' + parts.join('\n') : '';
}

function detectProfileFromPlanContent(mdText, explicitProfile) {
  const raw = String(explicitProfile || '').trim().toLowerCase();
  if (raw === 'neon_high' || raw === 'neon' || raw === 'nplan') return 'neon_high';
  if (raw === 'helium_xhigh') return 'helium_xhigh';
  if (raw === 'helium_high') return 'helium_high';
  if (raw === 'helium' || raw === 'cplan') return 'helium';
  if (raw === 'hydrogen') return 'hydrogen';
  if (raw === 'argon' || raw === 'aplan') return 'argon';
  if (raw === 'flash_handoff' || raw === 'fplan') return 'flash_handoff';
  if (raw === 'flash_classic') return 'flash_classic';
  const m = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(?:2\.[012]|3\.0|4\.[012]|5\.0)|[^\]]*\bVER:\s*(?:4\.[012]|5\.0))?[^\]]*\bPROFILE:\s*(NEON_HIGH|NEON|NPLAN|HELIUM_XHIGH|HELIUM_HIGH|HELIUM|HYDROGEN|ARGON|FLASH_HANDOFF|FLASH_CLASSIC|FPLAN)\b/i);
  if (m) {
    const pUp = m[1].toUpperCase();
    if (pUp === 'FPLAN') return 'flash_handoff';
    if (pUp === 'NEON_HIGH' || pUp === 'NEON' || pUp === 'NPLAN') return 'neon_high';
    if (pUp === 'HELIUM_XHIGH') return 'helium_xhigh';
    if (pUp === 'HELIUM_HIGH') return 'helium_high';
    if (pUp === 'HELIUM') return 'helium';
    return m[1].toLowerCase();
  }
  return null;
}

function extractStepsFromAnirContent(mdText) {
  const out = [];
  for (const line of String(mdText || '').split(/\r?\n/)) {
    const am = line.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
    if (am) {
      const num = am[1];
      const body = am[2];
      const fileM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
      const sumM = body.match(/\bSUMMARY:\s*([^|\]\n]+)/i);
      const modM = body.match(/\bMODEL:\s*([A-Z_]+)/i);
      const summary = sumM ? sumM[1].trim() : body.trim();
      const fileTag = (fileM && !summary.includes(fileM[1].trim())) ? ` (${fileM[1].trim()})` : '';
      const modTag = (modM && !/\bMODEL:\s*[A-Z_]+/i.test(summary)) ? ` [MODEL: ${modM[1].toUpperCase()}]` : '';
      out.push(`Step ${num}: ${summary}${fileTag}${modTag} [WAITING APPROVAL]`);
      continue;
    }
    const sm = line.match(/^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?(Step\s+\d+\b[^\n]*)/i);
    if (sm) out.push(sm[1].replace(/\*\*/g, '').trim());
  }
  return out;
}

function stripBlindspotSections(txt) {
  const saved = [];
  const masked = String(txt || '').replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, (m) => {
    saved.push(m);
    return `__ANIR_REPLACE_BLOCK_${saved.length - 1}__`;
  });
  const stripped = masked
    .replace(/^\s*\[BLINDSPOT_COUNTERMEASURES\][\s\S]*/im, '')
    .replace(/^\s*#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b[\s\S]*/im, '')
    .replace(/^\s*\[BLINDSPOT\s*:[^\r\n]*$/gim, '')
    .replace(/^\s*##\s+[\s\S]*/m, '');
  return stripped.replace(/__ANIR_REPLACE_BLOCK_(\d+)__/g, (_, i) => saved[Number(i)] || '');
}

const ASSERT_ESC_MAP = { n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '`': '`', '\\': '\\' };
function unquoteAssertToken(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    const inner = s.slice(1, -1);
    return inner.replace(/\\([nrt"'`\\])/g, (_, ch) => ASSERT_ESC_MAP[ch]);
  }
  return s;
}

function resolveAssertPath(fileSpec, workspaceRoot) {
  const s = String(fileSpec || '').trim();
  if (!s) return '';
  if (/^~[\\\/]/.test(s) && USER_HOME) return path.resolve(USER_HOME, s.slice(2));
  return path.isAbsolute(s) ? path.resolve(s) : (workspaceRoot ? path.resolve(workspaceRoot, s) : path.resolve(s));
}

function normalizeVerifyCmd(raw) {
  if (raw === null || raw === undefined) return null;
  let cleaned = String(raw).trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^\s*VERIFY_CMD\s*[:=]\s*/i, '');
  cleaned = cleaned.replace(/\s*\|\s*EXPECT\s*:[\s\S]*$/i, '');
  cleaned = cleaned.trim().replace(/^`([^`]+)`$/, '$1').trim();
  if (!cleaned || /^(?:none|n\/a|null|noop|skip|-|\u2014)$/i.test(cleaned)) return null;
  return cleaned;
}

function normalizeVerifyCmdForShell(cmd, platform = process.platform) {
  const cleaned = normalizeVerifyCmd(cmd);
  if (!cleaned) return null;
  if (platform !== 'win32') return cleaned;
  if (/^(?:pwsh|powershell)(?:\.exe)?\b/i.test(cleaned)) return cleaned;

  const hasPsCmdletOrVar = /(?:\$(?:env:|ErrorActionPreference\b|LASTEXITCODE\b|PSVersionTable\b|PSScriptRoot\b|PSCommandPath\b|null\b|true\b|false\b)|\b(?:Get|Select|Set|Where|ForEach|Out|New|Remove|Test|Write)-[A-Za-z]+)/i.test(cleaned);
  const bareAmpersandDoubleQuoted = cleaned.match(/^&\s*("[^"]+"[^\r\n]*)$/);
  if (bareAmpersandDoubleQuoted && !hasPsCmdletOrVar && !/[;\n|]/.test(cleaned)) {
    return bareAmpersandDoubleQuoted[1].trim();
  }
  const hasPsCallSyntax = /^&\s*(?:"[^"]+"|'[^']+')/.test(cleaned);
  if (hasPsCmdletOrVar || hasPsCallSyntax) {
    const encoded = Buffer.from(cleaned, 'utf16le').toString('base64');
    return `pwsh -NoProfile -EncodedCommand ${encoded}`;
  }
  return cleaned;
}

function splitAnirSegments(raw) {
  const s = String(raw || '');
  const parts = [];
  let buf = '';
  let inQuote = null;
  let inRegex = false;
  let inCharClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inRegex) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === '[') {
        inCharClass = true;
      } else if (ch === ']' && inCharClass) {
        inCharClass = false;
      } else if (ch === '/' && !inCharClass) {
        inRegex = false;
      }
      continue;
    }
    if (inQuote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      buf += ch;
      continue;
    }
    if (ch === '/' && (i === 0 || /[\s:=|]/.test(s[i - 1]))) {
      let cc = false;
      let closeIdx = -1;
      for (let j = i + 1; j < s.length; j++) {
        const cj = s[j];
        if (cj === '\\') { j++; continue; }
        if (cj === '[') { cc = true; continue; }
        if (cj === ']' && cc) { cc = false; continue; }
        if (cj === '/' && !cc) { closeIdx = j; break; }
      }
      if (closeIdx > i + 1) {
        const tail = s.slice(closeIdx + 1);
        if (/^[gimsuy]*(?:\s*(?:\||$))/.test(tail)) {
          inRegex = true;
          inCharClass = false;
          buf += ch;
          continue;
        }
      }
    }
    if (ch === '|') {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tailTrimmed = buf.trim();
  if (tailTrimmed) parts.push(tailTrimmed);
  return parts;
}

function encodePipeAnchorToken(raw) {
  return String(raw ?? '').replace(/\|/g, '{{PIPE}}');
}

module.exports = {
  PATCH_DEFAULT_MAX_LINES,
  formatStepDirectiveBlock,
  detectProfileFromPlanContent,
  extractStepsFromAnirContent,
  stripBlindspotSections,
  unquoteAssertToken,
  resolveAssertPath,
  normalizeVerifyCmd,
  normalizeVerifyCmdForShell,
  splitAnirSegments,
  encodePipeAnchorToken,
  decodePipeAnchorToken
};
