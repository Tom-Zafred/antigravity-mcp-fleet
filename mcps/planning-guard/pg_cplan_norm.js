'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Normalisation & Merge Helpers (pg_cplan_norm.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly ./pg_compiler, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { normalisePlanBritishEnglish } = require('./pg_compiler');
const pgDb = require('./pg_db');

function normaliseStructuredStepItem(item) {
  if (typeof item === 'string') return normalisePlanBritishEnglish(item.trim());
  if (!item || typeof item !== 'object') return null;
  const copy = { ...item };
  for (const field of ['title', 'summary', 'description', 'contract', 'assert']) {
    if (typeof copy[field] === 'string') copy[field] = normalisePlanBritishEnglish(copy[field].trim());
  }
  return copy;
}

function formatStepItemDisplayText(item, idx = 0) {
  if (typeof item === 'string') return normalisePlanBritishEnglish(item.trim());
  if (!item || typeof item !== 'object') return '';
  const title = normalisePlanBritishEnglish(String(item.title || item.summary || item.description || `Step ${idx + 1}`).trim());
  const modelRaw = item.model || item.modelTier;
  if (modelRaw && !/\[MODEL:/i.test(title)) {
    return `[MODEL: ${String(modelRaw).toUpperCase()}] ${title}`;
  }
  return title;
}

function normaliseIrOpsBritishEnglish(irOps) {
  if (!Array.isArray(irOps)) return [];
  return irOps.map(op => {
    if (!op || typeof op !== 'object') return op;
    const copy = { ...op };
    if (typeof copy.spec === 'string') copy.spec = normalisePlanBritishEnglish(copy.spec);
    if (typeof copy.specText === 'string') copy.specText = normalisePlanBritishEnglish(copy.specText);
    if (typeof copy.spec_text === 'string') copy.spec_text = normalisePlanBritishEnglish(copy.spec_text);
    if (typeof copy.title === 'string') copy.title = normalisePlanBritishEnglish(copy.title);
    return copy;
  });
}

function ingestStepDepsSource(merged, src) {
  if (!src) return;
  const pushDep = (k, d) => {
    const dn = parseInt(String(d).replace(/^S/i, ''), 10);
    if (Number.isFinite(dn) && !merged[k].includes(dn)) merged[k].push(dn);
  };
  if (Array.isArray(src)) {
    for (const row of src) {
      if (Array.isArray(row) && row.length >= 2) {
        const k = String(parseInt(String(row[0]).replace(/^S/i, ''), 10));
        if (!merged[k]) merged[k] = [];
        for (const d of row.slice(1)) pushDep(k, d);
      } else if (row && typeof row === 'object') {
        const k = String(parseInt(String(row.step ?? row.stepNum ?? row.step_num ?? '').replace(/^S/i, ''), 10));
        const rawDeps = row.deps ?? row.depends_on ?? row.dependsOn;
        const depsArr = Array.isArray(rawDeps) ? rawDeps : [];
        if (k && k !== 'NaN') {
          if (!merged[k]) merged[k] = [];
          for (const d of depsArr) pushDep(k, d);
        }
      }
    }
    return;
  }
  if (typeof src === 'object') {
    for (const [rawK, rawV] of Object.entries(src)) {
      const k = String(parseInt(String(rawK).replace(/^S/i, ''), 10));
      if (!k || k === 'NaN') continue;
      if (!merged[k]) merged[k] = [];
      const arr = Array.isArray(rawV) ? rawV : String(rawV || '').split(/[\s,]+/);
      for (const d of arr) pushDep(k, d);
    }
  }
}

function mergeStepDepsPayload(baseDeps, extraDeps) {
  if (!baseDeps && !extraDeps) return undefined;
  const merged = {};
  ingestStepDepsSource(merged, baseDeps);
  ingestStepDepsSource(merged, extraDeps);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function normaliseWorkspaceDefaultsLayer(rawObj, prevObj) {
  const src = (rawObj && typeof rawObj === 'object') ? rawObj : {};
  const prev = (prevObj && typeof prevObj === 'object') ? prevObj : {};
  const pick = (a, b, fallback) => (a !== undefined ? a : (b !== undefined ? b : fallback));
  const hygiene = pick(src.hygiene, src.default_hygiene, prev.hygiene !== undefined ? prev.hygiene : null);
  const sweep = pick(src.sweep, src.default_sweep, prev.sweep !== undefined ? prev.sweep : null);
  const complete = pick(src.complete, src.default_complete, prev.complete !== undefined ? prev.complete : null);
  const rawTimeout = pick(src.verify_timeout_ms, src.default_verify_timeout_ms, prev.verify_timeout_ms !== undefined ? prev.verify_timeout_ms : 60000);
  const parsedTimeout = Number(rawTimeout);
  const verify_timeout_ms = Number.isFinite(parsedTimeout)
    ? Math.max(5000, Math.min(240000, Math.trunc(parsedTimeout)))
    : 60000;
  const rawProfile = String(pick(src.executor_profile, src.default_executor_profile, prev.executor_profile || 'helium_high')).toLowerCase();
  const executor_profile = rawProfile === 'neon_high'
    ? 'neon_high'
    : (rawProfile === 'helium_xhigh' ? 'helium_xhigh' : 'helium_high');
  const extras = { ...(prev.extras && typeof prev.extras === 'object' ? prev.extras : {}) };
  for (const k of [
    'probe', 'fast_verify', 'assert', 'vcs', 'contract', 'no_collision', 'defer_gist_sync',
    'bom', 'BOM', 'shift_left_mode', 'shiftLeftMode', 'shift_left_exempt', 'shiftLeftExempt',
    'post_edit_minify_cmd', 'postEditMinifyCmd', 'companion_rules', 'companionRules',
    'build_cmd', 'buildCmd', 'uat_profile', 'uatProfile'
  ]) {
    if (src[k] !== undefined) extras[k] = src[k];
  }
  if (src.extras && typeof src.extras === 'object') Object.assign(extras, src.extras);
  return { hygiene, sweep, complete, verify_timeout_ms, executor_profile, extras };
}

function mergeWorkspaceDefaultsPayload(baseDef, overrideDef) {
  const hasBase = Boolean(baseDef && typeof baseDef === 'object');
  const hasOverride = Boolean(overrideDef && typeof overrideDef === 'object');
  if (!hasBase && !hasOverride) return null;
  const hasExplicitProfile = Boolean(
    (hasBase && (baseDef.executor_profile || baseDef.default_executor_profile)) ||
    (hasOverride && (overrideDef.executor_profile || overrideDef.default_executor_profile))
  );
  let merged;
  if (typeof pgDb.normaliseWorkspaceDefaultsPayload === 'function') {
    const normBase = hasBase ? pgDb.normaliseWorkspaceDefaultsPayload(baseDef, null) : null;
    merged = hasOverride ? pgDb.normaliseWorkspaceDefaultsPayload(overrideDef, normBase) : normBase;
  } else {
    const normBase = hasBase ? normaliseWorkspaceDefaultsLayer(baseDef, null) : null;
    merged = hasOverride ? normaliseWorkspaceDefaultsLayer(overrideDef, normBase) : normBase;
  }
  if (merged && !hasExplicitProfile) return { ...merged, executor_profile: undefined };
  return merged;
}

function readWsDefaultOpt(wsDef, statePlanWsDef, keys = []) {
  const sources = [wsDef, wsDef && wsDef.extras, statePlanWsDef, statePlanWsDef && statePlanWsDef.extras];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      if (src[k] !== undefined && src[k] !== null) return src[k];
    }
  }
  return undefined;
}

