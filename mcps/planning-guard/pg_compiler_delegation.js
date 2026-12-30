/**
 * planning-guard v7.0.1 - L2 Compiler Delegation, British English & Encyclopedia Helpers (pg_compiler_delegation.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { USER_HOME } = require('./pg_state');

const DELEGATION_PATTERNS = [
  {
    regex: /\b(?:please\s+run|now\s+execute|you\s+should\s+run|you\s+can\s+run|you\s+need\s+to\s+run|run\s+the\s+command|run\s+the\s+following|go\s+ahead\s+and\s+run|try\s+running|execute\s+the\s+following|feel\s+free\s+to\s+run|make\s+sure\s+to\s+run|kindly\s+run|simply\s+run|please\s+execute)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'DIRECT_USER_INSTRUCTION'
  },
  {
    regex: /\b(?:in\s+(?:powershell|terminal|cmd|pwsh|bash|your\s+shell)[,\s]+(?:run|execute)|run\s+in\s+(?:powershell|terminal|cmd|pwsh|bash))\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'SHELL_DELEGATION'
  },
  {
    regex: /\b(?:please\s+(?:verify|test|check|build|commit)|you\s+can\s+(?:verify|test|check|build|commit))\s+(?:by\s+running|with)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'VERIFICATION_DELEGATION'
  },
  {
    regex: /(?:^|[\n\r])\s*(?:[-*]\s+|\d+\.\s+)?(?:Run|Execute)\s+(?:`([^`\n]+`)|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))/gi,
    category: 'IMPERATIVE_COMMAND_DIRECTIVE'
  }
];

const AUTOMATABLE_BINARIES = new Set([
  'node', 'npm', 'npx', 'svn', 'git', 'curl', 'msbuild', 'dotnet', 'python', 'python3', 'py',
  'pwsh', 'powershell', 'cmd', 'bash', 'sh', '7z', 'terser', 'rg', 'fd', 'cat', 'dir', 'ls',
  'grep', 'eslint', 'pytest', 'jest', 'mocha', 'cargo', 'go', 'make'
]);

const PREFLIGHT_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'step', 'waiting', 'approval',
  'add', 'update', 'verify', 'fix', 'wave', 'sprint', 'plan', 'patch', 'edit',
  'refactor', 'layout', 'style', 'page', 'button', 'color', 'table', 'form',
  'file', 'files', 'code', 'data', 'check', 'test', 'tests', 'run', 'build',
  'node', 'script', 'scripts', 'create', 'remove', 'delete', 'move', 'clean',
  'phase', 'work', 'works', 'dev', 'development', 'src', 'app', 'repo', 'main',
  'tmp', 'html', 'web'
]);

function extractCandidateCommand(match) {
  return match[1] || match[2] || match[3] || match[4] || null;
}

function lintStepsAgainstDelegation(stepList) {
  if (!Array.isArray(stepList) || stepList.length === 0) return null;
  const violations = [];
  stepList.forEach((stepItem, idx) => {
    const text = typeof stepItem === 'string' ? stepItem : (stepItem?.summary || stepItem?.description || JSON.stringify(stepItem));
    for (const pat of DELEGATION_PATTERNS) {
      pat.regex.lastIndex = 0;
      let m;
      while ((m = pat.regex.exec(text)) !== null) {
        const cmd = extractCandidateCommand(m);
        const isBackticked = m[1] !== undefined;
        const firstToken = (cmd || '').split(/\s+/)[0].toLowerCase().replace(/^[.\\\/]+/, '');
        const isKnownBinary = AUTOMATABLE_BINARIES.has(firstToken);
        if (pat.category === 'IMPERATIVE_COMMAND_DIRECTIVE' && !isBackticked && !isKnownBinary) {
          continue;
        }
        violations.push({
          stepIndex: idx + 1,
          phrase: m[0].trim(),
          command: cmd,
          text: text
        });
      }
    }
  });
  return violations.length > 0 ? violations : null;
}

function queryEncyclopediaKnownTraps(featureTitle, targetFiles = []) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    const tokens = new Set();
    const raw = `${featureTitle || ''} ${(Array.isArray(targetFiles) ? targetFiles.join(' ') : '')}`.toLowerCase();
    for (const tok of (raw.match(/[a-z0-9_]{3,}/g) || []).slice(0, 12)) {
      if (!/^(?:the|and|for|with|from|step|edit|file|test|spec|plan|docs|mcps)$/.test(tok)) tokens.add(tok);
    }
    if (tokens.size === 0) return '';
    const ftsQ = `(${Array.from(tokens).slice(0, 8).map(t => `"${t}"*`).join(' OR ')}) AND ("trap"* OR "gotcha"* OR "pitfall"* OR "defect"* OR "regression"* OR "bug"* OR "failure"*)`;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT e.canonical_topic_key, e.title, e.zoom0_gist
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC
        LIMIT 2;
      `).all(ftsQ);
      if (!rows || rows.length === 0) return '';
      return '\n' + rows.map(r => `[KNOWN_TRAP: ${r.canonical_topic_key} | ${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 130)}]`).join('\n');
    } finally {
      try { db.close(); } catch (closeErr) { void closeErr; }
    }
  } catch (_) {
    return '';
  }
}

function normalisePlanBritishEnglish(text) {
  if (!text || typeof text !== 'string') return text;
  const protectedSpans = [];
  const protect = (match) => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\x00PG_SPAN_${idx}\x00`;
  };
  let working = text.replace(
    /<<<REPLACE[\s\S]*?REPLACE>>>|\[PATCH:[\s\S]*?\[\/PATCH\]|\[(?:STEP_\d+|META|ANIR_PLAN|GROUNDING)[^\]]*\]|\[(?:ISA_OP\||OP_[0-9.]+\s*(?::|\|)|(?:CMD|PROBE|VERIFY|FAST_VERIFY|SWEEP|ASSERT|HYGIENE|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS|CALL)_\d+(?:\.\d+)?\s*:)(?:\[[^\r\n\[\]]*\]|[^\r\n\]])*\]|```[\s\S]*?```|`[^`\r\n]+`|\]\([^)\r\n]+\)|\b(?:https?|file|conversation|artifact__file):\/\/[^\s)\]>]+/g,
    protect
  );
  const exactMap = {
    artifact: 'artefact', artifacts: 'artefacts',
    behavior: 'behaviour', behaviors: 'behaviours', behavioral: 'behavioural',
    color: 'colour', colors: 'colours', colored: 'coloured', coloring: 'colouring',
    normaliz: 'normalis', initializ: 'initialis', synchroniz: 'synchronis',
    optimiz: 'optimis', authoriz: 'authoris', standardiz: 'standardis',
    centraliz: 'centralis', serializ: 'serialis', sanitiz: 'sanitis',
    analyz: 'analys', paralyz: 'paralys',
    fulfill: 'fulfil', fulfillment: 'fulfilment',
    enroll: 'enrol', enrollment: 'enrolment',
    canceled: 'cancelled', canceling: 'cancelling',
    modeled: 'modelled', modeling: 'modelling',
    labeled: 'labelled', labeling: 'labelling',
    signaled: 'signalled', signaling: 'signalling',
    traveled: 'travelled', traveling: 'travelling'
  };
  working = working.replace(
    /\b(artifacts?|behaviors?|behavioral|colors?|colored|coloring|(?:normal|initial|synchron|optim|author|standard|central|serial|sanit)iz(?:e|es|ed|ing|ation|ations|er|ers)|(?:anal|paral)yz(?:e|es|ed|ing|er|ers)|fulfill(?:ment)?|enroll(?:ment)?|cancel(?:ed|ing)|model(?:ed|ing)|label(?:ed|ing)|signal(?:ed|ing)|travel(?:ed|ing))\b/gi,
    (m) => {
      const low = m.toLowerCase();
      let rep = exactMap[low];
      if (!rep) {
        rep = low
          .replace(/iz(e|es|ed|ing|ation|ations|er|ers)$/, 'is$1')
          .replace(/yz(e|es|ed|ing|er|ers)$/, 'ys$1');
      }
      if (m === m.toUpperCase()) return rep.toUpperCase();
      if (m[0] === m[0].toUpperCase()) return rep[0].toUpperCase() + rep.slice(1);
      return rep;
    }
  );
  working = working.replace(/[ \t]*[\u2014\u2013][ \t]*/g, ' - ');
  working = working
    .split('\n')
    .map((ln) => (/^\s*\|/.test(ln) ? ln : ln.replace(/(?<=[ \t])--(?=[ \t])/g, '-')))
    .join('\n');
  return working.replace(/\x00PG_SPAN_(\d+)\x00/g, (_, idx) => protectedSpans[Number(idx)]);
}

