'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Eager Patch Validation, Profile & Fast-Path Model Gate (pg_cplan_patch_validate.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly Node builtins, ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_cplan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { normaliseStepNumber, QUICK_FIX_MINIFIED_FILE_REGEX } = require('./pg_state');
const {
  detectModelTelemetryFromTranscript,
  isConversationLineageHandoff,
  preferCompactTranscriptPath,
  scanTranscriptBloatTelemetry,
  verifyExplicitNeonProfileIntent
} = require('./pg_telemetry');
const {
  compileIrOpsToAnirPlan,
  validateIrOpsDryRunInMemory,
  simulateFplanDryRun
} = require('./pg_compiler');
const {
  normaliseIrOpsBritishEnglish,
  extractOpPatchFields,
  mergeOpPatchFields,
  findOpIndexByIdInDraftOps
} = require('./pg_cplan_norm');

function applyPatchOpPreview(mergedOpsCopy, args) {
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
    return { ok: true, patchedIndices };
  }

  const incOpFirst = rawIncOps[0] || rawSingleOp || null;
  const rawPatchOpId = args.op_id ?? args.opId ?? args.seq ?? (incOpFirst && (incOpFirst.seq ?? incOpFirst.op_id ?? incOpFirst.opId ?? incOpFirst.opCode ?? incOpFirst.op_code)) ?? '';
  const foundOp = findOpIndexByIdInDraftOps(mergedOpsCopy, rawPatchOpId);
  if (foundOp.idx === -1) return { ok: true, patchedIndices };
  const combinedPatch = { ...(incOpFirst || {}), ...directFields };
  const mergedPreview = mergeOpPatchFields(mergedOpsCopy[foundOp.idx], combinedPatch);
  if (!mergedPreview.seq && !mergedPreview.opCode && !mergedPreview.op_code) mergedPreview.seq = foundOp.canonicalSeq;
  mergedOpsCopy[foundOp.idx] = mergedPreview;
  patchedIndices.add(foundOp.idx);
  return { ok: true, patchedIndices };
}

function runCompiledPatchSpanDryRun(mergedOpsCopy, patchedPreviewOps, workspaceRoot, planMeta) {
  if (typeof compileIrOpsToAnirPlan !== 'function' || typeof simulateFplanDryRun !== 'function') {
    return { ok: true };
  }
  const rawMetaProf = String(planMeta.executor_profile || '').toLowerCase();
  const profileLower = rawMetaProf === 'neon_high'
    ? 'neon_high'
    : (rawMetaProf === 'helium_xhigh' ? 'helium_xhigh' : 'helium_high');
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
  if (!simRes || simRes.ok || !Array.isArray(simRes.errors) || simRes.errors.length === 0) {
    return { ok: true };
  }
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
  if (relevantErrors.length === 0) return { ok: true };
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

function validatePatchOpEagerly(baseIrOps, args, workspaceRoot, planMeta = {}) {
  if (!args || args.validate === false || args.skip_preflight_audit === true || typeof validateIrOpsDryRunInMemory !== 'function') {
    return { ok: true };
  }
  if (!Array.isArray(baseIrOps)) return { ok: true };
  const mergedOpsCopy = baseIrOps.map(op => (op && typeof op === 'object' ? { ...op } : op));
  const preview = applyPatchOpPreview(mergedOpsCopy, args);
  if (!preview.ok) return preview;
  if (preview.patchedIndices.size === 0) return { ok: true };

  const sortedPatchedIndices = Array.from(preview.patchedIndices).sort((a, b) => a - b);
  const patchedPreviewOps = sortedPatchedIndices.map(i => mergedOpsCopy[i]);
  const contextOps = mergedOpsCopy.filter((_, i) => !preview.patchedIndices.has(i));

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

  return runCompiledPatchSpanDryRun(mergedOpsCopy, patchedPreviewOps, workspaceRoot, planMeta);
}

function validateFastPathModelGate(args, tPath, fastPathLabel) {
  const telemetry = detectModelTelemetryFromTranscript(tPath);
  if (args.bypass_model_gate !== true && telemetry && telemetry.modelFamily !== 'unknown') {
    const allowFastPathModel = Boolean(
      (telemetry.isHelium && (telemetry.effortTier === 'high' || telemetry.effortTier === 'xhigh' || telemetry.effortTier === 'unknown')) ||
      (telemetry.isNeon && (telemetry.effortTier === 'high' || telemetry.effortTier === 'unknown'))
    );
    if (!allowFastPathModel) {
      const errCode = telemetry.isCarbon
        ? 'BLOCKED_BY_CARBON_IN_EXECUTION_SENTRY'
        : ((telemetry.isNeon && telemetry.effortTier === 'xhigh')
          ? 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'
          : 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL');
      return {
        ok: false,
        telemetry,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${errCode}**: \`${fastPathLabel}\` permits "Gemini Helium (High)", "Gemini Helium (Extra)", or "Gemini 4 Neon (High)" only (active: "${telemetry.rawLabel}").`
          }]
        }
      };
    }
  }
  return { ok: true, telemetry };
}