function normaliseShiftLeftExemptList(rawVal) {
  if (Array.isArray(rawVal)) return rawVal.map(v => String(v || '').trim()).filter(Boolean);
  if (typeof rawVal === 'string' && rawVal.trim()) {
    return rawVal.split(/[,;|]+/).map(v => v.trim()).filter(Boolean);
  }
  return [];
}

function mergeStepListPreservingIndices(baseSteps, incomingSteps) {
  const out = [];
  const getExplicitStepNum = (st) => (
    (st && typeof st === 'object') ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10) : NaN
  );
  const placeStep = (st, explicitSlotIdx = -1) => {
    if (st === null || st === undefined) {
      if (explicitSlotIdx >= 0) {
        while (out.length <= explicitSlotIdx) out.push(null);
      } else {
        out.push(null);
      }
      return;
    }
    const explicitNum = getExplicitStepNum(st);
    if (Number.isFinite(explicitNum) && explicitNum >= 1) {
      const targetIdx = explicitNum - 1;
      for (let i = 0; i < out.length; i++) {
        if (i !== targetIdx && getExplicitStepNum(out[i]) === explicitNum) out[i] = null;
      }
      while (out.length < targetIdx) out.push(null);
      out[targetIdx] = st;
    } else if (explicitSlotIdx >= 0) {
      while (out.length <= explicitSlotIdx) out.push(null);
      out[explicitSlotIdx] = st;
    } else {
      out.push(st);
    }
  };
  if (Array.isArray(baseSteps)) {
    for (let i = 0; i < baseSteps.length; i++) placeStep(baseSteps[i], i);
  }
  if (Array.isArray(incomingSteps)) {
    for (const st of incomingSteps) placeStep(st, -1);
  }
  return out;
}