function collectEncyclopediaTrapMatches(dbPath, ftsQ, wsBaseTokens, domainTokens) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare(`
      SELECT e.canonical_topic_key, e.title, e.zoom0_gist,
             bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) AS score
      FROM encyclopedia_fts
      JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
      WHERE encyclopedia_fts MATCH ?
        AND e.lifecycle_status = 'ACTIVE'
        AND e.trust_tier != 'ARCHIVE_QUARANTINE'
      ORDER BY score ASC
      LIMIT 6;
    `).all(ftsQ);
    if (!rows || rows.length === 0) return [];
    const filtered = [];
    for (const r of rows) {
      const rawGist = String(r.zoom0_gist || '').trim();
      if (!rawGist || /^[>|][+-]?$/.test(rawGist) || (rawGist.match(/[a-z0-9]/gi) || []).length < 6) {
        continue;
      }
      const scoreVal = Number(r.score);
      if (Number.isFinite(scoreVal) && scoreVal > -0.25) continue;
      const haystack = `${r.canonical_topic_key || ''} ${r.title || ''} ${rawGist}`.toLowerCase();
      const hasWsMatch = wsBaseTokens.length > 0 && wsBaseTokens.some(t => haystack.includes(t));
      const domainHits = domainTokens.filter(t => haystack.includes(t));
      const hasSpecificDomainHit = domainHits.some(t => t.includes('_') || t.length >= 8);
      if (!hasWsMatch && domainHits.length < 2 && !hasSpecificDomainHit) continue;
      filtered.push(r);
      if (filtered.length >= 2) break;
    }
    return filtered;
  } finally {
    try { db.close(); } catch (closeErr) { void closeErr; }
  }
}

