'use strict';

/**
 * planning-guard v7.0.1 - L1 Structured Plan Normaliser & View Renderer (pg_structured_plan_norm.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports node:path only)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | LF | No BOM | Zero Empty Catch
 */

const path = require('node:path');

const DEFAULT_MAX_STEPS = 12;
const MAX_CODE_FILES_PER_STEP = 3;
const CODE_FILE_EXT_RX = /\.(?:js|mjs|cjs|ts|tsx|jsx|cs|sql|py|json|html|css|ps1|sh)$/i;
const JS_SYNTAX_EXT_RX = /\.(?:js|mjs|cjs)$/i;
const PRIVATE_ASSET_VERIFY_RX = /(?:^|[\s"'/\\])(?:\.env(?:\.[a-z0-9_-]+)?|id_rsa|id_ed25519|credentials\.json|secrets\.json|plans\.db-wal)(?:$|[\s"'/\\])/i;

function countExactOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function normaliseRelPath(raw) {
  return String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveContainedPath(rawTarget, workspaceRoot) {
  const clean = normaliseRelPath(rawTarget);
  if (!clean || clean.includes('\0')) {
    return { ok: false, error: `Invalid target path: '${rawTarget}'` };
  }
  const wsAbs = path.resolve(String(workspaceRoot || '.'));
  const isAbs = path.isAbsolute(clean) || /^[A-Za-z]:(?:\/|$)/.test(clean);
  const absPath = isAbs ? path.resolve(clean) : path.resolve(wsAbs, clean);
  const relFromWs = path.relative(wsAbs, absPath);
  const inside = Boolean(relFromWs) &&
    relFromWs !== '..' &&
    !relFromWs.startsWith('..' + path.sep) &&
    !relFromWs.startsWith('../') &&
    !path.isAbsolute(relFromWs);
  if (!inside) {
    return { ok: false, error: `Path escapes workspace root: '${clean}'` };
  }
  return {
    ok: true,
    absPath,
    relPath: relFromWs.replace(/\\/g, '/'),
    key: absPath.replace(/\\/g, '/').toLowerCase()
  };
}

function normaliseStepDepsList(rawDeps) {
  if (!rawDeps) return [];
  const arr = Array.isArray(rawDeps) ? rawDeps : String(rawDeps).split(/[\s,]+/);
  const out = [];
  for (const item of arr) {
    const n = parseInt(String(item || '').replace(/^S/i, ''), 10);
    if (Number.isFinite(n) && n >= 1 && !out.includes(n)) out.push(n);
  }
  return out;
}

function normaliseStructuredOp(op, resolvedStep, idx, normaliseText) {
  const verb = String(op.verb || op.op || op.action || 'EDIT').trim().toUpperCase();
  const file = normaliseRelPath(op.file || op.relFile || op.targetFile || op.target_file || op.path || '');
  const sLine = op.start_line ?? op.startLine;
  const eLine = op.end_line ?? op.endLine;
  return {
    step: resolvedStep,
    id: op.id || `${resolvedStep}.${idx + 1}`,
    verb: verb === 'CREATE' ? 'WRITE' : verb,
    file,
    anchor: op.anchor !== undefined ? String(op.anchor) : undefined,
    target: op.target !== undefined ? String(op.target) : undefined,
    replacement: op.replacement !== undefined
      ? String(op.replacement)
      : (op.replace !== undefined ? String(op.replace) : undefined),
    content: op.content !== undefined ? String(op.content) : undefined,
    spec: op.spec !== undefined ? normaliseText(String(op.spec)) : undefined,
    start_line: Number.isFinite(Number(sLine)) ? Number(sLine) : undefined,
    end_line: Number.isFinite(Number(eLine)) ? Number(eLine) : undefined,
    overwrite: op.overwrite === true,
    unique: op.unique !== false,
    all: op.all === true,
    bom: op.bom,
    allowEmdash: op.allowEmdash === true,
    allowNonAscii: op.allowNonAscii === true
  };
}

function normaliseStructuredStepsInput(steps, opts = {}) {
  const input = Array.isArray(steps) ? steps : [];
  const normaliseText = (typeof opts.normaliseText === 'function')
    ? opts.normaliseText
    : (s) => String(s || '').trim();
  const normalisedSteps = [];
  const irOps = [];
  const stepDeps = {};

  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    if (!raw || typeof raw !== 'object') continue;
    const stepNum = parseInt(String(raw.step ?? raw.step_num ?? raw.stepNum ?? (i + 1)).replace(/^S/i, ''), 10);
    const resolvedStep = (Number.isFinite(stepNum) && stepNum >= 1) ? stepNum : (i + 1);
    const title = normaliseText(String(raw.title || raw.summary || raw.description || `Step ${resolvedStep}`));
    const model = String(raw.model || raw.modelTier || opts.defaultModel || 'HELIUM_HIGH').trim().toUpperCase();
    const kind = String(raw.kind || 'CODE').trim().toUpperCase();
    const deps = normaliseStepDepsList(raw.deps ?? raw.depends_on ?? raw.dependsOn);
    if (deps.length > 0) stepDeps[String(resolvedStep)] = deps;

    const filesSet = new Set();
    if (Array.isArray(raw.files)) {
      for (const f of raw.files) {
        const nf = normaliseRelPath(f);
        if (nf) filesSet.add(nf);
      }
    }
    const rawOps = Array.isArray(raw.ops) ? raw.ops : [];
    const normOps = [];
    for (let j = 0; j < rawOps.length; j++) {
      const op = rawOps[j];
      if (!op || typeof op !== 'object') continue;
      const normOp = normaliseStructuredOp(op, resolvedStep, j, normaliseText);
      if (normOp.file) filesSet.add(normOp.file);
      normOps.push(normOp);
      irOps.push(normOp);
    }

    normalisedSteps.push({
      step: resolvedStep, title, model, kind,
      files: Array.from(filesSet), ops: normOps,
      contract: raw.contract ? normaliseText(String(raw.contract)) : '',
      hygiene: Array.isArray(raw.hygiene) ? raw.hygiene.slice() : (raw.hygiene ? [String(raw.hygiene)] : []),
      sweep: Array.isArray(raw.sweep) ? raw.sweep.slice() : (raw.sweep ? [String(raw.sweep)] : []),
      assert: Array.isArray(raw.assert) ? raw.assert.slice() : (raw.assert ? [String(raw.assert)] : []),
      verify: raw.verify ? String(raw.verify).trim() : '',
      deps
    });
  }

  return {
    steps: normalisedSteps,
    ir_ops: irOps,
    step_deps: Object.keys(stepDeps).length > 0 ? stepDeps : undefined
  };
}

function formatStructuredHeaderItems(raw, tagName, itemFormatter) {
  if (Array.isArray(raw) && raw.length > 0) {
    const items = raw.map(itemFormatter).filter(Boolean);
    return items.length > 0 ? `[${tagName}: ${items.join(' | ')}]` : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const text = raw.trim();
    return text.startsWith('[') ? text : `[${tagName}: ${text}]`;
  }
  return null;
}

function renderStructuredStepsMarkdownView(structuredSteps, featureTitle, opts = {}) {
  const steps = Array.isArray(structuredSteps) ? structuredSteps : [];
  const profile = String(opts.profile || 'HELIUM_HIGH').toUpperCase();
  const wave = opts.wave ? String(opts.wave) : 'W1';
  const lines = [
    '[GROUNDING: VERIFIED]',
    `[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: ${profile} | WAVE: ${wave} | MODULE: ${String(featureTitle || 'structured-plan').trim()}]`
  ];
  if (opts.deferGistSync === true) lines.push('[META: DEFER_GIST_SYNC]');
  const wpLine = formatStructuredHeaderItems(opts.waveProgram, 'WAVE_PROGRAM', (w) => {
    if (typeof w === 'string') return w.trim();
    if (!w || typeof w !== 'object') return '';
    const wNum = w.wave_num !== undefined ? w.wave_num : w.waveNum;
    return `W${wNum}=${String(w.status || 'PENDING').toUpperCase()}(${String(w.label || w.summary || '').trim()})`;
  });
  if (wpLine) lines.push(wpLine);
  const bsLine = formatStructuredHeaderItems(opts.blindSpots, 'BLIND_SPOTS', (b, idx) => {
    if (typeof b === 'string') return b.trim();
    if (!b || typeof b !== 'object') return '';
    const text = String(b.text || b.detail || b.mitigation || '').trim();
    return text ? `${b.id || `BS_${String(idx + 1).padStart(2, '0')}`} := ${text}` : '';
  });
  if (bsLine) lines.push(bsLine);
  for (const st of steps) {
    lines.push('', `[STEP_${st.step} | MODEL: ${st.model || profile} | FILES: ${(st.files || []).length} | TITLE: ${st.title}]`);
    for (const op of (st.ops || [])) {
      const loc = op.start_line ? ` #L${op.start_line}${op.end_line && op.end_line !== op.start_line ? `-L${op.end_line}` : ''}` : '';
      const anchor = op.anchor ? ` | ANCHOR: "${op.anchor.replace(/"/g, '\\"')}"` : '';
      const spec = op.spec ? ` | SPEC: ${op.spec}` : '';
      lines.push(`[OP_${op.id}: ${op.verb} ${op.file}${loc}${anchor}${spec}]`);
    }
    if (st.contract) lines.push(`[CONTRACT_${st.step}: ${st.contract}]`);
    if (st.deps && st.deps.length > 0) lines.push(`[DEPS_${st.step}: ${st.deps.map((d) => `S${d}`).join(', ')}]`);
    for (const h of (st.hygiene || [])) lines.push(`[HYGIENE_${st.step}: ${h}]`);
    for (const sw of (st.sweep || [])) lines.push(`[SWEEP_${st.step}: ${sw}]`);
    for (const a of (st.assert || [])) lines.push(`[ASSERT_${st.step}: ${a}]`);
    if (st.verify) lines.push(`[VERIFY_${st.step}: ${st.verify}]`);
    lines.push(`[COMPLETE_${st.step}: auto_verify=true]`);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  DEFAULT_MAX_STEPS,
  MAX_CODE_FILES_PER_STEP,
  CODE_FILE_EXT_RX,
  JS_SYNTAX_EXT_RX,
  PRIVATE_ASSET_VERIFY_RX,
  countExactOccurrences,
  normaliseRelPath,
  resolveContainedPath,
  normaliseStepDepsList,
  normaliseStructuredStepsInput,
  renderStructuredStepsMarkdownView
};