function collectPlanSourceFiles(args, steps, diskPlanFile, planDiskText, workspaceRoot) {
  const sourceSet = new Set();
  const baseNames = new Set();
  const planDiskNorm = diskPlanFile ? path.resolve(diskPlanFile).replace(/\\/g, '/').toLowerCase() : '';
  const addFile = (rawF, allowBasenameDedupe = false) => {
    const clean = String(rawF || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
    if (!clean || QUICK_FIX_MINIFIED_FILE_REGEX.test(clean)) return;
    const baseLower = path.basename(clean).toLowerCase();
    if (baseLower === 'checksums.json') return;
    const absNorm = path.isAbsolute(clean)
      ? path.resolve(clean).replace(/\\/g, '/').toLowerCase()
      : path.resolve(workspaceRoot, clean).replace(/\\/g, '/').toLowerCase();
    if (planDiskNorm && absNorm === planDiskNorm) return;
    if (allowBasenameDedupe && !clean.includes('/') && baseNames.has(baseLower)) return;
    sourceSet.add(absNorm);
    baseNames.add(baseLower);
  };
  const planSource = String(planDiskText || '').trim() ? String(planDiskText) : (Array.isArray(steps) ? steps.join('\n') : '');
  const opMatches = Array.from(planSource.matchAll(/^\s*\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\s*[:|]\s*(?:EDIT|WRITE|CREATE|DELETE)\s*[:|\s]\s*([^\s|\]:#]+)/gim));
  for (const m of opMatches) addFile(m[1], false);
  const explicitAffected = (args.blast_radius && args.blast_radius.affected_files) || args.affected_files;
  if (Array.isArray(explicitAffected)) explicitAffected.forEach(f => addFile(f, false));
  if (opMatches.length === 0) {
    for (const sLine of (Array.isArray(steps) ? steps : [])) {
      (String(sLine || '').match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|mjs|cjs|ts|cs|sql|py|json)\b/gi) || []).forEach(sf => addFile(sf, true));
    }
  }
  return sourceSet;
}

function countPlanChangedLines(planDiskText, steps) {
  const src = String(planDiskText || '').trim() ? String(planDiskText) : (Array.isArray(steps) ? steps.join('\n') : '');
  const replaceBlockRx = /^[ \t]*<<<REPLACE[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*REPLACE>>>[ \t]*$/gm;
  const opHeaders = Array.from(src.matchAll(/^\s*\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\s*[:|][^\r\n]*/gim));
  if (opHeaders.length === 0) {
    const blocks = Array.from(src.matchAll(replaceBlockRx));
    return blocks.length === 0 ? -1 : blocks.reduce((acc, b) => acc + (b[1] ? b[1].split(/\r?\n/).length : 0), 0);
  }
  let total = 0;
  for (let i = 0; i < opHeaders.length; i++) {
    const hdr = opHeaders[i];
    const segStart = hdr.index;
    const rawNext = i + 1 < opHeaders.length ? opHeaders[i + 1].index : src.length;
    const nextStepM = src.slice(segStart + hdr[0].length, rawNext).match(/^\s*\[STEP_[0-9]+/im);
    const segment = src.slice(segStart, nextStepM ? segStart + hdr[0].length + nextStepM.index : rawNext);
    const blocks = Array.from(segment.matchAll(replaceBlockRx));
    if (blocks.length > 0) {
      total += blocks.reduce((acc, b) => acc + (b[1] ? b[1].split(/\r?\n/).length : 0), 0);
      continue;
    }
    const spanM = hdr[0].match(/^\s*\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\s*[:|][^\]]*?(?:#|:)L?(\d+)-L?(\d+)/i);
    if (!spanM) return -1;
    const start = parseInt(spanM[1], 10);
    const end = parseInt(spanM[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return -1;
    total += (end - start + 1);
  }
  return total;
}

function readLatestUserInputFromTranscript(transcriptPath) {
  if (!transcriptPath) return '';
  const candidatePath = preferCompactTranscriptPath(transcriptPath);
  if (!candidatePath || !fs.existsSync(candidatePath)) return '';
  try {
    const stat = fs.statSync(candidatePath);
    if (stat.size <= 0) return '';
    const tailSize = Math.min(stat.size, 262144);
    const buf = Buffer.alloc(tailSize);
    const fd = fs.openSync(candidatePath, 'r');
    try { fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize)); } finally { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (!t.startsWith('{')) continue;
      try {
        const obj = JSON.parse(t);
        if (!obj || obj.type === 'USER_SETTINGS_CHANGE') continue;
        if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
          let txt = String(obj.content || obj.text || '');
          const reqM = txt.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
          txt = (reqM ? reqM[1] : txt).replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
          if (txt) return txt;
        }
      } catch (parseErr) { void parseErr; }
    }
  } catch (err) { void err; }
  return '';
}

const _REMEDIATION_TEST_FILE_RX = /(?:^|\/)(?:tests?\/|__tests__\/|(?:test|spec)[._-][^/]*\.(?:js|mjs|cjs|ts|py)$|[^/]*[._-](?:tests?|specs?)\.(?:js|mjs|cjs|ts|py)$|verify\.js$)/i;

function isSmallXplanRemediationEligible(args, state, steps, diskPlanFile, planDiskText, workspaceRoot) {
  const isRemMode = Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE');
  if (!isRemMode || steps.length === 0 || steps.length > 3) return false;
  const allFiles = Array.from(collectPlanSourceFiles(args, steps, diskPlanFile, planDiskText, workspaceRoot));
  if (allFiles.length > 5) return false;
  const nonTestFiles = allFiles.filter((f) => !_REMEDIATION_TEST_FILE_RX.test(String(f).replace(/\\/g, '/')));
  return nonTestFiles.length <= 3;
}

function isSmallSameChatNeonFixEligible(args, state, steps, diskPlanFile, planDiskText, workspaceRoot, cplanTPath) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 2) return false;
  const sourceSet = collectPlanSourceFiles(args, steps, diskPlanFile, planDiskText, workspaceRoot);
  if (sourceSet.size < 1 || sourceSet.size > 2) return false;
  const changedLines = countPlanChangedLines(planDiskText, steps);
  if (changedLines < 0 || changedLines > 30 || !cplanTPath) return false;
  const liveTok = Number((scanTranscriptBloatTelemetry(cplanTPath) || {}).livePromptTokens || 0);
  if (!(liveTok > 0 && liveTok < 110000)) return false;
  const phase = String((state && state.workflow_phase) || '').toUpperCase();
  if (phase !== 'XPLAN_PASSED' && phase !== 'AWAITING_XPLAN' && phase !== 'XPLAN_REMEDIATE') {
    const latestUser = readLatestUserInputFromTranscript(cplanTPath);
    if (!latestUser || /(?:^|\s)\/?(?:cplan|nplan)\b/i.test(latestUser)) return false;
  }
  return true;
}

function validateNeonProfileIntentGate(ctx) {
  const { profile, args, state, steps, diskPlanFile, planDiskText, workspaceRoot, incomingConvId, activeOwnerConvId, committedFromDraft, committedDraftMeta, cplanTPath } = ctx;
  if (profile !== 'neon_high') return { ok: true };
  const priorWasNeonHigh = Boolean((state.plan && state.plan.executor_profile === 'neon_high') || state.last_authorised_profile === 'neon_high');
  const hasFailedStepHistory = Array.isArray(state.completed_steps) && state.completed_steps.some(s => s && s.status === 'FAILED');
  const isResumedLineage = Boolean(incomingConvId && activeOwnerConvId && incomingConvId !== activeOwnerConvId && isConversationLineageHandoff(incomingConvId, activeOwnerConvId));
  const isSmallRem = isSmallXplanRemediationEligible(args, state, steps, diskPlanFile, planDiskText, workspaceRoot);
  const isSmallSameChatFix = isSmallSameChatNeonFixEligible(args, state, steps, diskPlanFile, planDiskText, workspaceRoot, cplanTPath);
  const draftNeonCarryOver = Boolean(committedFromDraft && committedDraftMeta && committedDraftMeta.neonAuthorised === true);
  const allowCarryOver = Boolean(
    draftNeonCarryOver || isSmallRem || isSmallSameChatFix ||
    (priorWasNeonHigh && (args.preserve_progress === true || args.xplan_remediation === true || state.stage === 'AWAITING_APPROVAL' || state.workflow_phase === 'XPLAN_REMEDIATE' || hasFailedStepHistory || isResumedLineage))
  );
  const neonIntent = verifyExplicitNeonProfileIntent(cplanTPath, {
    allowStateCarryOver: allowCarryOver,
    lastAuthorisedProfile: state.last_authorised_profile,
    isReplan: Boolean(args.preserve_progress === true || hasFailedStepHistory || state.stage === 'AWAITING_APPROVAL'),
    xplanRemediation: Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE'),
    isResumed: isResumedLineage
  });
  if (!neonIntent.ok) {
    return { ok: false, errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_UNAUTHORISED_NEON_PROFILE**: Exclusive \`PROFILE: NEON_HIGH\` requires an explicit \`nplan\` or \`cplan neon\` directive in the active Stage 1 turns (${neonIntent.reason}).\n\n*Remediation*: Default \`cplan\` uses the balanced \`HELIUM\` profile. Either author with \`PROFILE: HELIUM\` or wait for the human operator to issue \`nplan\` or \`cplan neon\`.` }] } };
  }
  return { ok: true };
}

module.exports = {
  validatePatchOpEagerly,
  validateFastPathModelGate,
  isSmallXplanRemediationEligible,
  isSmallSameChatNeonFixEligible,
  validateNeonProfileIntentGate
};