function queryEncyclopediaPreFlight(featureTitle, stepsList, workspaceRoot = '', opts = {}) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = (opts && typeof opts.dbPath === 'string' && opts.dbPath.trim())
      ? opts.dbPath.trim()
      : path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    let aliasMap = { deadlock: 'wal', lock: 'wal' };
    try {
      const cfgPath = path.join(spineDir, 'encyclopedia_config.json');
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && parsed.alias_map) aliasMap = parsed.alias_map;
      }
    } catch (cfgErr) { void cfgErr; }
    const rawWsBase = workspaceRoot ? path.basename(String(workspaceRoot).replace(/[\\/]+$/, '')).toLowerCase() : '';
    const wsBaseTokens = (rawWsBase.match(/[a-z0-9_]{3,}/g) || []).filter(t => !PREFLIGHT_STOP_WORDS.has(t));
    const raw = `${featureTitle || ''} ${Array.isArray(stepsList) ? stepsList.join(' ') : ''}`.toLowerCase();
    const baseTokens = (raw.match(/[a-z0-9_]{3,}/g) || []).filter(t => !PREFLIGHT_STOP_WORDS.has(t)).slice(0, 10);
    const domainTokens = [...new Set(baseTokens.filter(t => t.length >= 4))];
    const expanded = [...baseTokens];
    for (const t of baseTokens) {
      const al = aliasMap[t];
      if (Array.isArray(al)) expanded.push(...al);
      else if (typeof al === 'string') expanded.push(al);
    }
    const unique = [...new Set(expanded)].slice(0, 12);
    if (unique.length === 0) return '';
    const ftsQ = unique.map(t => `"${t}"*`).join(' OR ');
    const filtered = collectEncyclopediaTrapMatches(dbPath, ftsQ, wsBaseTokens, domainTokens);
    if (filtered.length === 0) return '';
    const items = filtered.map(r => `\`${r.canonical_topic_key}\` (${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 140)})`).join(' | ');
    return `\n[ENCYCLOPEDIA_PREFLIGHT_CONTEXT]: ${items}`;
  } catch (_) {
    return '';
  }
}

module.exports = {
  DELEGATION_PATTERNS,
  AUTOMATABLE_BINARIES,
  extractCandidateCommand,
  lintStepsAgainstDelegation,
  queryEncyclopediaKnownTraps,
  normalisePlanBritishEnglish,
  queryEncyclopediaPreFlight
};
