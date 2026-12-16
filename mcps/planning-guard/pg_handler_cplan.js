'use strict';

/**
 * planning-guard v5.4.0 - L3 CPLAN & Draft Staging Handler Module (pg_handler_cplan.js)
 * Architecture: Flat 15-File Acyclic DAG (L3: imports strictly from ./policy_predicates, ./pg_state, ./pg_telemetry, ./pg_defects, ./pg_verifier, ./pg_compiler, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const policyPredicates = require('./policy_predicates');
const {
  AWAITING_APPROVAL_GUARD_TTL_MS,
  BLUEPRINT_WARN_BYTES,
  BLUEPRINT_WARN_STEPS,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  SERVER_VERSION,
  clearWorkspaceBackups,
  detectUnversionedRootFiles,
  extractStepTargetRelPaths,
  formatWaveQueueAnir,
  getSanitisedTreeHash,
  getWorkspaceEntry,
  harvestBlastRadiusFiles,
  initSprintManifest,
  invalidateTreeHashCache,
  normaliseStepNumber,
  normaliseStepsArray,
  normalizeLaneId,
  readSprintManifest,
  resolvePlanDiskPath,
  snapshotRootEntries,
  snapshotStepTargetFiles,
  syncPlanMarkdownStep,
  syncWaveProgramState,
  writeSprintManifest
} = require('./pg_state');
const {
  CROSS_MODEL_HANDOFF_BYTES,
  buildModelPhases,
  classifyStepModelTier,
  detectModelTelemetryFromTranscript,
  detectStage1PlannerResearchClone,
  evaluatePlannerModelCompatibility,
  extractConversationIdFromBrainPath,
  formatFlightDeckHud,
  formatOperatorOptionsFooter,
  isConversationLineageHandoff,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry,
  verifyExplicitNeonProfileIntent
} = require('./pg_telemetry');
const {
  auditBlueprintPreflight,
  compileIrOpsToAnirPlan,
  validateIrOpsDryRunInMemory,
  detectProfileFromPlanContent,
  evaluateStepHygieneChecks,
  extractStepsFromAnirContent,
  lintStepsAgainstDelegation,
  normalisePlanBritishEnglish,
  parsePostCheckDirective,
  queryEncyclopediaKnownTraps,
  queryEncyclopediaPreFlight,
  simulateFplanDryRun
} = require('./pg_compiler');
const pgDefects = require('./pg_defects');
const pgVerifier = require('./pg_verifier');
const pgDb = require('./pg_db');

function createCplanHandler(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  const extractTargetFilesForStep = safeDeps.extractTargetFilesForStep;
  const collectBlueprintTargetFiles = safeDeps.collectBlueprintTargetFiles;
  const ensureKpiTelemetryState = safeDeps.ensureKpiTelemetryState;
  const setWorkflowPhase = safeDeps.setWorkflowPhase;
  const buildWaveKpiMetricsPayload = safeDeps.buildWaveKpiMetricsPayload;
  const safeRecordAuditEvent = safeDeps.safeRecordAuditEvent;
  const assertKernelTriggersIntact = safeDeps.assertKernelTriggersIntact;
  const saveWorkspaceState = safeDeps.saveWorkspaceState;
  const collectStateTargetFiles = safeDeps.collectStateTargetFiles;
  const computeLaneAwareTreeHash = safeDeps.computeLaneAwareTreeHash;
  const formatTargetFileConflictError = safeDeps.formatTargetFileConflictError;
  const formatLaneSummaryLine = safeDeps.formatLaneSummaryLine;
  const isShiftLeftCodeFile = safeDeps.isShiftLeftCodeFile;
  const isShiftLeftExemptFile = safeDeps.isShiftLeftExemptFile;
  const findShiftLeftQualityViolations = safeDeps.findShiftLeftQualityViolations;
  const isMinifyScriptCmd = safeDeps.isMinifyScriptCmd;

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

  function mergeStepDepsPayload(baseDeps, extraDeps) {
    if (!baseDeps && !extraDeps) return undefined;
    const merged = {};
    const ingest = (src) => {
      if (!src) return;
      if (Array.isArray(src)) {
        for (const row of src) {
          if (Array.isArray(row) && row.length >= 2) {
            const k = String(parseInt(String(row[0]).replace(/^S/i, ''), 10));
            if (!merged[k]) merged[k] = [];
            for (const d of row.slice(1)) {
              const dn = parseInt(String(d).replace(/^S/i, ''), 10);
              if (Number.isFinite(dn) && !merged[k].includes(dn)) merged[k].push(dn);
            }
          } else if (row && typeof row === 'object') {
            const k = String(parseInt(String(row.step ?? row.stepNum ?? row.step_num ?? '').replace(/^S/i, ''), 10));
            const depsArr = Array.isArray(row.deps ?? row.depends_on ?? row.dependsOn) ? (row.deps ?? row.depends_on ?? row.dependsOn) : [];
            if (k && k !== 'NaN') {
              if (!merged[k]) merged[k] = [];
              for (const d of depsArr) {
                const dn = parseInt(String(d).replace(/^S/i, ''), 10);
                if (Number.isFinite(dn) && !merged[k].includes(dn)) merged[k].push(dn);
              }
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
          for (const d of arr) {
            const dn = parseInt(String(d).replace(/^S/i, ''), 10);
            if (Number.isFinite(dn) && !merged[k].includes(dn)) merged[k].push(dn);
          }
        }
      }
    };
    ingest(baseDeps);
    ingest(extraDeps);
    return Object.keys(merged).length > 0 ? merged : undefined;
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
      const normaliseLayer = (rawObj, prevObj) => {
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
        const rawProfile = String(pick(src.executor_profile, src.default_executor_profile, prev.executor_profile || 'hydrogen')).toLowerCase();
        const executor_profile = rawProfile === 'neon_high' ? 'neon_high' : 'hydrogen';
        const extras = { ...(prev.extras && typeof prev.extras === 'object' ? prev.extras : {}) };
        for (const k of [
          'probe', 'fast_verify', 'assert', 'vcs', 'contract', 'no_collision', 'defer_gist_sync',
          'bom', 'BOM', 'shift_left_mode', 'shiftLeftMode', 'shift_left_exempt', 'shiftLeftExempt', 'post_edit_minify_cmd', 'postEditMinifyCmd'
        ]) {
          if (src[k] !== undefined) extras[k] = src[k];
        }
        if (src.extras && typeof src.extras === 'object') {
          Object.assign(extras, src.extras);
        }
        return { hygiene, sweep, complete, verify_timeout_ms, executor_profile, extras };
      };
      const normBase = hasBase ? normaliseLayer(baseDef, null) : null;
      merged = hasOverride ? normaliseLayer(overrideDef, normBase) : normBase;
    }
    if (merged && !hasExplicitProfile) {
      return { ...merged, executor_profile: undefined };
    }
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
      (st && typeof st === 'object')
        ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10)
        : NaN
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
          if (i !== targetIdx && getExplicitStepNum(out[i]) === explicitNum) {
            out[i] = null;
          }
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
      for (let i = 0; i < baseSteps.length; i++) {
        placeStep(baseSteps[i], i);
      }
    }
    if (Array.isArray(incomingSteps)) {
      for (const st of incomingSteps) {
        placeStep(st, -1);
      }
    }
    return out;
  }

  function extractOpPatchFields(src) {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    const specAliasKeys = new Set(['spec', 'specText', 'spec_text', 'title']);
    for (const k of ['step', 'seq', 'verb', 'file', 'targetFile', 'target_file', 'locator', 'anchor', 'anchorText', 'anchor_text', 'lines', 'startLine', 'start_line', 'endLine', 'end_line', 'sha', 'expectedSha256', 'expected_sha256', 'spec', 'specText', 'spec_text', 'title', 'target', 'old_text', 'replacement', 'new_text', 'patch', 'content']) {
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
      if (canonicalSeq.toLowerCase() === normTarget) {
        return { idx: i, canonicalSeq };
      }
    }
    return { idx: -1, canonicalSeq: '' };
  }

  function validatePatchOpEagerly(baseIrOps, args, workspaceRoot, planMeta = {}) {
    if (!args || args.validate === false || args.skip_preflight_audit === true || typeof validateIrOpsDryRunInMemory !== 'function') {
      return { ok: true };
    }
    if (!Array.isArray(baseIrOps)) return { ok: true };
    const mergedOpsCopy = baseIrOps.map(op => (op && typeof op === 'object' ? { ...op } : op));
    const rawIncOps = Array.isArray(args.ir_ops) ? normaliseIrOpsBritishEnglish(args.ir_ops) : [];
    const rawSingleOp = (args.op && typeof args.op === 'object' && !Array.isArray(args.op))
      ? normaliseIrOpsBritishEnglish([args.op])[0]
      : null;
    const directFields = extractOpPatchFields(args);
    const patchedIndices = new Set();

    if (rawIncOps.length > 1) {
      for (const incItem of rawIncOps) {
        if (!incItem || typeof incItem !== 'object') continue;
        const rawId = incItem.seq ?? incItem.op_id ?? incItem.opId ?? incItem.opCode ?? incItem.op_code ?? '';
        const normId = String(rawId).replace(/^OP_/i, '').trim();
        if (!normId) {
          return {
            ok: false,
            errorResult: {
              isError: true,
              content: [{
                type: 'text',
                text: '[BLOCKED] **SQLITE_DRAFT_ERROR** (INVALID_OP_ID): Batched mode="patch_op" requires every entry in ir_ops to specify seq or op_id (e.g. "1.4").'
              }]
            }
          };
        }
        const found = findOpIndexByIdInDraftOps(mergedOpsCopy, rawId);
        if (found.idx === -1) {
          return {
            ok: false,
            errorResult: {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **SQLITE_DRAFT_ERROR** (OP_NOT_FOUND): Op "${String(rawId).trim()}" not found in active plan draft.`
              }]
            }
          };
        }
        const mergedOp = mergeOpPatchFields(mergedOpsCopy[found.idx], incItem);
        if (!mergedOp.seq && !mergedOp.opCode && !mergedOp.op_code) mergedOp.seq = found.canonicalSeq;
        mergedOpsCopy[found.idx] = mergedOp;
        patchedIndices.add(found.idx);
      }
    } else {
      const incOpFirst = rawIncOps[0] || rawSingleOp || null;
      const rawPatchOpId = args.op_id ?? args.opId ?? args.seq ?? (incOpFirst && (incOpFirst.seq ?? incOpFirst.op_id ?? incOpFirst.opId ?? incOpFirst.opCode ?? incOpFirst.op_code)) ?? '';
      const foundOp = findOpIndexByIdInDraftOps(mergedOpsCopy, rawPatchOpId);
      if (foundOp.idx === -1) {
        return { ok: true };
      }
      const combinedPatch = { ...(incOpFirst || {}), ...directFields };
      const mergedPreview = mergeOpPatchFields(mergedOpsCopy[foundOp.idx], combinedPatch);
      if (!mergedPreview.seq && !mergedPreview.opCode && !mergedPreview.op_code) mergedPreview.seq = foundOp.canonicalSeq;
      mergedOpsCopy[foundOp.idx] = mergedPreview;
      patchedIndices.add(foundOp.idx);
    }

    if (patchedIndices.size === 0) return { ok: true };

    const sortedPatchedIndices = Array.from(patchedIndices).sort((a, b) => a - b);
    const patchedPreviewOps = sortedPatchedIndices.map(i => mergedOpsCopy[i]);
    const contextOps = mergedOpsCopy.filter((_, i) => !patchedIndices.has(i));

    const patchOpDryRun = validateIrOpsDryRunInMemory(
      patchedPreviewOps,
      workspaceRoot,
      contextOps.length > 0 ? { contextOps } : undefined
    );
    if (!patchOpDryRun.ok) {
      const errLines = patchOpDryRun.blockers
        .slice(0, 12)
        .map(b => `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
        .join('\n');
      const stateDesc = planMeta.isLockedPlan ? 'locked blueprint unchanged' : 'draft unchanged';
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_DRY_RUN_VALIDATOR**: Eager patch_op IR dry-run validation failed with ${patchOpDryRun.blockers.length} blocker(s) (${stateDesc}):\n${errLines}\n\n*Remediation*: Fix target path, @sym/text anchor, or inline patch syntax and re-run \`planning_cplan(mode: "patch_op")\`, or pass \`validate: false\` to defer validation until \`draft_commit\`.`
          }]
        }
      };
    }

    if (typeof compileIrOpsToAnirPlan === 'function' && typeof simulateFplanDryRun === 'function') {
      const profileLower = String(planMeta.executor_profile || '').toLowerCase() === 'neon_high' ? 'neon_high' : 'hydrogen';
      const compiledMd = compileIrOpsToAnirPlan({
        ir_ops: mergedOpsCopy,
        step_deps: planMeta.step_deps,
        steps: planMeta.steps,
        blind_spots: planMeta.blind_spots,
        workspace_defaults: planMeta.workspace_defaults,
        profile: profileLower,
        workspace: workspaceRoot,
        waveProgram: planMeta.wave_queue,
        deferGistSync: planMeta.xplan_remediation === true
      }, planMeta.feature || 'Structured ANIR-ISA v5.0 Blueprint', {
        profile: profileLower,
        workspace: workspaceRoot,
        waveProgram: planMeta.wave_queue,
        workspaceDefaults: planMeta.workspace_defaults,
        blindSpots: planMeta.blind_spots,
        deferGistSync: planMeta.xplan_remediation === true
      });
      const completedSet = planMeta.completedStepNums instanceof Set ? planMeta.completedStepNums : new Set();
      const simRes = simulateFplanDryRun(compiledMd, workspaceRoot, profileLower, completedSet, mergedOpsCopy);
      if (simRes && !simRes.ok && Array.isArray(simRes.errors) && simRes.errors.length > 0) {
        const patchedSteps = new Set(patchedPreviewOps.map(o => normaliseStepNumber(o && (o.step ?? o.stepNum ?? o.step_num), 1)));
        const patchedFiles = new Set(patchedPreviewOps.map(o => String((o && (o.file || o.targetFile || o.target_file)) || '').trim().replace(/\\/g, '/').toLowerCase()).filter(Boolean));
        const relevantErrors = planMeta.isLockedPlan
          ? simRes.errors
          : simRes.errors.filter(errMsg => {
            const sMatch = String(errMsg || '').match(/^Step\s+(\d+)\b/i);
            if (sMatch && patchedSteps.has(parseInt(sMatch[1], 10))) return true;
            if (!sMatch) return true;
            for (const f of patchedFiles) {
              if (String(errMsg || '').toLowerCase().includes(f)) return true;
            }
            return false;
          });
        if (relevantErrors.length > 0) {
          const spanLines = relevantErrors.slice(0, 12).map(e => `- ${e}`).join('\n');
          const stateDesc = planMeta.isLockedPlan ? 'locked blueprint unchanged' : 'draft unchanged';
          return {
            ok: false,
            errorResult: {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_DRY_RUN_VALIDATOR**: Eager patch_op compiled patch-span dry-run failed with ${relevantErrors.length} blocker(s) (${stateDesc}):\n${spanLines}\n\n*Remediation*: Disambiguate target slice, fix syntax, or adjust op span and re-run \`planning_cplan(mode: "patch_op")\`.`
              }]
            }
          };
        }
      }
    }

    return { ok: true };
  }

  function extractStructuredStepsFromLockedPlan(prevPlan) {
    if (!prevPlan || typeof prevPlan !== 'object') return [];
    if (Array.isArray(prevPlan.structured_steps) && prevPlan.structured_steps.length > 0) {
      return prevPlan.structured_steps.map(st => (st && typeof st === 'object' ? { ...st } : st));
    }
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
      if (prevPlan.step_hygiene && prevPlan.step_hygiene[sNum]) {
        const hyArr = prevPlan.step_hygiene[sNum];
        obj.hygiene = Array.isArray(hyArr) ? hyArr.map(h => (h && h.raw) ? h.raw : String(h || '')).filter(Boolean) : hyArr;
      }
      if (prevPlan.step_sweeps && prevPlan.step_sweeps[sNum]) {
        const swArr = prevPlan.step_sweeps[sNum];
        obj.sweep = Array.isArray(swArr) ? swArr.map(sw => (sw && sw.raw) ? sw.raw : String(sw || '')).filter(Boolean) : swArr;
      }
      if (prevPlan.step_post_checks && prevPlan.step_post_checks[sNum]) {
        const pcArr = prevPlan.step_post_checks[sNum];
        obj.post_check = Array.isArray(pcArr) ? pcArr.map(pc => (pc && pc.raw) ? pc.raw : String(pc || '')).filter(Boolean) : pcArr;
      }
      if (prevPlan.step_no_collisions && prevPlan.step_no_collisions[sNum]) obj.no_collision = prevPlan.step_no_collisions[sNum];
      if (prevPlan.step_cmds && prevPlan.step_cmds[sNum]) obj.cmd = prevPlan.step_cmds[sNum];
      if (prevPlan.step_complete_flags && prevPlan.step_complete_flags[sNum] !== undefined) obj.complete = prevPlan.step_complete_flags[sNum];
      return obj;
    });
  }

  function handleCplan(args, entry, state) {
    const cplanMode = String(args.mode || 'single').trim().toLowerCase();
    const validModes = new Set(['single', 'draft_start', 'draft_append', 'draft_commit', 'patch_step', 'patch_op']);
    if (!validModes.has(cplanMode)) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **INVALID_CPLAN_MODE**: Unsupported planning_cplan mode "${cplanMode}". Expected one of: single, draft_start, draft_append, draft_commit, patch_step, patch_op.`
        }]
      };
    }

    const initialExplicitPath = args.plan_path || args.plan_file || args.artifact_path || args.path;
    const cplanTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, initialExplicitPath || 'sqlite://plans.db');
    const cplanTelemetry = detectModelTelemetryFromTranscript(cplanTPath);

    // Turn-0 Planner Model Sentry: Stage 1 cplan authoring belongs to Neon (High) [opt-in: Neon (XHigh)]
    if (args.bypass_model_gate !== true) {
      const plannerCheck = evaluatePlannerModelCompatibility(cplanTelemetry);
      if (!plannerCheck.ok) {
        const retiredNote = cplanTelemetry.isRetiredModel
          ? ` (retired model family "${cplanTelemetry.modelFamily}" is decommissioned; BLOCKED_BY_WEAK_PLANNER_MODEL)`
          : '';
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (${plannerCheck.code}): Active model ("${cplanTelemetry.rawLabel}") is not authorised for Stage 1 \`cplan\` blueprinting${retiredNote}.\n*Remediation*: Switch model selector to **${plannerCheck.expectedPrimary}** (escalation: **${plannerCheck.expectedSecondary}**) before calling \`planning_cplan\`.`
          }]
        };
      }
    }

    const cplanTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
    if (cplanTrigBlock) return cplanTrigBlock;

    // Enforce concurrent conversation ownership locks BEFORE any SQLite workspace_defaults or plan_drafts mutation
    const rawExplicitLane = args.lane || args.lane_id || args.channel_name;
    const hasExplicitLane = typeof rawExplicitLane === 'string' && rawExplicitLane.trim().length > 0;
    const incomingConvId = resolveIncomingConversationId(args, initialExplicitPath || 'sqlite://plans.db', cplanTPath);
    const activeOwnerConvId = state.owner_conversation_id || extractConversationIdFromBrainPath(state.plan && state.plan.plan_path);
    const activeSprintUpdatedMs = state.updated_at ? Date.parse(state.updated_at) : 0;
    const activeSprintIsFresh = Number.isFinite(activeSprintUpdatedMs) && (Date.now() - activeSprintUpdatedMs) < (30 * 60 * 1000);
    let concurrentTakeoverBanner = '';

    const tryAutoAllocateLane = (occupantLabel) => {
      const lanesSnap = (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function')
        ? pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' })
        : { activeCount: 0, maxLanes: 12, lanes: [] };
      const maxLanes = Number(lanesSnap && lanesSnap.maxLanes) || 12;
      if (lanesSnap.activeCount >= maxLanes) {
        return {
          ok: false,
          errorResult: {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_LANE_CAP**: Workspace already has ${lanesSnap.activeCount}/${maxLanes} active lanes.\n\n*Remediation*: Release a finished or stale lane via \`planning_archive(action: "release_lane", lane: "<lane_id>")\`, or pass \`lane: "default", force_takeover: true\` to override an existing lane.`
            }]
          }
        };
      }
      let nextLaneId = (pgDb && typeof pgDb.deriveReadableLaneId === 'function')
        ? pgDb.deriveReadableLaneId(args.feature || args.title || args.name, incomingConvId)
        : normalizeLaneId(`lane-${String(incomingConvId || 'chat').slice(0, 4)}`);
      const activeSet = new Set((lanesSnap.lanes || []).map(l => l.lane_id));
      if (nextLaneId === 'default' || activeSet.has(nextLaneId)) {
        const suffix = crypto.createHash('sha1').update(`${incomingConvId || ''}:${Date.now()}:${activeSet.size}`).digest('hex').slice(0, 4);
        nextLaneId = normalizeLaneId(`${nextLaneId}-${suffix}`);
      }
      entry = getWorkspaceEntry({ ...args, lane: nextLaneId });
      state = entry.state;
      concurrentTakeoverBanner = `\n[AUTO_LANE_DECOUPLED: Default lane occupied by ${occupantLabel}; opened lane "${entry.laneId}"]`;
      return { ok: true };
    };

    if (
      state.stage === 'STAGE_2_EXECUTION' &&
      activeOwnerConvId &&
      incomingConvId &&
      activeOwnerConvId !== incomingConvId &&
      activeSprintIsFresh
    ) {
      const stage2HandoffCheck = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: activeSprintUpdatedMs });
      if (!stage2HandoffCheck.ok && args.force_takeover !== true) {
        if (!hasExplicitLane && entry.laneId === 'default') {
          const alloc = tryAutoAllocateLane(activeOwnerConvId);
          if (!alloc.ok) return alloc.errorResult;
        } else {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT**: Workspace already has an active Stage 2 sprint ("${state.active_feature || 'Unnamed'}") owned by conversation \`${activeOwnerConvId}\` (incoming: \`${incomingConvId}\`).\n\n*Remediation*: Wait for the active sprint to finish or re-lock, hand off via \`/migrate\` -> \`/resume\`, or pass \`force_takeover: true\` if explicitly authorised by the operator.`
            }]
          };
        }
      } else {
        concurrentTakeoverBanner = stage2HandoffCheck.ok
          ? `\n[SESSION_HANDOFF_TAKEOVER: Inherited STAGE_2_EXECUTION sprint "${state.active_feature || 'Unnamed'}" from predecessor conversation ${activeOwnerConvId} (${stage2HandoffCheck.reason}).]`
          : `\n[CONCURRENT_PLAN_TAKEOVER_ADVISORY: Forced takeover of STAGE_2_EXECUTION sprint "${state.active_feature || 'Unnamed'}" previously owned by conversation ${activeOwnerConvId}.]`;
      }
    } else if (
      state.stage === 'AWAITING_APPROVAL' &&
      activeOwnerConvId &&
      incomingConvId &&
      activeOwnerConvId !== incomingConvId
    ) {
      const awaitingCreatedMs = (state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0) || activeSprintUpdatedMs;
      const awaitingIsFresh = Number.isFinite(awaitingCreatedMs) && (Date.now() - awaitingCreatedMs) < AWAITING_APPROVAL_GUARD_TTL_MS;
      const handoffCheck = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: awaitingCreatedMs });
      if (awaitingIsFresh && !handoffCheck.ok && args.force_takeover !== true) {
        if (!hasExplicitLane && entry.laneId === 'default') {
          const alloc = tryAutoAllocateLane(activeOwnerConvId);
          if (!alloc.ok) return alloc.errorResult;
        } else {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL**: Workspace already has a fresh AWAITING_APPROVAL blueprint ("${state.active_feature || 'Unnamed'}") owned by conversation \`${activeOwnerConvId}\` (incoming: \`${incomingConvId}\`).\n\n*Remediation*: Wait for the sibling blueprint to expire or complete, hand off via \`/migrate\` -> \`/resume\`, or pass \`force_takeover: true\` if explicitly authorised by the operator.`
            }]
          };
        }
      } else {
        concurrentTakeoverBanner = handoffCheck.ok
          ? `\n[SESSION_HANDOFF_TAKEOVER: Inherited AWAITING_APPROVAL blueprint "${state.active_feature || 'Unnamed'}" from predecessor conversation ${activeOwnerConvId} (${handoffCheck.reason}).]`
          : `\n[CONCURRENT_PLAN_TAKEOVER_ADVISORY: Replaced AWAITING_APPROVAL blueprint "${state.active_feature || 'Unnamed'}" previously owned by conversation ${activeOwnerConvId}.]`;
      }
    } else if (
      !hasExplicitLane &&
      entry.laneId === 'default' &&
      args.force_takeover !== true &&
      state.stage === 'STAGE_1_DISCUSSION' &&
      state.plan &&
      ['AWAITING_XPLAN', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE'].includes(String(state.workflow_phase || '').toUpperCase()) &&
      activeOwnerConvId &&
      incomingConvId &&
      activeOwnerConvId !== incomingConvId &&
      activeSprintIsFresh
    ) {
      const pausedHandoffCheck = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: activeSprintUpdatedMs });
      if (!pausedHandoffCheck.ok) {
        const alloc = tryAutoAllocateLane(activeOwnerConvId);
        if (!alloc.ok) return alloc.errorResult;
      }
    }

    // Enforce workspace lane cap before activating a brand-new lane
    if (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function' && args.force_takeover !== true) {
      const capSnap = pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' });
      const maxLanes = Number(capSnap && capSnap.maxLanes) || 12;
      const laneAlreadyActive = (capSnap.lanes || []).some(l => l.lane_id === entry.laneId);
      if (!laneAlreadyActive && capSnap.activeCount >= maxLanes) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_LANE_CAP**: Workspace already has ${capSnap.activeCount}/${maxLanes} active lanes.\n\n*Remediation*: Release a finished or stale lane via \`planning_archive(action: "release_lane", lane: "<lane_id>")\`, or pass \`force_takeover: true\` on an existing lane.`
          }]
        };
      }
    }

    // Persist workspace_defaults to SQLite whenever supplied (only after ownership locks pass)
    if (args.workspace_defaults && typeof args.workspace_defaults === 'object' && typeof pgDb.upsertWorkspaceDefaultsInSqlite === 'function') {
      pgDb.upsertWorkspaceDefaultsInSqlite(entry.workspaceRoot, args.workspace_defaults);
    }

    // Chunked SQLite Draft Staging Modes (draft_start / draft_append / patch_step): zero disk .md writes, remains in STAGE_1_DISCUSSION
    // For mode="patch_step", if no active draft row exists but a locked AWAITING_APPROVAL SQLite blueprint is present, patch it directly in-place and re-lock.
    let effectiveArgs = { ...args };
    let committedFromDraft = false;
    let committedDraftMeta = null;
    let patchedLockedPlan = false;
    if (cplanMode === 'draft_start' || cplanMode === 'draft_append' || cplanMode === 'patch_step' || cplanMode === 'patch_op') {
      const existingDraftCheck = ((cplanMode === 'patch_step' || cplanMode === 'patch_op') && typeof pgDb.loadPlanDraftFromSqlite === 'function')
        ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
        : null;
      const hasActiveDraftForPatch = Boolean(existingDraftCheck && existingDraftCheck.found && existingDraftCheck.draft);
      const hasLockedSqlitePlanForPatch = Boolean(
        (cplanMode === 'patch_step' || cplanMode === 'patch_op') &&
        !hasActiveDraftForPatch &&
        state.stage === 'AWAITING_APPROVAL' &&
        state.plan &&
        (/^sqlite:\/\//i.test(String(state.plan.plan_path || '')) || Boolean(state.plan.compiled_anir_md) || Array.isArray(state.plan.ir_ops))
      );

      if (cplanMode === 'patch_op' && hasLockedSqlitePlanForPatch) {
        const prevPlan = state.plan;
        const baseSteps = extractStructuredStepsFromLockedPlan(prevPlan);
        const lockedIrOps = Array.isArray(prevPlan.ir_ops) ? prevPlan.ir_ops.slice() : [];
        const draftBlindSpots = Array.isArray(prevPlan.blind_spots) ? prevPlan.blind_spots.slice() : [];
        const lockedCompletedSet = new Set((state.completed_steps || []).filter(s => s && s.status === 'COMPLETED').map(s => s.step));
        const eagerCheck = validatePatchOpEagerly(lockedIrOps, args, entry.workspaceRoot, {
          isLockedPlan: true,
          feature: state.active_feature || 'Untitled Blueprint',
          steps: baseSteps,
          step_deps: prevPlan.step_deps,
          blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots : draftBlindSpots,
          workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : prevPlan.workspace_defaults,
          executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
          wave_queue: state.wave_program && state.wave_program.waves,
          xplan_remediation: args.xplan_remediation === true,
          completedStepNums: lockedCompletedSet
        });
        if (!eagerCheck.ok) {
          return eagerCheck.errorResult;
        }
        const seedRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, {
          feature: state.active_feature || 'Untitled Blueprint',
          wave_num: prevPlan.wave_num,
          executor_profile: prevPlan.executor_profile,
          wave_queue: state.wave_program && state.wave_program.waves,
          blind_spots: draftBlindSpots,
          workspace_defaults: args.workspace_defaults,
          step_deps: prevPlan.step_deps,
          steps: baseSteps,
          ir_ops: lockedIrOps,
          meta: {
            collection: prevPlan.collection,
            render_view: Boolean(prevPlan.plan_view_path)
          }
        }, { mode: 'draft_start', laneId: entry.laneId });
        const normSingleOp = (args.op && typeof args.op === 'object' && !Array.isArray(args.op))
          ? normaliseIrOpsBritishEnglish([args.op])[0]
          : undefined;
        const patchPayload = {
          op_id: args.op_id ?? args.opId ?? args.seq,
          op: normSingleOp,
          ir_ops: Array.isArray(args.ir_ops) ? normaliseIrOpsBritishEnglish(args.ir_ops) : undefined,
          blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots.map(b => normalisePlanBritishEnglish(String(b || '').trim())).filter(Boolean) : undefined,
          workspace_defaults: args.workspace_defaults,
          ...extractOpPatchFields(args)
        };
        const patchOpRes = (seedRes && seedRes.ok)
          ? pgDb.savePlanDraftInSqlite(entry.workspaceRoot, patchPayload, { mode: 'patch_op', opId: patchPayload.op_id, laneId: entry.laneId })
          : seedRes;
        if (!patchOpRes || !patchOpRes.ok) {
          if (typeof pgDb.deletePlanDraftFromSqlite === 'function') {
            try { pgDb.deletePlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (delErr) { void delErr; }
          }
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **SQLITE_DRAFT_ERROR** (${(patchOpRes && patchOpRes.code) || 'PATCH_OP_FAILED'}): ${(patchOpRes && patchOpRes.error) || 'Failed to patch op in locked SQLite blueprint.'}`
            }]
          };
        }
        const reloaded = pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId });
        const patchedDraft = reloaded && reloaded.draft;
        committedFromDraft = true;
        committedDraftMeta = {
          draftId: patchedDraft ? patchedDraft.draft_id : patchOpRes.draftId,
          chunkCount: patchedDraft ? patchedDraft.chunk_count : patchOpRes.chunkCount,
          neonAuthorised: prevPlan.executor_profile === 'neon_high'
        };
        patchedLockedPlan = true;
        effectiveArgs = {
          ...args,
          feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'patch_op')
            ? args.feature
            : (state.active_feature || 'Untitled Blueprint'),
          plan_path: args.plan_path || prevPlan.plan_path || 'sqlite://plans.db',
          steps: patchedDraft ? patchedDraft.steps : baseSteps,
          ir_ops: patchedDraft ? patchedDraft.ir_ops : lockedIrOps,
          step_deps: patchedDraft ? patchedDraft.step_deps : prevPlan.step_deps,
          blind_spots: patchedDraft ? patchedDraft.blind_spots : draftBlindSpots,
          workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : (patchedDraft && patchedDraft.workspace_defaults),
          wave_num: args.wave_num !== undefined ? args.wave_num : prevPlan.wave_num,
          executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
          collection: args.collection !== undefined ? args.collection : prevPlan.collection,
          render_view: args.render_view !== undefined ? args.render_view : Boolean(prevPlan.plan_view_path)
        };
      } else if (hasLockedSqlitePlanForPatch) {
        const targetStepNum = parseInt(args.step_number ?? args.step, 10);
        if (!Number.isFinite(targetStepNum) || targetStepNum < 1) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: '[BLOCKED] **SQLITE_DRAFT_ERROR** (INVALID_STEP_NUMBER): mode="patch_step" requires a positive integer step_number.'
            }]
          };
        }
        const prevPlan = state.plan;
        const baseSteps = extractStructuredStepsFromLockedPlan(prevPlan);
        if (Array.isArray(args.steps) && args.steps.length > 0) {
          const incNorm = args.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)));
          const replacementStep = incNorm.find(st => st && typeof st === 'object' && parseInt(st.step ?? st.step_num ?? st.stepNum, 10) === targetStepNum)
            || incNorm[0];
          while (baseSteps.length < targetStepNum - 1) baseSteps.push(null);
          baseSteps[targetStepNum - 1] = (replacementStep && typeof replacementStep === 'object')
            ? { ...replacementStep, step: targetStepNum }
            : replacementStep;
        }
        let mergedIrOps = Array.isArray(prevPlan.ir_ops) ? prevPlan.ir_ops.slice() : [];
        if (Array.isArray(args.ir_ops)) {
          const incOps = normaliseIrOpsBritishEnglish(args.ir_ops).map(op => {
            if (!op || typeof op !== 'object') return null;
            const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? targetStepNum).replace(/^S/i, ''), 10) || targetStepNum;
            return { ...op, step: opStep };
          }).filter(Boolean);
          mergedIrOps = mergedIrOps.filter(op => {
            if (!op || typeof op !== 'object') return false;
            const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1;
            return opStep !== targetStepNum;
          }).concat(incOps);
        }
        const patchedDeps = mergeStepDepsPayload(prevPlan.step_deps, null) || {};
        const targetKey = String(targetStepNum);
        if (args.step_deps !== undefined && args.step_deps !== null) {
          const incDepsObj = mergeStepDepsPayload(null, args.step_deps) || {};
          if (Object.prototype.hasOwnProperty.call(incDepsObj, targetKey)) {
            if (incDepsObj[targetKey].length > 0) {
              patchedDeps[targetKey] = incDepsObj[targetKey];
            } else {
              delete patchedDeps[targetKey];
            }
          } else {
            for (const [sKey, arr] of Object.entries(incDepsObj)) {
              if (arr.length > 0) patchedDeps[sKey] = arr;
              else delete patchedDeps[sKey];
            }
          }
          const targetStepObj = baseSteps[targetStepNum - 1];
          if (targetStepObj && typeof targetStepObj === 'object') {
            delete targetStepObj.depends_on;
            delete targetStepObj.dependsOn;
            if (patchedDeps[targetKey] && patchedDeps[targetKey].length > 0) {
              targetStepObj.deps = patchedDeps[targetKey].slice();
            } else {
              delete targetStepObj.deps;
            }
          }
        } else if (Array.isArray(args.steps) && args.steps.length > 0) {
          const targetStepObj = baseSteps[targetStepNum - 1];
          if (targetStepObj && typeof targetStepObj === 'object' &&
              (Object.prototype.hasOwnProperty.call(targetStepObj, 'deps') ||
               Object.prototype.hasOwnProperty.call(targetStepObj, 'depends_on') ||
               Object.prototype.hasOwnProperty.call(targetStepObj, 'dependsOn'))) {
            const rawStepDeps = targetStepObj.deps ?? targetStepObj.depends_on ?? targetStepObj.dependsOn;
            const normArr = (mergeStepDepsPayload(null, { [targetKey]: rawStepDeps }) || {})[targetKey] || [];
            if (normArr.length > 0) patchedDeps[targetKey] = normArr;
            else delete patchedDeps[targetKey];
          }
        }
        patchedLockedPlan = true;
        effectiveArgs = {
          ...args,
          feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'patch_step')
            ? args.feature
            : (state.active_feature || 'Untitled Blueprint'),
          plan_path: args.plan_path || prevPlan.plan_path || 'sqlite://plans.db',
          steps: baseSteps,
          ir_ops: mergedIrOps,
          step_deps: Object.keys(patchedDeps).length > 0 ? patchedDeps : undefined,
          wave_num: args.wave_num !== undefined ? args.wave_num : prevPlan.wave_num,
          executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
          collection: args.collection !== undefined ? args.collection : prevPlan.collection,
          render_view: args.render_view !== undefined ? args.render_view : Boolean(prevPlan.plan_view_path)
        };
      } else {
        const draftSteps = Array.isArray(args.steps)
          ? args.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)))
          : undefined;
        const draftIrOps = Array.isArray(args.ir_ops)
          ? normaliseIrOpsBritishEnglish(args.ir_ops)
          : undefined;
        const draftOp = (args.op && typeof args.op === 'object' && !Array.isArray(args.op))
          ? normaliseIrOpsBritishEnglish([args.op])[0]
          : undefined;
        if ((cplanMode === 'draft_append' || cplanMode === 'patch_step') &&
            Array.isArray(draftIrOps) && draftIrOps.length > 0 &&
            args.validate !== false && args.skip_preflight_audit !== true &&
            typeof validateIrOpsDryRunInMemory === 'function') {
          let dryRunOpts = undefined;
          try {
            const existingDraftForDryRun = (typeof pgDb.loadPlanDraftFromSqlite === 'function')
              ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
              : null;
            if (existingDraftForDryRun && existingDraftForDryRun.found && existingDraftForDryRun.draft &&
                Array.isArray(existingDraftForDryRun.draft.ir_ops) && existingDraftForDryRun.draft.ir_ops.length > 0) {
              const priorOps = existingDraftForDryRun.draft.ir_ops;
              if (cplanMode === 'patch_step') {
                const targetStepForPatch = normaliseStepNumber(args.step_number ?? args.step, 1);
                const keptPriorOps = priorOps.filter(op =>
                  normaliseStepNumber(op && (op.step ?? op.stepNum ?? op.step_num), 1) !== targetStepForPatch
                );
                if (keptPriorOps.length > 0) dryRunOpts = { contextOps: keptPriorOps };
              } else {
                dryRunOpts = { contextOps: priorOps };
              }
            }
          } catch (draftLoadErr) { void draftLoadErr; }
          const chunkDryRun = validateIrOpsDryRunInMemory(draftIrOps, entry.workspaceRoot, dryRunOpts);
          if (!chunkDryRun.ok) {
            const errLines = chunkDryRun.blockers
              .slice(0, 12)
              .map(b => `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
              .join('\n');
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_DRY_RUN_VALIDATOR**: Eager ${cplanMode} IR dry-run validation failed with ${chunkDryRun.blockers.length} blocker(s) (draft unchanged):\n${errLines}\n\n*Remediation*: Fix target paths, @sym/text anchors, or inline patch syntax and re-run \`planning_cplan(mode: "${cplanMode}")\`, or pass \`validate: false\` to defer validation until \`draft_commit\`.`
              }]
            };
          }
        }
        if (cplanMode === 'patch_op' &&
            args.validate !== false && args.skip_preflight_audit !== true &&
            typeof validateIrOpsDryRunInMemory === 'function' &&
            hasActiveDraftForPatch && Array.isArray(existingDraftCheck.draft.ir_ops)) {
          const draftObj = existingDraftCheck.draft;
          const eagerCheck = validatePatchOpEagerly(draftObj.ir_ops, args, entry.workspaceRoot, {
            isLockedPlan: false,
            feature: draftObj.feature || args.feature || 'Structured ANIR-ISA v5.0 Blueprint',
            steps: draftObj.steps,
            step_deps: draftObj.step_deps,
            blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots : draftObj.blind_spots,
            workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : draftObj.workspace_defaults,
            executor_profile: args.executor_profile !== undefined ? args.executor_profile : draftObj.executor_profile,
            wave_queue: draftObj.wave_program,
            xplan_remediation: args.xplan_remediation === true
          });
          if (!eagerCheck.ok) {
            return eagerCheck.errorResult;
          }
        }
        const draftBlindSpots = Array.isArray(args.blind_spots)
          ? args.blind_spots.map(b => normalisePlanBritishEnglish(String(b || '').trim())).filter(Boolean)
          : undefined;
        let draftNeonAuthorised;
        if (cplanMode === 'draft_start' && String(args.executor_profile || '').trim().toLowerCase() === 'neon_high') {
          const draftTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, args.plan_path);
          const draftPriorNeon = Boolean(
            (state.plan && state.plan.executor_profile === 'neon_high') ||
            state.last_authorised_profile === 'neon_high'
          );
          const draftNeonIntent = verifyExplicitNeonProfileIntent(draftTPath, {
            allowStateCarryOver: Boolean(draftPriorNeon && (args.preserve_progress === true || args.xplan_remediation === true || state.stage === 'AWAITING_APPROVAL' || state.workflow_phase === 'XPLAN_REMEDIATE')),
            lastAuthorisedProfile: state.last_authorised_profile,
            isReplan: Boolean(args.preserve_progress === true || state.stage === 'AWAITING_APPROVAL'),
            xplanRemediation: Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE')
          });
          if (draftNeonIntent && draftNeonIntent.ok) {
            draftNeonAuthorised = true;
          }
        }
        const draftMeta = Object.fromEntries(Object.entries({
          collection: args.collection,
          preserve_progress: args.preserve_progress,
          xplan_remediation: args.xplan_remediation,
          require_grounding: args.require_grounding,
          render_view: args.render_view,
          reset_waves: args.reset_waves,
          neon_authorised: draftNeonAuthorised
        }).filter(([, v]) => v !== undefined));
        const draftPayload = {
          feature: args.feature ? normalisePlanBritishEnglish(args.feature) : undefined,
          wave_num: args.wave_num,
          executor_profile: args.executor_profile,
          wave_queue: args.wave_queue,
          blind_spots: draftBlindSpots,
          workspace_defaults: args.workspace_defaults,
          step_deps: args.step_deps,
          steps: draftSteps,
          ir_ops: draftIrOps,
          op: draftOp,
          meta: draftMeta
        };
        if (cplanMode === 'patch_op') {
          Object.assign(draftPayload, extractOpPatchFields(args));
          if (args.op_id !== undefined || args.opId !== undefined || args.seq !== undefined) {
            draftPayload.op_id = args.op_id ?? args.opId ?? args.seq;
          }
        }
        const draftRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, draftPayload, {
          mode: cplanMode,
          laneId: entry.laneId,
          stepNumber: args.step_number ?? args.step,
          opId: args.op_id ?? args.opId ?? args.seq
        });
        if (!draftRes || !draftRes.ok) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **SQLITE_DRAFT_ERROR** (${(draftRes && draftRes.code) || 'DRAFT_FAILED'}): ${(draftRes && draftRes.error) || 'Failed to persist SQLite plan draft.'}`
            }]
          };
        }
        if (incomingConvId && pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
          try { pgDb.bindConversationToLaneInSqlite(incomingConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
        }
        if (pgDb && typeof pgDb.upsertWorkspaceLaneInSqlite === 'function') {
          try {
            pgDb.upsertWorkspaceLaneInSqlite(entry.workspaceRoot, {
              ...state,
              lane_id: entry.laneId,
              feature: draftPayload.feature || state.active_feature || null,
              owner_conversation_id: incomingConvId || state.owner_conversation_id || null
            }, { laneId: entry.laneId, partitionKey: entry.partitionKey });
          } catch (err) { void err; }
        }
        const draftLaneBanner = `\n${formatLaneSummaryLine(entry.workspaceRoot, entry.laneId).line}${concurrentTakeoverBanner}`;
        const opFirstForTag = (draftIrOps && draftIrOps[0]) || draftOp;
        const opTag = cplanMode === 'patch_op'
          ? ` | OP=${String(args.op_id ?? args.opId ?? args.seq ?? (opFirstForTag && (opFirstForTag.seq ?? opFirstForTag.op_id ?? opFirstForTag.opId ?? opFirstForTag.opCode ?? opFirstForTag.op_code)) ?? '').replace(/^OP_/i, '').trim()}`
          : '';
        const nextModeHint = cplanMode === 'patch_op'
          ? 'call planning_cplan with mode="draft_commit", mode="patch_op", or mode="patch_step".'
          : 'call planning_cplan with mode="draft_append", mode="patch_step", mode="patch_op", or mode="draft_commit".';
        return {
          content: [{
            type: 'text',
            text: `[SQLITE_DRAFT: ${cplanMode.toUpperCase()} | ID=${draftRes.draftId}${opTag} | CHUNKS=${draftRes.chunkCount} | STEPS=${draftRes.stepCount} | OPS=${draftRes.opCount} | DISK_MD=0]\nDraft staged in SQLite plans.db (STAGE_1_DISCUSSION remains LOCKED; zero disk .md files written). Next: ${nextModeHint}${draftLaneBanner}`
          }]
        };
      }
    }
    if (cplanMode === 'draft_commit') {
      const loadedDraftRes = (typeof pgDb.loadPlanDraftFromSqlite === 'function')
        ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
        : { ok: false, found: false };
      if (!loadedDraftRes || !loadedDraftRes.found || !loadedDraftRes.draft) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: '[BLOCKED] **DRAFT_NOT_FOUND**: No active SQLite plan draft found for this workspace. Stage chunks with mode="draft_start" before calling mode="draft_commit".'
          }]
        };
      }
      const draft = loadedDraftRes.draft;
      committedFromDraft = true;
      const draftMeta = (draft.meta && typeof draft.meta === 'object') ? draft.meta : {};
      committedDraftMeta = {
        draftId: draft.draft_id,
        chunkCount: draft.chunk_count,
        neonAuthorised: draftMeta.neon_authorised === true
      };
      const mergedSteps = mergeStepListPreservingIndices(draft.steps, args.steps);
      const mergedIrOps = Array.isArray(draft.ir_ops) ? draft.ir_ops.slice() : [];
      if (Array.isArray(args.ir_ops) && args.ir_ops.length > 0) {
        for (const op of args.ir_ops) mergedIrOps.push(op);
      }
      const mergedBlindSpots = Array.isArray(draft.blind_spots) ? draft.blind_spots.slice() : [];
      if (Array.isArray(args.blind_spots) && args.blind_spots.length > 0) {
        for (const b of args.blind_spots) {
          const s = String(b || '').trim();
          if (s && !mergedBlindSpots.includes(s)) mergedBlindSpots.push(s);
        }
      }
      const mergedWsDef = mergeWorkspaceDefaultsPayload(draft.workspace_defaults, args.workspace_defaults) || undefined;
      effectiveArgs = {
        ...args,
        feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'draft_commit')
          ? args.feature
          : draft.feature,
        steps: mergedSteps,
        ir_ops: mergedIrOps,
        step_deps: mergeStepDepsPayload(draft.step_deps, args.step_deps),
        blind_spots: mergedBlindSpots,
        workspace_defaults: mergedWsDef,
        wave_queue: args.wave_queue !== undefined ? args.wave_queue : draft.wave_program,
        wave_num: args.wave_num !== undefined ? args.wave_num : draft.wave_num,
        executor_profile: args.executor_profile !== undefined ? args.executor_profile : draft.executor_profile,
        collection: args.collection !== undefined ? args.collection : draftMeta.collection,
        preserve_progress: args.preserve_progress !== undefined ? args.preserve_progress : draftMeta.preserve_progress,
        xplan_remediation: args.xplan_remediation !== undefined ? args.xplan_remediation : draftMeta.xplan_remediation,
        require_grounding: args.require_grounding !== undefined ? args.require_grounding : draftMeta.require_grounding,
        render_view: args.render_view !== undefined ? args.render_view : draftMeta.render_view,
        reset_waves: args.reset_waves !== undefined ? args.reset_waves : draftMeta.reset_waves
      };
      if (mergedWsDef && typeof pgDb.upsertWorkspaceDefaultsInSqlite === 'function') {
        pgDb.upsertWorkspaceDefaultsInSqlite(entry.workspaceRoot, mergedWsDef);
      }
    }

    const featureTitle = normalisePlanBritishEnglish(effectiveArgs.feature || effectiveArgs.title || effectiveArgs.name || 'Untitled Blueprint');
    const explicitPlanPath = effectiveArgs.plan_path || effectiveArgs.plan_file || effectiveArgs.artifact_path || effectiveArgs.path;
    const hasDirectIrOps = Array.isArray(effectiveArgs.ir_ops) && effectiveArgs.ir_ops.length > 0;
    const hasStructuredStepObjects = Array.isArray(effectiveArgs.steps) && effectiveArgs.steps.some(st => st && typeof st === 'object');
    const hasSqliteNativeBlueprint = Boolean(hasDirectIrOps || hasStructuredStepObjects || committedFromDraft || patchedLockedPlan);
    const planPath = explicitPlanPath || (hasSqliteNativeBlueprint ? 'sqlite://plans.db' : 'docs/Plan.md');

    invalidateTreeHashCache(entry.workspaceRoot);
    const initialTreeHash = getSanitisedTreeHash(entry.workspaceRoot);
    const planAlreadyExistedOnDisk = Boolean(resolvePlanDiskPath(planPath, entry.workspaceRoot));
    const callerProvidedPlanContent = Boolean(typeof effectiveArgs.plan_content === 'string' && effectiveArgs.plan_content.trim());
    const redundantPlanContentPassed = Boolean(planAlreadyExistedOnDisk && callerProvidedPlanContent);

    const storedWsDefaultsRes = (typeof pgDb.getWorkspaceDefaultsInSqlite === 'function')
      ? pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot)
      : null;
    const effectiveWsDefaults = mergeWorkspaceDefaultsPayload(
      storedWsDefaultsRes && storedWsDefaultsRes.found && storedWsDefaultsRes.defaults ? storedWsDefaultsRes.defaults : null,
      effectiveArgs.workspace_defaults && typeof effectiveArgs.workspace_defaults === 'object' ? effectiveArgs.workspace_defaults : null
    );

    const structuredStepsInput = Array.isArray(effectiveArgs.steps)
      ? effectiveArgs.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)))
      : [];
    const hasAnyStructuredStep = structuredStepsInput.some(Boolean);
    const normalisedIrOpsInput = hasDirectIrOps ? normaliseIrOpsBritishEnglish(effectiveArgs.ir_ops) : [];
    let inMemoryCompiledMd = '';

    let aggregatedDryRunBlockers = [];
    let pendingPlanDiskWrite = null;
    if (callerProvidedPlanContent) {
      effectiveArgs.plan_content = normalisePlanBritishEnglish(effectiveArgs.plan_content);
      const stampedContent = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(effectiveArgs.plan_content)
        ? effectiveArgs.plan_content
        : `[GROUNDING: VERIFIED ${initialTreeHash}]\n` + effectiveArgs.plan_content;
      effectiveArgs.plan_content = stampedContent;
      if (!/^sqlite:\/\//i.test(String(planPath || '').trim())) {
        const cleanTarget = planPath.trim().replace(/^file:\/\/\//i, '');
        const resolvedPlanDisk = path.isAbsolute(cleanTarget) ? path.resolve(cleanTarget) : path.resolve(entry.workspaceRoot, cleanTarget);
        if (planAlreadyExistedOnDisk) {
          fs.mkdirSync(path.dirname(resolvedPlanDisk), { recursive: true });
          fs.writeFileSync(resolvedPlanDisk, stampedContent, 'utf-8');
        } else {
          pendingPlanDiskWrite = { path: resolvedPlanDisk, content: stampedContent };
        }
      } else {
        inMemoryCompiledMd = stampedContent;
      }
    } else if (hasSqliteNativeBlueprint) {
      // Pure in-memory dry-run anchor/target/syntax validation with zero disk writes; aggregate blockers instead of short-circuiting
      if (normalisedIrOpsInput.length > 0 && effectiveArgs.skip_preflight_audit !== true && typeof validateIrOpsDryRunInMemory === 'function') {
        const dryRun = validateIrOpsDryRunInMemory(normalisedIrOpsInput, entry.workspaceRoot);
        if (dryRun && !dryRun.ok && Array.isArray(dryRun.blockers) && dryRun.blockers.length > 0) {
          aggregatedDryRunBlockers = dryRun.blockers;
        }
      }
      const compiledIrMdRaw = compileIrOpsToAnirPlan({
        ir_ops: normalisedIrOpsInput,
        step_deps: effectiveArgs.step_deps,
        steps: hasAnyStructuredStep ? structuredStepsInput : normaliseStepsArray(effectiveArgs.action_plan).map(s => normalisePlanBritishEnglish(s)),
        blind_spots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : undefined,
        workspace_defaults: effectiveWsDefaults,
        profile: effectiveArgs.executor_profile,
        workspace: entry.workspaceRoot,
        waveProgram: effectiveArgs.wave_queue,
        deferGistSync: effectiveArgs.xplan_remediation === true
      }, featureTitle, {
        profile: effectiveArgs.executor_profile,
        workspace: entry.workspaceRoot,
        waveProgram: effectiveArgs.wave_queue,
        workspaceDefaults: effectiveWsDefaults,
        blindSpots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : undefined,
        deferGistSync: effectiveArgs.xplan_remediation === true
      });
      inMemoryCompiledMd = normalisePlanBritishEnglish(compiledIrMdRaw);
      // Preserve explicit legacy plan_path fallback when caller explicitly specifies a disk path alongside ir_ops
      if (explicitPlanPath && !/^sqlite:\/\//i.test(String(explicitPlanPath).trim())) {
        const cleanTarget = planPath.trim().replace(/^file:\/\/\//i, '');
        const resolvedPlanDisk = path.isAbsolute(cleanTarget) ? path.resolve(cleanTarget) : path.resolve(entry.workspaceRoot, cleanTarget);
        if (planAlreadyExistedOnDisk) {
          fs.mkdirSync(path.dirname(resolvedPlanDisk), { recursive: true });
          fs.writeFileSync(resolvedPlanDisk, inMemoryCompiledMd, 'utf8');
        } else {
          pendingPlanDiskWrite = { path: resolvedPlanDisk, content: inMemoryCompiledMd };
        }
      }
    }

    const diskPlanFile = resolvePlanDiskPath(planPath, entry.workspaceRoot);
    const planDiskText = inMemoryCompiledMd
      ? inMemoryCompiledMd
      : (pendingPlanDiskWrite
        ? pendingPlanDiskWrite.content
        : (diskPlanFile ? (() => { try { return fs.readFileSync(diskPlanFile, 'utf-8'); } catch (_) { return ''; } })() : String(effectiveArgs.plan_content || '')));
    const extractedAnirSteps = planDiskText
      ? extractStepsFromAnirContent(planDiskText).map(s => normalisePlanBritishEnglish(s))
      : [];
    let rawSteps;
    if (hasAnyStructuredStep) {
      const slotMap = new Map();
      let maxSlot = structuredStepsInput.length;
      for (let idx = 0; idx < structuredStepsInput.length; idx++) {
        const st = structuredStepsInput[idx];
        if (!st) continue;
        const explicitNum = (st && typeof st === 'object')
          ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10)
          : NaN;
        const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
        if (sNum > maxSlot) maxSlot = sNum;
        slotMap.set(sNum, st);
      }
      if (extractedAnirSteps.length > maxSlot) maxSlot = extractedAnirSteps.length;
      rawSteps = [];
      for (let s = 1; s <= maxSlot; s++) {
        if (slotMap.has(s)) {
          rawSteps.push(formatStepItemDisplayText(slotMap.get(s), s - 1));
        } else if (extractedAnirSteps[s - 1]) {
          rawSteps.push(extractedAnirSteps[s - 1]);
        } else {
          rawSteps.push(`Step ${s}`);
        }
      }
    } else {
      rawSteps = normaliseStepsArray(effectiveArgs.steps || effectiveArgs.action_plan).map(s => normalisePlanBritishEnglish(s));
    }
    const steps = rawSteps.length > 0 ? rawSteps : extractedAnirSteps;
    let profile = detectProfileFromPlanContent(planDiskText, effectiveArgs.executor_profile || (effectiveWsDefaults && effectiveWsDefaults.executor_profile));

    if (!profile) {
      profile = 'hydrogen';
    }

    // Alias local args reference to effectiveArgs for downstream cplan processing
    args = effectiveArgs;

    if (profile === 'neon_high') {
      const priorWasNeonHigh = Boolean(
        (state.plan && state.plan.executor_profile === 'neon_high') ||
        state.last_authorised_profile === 'neon_high'
      );
      const hasFailedStepHistory = Array.isArray(state.completed_steps) && state.completed_steps.some(s => s && s.status === 'FAILED');
      const isResumedLineage = Boolean(
        incomingConvId &&
        activeOwnerConvId &&
        incomingConvId !== activeOwnerConvId &&
        isConversationLineageHandoff(incomingConvId, activeOwnerConvId)
      );
      const isSmallXplanRemediation = (() => {
        const isRemMode = Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE');
        if (!isRemMode || steps.length === 0 || steps.length > 3) return false;
        const remSourceSet = new Set();
        const remBaseNames = new Set();
        const planDiskNorm = diskPlanFile ? path.resolve(diskPlanFile).replace(/\\/g, '/').toLowerCase() : '';
        const addRemFile = (rawF, allowBasenameDedupe = false) => {
          const clean = String(rawF || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
          if (!clean || QUICK_FIX_MINIFIED_FILE_REGEX.test(clean)) return;
          const absNorm = path.isAbsolute(clean)
            ? path.resolve(clean).replace(/\\/g, '/').toLowerCase()
            : path.resolve(entry.workspaceRoot, clean).replace(/\\/g, '/').toLowerCase();
          if (planDiskNorm && absNorm === planDiskNorm) return;
          const baseLower = path.basename(clean).toLowerCase();
          if (allowBasenameDedupe && !clean.includes('/') && remBaseNames.has(baseLower)) {
            return;
          }
          remSourceSet.add(absNorm);
          remBaseNames.add(baseLower);
        };
        const opFileMatches = String(planDiskText || '').matchAll(/^\s*\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\s*[:|]\s*(?:EDIT|WRITE|CREATE|DELETE)\s*[:|\s]\s*([^\s|\]:#]+)/gim);
        for (const m of opFileMatches) addRemFile(m[1], false);
        const explicitAffected = (args.blast_radius && args.blast_radius.affected_files) || args.affected_files;
        if (Array.isArray(explicitAffected)) explicitAffected.forEach(f => addRemFile(f, false));
        for (const sLine of steps) {
          const stepFileMatches = String(sLine || '').match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|mjs|cjs|ts|cs|sql|py|json)\b/gi) || [];
          for (const sf of stepFileMatches) addRemFile(sf, true);
        }
        return remSourceSet.size <= 3;
      })();
      const draftNeonCarryOver = Boolean(committedFromDraft && committedDraftMeta && committedDraftMeta.neonAuthorised === true);
      const allowCarryOver = Boolean(
        draftNeonCarryOver ||
        isSmallXplanRemediation ||
        (priorWasNeonHigh && (
          args.preserve_progress === true ||
          args.xplan_remediation === true ||
          state.stage === 'AWAITING_APPROVAL' ||
          state.workflow_phase === 'XPLAN_REMEDIATE' ||
          hasFailedStepHistory ||
          isResumedLineage
        ))
      );
      const neonIntent = verifyExplicitNeonProfileIntent(cplanTPath, {
        allowStateCarryOver: allowCarryOver,
        lastAuthorisedProfile: state.last_authorised_profile,
        isReplan: Boolean(args.preserve_progress === true || hasFailedStepHistory || state.stage === 'AWAITING_APPROVAL'),
        xplanRemediation: Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE'),
        isResumed: isResumedLineage
      });
      if (!neonIntent.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_UNAUTHORISED_NEON_PROFILE**: Exclusive \`PROFILE: NEON_HIGH\` requires an explicit \`nplan\` or \`cplan neon\` directive in the active Stage 1 turns (${neonIntent.reason}).\n\n*Remediation*: Default \`cplan\` uses the balanced \`HYDROGEN\` profile. Either author with \`PROFILE: HYDROGEN\` or wait for the human operator to issue \`nplan\` or \`cplan neon\`.`
          }]
        };
      }
    }

    // Opt-in Grounding Gate check (when require_grounding === true)
    if (args.require_grounding === true) {
      let groundingOk = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(featureTitle);
      if (!groundingOk && planPath && fs.existsSync(planPath.replace(/^file:\/\/\//i, ''))) {
        try {
          const pText = fs.readFileSync(planPath.replace(/^file:\/\/\//i, ''), 'utf-8');
          groundingOk = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(pText);
        } catch (err) { void err; }
      }
      if (!groundingOk) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_GROUNDING_GATE**: Plan requires empirical grounding attestation.\n\n*Remediation*: Embed \`[GROUNDING: VERIFIED <hash>]\` or \`[GROUNDING: EXEMPT]\` in the plan markdown before calling \`planning_cplan\`.`
          }]
        };
      }
    }

    // Anti-Delegation Linting
    const delegationViolations = lintStepsAgainstDelegation(steps);
    if (delegationViolations) {
      let msg = `[BLOCKED] **BLOCKED_BY_ANTI_DELEGATION_MANDATE**: cplan blueprint contains instructions delegating agent tasks to the human operator:\n\n`;
      delegationViolations.forEach(v => {
        msg += `- **Step ${v.stepIndex}**: \`${v.phrase}\` in "${v.text}"\n`;
        msg += `  * *Remediation*: Rewrite step to execute directly via autonomous agent tools (e.g. run_command, test runners).\n`;
      });
      return {
        isError: true,
        content: [{ type: 'text', text: msg }]
      };
    }

    if (!Array.isArray(steps) || steps.length === 0) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_EMPTY_PLAN** (\`BLUEPRINT_ZERO_STEPS\`): \`planning_cplan\` requires at least 1 planned step (\`[STEP_k]\`, \`steps\`, or \`action_plan\`).\n\n*Remediation*: Declare at least one \`[STEP_1 | MODEL: ... | TITLE: ...]\` with \`[OP_1.1...]\` or \`[CMD_1.1...]\` in the blueprint before calling \`planning_cplan\`.`
        }]
      };
    }

    const planNonce = crypto.randomBytes(8).toString('hex');
    const isSameFeatureRefinement = args.preserve_progress === true;

    const irTargetFilesForHarvest = hasDirectIrOps
      ? normalisedIrOpsInput.map(op => op && (op.file || op.targetFile || op.target_file)).filter(Boolean)
      : [];
    const combinedAffectedInput = [
      ...(((args.blast_radius && Array.isArray(args.blast_radius.affected_files)) ? args.blast_radius.affected_files : (Array.isArray(args.affected_files) ? args.affected_files : []))),
      ...irTargetFilesForHarvest
    ];
    const harvestedFiles = harvestBlastRadiusFiles(
      pendingPlanDiskWrite ? [...steps, pendingPlanDiskWrite.content] : steps,
      resolvePlanDiskPath(planPath, entry.workspaceRoot) || (planPath.startsWith('sqlite://') ? '' : planPath.replace(/^file:\/\/\//i, '')),
      combinedAffectedInput.length > 0 ? combinedAffectedInput : undefined,
      entry.workspaceRoot
    );

    // PF-1: Hard Pre-Flight Plan & Blind-Spot Rejection Gate + In-Memory Deterministic Verifier (zero state mutation on reject)
    const completedStepNums = new Set((state.completed_steps || []).filter(s => s.status === 'COMPLETED').map(s => s.step));
    const preflightArgs = inMemoryCompiledMd
      ? { ...args, plan_content: inMemoryCompiledMd }
      : (pendingPlanDiskWrite ? { ...args, plan_content: pendingPlanDiskWrite.content } : args);
    const preflight = auditBlueprintPreflight(steps, planPath, harvestedFiles, entry.workspaceRoot, preflightArgs, completedStepNums);
    const openDefectsForCplan = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    const cplanTargetFiles = collectBlueprintTargetFiles(planDiskText, harvestedFiles, entry.workspaceRoot);
    let historicalDefectsForCplan = [];
    try {
      if (pgDb && typeof pgDb.listHistoricalDefectsForFiles === 'function') {
        historicalDefectsForCplan = pgDb.listHistoricalDefectsForFiles(entry.workspaceRoot, cplanTargetFiles, { laneId: entry.laneId });
      }
    } catch (histErr) {
      void histErr;
    }
    const effectivePlanVer = preflight.anir ? (preflight.anir.planVersion || '4.0') : '4.0';
    const hasAnirV4PlusHeader = /\[ANIR_PLAN\s*\|\s*VER:\s*(?:4(?:\.\d+)?|5(?:\.\d+)?)\b/i.test(String(planDiskText || ''));
    const shouldAutoCcplan = effectiveArgs.auto_ccplan === true
      || (effectiveArgs.auto_ccplan !== false && effectiveArgs.skip_preflight_audit !== true && Boolean(planDiskText) && (hasAnirV4PlusHeader || hasSqliteNativeBlueprint));
    let autoVer = shouldAutoCcplan
      ? pgVerifier.verifyBlueprintDeterministic(planDiskText, entry.workspaceRoot, {
          openDefects: openDefectsForCplan,
          historicalDefects: historicalDefectsForCplan,
          stepDeps: effectiveArgs.step_deps
        })
      : null;
    if (autoVer && !autoVer.ok && Array.isArray(autoVer.blockers) && autoVer.blockers.length > 0) {
      const anirPatches = (preflight.anir && Array.isArray(preflight.anir.patches)) ? preflight.anir.patches : [];
      const anirAnchorErrs = (preflight.anir && Array.isArray(preflight.anir.anchorErrors)) ? preflight.anir.anchorErrors : [];
      const hasCleanSimulatedChain = Boolean(preflight.ok && anirPatches.length > 0 && anirAnchorErrs.length === 0);
      const normPatchFile = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      const filteredBlockers = autoVer.blockers.filter((b) => {
        const msg = String(b || '');
        const opMatch = msg.match(/^OP_(\d+)\.\d+:/i);
        const stepMatch = msg.match(/\[Step\s+(\d+)\b/i);
        const bStep = opMatch ? parseInt(opMatch[1], 10) : (stepMatch ? parseInt(stepMatch[1], 10) : null);
        if (bStep && completedStepNums.has(bStep)) {
          return false;
        }
        if (hasCleanSimulatedChain && opMatch && bStep && /(?:Anchor not found|Symbol anchor .* not found|Declared end line L\d+ exceeds file length)/i.test(msg)) {
          const coveredByPriorPatch = anirPatches.some((p) => {
            if (!p || p.stepNum >= bStep || !p.relFile) return false;
            const pf = normPatchFile(p.relFile);
            return pf && msg.toLowerCase().includes(pf);
          });
          if (coveredByPriorPatch) return false;
        }
        return true;
      });
      if (filteredBlockers.length !== autoVer.blockers.length) {
        const okFiltered = filteredBlockers.length === 0;
        const wCount = Array.isArray(autoVer.warnings) ? autoVer.warnings.length : 0;
        autoVer = {
          ...autoVer,
          ok: okFiltered,
          blockers: filteredBlockers,
          blockersAnir: filteredBlockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`),
          summaryAnir: `[VERIFY_BLUEPRINT | STATUS: ${okFiltered ? 'PASS' : 'FAIL'} | OPS: ${autoVer.checkedOps || 0} | BLOCKERS: ${filteredBlockers.length} | WARNINGS: ${wCount}]`
        };
      }
    }

    if (autoVer) {
      const wsShiftLeftMode = String(
        readWsDefaultOpt(effectiveWsDefaults, null, ['shift_left_mode', 'shiftLeftMode']) || 'diff_only'
      ).trim().toLowerCase();
      const wsShiftLeftExempt = normaliseShiftLeftExemptList(
        readWsDefaultOpt(effectiveWsDefaults, null, ['shift_left_exempt', 'shiftLeftExempt'])
      );
      const parityBlockers = [];
      const parityWarnings = [];

      if (wsShiftLeftMode === 'full_file') {
        const patchesList = (preflight.anir && Array.isArray(preflight.anir.patches)) ? preflight.anir.patches : [];
        for (const rel of cplanTargetFiles) {
          if (!isShiftLeftCodeFile(rel) || isShiftLeftExemptFile(rel, wsShiftLeftExempt)) continue;
          const fullTarget = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
          if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
          try {
            const normRel = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
            const hasPatchOnFile = patchesList.some(p => p && p.relFile && p.relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() === normRel);
            if (hasPatchOnFile) continue;
            const content = fs.readFileSync(fullTarget, 'utf8');
            const slViolations = findShiftLeftQualityViolations(rel, content);
            for (const v of slViolations) {
              parityBlockers.push(`SHIFT_LEFT_FULL_FILE_PARITY: ${v} (set workspace_defaults.shift_left_mode="diff_only" or add to shift_left_exempt)`);
            }
          } catch (parityReadErr) {
            void parityReadErr;
          }
        }
      }

      const stepHygieneMap = (preflight.anir && preflight.anir.stepHygiene) || {};
      const allPlanOpsList = Object.values((preflight.anir && preflight.anir.stepOps) || {}).flat();
      const allPlanCmdsList = Object.values((preflight.anir && preflight.anir.stepCmds) || {}).flat();
      const miniTargetRx = /(?:\.min|-mini)\.[^./\\]+$/i;
      for (const [sKey, rules] of Object.entries(stepHygieneMap)) {
        const sNum = parseInt(sKey, 10);
        if (completedStepNums.has(sNum)) continue;
        const fmRules = (Array.isArray(rules) ? rules : []).filter(r => r && r.freshMini);
        if (fmRules.length === 0) continue;
        const stepDefaultTargets = extractStepTargetRelPaths((preflight.anir && preflight.anir.stepOps && preflight.anir.stepOps[sKey]) || [], preflight.anir && preflight.anir.patches, sNum);
        const fmOnlyRules = fmRules.map(r => ({ ...r, bom: null, eol: null, noEmdash: false, noNonAscii: false }));
        const fmRes = evaluateStepHygieneChecks(fmOnlyRules, entry.workspaceRoot, stepDefaultTargets);
        if (!fmRes.ok) {
          for (const fMsg of fmRes.failures) {
            const handledInPlan = fmRules.some((r) => {
              const rawFreshMini = (typeof r.freshMini === 'string') ? r.freshMini.trim() : '';
              const rawFile = (typeof r.file === 'string') ? r.file.trim() : '';
              const miniPath = (rawFreshMini && miniTargetRx.test(rawFreshMini))
                ? rawFreshMini
                : ((rawFile && miniTargetRx.test(rawFile))
                  ? rawFile
                  : ((r.freshMini === true && rawFile) ? rawFile : (rawFreshMini || rawFile)));
              const targetHint = miniPath ? path.basename(miniPath).toLowerCase() : '';
              if (!targetHint) return false;
              return allPlanOpsList.some(op => /\b(?:WRITE|CREATE|EDIT)\b/i.test(String(op || '')) && String(op).toLowerCase().includes(targetHint)) ||
                allPlanCmdsList.some(c => {
                  const cmdText = typeof c === 'string' ? c : String((c && (c.cmd || c.command || c.raw)) || '');
                  if (!cmdText) return false;
                  return cmdText.toLowerCase().includes(targetHint) || isMinifyScriptCmd(cmdText);
                });
            });
            if (!handledInPlan) {
              parityBlockers.push(`FRESH_MINI_PARITY [Step ${sNum}]: ${fMsg}`);
            } else {
              parityWarnings.push(`FRESH_MINI_PARITY [Step ${sNum}]: ${fMsg} (deferred to planned OP/CMD)`);
            }
          }
        }
      }

      // RFC-004 Policy-as-Code Preflight (command_forbid on VERIFY/CMD & file_scope on step targets)
      try {
        const activePolicyPreds = policyPredicates.loadActivePolicyPredicates(entry.workspaceRoot, {
          types: ['command_forbid', 'file_scope']
        });
        if (activePolicyPreds.length > 0) {
          const policyCmds = [];
          const pushPolicyCmd = (raw) => {
            const txt = typeof raw === 'string'
              ? raw.trim()
              : String((raw && (raw.cmd || raw.command || raw.raw)) || '').trim();
            if (txt && !policyCmds.includes(txt)) policyCmds.push(txt);
          };
          if (preflight.anir && preflight.anir.verifyCmd) pushPolicyCmd(preflight.anir.verifyCmd);
          for (const [sKey, vCmd] of Object.entries((preflight.anir && preflight.anir.stepVerifyCmds) || {})) {
            if (completedStepNums.has(parseInt(sKey, 10))) continue;
            pushPolicyCmd(vCmd);
          }
          for (const [sKey, sCmdList] of Object.entries((preflight.anir && preflight.anir.stepCmds) || {})) {
            if (completedStepNums.has(parseInt(sKey, 10))) continue;
            if (Array.isArray(sCmdList)) {
              for (const c of sCmdList) pushPolicyCmd(c);
            }
          }
          for (const [sKey, sFlags] of Object.entries((preflight.anir && preflight.anir.stepCompleteFlags) || {})) {
            if (completedStepNums.has(parseInt(sKey, 10))) continue;
            if (sFlags && sFlags.verify_cmd) pushPolicyCmd(sFlags.verify_cmd);
          }

          const policyTargets = [];
          const seenPolicyTargets = new Set();
          const planDiskAbsLower = diskPlanFile ? path.resolve(diskPlanFile).toLowerCase() : '';
          const addPolicyTarget = (rel) => {
            const norm = String(rel || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
            if (!norm) return;
            const absLower = path.resolve(entry.workspaceRoot, norm).toLowerCase();
            if (planDiskAbsLower && absLower === planDiskAbsLower) return;
            const k = norm.toLowerCase();
            if (!seenPolicyTargets.has(k)) {
              seenPolicyTargets.add(k);
              policyTargets.push(norm);
            }
          };
          const stepOpsMap = (preflight.anir && preflight.anir.stepOps) || {};
          for (const [sKey, sOps] of Object.entries(stepOpsMap)) {
            const sNum = parseInt(sKey, 10);
            if (completedStepNums.has(sNum)) continue;
            for (const rel of extractStepTargetRelPaths(sOps, preflight.anir && preflight.anir.patches, sNum)) {
              addPolicyTarget(rel);
            }
          }
          const explicitAffectedPolicy = (args.blast_radius && args.blast_radius.affected_files) || args.affected_files;
          if (Array.isArray(explicitAffectedPolicy)) {
            for (const rel of explicitAffectedPolicy) addPolicyTarget(rel);
          }
          if (Object.keys(stepOpsMap).length === 0 && completedStepNums.size === 0) {
            for (const rel of cplanTargetFiles) addPolicyTarget(rel);
          }

          const policyEval = policyPredicates.evaluatePolicyPredicates({
            predicates: activePolicyPreds,
            workspaceRoot: entry.workspaceRoot,
            files: policyTargets,
            command: policyCmds
          });
          if (!policyEval.ok) {
            for (const v of policyEval.violations) {
              const tag = `POLICY_PREDICATE_VIOLATION [${v.predicateId}/${v.type}]: ${v.message}`;
              if ((v.severity || 'error') === 'warn') {
                parityWarnings.push(tag);
              } else {
                parityBlockers.push(tag);
              }
            }
          }
        }
      } catch (policyErr) {
        parityBlockers.push(`POLICY_PREDICATE_VIOLATION [store]: ${policyErr.message}`);
      }

      if (parityBlockers.length > 0 || parityWarnings.length > 0) {
        const nextBlockers = [...(Array.isArray(autoVer.blockers) ? autoVer.blockers : []), ...parityBlockers];
        const nextWarnings = [...(Array.isArray(autoVer.warnings) ? autoVer.warnings : []), ...parityWarnings];
        const okNext = nextBlockers.length === 0;
        autoVer = {
          ...autoVer,
          ok: okNext,
          blockers: nextBlockers,
          warnings: nextWarnings,
          blockersAnir: nextBlockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`),
          summaryAnir: `[VERIFY_BLUEPRINT | STATUS: ${okNext ? 'PASS' : 'FAIL'} | OPS: ${autoVer.checkedOps || 0} | BLOCKERS: ${nextBlockers.length} | WARNINGS: ${nextWarnings.length}]`
        };
      }
    }

    if (!hasSqliteNativeBlueprint && !preflight.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: preflight.errorText }]
      };
    }
    const autoVerBlockers = (hasSqliteNativeBlueprint && autoVer && !autoVer.ok && Array.isArray(autoVer.blockers))
      ? autoVer.blockers
      : [];
    if (hasSqliteNativeBlueprint && (aggregatedDryRunBlockers.length > 0 || !preflight.ok)) {
      const sections = [];
      if (aggregatedDryRunBlockers.length > 0) {
        const errLines = aggregatedDryRunBlockers
          .slice(0, 12)
          .map(b => `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
          .join('\n');
        sections.push(`**BLOCKED_BY_DRY_RUN_VALIDATOR** (${aggregatedDryRunBlockers.length} blocker(s)):\n${errLines}`);
      }
      if (!preflight.ok && preflight.errorText) {
        sections.push(preflight.errorText);
      }
      if (autoVerBlockers.length > 0) {
        const detLines = (Array.isArray(autoVer.blockersAnir) && autoVer.blockersAnir.length > 0)
          ? autoVer.blockersAnir.join('\n')
          : autoVerBlockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`).join('\n');
        sections.push(`**BLOCKED_BY_DETERMINISTIC_VERIFIER** (${autoVerBlockers.length} blocker(s)):\n${detLines}`);
      }
      let stashedDraftId = (committedFromDraft && committedDraftMeta && committedDraftMeta.draftId) ? committedDraftMeta.draftId : null;
      if (!stashedDraftId && typeof pgDb.savePlanDraftInSqlite === 'function') {
        try {
          const stashRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, {
            feature: featureTitle,
            wave_num: effectiveArgs.wave_num,
            executor_profile: profile,
            wave_queue: effectiveArgs.wave_queue,
            blind_spots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : [],
            workspace_defaults: effectiveArgs.workspace_defaults,
            step_deps: effectiveArgs.step_deps,
            steps: hasAnyStructuredStep ? structuredStepsInput : normaliseStepsArray(effectiveArgs.action_plan),
            ir_ops: normalisedIrOpsInput,
            meta: Object.fromEntries(Object.entries({
              collection: effectiveArgs.collection,
              preserve_progress: effectiveArgs.preserve_progress,
              xplan_remediation: effectiveArgs.xplan_remediation,
              require_grounding: effectiveArgs.require_grounding,
              render_view: effectiveArgs.render_view,
              reset_waves: effectiveArgs.reset_waves
            }).filter(([, v]) => v !== undefined))
          }, { mode: 'draft_start', laneId: entry.laneId });
          if (stashRes && stashRes.ok && stashRes.draftId) {
            stashedDraftId = stashRes.draftId;
          }
        } catch (stashErr) { void stashErr; }
      }
      const stashLine = stashedDraftId
        ? `\n[AUTO_STASHED_DRAFT: ${stashedDraftId} | MODE=${cplanMode.toUpperCase()}]\n*Remediation*: Patch only the failing op(s) directly in the stashed SQLite draft via \`planning_cplan(mode: "patch_op", op_id: "<step>.<idx>", ...)\` or \`mode: "patch_step"\`, then call \`planning_cplan(mode: "draft_commit")\`.`
        : `\n*Remediation*: Fix the flagged op(s) via \`planning_cplan(mode: "patch_op")\` or \`mode: "patch_step"\` and re-run \`planning_cplan\`.`;
      const bodyText = sections.join('\n\n');
      const finalText = bodyText.startsWith('[BLOCKED]')
        ? `${bodyText}${stashLine}`
        : `[BLOCKED] ${bodyText}${stashLine}`;
      return {
        isError: true,
        content: [{ type: 'text', text: finalText }]
      };
    }

    const hasExplicitBlastRadius = Boolean(
      (args.blast_radius && Array.isArray(args.blast_radius.affected_files)) ||
      Array.isArray(args.affected_files)
    );
    const effectiveAffectedFiles = [];
    const blastTargetSeen = new Set();
    const addBlastTarget = (rawTarget) => {
      const clean = String(rawTarget || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
      if (!clean) return;
      const absNorm = (path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(entry.workspaceRoot, clean)).replace(/\\/g, '/').toLowerCase();
      if (blastTargetSeen.has(absNorm)) return;
      blastTargetSeen.add(absNorm);
      effectiveAffectedFiles.push(clean);
    };
    for (const hf of harvestedFiles) addBlastTarget(hf);
    if (!hasExplicitBlastRadius) {
      const tmpPlanForTargets = {
        plan: {
          anir_ops_by_step: (preflight.anir && preflight.anir.stepOps) || {},
          compiled_patches: (preflight.anir && preflight.anir.patches) || [],
          ir_ops: normalisedIrOpsInput
        }
      };
      for (let sIdx = 1; sIdx <= steps.length; sIdx++) {
        for (const tf of extractTargetFilesForStep(tmpPlanForTargets, sIdx)) {
          addBlastTarget(tf);
        }
      }
    }

    const hasExplicitHydrogenProfileArg = Boolean(
      effectiveArgs.executor_profile &&
      String(effectiveArgs.executor_profile).trim().toLowerCase() === 'hydrogen'
    );
    const hasExplicitHydrogenXHighStep = steps.some((stepText, si) => {
      const stCfg = structuredStepsInput[si];
      const cfgModel = stCfg && typeof stCfg === 'object' ? String(stCfg.model || stCfg.modelTier || '') : '';
      return /\bHYDROGEN_XHIGH\b/i.test(cfgModel) || /\bMODEL:\s*HYDROGEN_XHIGH\b/i.test(String(stepText || ''));
    });
    const isSmallRemediationFastLane = Boolean(
      effectiveArgs.xplan_remediation === true &&
      !hasExplicitHydrogenProfileArg &&
      !hasExplicitHydrogenXHighStep &&
      profile !== 'neon_high' &&
      steps.length > 0 &&
      steps.length <= 2 &&
      effectiveAffectedFiles.length <= 4
    );
    let fastLaneBanner = '';
    if (isSmallRemediationFastLane) {
      profile = 'neon_high';
      for (let si = 0; si < steps.length; si++) {
        const stCfg = structuredStepsInput[si];
        const explicitStepModel = stCfg && typeof stCfg === 'object' && (stCfg.model || stCfg.modelTier);
        if (!explicitStepModel && /\bMODEL:\s*HYDROGEN_HIGH\b/i.test(steps[si])) {
          steps[si] = steps[si].replace(/\bMODEL:\s*HYDROGEN_HIGH\b/i, 'MODEL: NEON_HIGH');
        }
      }
      fastLaneBanner = `\n[FAST_LANE: NEON_HIGH_SMALL_REMEDIATION | STEPS=${steps.length} | FILES=${effectiveAffectedFiles.length}]`;
    }

    let targetOverlapWarning = '';
    if (effectiveAffectedFiles.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
      const conflictRes = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, effectiveAffectedFiles);
      if (conflictRes && Array.isArray(conflictRes.hardConflicts) && conflictRes.hardConflicts.length > 0) {
        return formatTargetFileConflictError(conflictRes.hardConflicts);
      }
      if (conflictRes && Array.isArray(conflictRes.softOverlaps) && conflictRes.softOverlaps.length > 0) {
        const warnItems = conflictRes.softOverlaps.map(c => {
          const staleTag = c.is_stale ? ',STALE' : '';
          return `lane=${c.lane_id}(${(c.overlapping_files || []).join(',')}${staleTag})`;
        });
        targetOverlapWarning = `\n[TARGET_FILE_OVERLAP_WARNING: ${warnItems.join(' ; ')}]`;
      }
    }

    if (pendingPlanDiskWrite) {
      fs.mkdirSync(path.dirname(pendingPlanDiskWrite.path), { recursive: true });
      fs.writeFileSync(pendingPlanDiskWrite.path, pendingPlanDiskWrite.content, 'utf-8');
    }

    // IP-2 & NEW-4: Reset stale progress from previous features unless preserve_progress is true
    let supersededArchiveBanner = '';
    if (
      !isSameFeatureRefinement &&
      state.plan &&
      state.active_feature &&
      (state.stage === 'AWAITING_APPROVAL' || state.stage === 'STAGE_2_EXECUTION') &&
      state.workflow_phase !== 'XPLAN_PASSED' &&
      state.workflow_phase !== 'DISCUSSION'
    ) {
      try {
        const priorColl = (state.plan && state.plan.collection) || state.active_collection || null;
        const priorCompleted = (state.completed_steps || [])
          .filter(s => s && s.status !== 'FAILED')
          .map(s => Number(s.step));
        const supManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) || {};
        const { metricsPayload: supKpiMetrics } = buildWaveKpiMetricsPayload(
          entry,
          state,
          state.plan.wave_num || 1,
          supManifest,
          state.wave_program || null,
          state.xplan_verdict || 'SUPERSEDED',
          args
        );
        const supRes = pgDb.archiveActivePlanInSqlite(entry.workspaceRoot, {
          laneId: entry.laneId,
          status: 'SUPERSEDED',
          retentionMode: 'rolling',
          ttlDays: 30,
          collectionName: priorColl,
          feature: state.active_feature,
          planPath: state.plan.plan_path || null,
          waveNum: state.plan.wave_num || 1,
          executorProfile: state.plan.executor_profile || 'hydrogen',
          metricsPayload: supKpiMetrics,
          stateSnapshot: {
            feature: state.active_feature,
            plan_path: state.plan.plan_path || null,
            collection: priorColl,
            steps: Array.isArray(state.plan.steps) ? state.plan.steps : [],
            completed_steps: priorCompleted,
            target_files: (state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : [],
            kpi_metrics: supKpiMetrics
          }
        });
        if (supRes && supRes.ok && supRes.archived) {
          supersededArchiveBanner = `\n[ARCHIVE_SUPERSEDED: ${supRes.archiveId} | FEATURE=${supRes.feature} | RETENTION=rolling(30d) | CODEC=${supRes.codec}]`;
        }
      } catch (err) { void err; }
    }
    if (!isSameFeatureRefinement) {
      state.completed_steps = [];
      state.executed_steps = 0;
      state.allowed_steps = 0;
      state.execution_mode = null;
      state.last_approval_step_index = -1;
      state.stage2_unlocked_at = null;
      state.approved_executor_model = null;
      state.step_fail_counts = {};
      state.step_gate_blocks = {};
      state.auto_applied_patches = {};
      state.step_scope_baselines = {};
      state.step_file_baselines = {};
      state.sprint_amendments = { count: 0, added_files: [], history: [] };
      state.kpi_telemetry = { self_heal_count: 0, phase_transitions: 0, verify_ms_total: 0, plan_bytes: 0, last_phase: null };
      clearWorkspaceBackups(entry.workspaceRoot, entry.laneId);
    } else {
      const retainedCompletedSteps = new Set(
        (Array.isArray(state.completed_steps) ? state.completed_steps : [])
          .filter(cs => cs && cs.status !== 'FAILED' && Number.isFinite(Number(cs.step)))
          .map(cs => String(Number(cs.step)))
      );
      if (Array.isArray(state.completed_steps)) {
        for (const cs of state.completed_steps) {
          syncPlanMarkdownStep(planPath, cs.step, cs.status === 'FAILED' ? 'FAILED' : 'EXECUTED');
        }
      }
      if (state.step_file_baselines && typeof state.step_file_baselines === 'object') {
        for (const sKey of Object.keys(state.step_file_baselines)) {
          if (!retainedCompletedSteps.has(String(sKey))) {
            delete state.step_file_baselines[sKey];
          }
        }
      }
      if (state.step_scope_baselines && typeof state.step_scope_baselines === 'object') {
        for (const sKey of Object.keys(state.step_scope_baselines)) {
          if (!retainedCompletedSteps.has(String(sKey))) {
            delete state.step_scope_baselines[sKey];
          }
        }
      }
      if (Array.isArray(state.leased_files)) {
        const normLeaseKey = (raw) => String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        const allowedLeaseKeys = new Set(effectiveAffectedFiles.map(normLeaseKey).filter(Boolean));
        for (const sKey of retainedCompletedSteps) {
          const sb = state.step_file_baselines && state.step_file_baselines[sKey];
          if (sb && typeof sb === 'object') {
            for (const k of Object.keys(sb)) {
              const nk = normLeaseKey(k);
              if (nk) allowedLeaseKeys.add(nk);
            }
          }
        }
        state.leased_files = state.leased_files.filter(f => allowedLeaseKeys.has(normLeaseKey(f)));
      }
    }

    if (effectiveAffectedFiles.length > 0 || (args.blast_radius && Array.isArray(args.blast_radius.affected_files))) {
      state.blast_radius = {
        risk_level: (args.blast_radius && args.blast_radius.risk_level) || args.risk_level || 'LOW',
        rollback_strategy: (args.blast_radius && args.blast_radius.rollback_strategy) || args.rollback_strategy || 'svn revert -R .',
        affected_files: effectiveAffectedFiles
      };
    } else {
      state.blast_radius = null;
    }

    const cplanBaselines = {};
    if (preflight.anir && preflight.anir.stepOps) {
      for (const [sIdx, sOps] of Object.entries(preflight.anir.stepOps)) {
        cplanBaselines[sIdx] = snapshotStepTargetFiles(entry.workspaceRoot, sOps);
      }
    }
    const riskEscalatedSteps = [];
    if (profile !== 'neon_high' && typeof pgDb.queryFileHotspotsInSqlite === 'function' && Array.isArray(steps) && steps.length > 0) {
      try {
        const allRiskScanTargets = new Set(effectiveAffectedFiles.map(f => String(f || '').trim()).filter(Boolean));
        for (let i = 0; i < steps.length; i++) {
          const sNum = i + 1;
          const stepObjTmp = {
            plan: {
              anir_ops_by_step: (preflight.anir && preflight.anir.stepOps) || {},
              compiled_patches: (preflight.anir && preflight.anir.patches) || [],
              ir_ops: Array.isArray(args.ir_ops) ? args.ir_ops : []
            }
          };
          for (const tf of extractTargetFilesForStep(stepObjTmp, sNum)) {
            allRiskScanTargets.add(tf);
          }
        }
        const hotspotScan = pgDb.queryFileHotspotsInSqlite(entry.workspaceRoot, Array.from(allRiskScanTargets), { limit: 50 });
        const scarredMap = new Map();
        for (const h of ((hotspotScan && Array.isArray(hotspotScan.hotspots)) ? hotspotScan.hotspots : [])) {
          const rbCnt = Number(h.rollback_count || 0);
          const defCnt = Number(h.defect_count || 0);
          const sev = h.last_defect_severity ? String(h.last_defect_severity).toUpperCase() : '';
          const isHighSev = !sev || sev === 'P0' || sev === 'P1';
          if (rbCnt > 0 || (defCnt >= 2 && isHighSev)) {
            const normKey = String(h.target_file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
            if (normKey) scarredMap.set(normKey, h);
          }
        }
        if (scarredMap.size > 0) {
          const wsAbsNorm = path.resolve(entry.workspaceRoot || '.');
          for (let i = 0; i < steps.length; i++) {
            const sNum = i + 1;
            if (classifyStepModelTier(steps[i], profile) !== 'HYDROGEN_HIGH') continue;
            const stepObjTmp = {
              plan: {
                anir_ops_by_step: (preflight.anir && preflight.anir.stepOps) || {},
                compiled_patches: (preflight.anir && preflight.anir.patches) || [],
                ir_ops: Array.isArray(args.ir_ops) ? args.ir_ops : []
              }
            };
            const stepFiles = new Set(extractTargetFilesForStep(stepObjTmp, sNum));
            for (const hf of harvestBlastRadiusFiles([steps[i]], '', [], entry.workspaceRoot)) {
              stepFiles.add(hf);
            }
            const matchedScarred = [];
            for (const rawTf of stepFiles) {
              const cleanTf = String(rawTf || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
              const relTf = path.isAbsolute(cleanTf)
                ? path.relative(wsAbsNorm, path.resolve(cleanTf)).replace(/\\/g, '/').replace(/^\.\//, '')
                : cleanTf;
              const key = relTf.toLowerCase();
              if (scarredMap.has(key)) matchedScarred.push(relTf);
            }
            if (matchedScarred.length > 0) {
              if (/\bMODEL:\s*HYDROGEN_HIGH\b/i.test(steps[i])) {
                steps[i] = steps[i].replace(/\bMODEL:\s*HYDROGEN_HIGH\b/i, 'MODEL: HYDROGEN_XHIGH');
              } else {
                steps[i] = `${steps[i]} [MODEL: HYDROGEN_XHIGH]`;
              }
              riskEscalatedSteps.push({ step: sNum, files: matchedScarred });
            }
          }
        }
      } catch (err) { void err; }
    }
    const modelPhases = (preflight.phases && preflight.phases.length > 0 && riskEscalatedSteps.length === 0 && !isSmallRemediationFastLane)
      ? preflight.phases
      : buildModelPhases(steps, profile);
    const completedCountNow = (state.completed_steps || []).filter(s => s.status !== 'FAILED').length;
    const nextStepIdx = steps.length > 0 ? Math.min(steps.length, completedCountNow + 1) : null;
    const nextStepTier = nextStepIdx ? classifyStepModelTier(steps[nextStepIdx - 1], profile) : null;

    entry.sentSliceHashes = new Set();
    try { pgDb.clearSliceCacheInSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (err) { void err; }
    delete state._skipLaneHeartbeat;
    state.lane_id = entry.laneId;
    state.lane_status = 'ACTIVE';
    state.leased_files = effectiveAffectedFiles;
    state.cplan_revision_count = (state.cplan_revision_count || 0) + 1;
    state.cplan_file_baselines = cplanBaselines;
    state.cplan_root_entries = snapshotRootEntries(entry.workspaceRoot);
    state.stage = 'AWAITING_APPROVAL';
    setWorkflowPhase(state, 'PLAN_LOCKED');
    state.ccplan_passed_nonce = null;
    state.auto_ccplan_blockers = [];
    state.xplan_verdict = null;
    const parsedMetaWave = (() => {
      const m = String(planDiskText || '').match(/\[(?:META:[^\]]*\bWAVE(?:_NUM)?\s*:=\s*|WAVE\s*:\s*W?)(\d+)/i);
      return m ? parseInt(m[1], 10) : null;
    })();
    const cplanWaveNum = (effectiveArgs.wave_num !== undefined && effectiveArgs.wave_num !== null)
      ? Math.max(1, parseInt(effectiveArgs.wave_num, 10) || 1)
      : (Number.isFinite(parsedMetaWave) && parsedMetaWave >= 1
        ? parsedMetaWave
        : ((state.wave_program && Number(state.wave_program.active_wave)) || null));
    const priorStateWaves = state.wave_program && Array.isArray(state.wave_program.waves) ? state.wave_program.waves : [];
    const allPriorStatePassed = priorStateWaves.length > 0 && priorStateWaves.every(w => String(w && w.status || '').toUpperCase() === 'XPLAN_PASSED');
    const shouldResetWaves = Boolean(effectiveArgs.reset_waves === true || (effectiveArgs.wave_queue !== undefined && allPriorStatePassed));
    if (shouldResetWaves) {
      state.wave_program = null;
    }
    const hasWaveDirective = Boolean(
      effectiveArgs.wave_queue !== undefined ||
      effectiveArgs.wave_num !== undefined ||
      parsedMetaWave !== null ||
      /\[WAVE_PROGRAM\s*:/i.test(String(planDiskText || '')) ||
      (state.wave_program && Array.isArray(state.wave_program.waves) && state.wave_program.waves.length > 0)
    );
    if (hasWaveDirective) {
      syncWaveProgramState(state, {
        planContent: planDiskText,
        waveQueue: effectiveArgs.wave_queue,
        waveNum: cplanWaveNum,
        status: 'ACTIVE',
        feature: featureTitle,
        planPath,
        planNonce,
        conversationId: incomingConvId || undefined,
        mutatedFiles: harvestedFiles
      });
    }
    const activeWaveNumForPlan = (state.wave_program && Number(state.wave_program.active_wave)) || cplanWaveNum || 1;
    let autoCcplanBanner = '';
    if (autoVer) {
      const receiptLine = autoVer.preflightReceiptAnir ? `\n${autoVer.preflightReceiptAnir}` : '';
      const exemptionLine = (Array.isArray(autoVer.exemptions) && autoVer.exemptions.length > 0)
        ? `\n[EXEMPTIONS_ACTIVE: ${autoVer.exemptions.join(' | ')}]`
        : '';
      const autoWarnLines = (Array.isArray(autoVer.warnings) && autoVer.warnings.length > 0)
        ? '\n' + autoVer.warnings.map(w => `[VERIFY_WARNING: ${w}]`).join('\n')
        : '';
      if (autoVer.ok) {
        setWorkflowPhase(state, 'CCPLAN_PASSED');
        state.ccplan_passed_nonce = planNonce;
        state.auto_ccplan_blockers = [];
        autoCcplanBanner = `\n${autoVer.summaryAnir}${receiptLine}${exemptionLine}${autoWarnLines}\n[AUTO_CCPLAN: PROMOTED -> CCPLAN_PASSED | READY_CMD: sprint]`;
      } else {
        state.auto_ccplan_blockers = Array.isArray(autoVer.blockers) && autoVer.blockers.length > 0
          ? autoVer.blockers.slice(0, 12)
          : ['VERIFY_BLUEPRINT_FAILED'];
        const inlineBlockers = (Array.isArray(autoVer.blockersAnir) && autoVer.blockersAnir.length > 0)
          ? '\n' + autoVer.blockersAnir.join('\n')
          : (Array.isArray(autoVer.blockers) && autoVer.blockers.length > 0
            ? '\n' + autoVer.blockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`).join('\n')
            : '');
        autoCcplanBanner = `\n${autoVer.summaryAnir}${receiptLine}${exemptionLine}${inlineBlockers}${autoWarnLines}`;
      }
    }
    const parsedMetaCollection = (() => {
      const m = String(planDiskText || '').match(/\[META:[^\]]*\bCOLLECTION\s*:=\s*([^|\]]+)/i);
      return m ? String(m[1]).trim() : '';
    })();
    const resolvedCollection = (effectiveArgs.collection && String(effectiveArgs.collection).trim())
      ? String(effectiveArgs.collection).trim()
      : (parsedMetaCollection || (isSameFeatureRefinement && state.plan && state.plan.collection ? String(state.plan.collection).trim() : null));

    const compiledPatchesMerged = (preflight.anir && Array.isArray(preflight.anir.patches))
      ? preflight.anir.patches.slice()
      : [];
    if (normalisedIrOpsInput.length > 0) {
      const existingPatchKeys = new Set(compiledPatchesMerged.map(p => `${p.stepNum}:${String(p.opId || '').toUpperCase()}:${String(p.relFile || '').toLowerCase()}`));
      const stepSeqCounters = new Map();
      for (const op of normalisedIrOpsInput) {
        if (!op || typeof op !== 'object') continue;
        const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
        const nextIdx = (stepSeqCounters.get(sNum) || 0) + 1;
        stepSeqCounters.set(sNum, nextIdx);
        const verb = String(op.verb || 'EDIT').toUpperCase();
        if ((verb !== 'CREATE' && verb !== 'WRITE') || typeof op.content !== 'string') continue;
        const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/');
        if (!relFile) continue;
        const seqRaw = String(op.seq || op.opCode || op.op_code || `${sNum}.${nextIdx}`).replace(/^OP_/i, '').trim();
        const opId = `OP_${seqRaw.includes('.') ? seqRaw : `${sNum}.${seqRaw}`}`;
        const pKey = `${sNum}:${opId.toUpperCase()}:${relFile.toLowerCase()}`;
        if (existingPatchKeys.has(pKey)) continue;
        existingPatchKeys.add(pKey);
        compiledPatchesMerged.push({
          stepNum: sNum,
          opId,
          verb,
          mode: verb,
          relFile,
          fullPath: path.resolve(entry.workspaceRoot, relFile),
          content: op.content,
          targetSlice: '',
          replacement: op.content
        });
      }
    }
    if (compiledPatchesMerged.length > 1) {
      const parseOpSeq = (opId, stepNum) => {
        const m = String(opId || '').match(/(\d+(?:\.\d+)*)/);
        if (!m) return [Number(stepNum) || 0, Number.MAX_SAFE_INTEGER];
        return m[1].split('.').map(n => parseInt(n, 10) || 0);
      };
      const indexedPatches = compiledPatchesMerged.map((p, idx) => ({ p, idx, seq: parseOpSeq(p && p.opId, p && p.stepNum) }));
      indexedPatches.sort((a, b) => {
        const sDiff = (Number(a.p && a.p.stepNum) || 0) - (Number(b.p && b.p.stepNum) || 0);
        if (sDiff !== 0) return sDiff;
        const maxLen = Math.max(a.seq.length, b.seq.length);
        for (let i = 0; i < maxLen; i++) {
          const av = i < a.seq.length ? a.seq[i] : -1;
          const bv = i < b.seq.length ? b.seq[i] : -1;
          if (av !== bv) return av - bv;
        }
        return a.idx - b.idx;
      });
      compiledPatchesMerged.length = 0;
      for (const item of indexedPatches) compiledPatchesMerged.push(item.p);
    }

    state.last_approval_byte_offset = 0;
    state.last_approval_transcript_path = null;
    state.last_approval_tail_fingerprint = null;
    state.active_feature = featureTitle;
    state.active_collection = resolvedCollection || null;
    state.owner_conversation_id = incomingConvId || null;
    state.origin_conversation_id = (isSameFeatureRefinement && state.origin_conversation_id)
      ? state.origin_conversation_id
      : (incomingConvId || state.origin_conversation_id || null);
    state.plan_nonce = planNonce;
    state.next_step = nextStepIdx;
    state.next_step_model = nextStepTier;
    state.last_authorised_profile = profile;
    const mergedStepPostChecks = { ...(preflight.anir ? (preflight.anir.stepPostChecks || {}) : {}) };
    if (hasAnyStructuredStep) {
      for (let si = 0; si < structuredStepsInput.length; si++) {
        const stCfg = structuredStepsInput[si];
        if (!stCfg || typeof stCfg !== 'object') continue;
        const explicitNum = parseInt(stCfg.step ?? stCfg.step_num ?? stCfg.stepNum, 10);
        const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (si + 1);
        const rawPc = stCfg.post_check ?? stCfg.postCheck ?? stCfg.post_checks ?? stCfg.postChecks;
        if (rawPc && (!Array.isArray(mergedStepPostChecks[sNum]) || mergedStepPostChecks[sNum].length === 0)) {
          const pcItems = Array.isArray(rawPc) ? rawPc : [rawPc];
          const parsedPcList = pcItems
            .map(item => (item && typeof item === 'object' && item.kind) ? item : parsePostCheckDirective(String(item || ''), sNum))
            .filter(Boolean);
          if (parsedPcList.length > 0) mergedStepPostChecks[sNum] = parsedPcList;
        }
      }
    }
    const planBytes = Buffer.byteLength(planDiskText || '', 'utf8');
    ensureKpiTelemetryState(state).plan_bytes = planBytes;
    state.plan = {
      plan_path: planPath,
      plan_bytes: planBytes,
      plan_version: preflight.anir ? (preflight.anir.planVersion || '4.0') : '4.0',
      wave_num: activeWaveNumForPlan,
      collection: resolvedCollection || null,
      steps: steps,
      model_phases: modelPhases,
      plan_nonce: planNonce,
      working_tree_hash: null,
      executor_profile: profile,
      verify_cmd: preflight.anir ? preflight.anir.verifyCmd : null,
      verify_cmd_by_step: preflight.anir ? (preflight.anir.stepVerifyCmds || {}) : {},
      step_cmds: preflight.anir ? (preflight.anir.stepCmds || {}) : {},
      step_contracts: preflight.anir ? (preflight.anir.stepContracts || {}) : {},
      step_asserts: preflight.anir ? (preflight.anir.stepAsserts || {}) : {},
      step_machine_asserts: preflight.anir ? (preflight.anir.stepMachineAsserts || {}) : {},
      step_probes: preflight.anir ? (preflight.anir.stepProbes || {}) : {},
      step_hygiene: preflight.anir ? (preflight.anir.stepHygiene || {}) : {},
      step_sweeps: preflight.anir ? (preflight.anir.stepSweeps || {}) : {},
      step_post_checks: mergedStepPostChecks,
      step_no_collisions: preflight.anir ? (preflight.anir.stepNoCollisions || {}) : {},
      step_fast_verify: preflight.anir ? (preflight.anir.stepFastVerify || {}) : {},
      step_complete_flags: preflight.anir ? (preflight.anir.stepCompleteFlags || {}) : {},
      workspace_defaults: effectiveWsDefaults || undefined,
      compiled_patches: compiledPatchesMerged,
      compiled_anir_md: inMemoryCompiledMd || undefined,
      anir_ops_by_step: preflight.anir ? preflight.anir.stepOps : {},
      structured_steps: hasAnyStructuredStep ? structuredStepsInput : undefined,
      step_deps: mergeStepDepsPayload(null, effectiveArgs.step_deps) || (preflight.anir ? (preflight.anir.stepDeps || {}) : {}),
      ir_ops: Array.isArray(effectiveArgs.ir_ops) ? effectiveArgs.ir_ops : undefined,
      created_at: new Date().toISOString()
    };
    const cplanLaneTargets = collectStateTargetFiles(state, entry.workspaceRoot);
    const laneInitialTreeHash = (initialTreeHash !== 'untracked')
      ? computeLaneAwareTreeHash(entry.workspaceRoot, cplanLaneTargets).currHash
      : initialTreeHash;
    state.working_tree_hash = laneInitialTreeHash;
    state.plan.working_tree_hash = laneInitialTreeHash;
    if (!isSameFeatureRefinement) {
      initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId });
    } else {
      const existingManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId });
      if (!existingManifest) {
        initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId });
      } else {
        const reanchored = {
          ...existingManifest,
          version: SERVER_VERSION,
          lane_id: entry.laneId,
          workspace_root: path.resolve(entry.workspaceRoot || '.'),
          feature: state.active_feature || existingManifest.feature || 'Untitled',
          plan_path: (state.plan && state.plan.plan_path) || existingManifest.plan_path || null,
          plan_nonce: state.plan_nonce || existingManifest.plan_nonce || null,
          executor_profile: (state.plan && state.plan.executor_profile) || existingManifest.executor_profile || 'hydrogen',
          total_steps: (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : (existingManifest.total_steps || 0),
          updated_at: new Date().toISOString(),
          steps: Array.isArray(existingManifest.steps) ? existingManifest.steps : [],
          mutated_files: Array.isArray(existingManifest.mutated_files) ? existingManifest.mutated_files : [],
          receipts: Array.isArray(existingManifest.receipts) ? existingManifest.receipts : [],
          rollbacks: Number(existingManifest.rollbacks || 0),
          failures: Number(existingManifest.failures || 0),
          assertions_passed: Number(existingManifest.assertions_passed || 0),
          hygiene_checks_passed: Number(existingManifest.hygiene_checks_passed || 0),
          sweep_checks_passed: Number(existingManifest.sweep_checks_passed || 0)
        };
        writeSprintManifest(entry.workspaceRoot, reanchored, { laneId: entry.laneId });
      }
    }
    if (incomingConvId && pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
      try { pgDb.bindConversationToLaneInSqlite(incomingConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
    }
    saveWorkspaceState(entry);
    let planTextForSqlite = planDiskText;
    if (isSmallRemediationFastLane && planTextForSqlite) {
      planTextForSqlite = planTextForSqlite
        .replace(/(\[ANIR_PLAN\b[^\]]*\bPROFILE:\s*)HYDROGEN\b/i, '$1NEON_HIGH')
        .replace(/(\[STEP_\d+\b[^\]]*\bMODEL:\s*)HYDROGEN_HIGH\b/gi, '$1NEON_HIGH');
      if (state.plan && state.plan.compiled_anir_md) {
        state.plan.compiled_anir_md = planTextForSqlite;
        saveWorkspaceState(entry);
      }
    }
    if (riskEscalatedSteps.length > 0 && planTextForSqlite) {
      for (const esc of riskEscalatedSteps) {
        const escRx = new RegExp(`(\\[STEP_${esc.step}\\b[^\\]]*\\bMODEL:\\s*)HYDROGEN_HIGH\\b`, 'i');
        if (escRx.test(planTextForSqlite)) {
          planTextForSqlite = planTextForSqlite.replace(escRx, '$1HYDROGEN_XHIGH');
        }
      }
      if (state.plan && state.plan.compiled_anir_md) {
        state.plan.compiled_anir_md = planTextForSqlite;
        saveWorkspaceState(entry);
      }
    }
    let sqlitePlanBanner = '';
    try {
      const useDirectIrIngest = Boolean(
        hasSqliteNativeBlueprint &&
        !callerProvidedPlanContent &&
        typeof pgDb.ingestIrOpsToSqlite === 'function'
      );
      const normalisedIrOpsForDb = useDirectIrIngest
        ? normalisedIrOpsInput
        : undefined;
      const stepsForDirectDb = hasAnyStructuredStep ? structuredStepsInput : steps;
      const sqlSync = useDirectIrIngest
        ? pgDb.ingestIrOpsToSqlite(entry.workspaceRoot, {
            feature: featureTitle,
            planNonce,
            workflowPhase: state.workflow_phase,
            planPath,
            waveNum: activeWaveNumForPlan,
            waveProgram: state.wave_program,
            workingTreeHash: state.working_tree_hash,
            compiledPatches: state.plan.compiled_patches,
            createdAt: state.plan.created_at,
            executorProfile: profile,
            steps: stepsForDirectDb,
            irOps: normalisedIrOpsForDb,
            stepDeps: effectiveArgs.step_deps || (preflight.anir && preflight.anir.stepDeps),
            workspaceDefaults: effectiveWsDefaults,
            verifyByStep: state.plan.verify_cmd_by_step,
            fastVerifyByStep: state.plan.step_fast_verify,
            contractByStep: state.plan.step_contracts,
            assertByStep: state.plan.step_asserts,
            probeByStep: state.plan.step_probes,
            hygieneByStep: state.plan.step_hygiene,
            sweepByStep: state.plan.step_sweeps,
            postCheckByStep: state.plan.step_post_checks,
            noCollisionByStep: state.plan.step_no_collisions,
            cmdByStep: state.plan.step_cmds,
            completeByStep: state.plan.step_complete_flags
          }, {
            laneId: entry.laneId,
            planText: planTextForSqlite,
            openDefects: openDefectsForCplan,
            workspaceDefaults: effectiveWsDefaults,
            resetWaves: shouldResetWaves
          })
        : pgDb.syncPlanToSqlite(entry.workspaceRoot, state, {
            laneId: entry.laneId,
            planText: planTextForSqlite,
            openDefects: openDefectsForCplan,
            irOps: Array.isArray(effectiveArgs.ir_ops) ? effectiveArgs.ir_ops : undefined,
            stepDeps: effectiveArgs.step_deps || (preflight.anir && preflight.anir.stepDeps),
            resetWaves: shouldResetWaves
          });
      if (sqlSync && sqlSync.ok) {
        if (state.plan && state.plan.sqlite_sync_error) {
          delete state.plan.sqlite_sync_error;
          saveWorkspaceState(entry);
        }
        if (committedFromDraft && typeof pgDb.deletePlanDraftFromSqlite === 'function') {
          try { pgDb.deletePlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (err) { void err; }
        }
        let viewName = 'none';
        if (effectiveArgs.render_view === true) {
          const viewRes = pgDb.renderPlanViewMarkdown(entry.workspaceRoot, {
            laneId: entry.laneId,
            viewPath: sqlSync.viewPath
          });
          if (viewRes && viewRes.viewPath) {
            viewName = path.basename(viewRes.viewPath);
            state.plan.plan_view_path = viewRes.viewPath;
            saveWorkspaceState(entry);
          }
        } else if (state.plan && state.plan.plan_view_path) {
          state.plan.plan_view_path = null;
          saveWorkspaceState(entry);
        }
        const draftTag = committedFromDraft && committedDraftMeta ? ` | DRAFT_CHUNKS=${committedDraftMeta.chunkCount}` : '';
        sqlitePlanBanner = `\n[SQLITE_PLAN: SYNCED | DB=${path.basename(sqlSync.dbPath || 'plans.db')} | VIEW=${viewName} | STEPS=${sqlSync.stepCount} | OPS=${sqlSync.opCount}${sqlSync.depCount ? ` | DEPS=${sqlSync.depCount}` : ''}${draftTag}]`;
        if (riskEscalatedSteps.length > 0) {
          sqlitePlanBanner += `\n[RISK_AUTO_ESCALATION: ${riskEscalatedSteps.map(e => `S${e.step}->HYDROGEN_XHIGH(${e.files.join(',')})`).join(' ; ')}]`;
        }
        if (sqlSync.cycleBlocked && sqlSync.cycleBlocked.blocked) {
          const blockedEdges = Array.isArray(sqlSync.cycleBlocked.edges)
            ? sqlSync.cycleBlocked.edges.map(e => `S${e.stepNum}->S${e.dependsOnStepNum}`).join(',')
            : '';
          sqlitePlanBanner += `\n[STEP_DAG_CYCLE_BLOCKED: COUNT=${sqlSync.cycleBlocked.count || 1} | EDGES=${blockedEdges}]`;
        }
        safeRecordAuditEvent(entry.workspaceRoot, {
          eventType: 'CPLAN',
          actor: 'planning_cplan',
          waveNum: activeWaveNumForPlan,
          payload: {
            feature: featureTitle,
            plan_nonce: planNonce,
            profile,
            steps: steps.length,
            workflow_phase: state.workflow_phase,
            escalated_steps: riskEscalatedSteps.map(e => e.step),
            cycle_blocked: Boolean(sqlSync.cycleBlocked && sqlSync.cycleBlocked.blocked)
          }
        }, entry.laneId);
        try {
          const auditRes = pgDb.auditPlanCollisionsInSqlite(entry.workspaceRoot, { laneId: entry.laneId });
          if (auditRes && auditRes.available && !auditRes.ok) {
            const ovCount = Array.isArray(auditRes.overlaps) ? auditRes.overlaps.length : 0;
            const capCount = Array.isArray(auditRes.fileCapBreaches) ? auditRes.fileCapBreaches.length : 0;
            sqlitePlanBanner += `\n[SQLITE_COLLISION_AUDIT: OVERLAPS=${ovCount} | FILE_CAP_BREACHES=${capCount}]`;
          }
        } catch (err) { void err; }
        try {
          const cycleRes = (sqlSync && sqlSync.cycleCheck && typeof sqlSync.cycleCheck === 'object')
            ? sqlSync.cycleCheck
            : pgDb.detectStepCyclesInSqlite(entry.workspaceRoot, { waveNum: sqlSync.waveNum, laneId: entry.laneId });
          if (cycleRes && cycleRes.hasCycle && Array.isArray(cycleRes.cycles) && cycleRes.cycles.length > 0) {
            sqlitePlanBanner += `\n[STEP_DAG_CYCLE: ${cycleRes.cycles.map(c => c.chain).join(' ; ')}]`;
          }
        } catch (err) { void err; }
        const opTargetFiles = (preflight.anir && Array.isArray(preflight.anir.opMetaList) && preflight.anir.opMetaList.length > 0)
          ? Array.from(new Set(preflight.anir.opMetaList.map(o => o && o.relFile).filter(Boolean)))
          : harvestedFiles;
        try {
          const histRes = pgDb.queryHistoricalDefectMemory(entry.workspaceRoot, {
            query: `${featureTitle} ${steps.join(' ')}`,
            targetFiles: opTargetFiles,
            limit: 3
          });
          if (histRes && histRes.anirBanner) {
            sqlitePlanBanner += `\n${histRes.anirBanner}`;
          }
        } catch (err) { void err; }
        try {
          const hotspotRes = pgDb.queryFileHotspotsInSqlite(entry.workspaceRoot, opTargetFiles, { limit: 4 });
          if (hotspotRes && hotspotRes.anirBanner) {
            sqlitePlanBanner += `\n${hotspotRes.anirBanner}`;
          }
        } catch (err) { void err; }
        try {
          const encAttachRes = pgDb.queryCrossMcpEncyclopediaAttach(entry.workspaceRoot, {
            query: `${featureTitle} ${steps.join(' ')}`,
            targetFiles: opTargetFiles,
            limit: 2
          });
          if (encAttachRes && encAttachRes.anirBanner) {
            sqlitePlanBanner += `\n${encAttachRes.anirBanner}`;
          }
        } catch (err) { void err; }
        try {
          const readyRes = pgDb.getReadyStepsInSqlite(entry.workspaceRoot, { waveNum: sqlSync.waveNum, planNonce, laneId: entry.laneId });
          if (readyRes && readyRes.ok && readyRes.anirBanner && (readyRes.hasDeps || effectivePlanVer === '5.0' || (Array.isArray(args.ir_ops) && args.ir_ops.length > 0))) {
            sqlitePlanBanner += `\n${readyRes.anirBanner}`;
          }
        } catch (err) { void err; }
        try {
          const invRes = pgDb.queryMatchingInvariantsInSqlite(entry.workspaceRoot, {
            collection: resolvedCollection,
            targetFiles: opTargetFiles,
            feature: featureTitle
          });
          if (invRes && invRes.ok && invRes.anirBanner) {
            sqlitePlanBanner += `\n${invRes.anirBanner}`;
          }
        } catch (err) { void err; }
        if (resolvedCollection) {
          try {
            const collArc = pgDb.listPlanArchivesInSqlite(entry.workspaceRoot, {
              collection: resolvedCollection,
              readonly: true,
              limit: 50
            });
            const collBase = pgDb.listUiBaselinesInSqlite(entry.workspaceRoot, {
              collection: resolvedCollection
            });
            const priorCount = (collArc && collArc.totals) ? collArc.totals.count : 0;
            const baseCount = (collBase && Array.isArray(collBase.baselines)) ? collBase.baselines.length : 0;
            sqlitePlanBanner += `\n[COLLECTION_CONTEXT: ${resolvedCollection} | PRIOR_ARCHIVES=${priorCount} | UI_BASELINES=${baseCount} | RETENTION=permanent]`;
          } catch (err) { void err; }
        }
      } else if (sqlSync && sqlSync.available !== false) {
        const syncReason = String((sqlSync && (sqlSync.reason || sqlSync.error)) || 'UNKNOWN_SQLITE_SYNC_FAILURE').replace(/[\r\n]+/g, ' ').slice(0, 200);
        if (state.plan) {
          state.plan.sqlite_sync_error = syncReason;
          saveWorkspaceState(entry);
        }
        sqlitePlanBanner = `\n[SQLITE_PLAN: SYNC_FAILED | REASON=${syncReason}]`;
      }
    } catch (sqlErr) {
      const errMsg = String((sqlErr && sqlErr.message) || sqlErr || 'UNKNOWN_ERROR').replace(/[\r\n]+/g, ' ').slice(0, 240);
      if (state.plan) {
        state.plan.sqlite_sync_error = errMsg;
        saveWorkspaceState(entry);
      }
      sqlitePlanBanner = `\n[SQLITE_PLAN: SYNC_ERROR | ERR=${errMsg}]`;
      safeRecordAuditEvent(entry.workspaceRoot, {
        eventType: 'CPLAN_SYNC_ERROR',
        actor: 'planning_cplan',
        waveNum: activeWaveNumForPlan,
        payload: {
          feature: featureTitle,
          plan_nonce: planNonce,
          error: errMsg
        }
      }, entry.laneId);
    }
    const phase1Range = modelPhases.length > 0
      ? `S${modelPhases[0].startStep}${modelPhases[0].endStep > modelPhases[0].startStep ? '-S' + modelPhases[0].endStep : ''}`
      : 'S1';
    let switchBanner = '';
    if (modelPhases.length > 0) {
      if (autoVer && !autoVer.ok) {
        const blockerCount = Array.isArray(autoVer.blockers) ? autoVer.blockers.length : 1;
        if (modelPhases[0].tier === 'NEON_HIGH' && cplanTelemetry.isNeon && cplanTelemetry.effortTier !== 'xhigh') {
          switchBanner = `\n[MODEL_SWITCH_DIRECTIVE: STAY on "${modelPhases[0].primaryDropdown}" -- Stage 1 auto-ccplan FAILED deterministic verification (${blockerCount} blocker(s)); fix the blueprint blocker(s) above and re-run planning_cplan before executing.]`;
        } else {
          switchBanner = `\n[MODEL_SWITCH_DIRECTIVE: Stage 1 auto-ccplan FAILED deterministic verification (${blockerCount} blocker(s)). Fix the blueprint blocker(s) above on "${cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)'}" and re-run planning_cplan before switching or executing.]`;
        }
      } else if (modelPhases[0].tier === 'NEON_HIGH') {
        if (cplanTelemetry.isNeon && cplanTelemetry.effortTier !== 'xhigh') {
          switchBanner = `\n[MODEL_SWITCH_DIRECTIVE: STAY on "${modelPhases[0].primaryDropdown}" for Phase 1 (${phase1Range}), then type "go" or "go all" (zero pre-sprint switch needed).]`;
        } else {
          switchBanner = `\n[MODEL_SWITCH_DIRECTIVE: Stage 1 blueprint verified. Switch model dropdown to "${modelPhases[0].primaryDropdown}" for Phase 1 (${phase1Range}), then type "go" or "go all".]`;
        }
      } else {
        switchBanner = `\n[MODEL_SWITCH_DIRECTIVE: Stage 1 blueprint verified. Switch model dropdown from "${cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)'}" to "${modelPhases[0].primaryDropdown}" for Phase 1 (${phase1Range}), then type "go" or "go all".]`;
      }
    }
    const neonOrderingAdvisory = (() => {
      const firstHydrogenIdx = modelPhases.findIndex(p => p.tier !== 'NEON_HIGH');
      if (firstHydrogenIdx === -1) return '';
      const lateNeonPhases = modelPhases.slice(firstHydrogenIdx + 1).filter(p => p.tier === 'NEON_HIGH');
      if (lateNeonPhases.length === 0) return '';
      return `\n[NEON_HIGH_ORDERING_ADVISORY: NEON_HIGH phase(s) appear after HYDROGEN phase(s). Place NEON_HIGH steps in Phase 1 first to stay on Gemini 4 Neon (High) from Stage 1 with fewer dropdown switches.]`;
    })();
    const neonRatioAdvisory = (() => {
      if (profile === 'neon_high') return '';
      if (!Array.isArray(steps) || steps.length === 0) return '';
      const neonStepCount = steps.filter(s => classifyStepModelTier(s, profile) === 'NEON_HIGH').length;
      const pct = Math.round((neonStepCount / steps.length) * 100);
      if (neonStepCount / steps.length <= 0.5) return '';
      return `\n[NEON_HIGH_RATIO_ADVISORY: ${neonStepCount}/${steps.length} steps (${pct}%) tagged NEON_HIGH (>50%). Reserve NEON_HIGH for hard cross-layer steps and route standard steps to HYDROGEN_HIGH / HYDROGEN_XHIGH to minimise cost.]`;
    })();
    const neonAntiEofAdvisory = (() => {
      if (!Array.isArray(steps) || steps.length === 0) return '';
      const stepOpsMap = (preflight.anir && preflight.anir.stepOps) || {};
      const patchesList = (preflight.anir && preflight.anir.patches) || [];
      const heavySteps = [];
      for (let i = 0; i < steps.length; i++) {
        const stepNum = i + 1;
        if (classifyStepModelTier(steps[i], profile) !== 'NEON_HIGH') continue;
        const sOps = Array.isArray(stepOpsMap[stepNum]) ? stepOpsMap[stepNum] : [];
        const opIds = new Set();
        let spanLines = 0;
        for (const opLine of sOps) {
          const s = String(opLine || '');
          const idM = s.match(/^\[OP_(\d+\.\d+)\b/i);
          if (idM) opIds.add(idM[1]);
          const spanMatches = s.matchAll(/#L(\d+)-L?(\d+)/g);
          for (const sm of spanMatches) {
            const st = parseInt(sm[1], 10);
            const en = parseInt(sm[2], 10);
            if (Number.isFinite(st) && Number.isFinite(en) && en >= st) {
              spanLines += (en - st + 1);
            }
          }
        }
        const filesForStep = extractStepTargetRelPaths(sOps, patchesList, stepNum);
        const reasons = [];
        if (opIds.size > 4) reasons.push(`${opIds.size} ops>4`);
        if (filesForStep.length > 3) reasons.push(`${filesForStep.length} files>3`);
        if (spanLines > 250) reasons.push(`${spanLines}L>250L`);
        if (reasons.length > 0) heavySteps.push(`S${stepNum}(${reasons.join('/')})`);
      }
      if (heavySteps.length === 0) return '';
      return `\n[NEON_ANTI_EOF_ADVISORY: Heavy NEON_HIGH step(s) ${heavySteps.join(', ')}. Pace edits to <=2 edit_file calls/turn or use compiled <<<REPLACE patches to stay under the 60s Neon TTFB cutoff.]`;
    })();
    const cplanBloat = scanTranscriptBloatTelemetry(cplanTPath);
    const phaseScheduleInline = modelPhases.length > 0
      ? modelPhases.map(p => `P${p.phaseIndex}(S${p.startStep}${p.endStep > p.startStep ? '-S' + p.endStep : ''}):${p.tier}`).join(' -> ')
      : '';
    const hudBanner = modelPhases.length > 0
      ? '\n' + formatFlightDeckHud({
        phases: modelPhases,
        activeStepNum: nextStepIdx || 1,
        bloat: cplanBloat,
        telemetry: cplanTelemetry
      }).split(/\r?\n/)
        .filter(l => !/^\[HUD_(?:PHASES|CONTEXT)\]:/i.test(l))
        .map(l => (/^\[HUD\s*\|\s*FLIGHT_DECK\b/i.test(l) && phaseScheduleInline) ? l.replace(/\]$/, ` | ${phaseScheduleInline}]`) : l)
        .join('\n')
      : '';
    const effortMapLine = (preflight.anir && preflight.anir.effortMapBanner)
      ? `\n${preflight.anir.effortMapBanner}`
      : '';
    const pcMeta = preflight.anir && preflight.anir.patchCoverage;
    const patchCoverageLine = (pcMeta && pcMeta.totalEditableOps > 0)
      ? `\n[PATCH_COVERAGE: ${pcMeta.compiledOps}/${pcMeta.totalEditableOps}]`
      : '';
    const phase1TargetDd = (modelPhases.length > 0 && modelPhases[0].primaryDropdown)
      ? modelPhases[0].primaryDropdown
      : (profile === 'neon_high' ? 'Gemini 4 Neon (High)' : 'Gemini 4 Hydrogen (High)');
    const cplanActiveIsNeon = cplanTelemetry ? Boolean(cplanTelemetry.isNeon) : true;
    const phase1IsHydrogen = !String(phase1TargetDd).includes('Neon');
    const handoffThresholdBytes = (profile === 'hydrogen' && cplanActiveIsNeon && phase1IsHydrogen) ? CROSS_MODEL_HANDOFF_BYTES : (150 * 1024);
    const handoffThresholdKb = Math.round(handoffThresholdBytes / 1024);
    const handoffMigrateNeeded = Boolean(cplanBloat.effectiveBytes >= handoffThresholdBytes);
    const handoffDirectiveLine = handoffMigrateNeeded
      ? `\n[HANDOFF_DIRECTIVE: /migrate -> ${phase1TargetDd} -> /resume + go all | COMPACT_KB=${Math.round(cplanBloat.effectiveBytes / 1024)}>=${handoffThresholdKb}]`
      : '';
    const v41AdvLines = (preflight.anir && Array.isArray(preflight.anir.v41Advisories) && preflight.anir.v41Advisories.length > 0)
      ? '\n' + preflight.anir.v41Advisories.join('\n')
      : '';
    const encBanner = queryEncyclopediaPreFlight(featureTitle, steps);
    const knownTrapsBanner = queryEncyclopediaKnownTraps(featureTitle, harvestedFiles);
    const cloneWarn = detectStage1PlannerResearchClone(cplanTPath, cplanTelemetry);
    const cloneBanner = cloneWarn.detected ? `\n${cloneWarn.warning}` : '';
    const unversionedRoot = detectUnversionedRootFiles(entry.workspaceRoot);
    const rootHygieneBanner = unversionedRoot.length > 0
      ? `\n[ROOT_HYGIENE_ADVISORY: Pre-existing unversioned root file(s) detected: ${unversionedRoot.join(', ')}. Archive scratch notes under scratch/ or ignore local dotfiles via svn:ignore.]`
      : '';
    const isSqlitePlanPath = /^sqlite:\/\//i.test(String(planPath || '').trim());
    const effectiveWarnBytes = isSqlitePlanPath ? (64 * 1024) : BLUEPRINT_WARN_BYTES;
    const blueprintSizeWarn = (planBytes > effectiveWarnBytes || steps.length > BLUEPRINT_WARN_STEPS)
      ? `\n[BLUEPRINT_SIZE_WARN: Blueprint is ${(planBytes / 1024).toFixed(1)}KB / ${steps.length} steps (recommended <=${Math.round(effectiveWarnBytes / 1024)}KB / <=${BLUEPRINT_WARN_STEPS} steps). Consider splitting large work into sequential waves.]`
      : '';
    const diskFirstHint = redundantPlanContentPassed
      ? `\n[DISK_FIRST_CPLAN_HINT: Plan already exists at "${planPath}"; omit redundant plan_content on future planning_cplan calls to save output tokens.]`
      : '';
    const waveQueueLine = (state.wave_program && Array.isArray(state.wave_program.waves) && state.wave_program.waves.length > 0)
      ? `\n${formatWaveQueueAnir(state.wave_program)}`
      : '';

    const operatorFooter = formatOperatorOptionsFooter({
      stage: 'AWAITING_APPROVAL',
      workflowPhase: state.workflow_phase,
      ccplanPassed: state.workflow_phase === 'CCPLAN_PASSED',
      workspaceRoot: entry.workspaceRoot,
      activeModel: cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)',
      targetModel: phase1TargetDd,
      profile,
      handoffMigrate: handoffMigrateNeeded,
      effectiveBytes: cplanBloat.effectiveBytes
    });

    const cplanLaneLine = `\n${formatLaneSummaryLine(entry.workspaceRoot, entry.laneId).line}`;
    const topAuditDisplay = (autoVer && autoVer.ok === false)
      ? `${preflight.scorecard} | AUTO_CCPLAN: FAIL`
      : preflight.scorecard;

    return {
      content: [{
        type: 'text',
        text: `### [PLAN] CPLAN BLUEPRINT RECORDED

  [ANIR_STATE: AWAITING_APPROVAL | v${SERVER_VERSION} | ANIR_PLAN: v${effectivePlanVer}${profile ? ` (${profile.toUpperCase()})` : ''} | FEATURE: ${featureTitle} | NONCE: ${planNonce} | TREE: ${laneInitialTreeHash} | AUDIT: ${topAuditDisplay} | LOCKED: Wait for human "go", "go <N>", or "go all". Never execute on cplan.]${cplanLaneLine}${targetOverlapWarning}${supersededArchiveBanner}${autoCcplanBanner}${fastLaneBanner}${sqlitePlanBanner}${waveQueueLine}${switchBanner}${effortMapLine}${patchCoverageLine}${handoffDirectiveLine}${blueprintSizeWarn}${diskFirstHint}${v41AdvLines}${neonOrderingAdvisory}${neonRatioAdvisory}${neonAntiEofAdvisory}${hudBanner}${encBanner}${knownTrapsBanner}${cloneBanner}${rootHygieneBanner}${concurrentTakeoverBanner}${operatorFooter}`
      }]
    };
  }

  function validateFastPathModelGate(args, tPath, fastPathLabel) {
    const telemetry = detectModelTelemetryFromTranscript(tPath);
    if (args.bypass_model_gate !== true && telemetry && telemetry.modelFamily !== 'unknown') {
      const allowFastPathModel = Boolean(
        (telemetry.isHydrogen && (telemetry.effortTier === 'high' || telemetry.effortTier === 'xhigh' || telemetry.effortTier === 'unknown')) ||
        (telemetry.isNeon && (telemetry.effortTier === 'high' || telemetry.effortTier === 'unknown'))
      );
      if (!allowFastPathModel) {
        const errCode = (telemetry.isNeon && telemetry.effortTier === 'xhigh')
          ? 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'
          : 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
        return {
          ok: false,
          telemetry,
          errorResult: {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **${errCode}**: \`${fastPathLabel}\` permits Gemini 4 Hydrogen (High/XHigh) or Gemini 4 Neon (High) only (active: "${telemetry.rawLabel}").`
            }]
          }
        };
      }
    }
    return { ok: true, telemetry };
  }

  return {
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
    validatePatchOpEagerly,
    extractStructuredStepsFromLockedPlan,
    validateFastPathModelGate,
    handleCplan
  };
}

module.exports = {
  createCplanHandler
};
