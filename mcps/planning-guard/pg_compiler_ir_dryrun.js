/**
 * planning-guard v7.0.1 - L2 Compiler IR Dry-Run Orchestrator (pg_compiler_ir_dryrun.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  normaliseDryRunOp,
  resolveIrOpVirtualBuffer,
  applyIrCreateOrWriteOp,
  applyIrEditAnchorOrPatchOp,
  applyIrDeleteOrRenameOp,
  validateVirtualJsBuffersSyntax
} = require('./pg_compiler_ir_dryrun_ops');

function extractRawIrOps(irOps) {
  if (Array.isArray(irOps)) return irOps;
  if (irOps && typeof irOps === 'object' && Array.isArray(irOps.ir_ops || irOps.irOps || irOps.ops)) {
    return irOps.ir_ops || irOps.irOps || irOps.ops;
  }
  return [];
}

function groupAndValidateIrStepOps(irOps, opts) {
  const rawOps = extractRawIrOps(irOps);
  const stepSeqCounter = new Map();
  const contextRaw = Array.isArray(opts.contextOps) ? opts.contextOps : [];
  const contextNorm = contextRaw.map((item, idx) => normaliseDryRunOp(item, idx, true, stepSeqCounter)).filter(Boolean);
  const mainNorm = rawOps.map((item, idx) => normaliseDryRunOp(item, idx, false, stepSeqCounter)).filter(Boolean);
  const normOps = [...contextNorm, ...mainNorm].sort((a, b) =>
    (a.stepNum - b.stepNum) || (a.isContextOnly === b.isContextOnly ? (a.idx - b.idx) : (a.isContextOnly ? -1 : 1))
  );
  return { mainNorm, normOps };
}

function runSingleIrOpStep(op, ctx) {
  if (!op.file) {
    if (!op.isContextOnly) {
      ctx.blockers.push({ code: 'MISSING_TARGET_PATH', step: op.stepNum, op: op.opCode, file: '', detail: `Op ${op.opCode} has an empty target file path.` });
    }
    return;
  }
  const absPath = ctx.wsAbs ? (path.isAbsolute(op.file) ? path.resolve(op.file) : path.resolve(ctx.wsAbs, op.file)) : null;
  if (ctx.wsAbs && absPath) {
    const relCheck = path.relative(ctx.wsAbs, absPath);
    if ((relCheck.startsWith('..') || path.isAbsolute(relCheck)) && ctx.allowOutsideWorkspace !== true) {
      if (!op.isContextOnly) {
        ctx.blockers.push({ code: 'OUTSIDE_WORKSPACE_PATH', step: op.stepNum, op: op.opCode, file: op.file, detail: `Target path "${op.file}" escapes workspace root.` });
      }
      return;
    }
  }
  const fileKey = op.file.toLowerCase();
  const existsOnDisk = Boolean(absPath && fs.existsSync(absPath));
  const createdEarlier = ctx.createdByStep.has(fileKey) && ctx.createdByStep.get(fileKey) <= op.stepNum;
  const deletedEarlier = ctx.deletedByStep.has(fileKey) && ctx.deletedByStep.get(fileKey) <= op.stepNum;
  if (op.verb === 'CREATE' || op.verb === 'WRITE') {
    applyIrCreateOrWriteOp(op, fileKey, ctx);
    return;
  }
  if (deletedEarlier) {
    if (!op.isContextOnly) {
      ctx.blockers.push({
        code: 'DELETED_TARGET_FILE',
        step: op.stepNum,
        op: op.opCode,
        file: op.file,
        detail: `${op.verb} target "${op.file}" was deleted in an earlier operation (Step ${ctx.deletedByStep.get(fileKey)}).`
      });
    }
    return;
  }
  if (!existsOnDisk && !createdEarlier) {
    if (!op.isContextOnly) {
      ctx.blockers.push({
        code: 'MISSING_TARGET_FILE',
        step: op.stepNum,
        op: op.opCode,
        file: op.file,
        detail: `${op.verb} target "${op.file}" does not exist on disk and is not created by an earlier step.`
      });
    }
    return;
  }
  if (op.verb === 'DELETE') {
    applyIrDeleteOrRenameOp(op, fileKey, ctx);
    return;
  }
  const content = resolveIrOpVirtualBuffer(op.file, ctx.wsAbs, ctx.virtualFileBuffers, ctx.fileContentCache);
  if (typeof content !== 'string') return;
  applyIrEditAnchorOrPatchOp(op, fileKey, content, ctx);
}

function runIrStepSimulationLoop(normOps, ctx) {
  for (const op of normOps) {
    runSingleIrOpStep(op, ctx);
  }
}

function buildIrDryRunReport(ctx, checkedOps) {
  return {
    ok: ctx.blockers.length === 0,
    blockers: ctx.blockers,
    warnings: ctx.warnings,
    checkedOps,
    checkedFiles: ctx.fileContentCache.size,
    syntaxCheckedCount: ctx.syntaxCheckedCount
  };
}

function validateIrOpsDryRunInMemory(irOps, workspaceRoot, opts = {}) {
  const ctx = {
    wsAbs: workspaceRoot ? path.resolve(String(workspaceRoot)) : null,
    checkAnchorUniqueness: opts.checkAnchorUniqueness !== false,
    allowOutsideWorkspace: opts.allowOutsideWorkspace === true,
    blockers: [],
    warnings: [],
    fileContentCache: new Map(),
    virtualFileBuffers: new Map(),
    createdByStep: new Map(),
    deletedByStep: new Map(),
    syntaxCheckedCount: 0
  };
  const { mainNorm, normOps } = groupAndValidateIrStepOps(irOps, opts);
  runIrStepSimulationLoop(normOps, ctx);
  const extPatches = Array.isArray(opts.compiledPatches) ? opts.compiledPatches : [];
  validateVirtualJsBuffersSyntax(extPatches, ctx);
  return buildIrDryRunReport(ctx, mainNorm.length);
}

module.exports = {
  validateIrOpsDryRunInMemory
};