function extractOpPatchFields(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  const specAliasKeys = new Set(['spec', 'specText', 'spec_text', 'title']);
  const keys = [
    'step', 'seq', 'verb', 'file', 'targetFile', 'target_file',
    'locator', 'anchor', 'anchorText', 'anchor_text',
    'lines', 'startLine', 'start_line', 'endLine', 'end_line',
    'sha', 'expectedSha256', 'expected_sha256',
    'spec', 'specText', 'spec_text', 'title',
    'target', 'old_text', 'replacement', 'new_text', 'patch', 'content'
  ];
  for (const k of keys) {
    if (src[k] !== undefined) {
      out[k] = (specAliasKeys.has(k) && typeof src[k] === 'string')
        ? normalisePlanBritishEnglish(src[k])
        : src[k];
    }
  }
  return out;
}

function mergeOpPatchFields(baseOp, opPatch) {
  const merged = (baseOp && typeof baseOp === 'object') ? { ...baseOp } : {};
  if (!opPatch || typeof opPatch !== 'object') return merged;
  if (opPatch.locator !== undefined) {
    delete merged.anchor; delete merged.anchorText; delete merged.anchor_text;
  } else if (opPatch.anchor !== undefined || opPatch.anchorText !== undefined || opPatch.anchor_text !== undefined) {
    delete merged.locator; delete merged.anchor; delete merged.anchorText; delete merged.anchor_text;
  }
  if (opPatch.lines !== undefined) {
    delete merged.startLine; delete merged.start_line; delete merged.endLine; delete merged.end_line;
  } else if (opPatch.startLine !== undefined || opPatch.start_line !== undefined || opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
    delete merged.lines;
    if (opPatch.startLine !== undefined || opPatch.start_line !== undefined) {
      delete merged.startLine; delete merged.start_line;
    }
    if (opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
      delete merged.endLine; delete merged.end_line;
    }
  }
  if (opPatch.sha !== undefined || opPatch.expectedSha256 !== undefined || opPatch.expected_sha256 !== undefined) {
    delete merged.sha; delete merged.expectedSha256; delete merged.expected_sha256;
  }
  if (opPatch.spec !== undefined || opPatch.specText !== undefined || opPatch.spec_text !== undefined) {
    delete merged.spec; delete merged.specText; delete merged.spec_text;
  }
  if (opPatch.file !== undefined || opPatch.targetFile !== undefined || opPatch.target_file !== undefined) {
    delete merged.file; delete merged.targetFile; delete merged.target_file;
  }
  if (opPatch.target !== undefined || opPatch.old_text !== undefined) {
    delete merged.target; delete merged.old_text; delete merged.patch;
  }
  if (opPatch.replacement !== undefined || opPatch.new_text !== undefined) {
    delete merged.replacement; delete merged.new_text; delete merged.patch;
  }
  if (opPatch.patch !== undefined) {
    delete merged.target; delete merged.old_text; delete merged.replacement; delete merged.new_text;
  }
  for (const [k, v] of Object.entries(opPatch)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

function findOpIndexByIdInDraftOps(opsList, rawTargetOpId) {
  const normTarget = String(rawTargetOpId || '').replace(/^OP_/i, '').trim().toLowerCase();
  if (!normTarget || !Array.isArray(opsList)) return { idx: -1, canonicalSeq: '' };
  const stepSeqCounter = new Map();
  for (let i = 0; i < opsList.length; i++) {
    const cur = opsList[i];
    if (!cur || typeof cur !== 'object') continue;
    const curStep = Math.max(1, parseInt(String(cur.step ?? cur.stepNum ?? cur.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
    const nextCount = (stepSeqCounter.get(curStep) || 0) + 1;
    stepSeqCounter.set(curStep, nextCount);
    const rawCurSeq = cur.seq ?? cur.opId ?? cur.op_id ?? cur.opCode ?? cur.op_code;
    let canonicalSeq = rawCurSeq !== undefined && rawCurSeq !== null && String(rawCurSeq).trim()
      ? String(rawCurSeq).replace(/^OP_/i, '').trim()
      : `${curStep}.${nextCount}`;
    if (!canonicalSeq.includes('.')) canonicalSeq = `${curStep}.${canonicalSeq}`;
    if (canonicalSeq.toLowerCase() === normTarget) return { idx: i, canonicalSeq };
  }
  return { idx: -1, canonicalSeq: '' };
}

function extractStructuredStepsFromLockedPlan(prevPlan) {
  if (!prevPlan || typeof prevPlan !== 'object') return [];
  if (Array.isArray(prevPlan.structured_steps) && prevPlan.structured_steps.length > 0) {
    return prevPlan.structured_steps.map(st => (st && typeof st === 'object' ? { ...st } : st));
  }
  const mapRawArr = (arr) => Array.isArray(arr) ? arr.map(x => (x && x.raw) ? x.raw : String(x || '')).filter(Boolean) : arr;
  return (Array.isArray(prevPlan.steps) ? prevPlan.steps : []).map((stLine, idx) => {
    const sNum = idx + 1;
    const titleM = String(stLine || '').match(/\bTITLE:\s*(.+?)(?=\s*\||$)/i);
    const modelM = String(stLine || '').match(/\bMODEL:\s*([A-Z_]+)/i);
    const obj = {
      step: sNum,
      title: titleM ? titleM[1].trim() : String(stLine || `Step ${sNum}`).replace(/^Step\s+\d+\s*:\s*/i, '').trim()
    };
    if (modelM) obj.model = modelM[1].toUpperCase();
    if (prevPlan.verify_cmd_by_step && prevPlan.verify_cmd_by_step[sNum]) obj.verify = prevPlan.verify_cmd_by_step[sNum];
    if (prevPlan.step_fast_verify && prevPlan.step_fast_verify[sNum]) obj.fast_verify = prevPlan.step_fast_verify[sNum];
    if (prevPlan.step_contracts && prevPlan.step_contracts[sNum]) obj.contract = prevPlan.step_contracts[sNum];
    if (prevPlan.step_asserts && prevPlan.step_asserts[sNum]) obj.assert = prevPlan.step_asserts[sNum];
    if (prevPlan.step_probes && prevPlan.step_probes[sNum]) obj.probe = prevPlan.step_probes[sNum];
    if (prevPlan.step_hygiene && prevPlan.step_hygiene[sNum]) obj.hygiene = mapRawArr(prevPlan.step_hygiene[sNum]);
    if (prevPlan.step_sweeps && prevPlan.step_sweeps[sNum]) obj.sweep = mapRawArr(prevPlan.step_sweeps[sNum]);
    if (prevPlan.step_post_checks && prevPlan.step_post_checks[sNum]) obj.post_check = mapRawArr(prevPlan.step_post_checks[sNum]);
    if (prevPlan.step_no_collisions && prevPlan.step_no_collisions[sNum]) obj.no_collision = prevPlan.step_no_collisions[sNum];
    if (prevPlan.step_cmds && prevPlan.step_cmds[sNum]) obj.cmd = prevPlan.step_cmds[sNum];
    if (prevPlan.step_complete_flags && prevPlan.step_complete_flags[sNum] !== undefined) obj.complete = prevPlan.step_complete_flags[sNum];
    return obj;
  });
}

module.exports = {
  normaliseStructuredStepItem,
  formatStepItemDisplayText,
  normaliseIrOpsBritishEnglish,
  mergeStepDepsPayload,
  mergeWorkspaceDefaultsPayload,
  readWsDefaultOpt,
  normaliseShiftLeftExemptList,
  mergeStepListPreservingIndices,
  extractOpPatchFields,
  mergeOpPatchFields,
  findOpIndexByIdInDraftOps,
  extractStructuredStepsFromLockedPlan
};
