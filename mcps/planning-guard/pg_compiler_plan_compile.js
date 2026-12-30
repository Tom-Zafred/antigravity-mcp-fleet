/**
 * planning-guard v7.0.1 - L2 Compiler Plan Orchestrator (pg_compiler_plan_compile.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { findVcsRootUpwards, readVcsStatusRaw } = require('./pg_state');
const { detectProfileFromPlanContent, normalizeVerifyCmd } = require('./pg_compiler_tokens');
const { simulateFplanDryRun } = require('./pg_compiler_fplan');
const {
  initCompiledStepBucket,
  parseCompiledMetaLine,
  parseCompiledStepDirectiveLine,
  parseAnirStepHeader,
  extractCompiledOpFields,
  resolveCompiledOpAnchorsAndTargets,
  parseTargetAnchorLine,
  finaliseCompiledStepDirectives
} = require('./pg_compiler_plan_steps');

const STEP_HEADER_RX = /^\s*(?:[-*+]|\d+\.|\#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b[^:]*?(?:\[([A-Z_ ]+)\])?/i;
const ANIR_STEP_RX = /^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i;
const ANCHOR_RX = /`?TARGET_ANCHOR`?\s*:\s*`([^`\n]+)`\s*\(?\s*in\s+`([^`\n]+)`\s*\)?/i;
const META_RX = /^\s*\[META(?:\s*:|\s*\|)\s*(.+)\]\s*$/i;
const STEP_TAG_RX = /^\s*\[(VERIFY|CONTRACT|ASSERT|COMPLETE|CMD|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)_(\d+)(?:\.(\d+))?\s*:\s*(.+)\]\s*;?\s*$/i;

function collectDirtyWorkspaceFilesForCompile(workspaceRoot, opts) {
  let inFlightModifiedSet = null;
  return (relPath) => {
    if (!opts || opts.preserveProgress !== true || !workspaceRoot) return false;
    if (inFlightModifiedSet === null) {
      inFlightModifiedSet = new Set();
      const vcs = readVcsStatusRaw(findVcsRootUpwards(workspaceRoot) || workspaceRoot);
      if (vcs && typeof vcs.rawStatus === 'string') {
        for (const rawLine of vcs.rawStatus.split(/\r?\n/)) {
          if (!rawLine || !rawLine.trim()) continue;
          const rel = vcs.isSvn
            ? rawLine.slice(8).trim()
            : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
          if (rel) inFlightModifiedSet.add(path.resolve(vcs.root, rel).toLowerCase().replace(/\\/g, '/'));
        }
      }
    }
    return inFlightModifiedSet.has(path.resolve(workspaceRoot, relPath).toLowerCase().replace(/\\/g, '/'));
  };
}

function createCachedStepFileReader(dryRun, executedSteps) {
  const fileCache = new Map();
  const readCachedDiskFile = (fullPath) => {
    if (fileCache.has(fullPath)) return fileCache.get(fullPath);
    if (!fs.existsSync(fullPath)) { fileCache.set(fullPath, null); return null; }
    try {
      const txt = fs.readFileSync(fullPath, 'utf8');
      fileCache.set(fullPath, txt);
      return txt;
    } catch (readErr) {
      void readErr;
      fileCache.set(fullPath, null);
      return null;
    }
  };
  return (fullPath, stepNum) => {
    const disk = readCachedDiskFile(fullPath);
    if (disk === null) return null;
    const resolvedFull = path.resolve(fullPath);
    const priorPatches = (dryRun.patches || []).filter(p =>
      !executedSteps.has(p.stepNum) &&
      p.stepNum < stepNum &&
      path.resolve(p.fullPath) === resolvedFull
    );
    if (priorPatches.length === 0) return disk;
    let cur = disk.replace(/\r\n/g, '\n');
    for (const p of priorPatches) {
      const sliceNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
      const idx = cur.indexOf(sliceNorm);
      if (idx !== -1) {
        cur = cur.slice(0, idx) + String(p.replacement || '').replace(/\r\n/g, '\n') + cur.slice(idx + sliceNorm.length);
      }
    }
    return cur;
  };
}

function parsePlanBodyIntoSteps(lines, state, ctx) {
  let inReplaceBlock = false;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^\s*<<<REPLACE\s*$/.test(line)) { inReplaceBlock = true; continue; }
    if (/^\s*REPLACE>>>\s*$/.test(line)) { inReplaceBlock = false; continue; }
    if (inReplaceBlock) continue;
    const metaM = line.match(META_RX);
    if (metaM) { parseCompiledMetaLine(metaM[1], state); continue; }
    const stTagM = line.match(STEP_TAG_RX);
    if (stTagM) { parseCompiledStepDirectiveLine(stTagM, state); continue; }
    const asm = line.match(ANIR_STEP_RX);
    if (asm) { parseAnirStepHeader(asm, state, ctx); continue; }
    const sm = line.match(STEP_HEADER_RX);
    if (sm) {
      state.currentStepNum = parseInt(sm[1], 10);
      const tag = sm[2] ? sm[2].toUpperCase().replace(/\s+/g, '_') : '';
      if (tag === 'EXECUTED' || tag === 'COMPLETED') ctx.executedSteps.add(state.currentStepNum);
    }
    const opFields = extractCompiledOpFields(line);
    if (opFields) resolveCompiledOpAnchorsAndTargets(opFields, state, ctx);
    const ancMatch = line.match(ANCHOR_RX);
    if (ancMatch) parseTargetAnchorLine(ancMatch, state, ctx);
  }
}

function attachFplanSimulationAndMetadata(state, planVersion, profile, verifyCmd, dryRun, patchCoverage) {
  return {
    planVersion,
    ops: state.ops,
    opMetaList: state.opMetaList,
    patchCoverage,
    stepOps: state.stepOps,
    stepDeps: state.stepDeps,
    stepVerifyCmds: state.stepVerifyCmds,
    stepContracts: state.stepContracts,
    stepAsserts: state.stepAsserts,
    stepMachineAsserts: state.stepMachineAsserts,
    stepCompleteFlags: state.stepCompleteFlags,
    stepCmds: state.stepCmds,
    stepCalls: state.stepCalls,
    stepProbes: state.stepProbes,
    stepHygiene: state.stepHygiene,
    stepSweeps: state.stepSweeps,
    stepPostChecks: state.stepPostChecks,
    stepNoCollisions: state.stepNoCollisions,
    stepFastVerify: state.stepFastVerify,
    metaBump: state.metaBump,
    deferGistSync: state.deferGistSync,
    createdByStep: Object.fromEntries(state.createdByStep),
    explicitOpSteps: state.explicitOpSteps,
    anchorErrors: state.anchorErrors,
    profile,
    verifyCmd,
    patches: dryRun.patches
  };
}

function compilePlanToAnir(mdText, workspaceRoot, completedStepNums = new Set(), opts = {}) {
  const state = initCompiledStepBucket();
  const verMatch = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(4\.[012]|5\.0)|[^\]]*\bVER:\s*(4\.[012]|5\.0))\b/i);
  const planVersion = verMatch ? (verMatch[1] || verMatch[2]) : '4.0';
  const executedSteps = new Set(completedStepNums);
  const profile = detectProfileFromPlanContent(mdText);
  const hasReplaceBlocks = /^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/m.test(String(mdText || ''));
  const needsDryRun = profile === 'flash_handoff' || hasReplaceBlocks;
  const dryRun = needsDryRun
    ? simulateFplanDryRun(mdText, workspaceRoot, profile || 'helium', executedSteps, (opts && (opts.irOps || opts.ir_ops)) || null)
    : { ok: true, errors: [], patches: [], memFiles: new Map() };
  if (!dryRun.ok) state.anchorErrors.push(...dryRun.errors);
  const vcMatch = String(mdText || '').replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '').match(/\bVERIFY_CMD:\s*([^|\]\r\n]+)/i);
  const verifyCmd = vcMatch ? normalizeVerifyCmd(vcMatch[1]) : null;
  const ctx = {
    workspaceRoot,
    executedSteps,
    patches: dryRun.patches,
    isFileInFlightMutated: collectDirtyWorkspaceFilesForCompile(workspaceRoot, opts),
    getFileContentAtStep: createCachedStepFileReader(dryRun, executedSteps)
  };
  parsePlanBodyIntoSteps(String(mdText || '').split(/\r?\n/), state, ctx);
  const patchCoverage = finaliseCompiledStepDirectives(state);
  return attachFplanSimulationAndMetadata(state, planVersion, profile, verifyCmd, dryRun, patchCoverage);
}

module.exports = {
  compilePlanToAnir
};
