/**
 * planning-guard v7.0.1 - L2 Compiler Fplan Dry-Run Simulator & Step File Counter (pg_compiler_fplan.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  PATCH_SLICE_MAX_LINES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles
} = require('./pg_state');
const pgVerifier = require('./pg_verifier');
const { stripBlindspotSections } = require('./pg_compiler_tokens');
const { parsePatchBlockToTargetReplacement } = require('./pg_compiler_anchors');

function countStepCodeFilesExcludingCompanions(matchedFiles = []) {
  const uniqueEntries = new Map();
  for (const raw of (matchedFiles || [])) {
    const norm = String(raw || '').trim().replace(/\\/g, '/');
    if (!norm) continue;
    const baseKey = path.basename(norm).toLowerCase();
    if (!uniqueEntries.has(baseKey)) uniqueEntries.set(baseKey, { norm, normKey: norm.toLowerCase(), baseKey });
  }
  const nonMinEntries = new Map(), minEntries = [], checksumCompanions = [];
  for (const item of uniqueEntries.values()) {
    if (QUICK_FIX_MINIFIED_FILE_REGEX.test(item.baseKey)) minEntries.push(item);
    else if (item.baseKey === 'checksums.json') checksumCompanions.push(item);
    else nonMinEntries.set(item.baseKey, item);
  }
  const result = new Set(nonMinEntries.keys());
  for (const minItem of minEntries) {
    const hasPairedSource = resolveCompanionBundleSiblings(minItem.norm).some(sib => {
      const paired = nonMinEntries.get(path.basename(sib).toLowerCase());
      if (!paired) return false;
      const minDir = minItem.normKey.includes('/') ? path.dirname(minItem.normKey) : '';
      const srcDir = paired.normKey.includes('/') ? path.dirname(paired.normKey) : '';
      return !minDir || !srcDir || minDir === srcDir;
    });
    if (!hasPairedSource) result.add(minItem.baseKey);
  }
  for (const chkItem of checksumCompanions) {
    const chkDir = chkItem.normKey.includes('/') ? path.dirname(chkItem.normKey) : '';
    const hasPairedPkgFile = Array.from(nonMinEntries.values()).some(paired => {
      if (resolvePackageCompanionFiles(paired.norm).some(c => c.toLowerCase() === chkItem.normKey)) return true;
      const srcDir = paired.normKey.includes('/') ? path.dirname(paired.normKey) : '';
      return !chkDir || !srcDir || chkDir === srcDir;
    });
    if (!hasPairedPkgFile) result.add(chkItem.baseKey);
  }
  return result;
}

function stripOuterDirectiveBackticks(rawVal) {
  const trimmed = String(rawVal || '').trim();
  return (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`') && !trimmed.slice(1, -1).includes('`'))
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function escapeRxLiteral(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getPriorLineShift(fileLineEdits, fullPathKey, declaredOrigLine) {
  const edits = fileLineEdits.get(fullPathKey);
  if (!edits || edits.length === 0) return 0;
  let total = 0;
  for (const ed of edits) if (ed.origLine < declaredOrigLine) total += ed.delta;
  return total;
}

function mapCurrentToOrigLine(fileLineEdits, fullPathKey, currLine) {
  const edits = fileLineEdits.get(fullPathKey);
  if (!edits || edits.length === 0) return currLine;
  const sorted = edits.slice().sort((a, b) => a.origLine - b.origLine);
  let shift = 0;
  for (const ed of sorted) {
    if (ed.origLine + shift < currLine) shift += ed.delta;
    else break;
  }
  return Math.max(1, currLine - shift);
}

function buildSeedCreatesByStep(seedIrOps, workspaceRoot) {
  const map = new Map();
  if (!Array.isArray(seedIrOps)) return map;
  for (const op of seedIrOps) {
    if (!op || typeof op !== 'object') continue;
    const verb = String(op.verb || 'EDIT').toUpperCase();
    if ((verb !== 'CREATE' && verb !== 'WRITE') || typeof op.content !== 'string') continue;
    const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/');
    if (!relFile) continue;
    const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
    const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
    if (!map.has(sNum)) map.set(sNum, []);
    map.get(sNum).push({ fullPath, content: op.content });
  }
  return map;
}

function initFplanBlockState(cleanBlk) {
  const defaultFileM = cleanBlk.match(/\bFILE:\s*`?([^\s|\]`]+)`?/i)
    || cleanBlk.match(/\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE|CREATE)\s+`?([^\s\]#|`]+)`?/i)
    || cleanBlk.match(/\[ISA_OP\|[0-9.]+\|S\d+\|(?:EDIT|WRITE|CREATE)\|([^|\]\s]+)/i);
  const defaultOpM = cleanBlk.match(/\[OP_([0-9.]+)\s*:([^\]]*)\]/i)
    || cleanBlk.match(/\[ISA_OP\|([0-9.]+)\|([^\]]*)\]/i);
  const state = {
    activeRelFile: defaultFileM ? defaultFileM[1].trim() : null,
    activeOpId: defaultOpM ? `OP_${defaultOpM[1]}` : null,
    activeOpStartLine: null,
    activeOpEndLine: null,
    activeAllowLargeRefactor: false
  };
  if (defaultOpM) {
    const defLr = defaultOpM[2].match(/(?:#|\|)L(\d+)(?:-L?(\d+))?/i);
    if (defLr) {
      state.activeOpStartLine = parseInt(defLr[1], 10);
      state.activeOpEndLine = parseInt(defLr[2] || defLr[1], 10);
    }
    state.activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(defaultOpM[2]);
  }
  return state;
}

function updateFplanSegmentState(seg, state) {
  const segFileMatches = Array.from(seg.matchAll(/(?:\bFILE:\s*`?([^\s|\]`]+)`?|\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE|CREATE)\s+`?([^\s\]#|`]+)`?|\[ISA_OP\|[0-9.]+\|S\d+\|(?:EDIT|WRITE|CREATE)\|([^|\]\s]+))/gi));
  if (segFileMatches.length > 0) {
    const lastFM = segFileMatches[segFileMatches.length - 1];
    state.activeRelFile = (lastFM[1] || lastFM[2] || lastFM[3]).trim();
  }
  const segOpMatches = Array.from(seg.matchAll(/(?:\[OP_([0-9.]+)\s*:([^\]]*)\]|\[ISA_OP\|([0-9.]+)\|([^\]]*)\])/gi));
  if (segOpMatches.length > 0) {
    const lastOp = segOpMatches[segOpMatches.length - 1];
    state.activeOpId = `OP_${lastOp[1] || lastOp[3]}`;
    const opBody = lastOp[2] || lastOp[4] || '';
    const lrM = opBody.match(/(?:#|\|)L(\d+)(?:-L?(\d+))?/i);
    state.activeOpStartLine = lrM ? parseInt(lrM[1], 10) : null;
    state.activeOpEndLine = lrM ? parseInt(lrM[2] || lrM[1], 10) : null;
    state.activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(opBody);
  } else if (segFileMatches.length > 0) {
    state.activeOpStartLine = null;
    state.activeOpEndLine = null;
    state.activeAllowLargeRefactor = false;
  }
}

function resolveFplanSliceBounds(norm, isDualBlock, parsedDual, tStart, tEnd, state, full, fileLineEdits, stepNum, replacementNorm) {
  const relFile = state.activeRelFile;
  if (isDualBlock) {
    const exactTargetNorm = parsedDual.target.replace(/\r\n/g, '\n');
    const sIdx = norm.indexOf(exactTargetNorm);
    if (sIdx === -1) return { error: `Step ${stepNum}: exact <<<REPLACE target not found in ${relFile}` };
    return { sIdx, sliceEndPos: sIdx + exactTargetNorm.length, slice: exactTargetNorm };
  }
  const rawStartIdx = norm.indexOf(tStart);
  if (rawStartIdx === -1) return { error: `Step ${stepNum}: TARGET_START "${tStart}" not found in ${relFile}` };
  let eIdx = -1;
  if (tEnd === tStart) {
    eIdx = rawStartIdx + tStart.length;
  } else {
    const endPositions = [];
    let endScan = rawStartIdx + tStart.length;
    while (endPositions.length < 5000) {
      const pos = norm.indexOf(tEnd, endScan);
      if (pos === -1) break;
      endPositions.push(pos);
      endScan = pos + Math.max(1, tEnd.length);
    }
    if (endPositions.length > 0) {
      if (endPositions.length > 1 && Number.isInteger(state.activeOpEndLine) && state.activeOpEndLine > 0) {
        const expectedEndLine = state.activeOpEndLine + getPriorLineShift(fileLineEdits, full, state.activeOpEndLine);
        eIdx = endPositions.reduce((best, pos) => {
          const dBest = Math.abs(norm.slice(0, best + tEnd.length).split('\n').length - expectedEndLine);
          const dPos = Math.abs(norm.slice(0, pos + tEnd.length).split('\n').length - expectedEndLine);
          return dPos < dBest ? pos : best;
        }, endPositions[0]);
      } else eIdx = endPositions[0];
    }
  }
  if (eIdx === -1) return { error: `Step ${stepNum}: TARGET_END "${tEnd}" not found in ${relFile}` };
  const lineStartPos = norm.lastIndexOf('\n', rawStartIdx) + 1;
  const leadingBeforeStart = norm.slice(lineStartPos, rawStartIdx);
  const sIdx = (leadingBeforeStart.length > 0 && /^[ \t]+$/.test(leadingBeforeStart) && /^[ \t]/.test(replacementNorm)) ? lineStartPos : rawStartIdx;
  const sliceEndPos = tEnd === tStart ? eIdx : eIdx + tEnd.length;
  return { sIdx, sliceEndPos, slice: norm.slice(sIdx, sliceEndPos) };
}

function validateFplanSliceCollisions(norm, sliceInfo, isDualBlock, tStart, tEnd, state, full, fileLineEdits, stepNum, replacementNorm) {
  const { sIdx, sliceEndPos, slice } = sliceInfo;
  const relFile = state.activeRelFile;
  const sliceStartLine = norm.slice(0, sIdx).split('\n').length;
  const sliceEndLine = norm.slice(0, sliceEndPos).split('\n').length;
  const sliceLineSpan = sliceEndLine - sliceStartLine + 1;
  const opTag = state.activeOpId || 'PATCH';
  if (!isDualBlock && !state.activeAllowLargeRefactor) {
    const nextStartIdx = tEnd !== tStart ? norm.indexOf(tStart, sIdx + tStart.length) : -1;
    if (nextStartIdx !== -1 && nextStartIdx < sliceEndPos - tEnd.length) {
      return { error: `Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" occurs again inside matched slice (#L${sliceStartLine}-L${sliceEndLine}) in ${relFile}; matched an earlier occurrence. Disambiguate TARGET_START.` };
    }
    if (Number.isInteger(state.activeOpStartLine) && state.activeOpStartLine > 0) {
      const expectedStartLine = state.activeOpStartLine + getPriorLineShift(fileLineEdits, full, state.activeOpStartLine);
      const startPositions = [];
      let scanPos = 0;
      while (startPositions.length < 20) {
        const found = norm.indexOf(tStart, scanPos);
        if (found === -1) break;
        startPositions.push(found);
        scanPos = found + Math.max(1, tStart.length);
      }
      if (startPositions.length > 1 && Math.abs(sliceStartLine - expectedStartLine) > 80) {
        const firstDist = Math.abs(sliceStartLine - expectedStartLine);
        const closerPos = startPositions.slice(1).find(p => Math.abs(norm.slice(0, p).split('\n').length - expectedStartLine) < firstDist);
        if (closerPos !== undefined) {
          const closerLine = norm.slice(0, closerPos).split('\n').length;
          return { error: `Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" matched earlier occurrence at #L${sliceStartLine} instead of declared #L${state.activeOpStartLine} (closer match at #L${closerLine}) in ${relFile}. Disambiguate TARGET_START.` };
        }
      }
    }
  }
  if (!state.activeAllowLargeRefactor && sliceLineSpan > PATCH_SLICE_MAX_LINES) {
    return { error: `Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled TARGET_START..TARGET_END slice spans ${sliceLineSpan} lines (#L${sliceStartLine}-L${sliceEndLine}, >${PATCH_SLICE_MAX_LINES} ceiling) in ${relFile}. Narrow TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.` };
  }
  if (!state.activeAllowLargeRefactor && sliceLineSpan > 1) {
    const droppedBoundaries = [];
    for (const rawLn of slice.split('\n').slice(1)) {
      const caseM = rawLn.match(/^\s*case\s+(['"`][^'"`\r\n]+['"`]|\d+)\s*:/);
      if (caseM) {
        if (!new RegExp(`^\\s*case\\s+${escapeRxLiteral(caseM[1])}\\s*:`, 'm').test(replacementNorm)) droppedBoundaries.push(`case ${caseM[1]}:`);
        continue;
      }
      const symM = rawLn.match(/^(?:export\s+)?(?:async\s+)?(function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
      if (symM && !new RegExp(`\\b${symM[1]}\\s+${escapeRxLiteral(symM[2])}\\b`).test(replacementNorm)) droppedBoundaries.push(`${symM[1]} ${symM[2]}`);
    }
    if (droppedBoundaries.length > 0) {
      return { error: `Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled slice (#L${sliceStartLine}-L${sliceEndLine}) in ${relFile} drops interior handler/symbol boundary (${droppedBoundaries.slice(0, 3).join(', ')}); verify TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.` };
    }
  }
  return { sliceStartLine, sliceEndLine, sliceLineSpan };
}

function stripOpSpecAndAnchorProse(txt) {
  const segRx = /\|\s*(?:SPEC|ANCHOR)\s*[:=][\s\S]*?(?=\s*\|\s*(?:SPEC|ANCHOR|SHA256|TARGET_START|TARGET_END|FILE|MODEL|VERIFY|ASSERT|ALLOW_LARGE_REFACTOR|STATUS|CONTRACT|HYGIENE|SWEEP|NO_COLLISION|POST_CHECK|DEPS)\s*[:=\]|]|\s*;;|\s*\](?=\s*\[|\s*$)|$)/gi;
  return String(txt || '').split(/\r?\n/).map((line) => {
    if (!/(?:\[OP_[0-9.]+|\bOP_[0-9.]+\s*:|\[ISA_OP\|)/i.test(line)) return line;
    return line.replace(segRx, '');
  }).join('\n');
}

function processFplanReplaceMatch(repM, seg, state, stepNum, stepExecDone, ctx) {
  updateFplanSegmentState(seg, state);
  const tsMatches = Array.from(seg.matchAll(/TARGET_START:[ \t]*([^\r\n]+)/gi));
  const teMatches = Array.from(seg.matchAll(/TARGET_END:[ \t]*([^\r\n]+)/gi));
  const parsedDual = parsePatchBlockToTargetReplacement(repM[0]);
  const tStart = tsMatches.length > 0 ? stripOuterDirectiveBackticks(tsMatches[tsMatches.length - 1][1]) : '';
  const tEnd = teMatches.length > 0 ? stripOuterDirectiveBackticks(teMatches[teMatches.length - 1][1]) : tStart;
  const isDualBlock = Boolean(parsedDual && typeof parsedDual.target === 'string' && parsedDual.target.length > 0 && (tsMatches.length === 0 || parsedDual.target.replace(/\r\n/g, '\n').includes(tStart.replace(/\r\n/g, '\n'))));
  if (!state.activeRelFile) return;
  if (!isDualBlock && tsMatches.length === 0) {
    ctx.errors.push(`Step ${stepNum} (${state.activeOpId || 'PATCH'}) (BLOCKED_BY_MALFORMED_REPLACE_BLOCK): <<<REPLACE block for ${state.activeRelFile} has neither === separator nor TARGET_START directive.`);
    return;
  }
  const full = ctx.workspaceRoot ? path.resolve(ctx.workspaceRoot, state.activeRelFile) : path.resolve(state.activeRelFile);
  const replacementNorm = (isDualBlock ? parsedDual.replacement : repM[1]).replace(/\r\n/g, '\n');
  if (stepExecDone) {
    const doneSlice = isDualBlock ? parsedDual.target.replace(/\r\n/g, '\n') : tStart;
    const expectedSha256 = crypto.createHash('sha256').update(doneSlice, 'utf8').digest('hex').slice(0, 12);
    ctx.patches.push({ stepNum, opId: state.activeOpId, relFile: state.activeRelFile, fullPath: full, targetSlice: doneSlice, replacement: replacementNorm, expectedSha256 });
    return;
  }
  if (!ctx.memFiles.has(full) && !fs.existsSync(full)) { ctx.errors.push(`Step ${stepNum}: target file not found (${state.activeRelFile})`); return; }
  const raw = ctx.memFiles.has(full) ? ctx.memFiles.get(full) : fs.readFileSync(full, 'utf8');
  const hasBom = raw.charCodeAt(0) === 0xFEFF, eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
  const sliceInfo = resolveFplanSliceBounds(norm, isDualBlock, parsedDual, tStart, tEnd, state, full, ctx.fileLineEdits, stepNum, replacementNorm);
  if (sliceInfo.error) { ctx.errors.push(sliceInfo.error); return; }
  const count = norm.split(sliceInfo.slice).length - 1;
  if (count !== 1) { ctx.errors.push(`Step ${stepNum} (BLOCKED_BY_NON_UNIQUE_TARGET): slice count=${count} in ${state.activeRelFile}`); return; }
  const colInfo = validateFplanSliceCollisions(norm, sliceInfo, isDualBlock, tStart, tEnd, state, full, ctx.fileLineEdits, stepNum, replacementNorm);
  if (colInfo.error) { ctx.errors.push(colInfo.error); return; }
  const nextNorm = norm.slice(0, sliceInfo.sIdx) + replacementNorm + norm.slice(sliceInfo.sIdx + sliceInfo.slice.length);
  const lineDelta = replacementNorm.split('\n').length - sliceInfo.slice.split('\n').length;
  if (lineDelta !== 0) {
    if (!ctx.fileLineEdits.has(full)) ctx.fileLineEdits.set(full, []);
    ctx.fileLineEdits.get(full).push({ origLine: mapCurrentToOrigLine(ctx.fileLineEdits, full, colInfo.sliceStartLine), delta: lineDelta });
  }
  ctx.memFiles.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
  const expectedSha256 = crypto.createHash('sha256').update(sliceInfo.slice, 'utf8').digest('hex').slice(0, 12);
  ctx.patches.push({ stepNum, opId: state.activeOpId, relFile: state.activeRelFile, fullPath: full, targetSlice: sliceInfo.slice, replacement: replacementNorm, sliceStartLine: colInfo.sliceStartLine, sliceEndLine: colInfo.sliceEndLine, sliceLineSpan: colInfo.sliceLineSpan, expectedSha256 });
}

function simulateFplanDryRun(mdText, workspaceRoot, profile = 'flash_handoff', executedSteps = new Set(), seedIrOps = null) {
  const ctx = { errors: [], patches: [], memFiles: new Map(), fileLineEdits: new Map(), workspaceRoot };
  const stepBlocks = String(mdText || '').split(/(?=^\s*\[STEP_\d+\b|^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+\d+\b)/m);
  const seedCreatesByStep = buildSeedCreatesByStep(seedIrOps, workspaceRoot);
  const appliedSeedSteps = new Set();
  for (const blk of stepBlocks) {
    const sm = blk.match(/^\s*(?:\[STEP_(\d+)\b|(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b)/i);
    if (!sm) continue;
    const stepNum = parseInt(sm[1] || sm[2], 10);
    if (seedCreatesByStep.size > 0) {
      const pending = Array.from(seedCreatesByStep.keys()).filter(s => s <= stepNum && !appliedSeedSteps.has(s)).sort((a, b) => a - b);
      for (const s of pending) { appliedSeedSteps.add(s); for (const item of seedCreatesByStep.get(s)) ctx.memFiles.set(item.fullPath, item.content); }
    }
    const stepExecDone = (executedSteps instanceof Set && executedSteps.has(stepNum)) || /\[\s*(?:EXECUTED|COMPLETED)\s*\]/i.test(blk.split(/\r?\n/)[0]);
    const cleanBlk = stripBlindspotSections(blk);
    const nonReplaceText = stripOpSpecAndAnchorProse(
      cleanBlk
        .replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '')
        .replace(/^\s*\[(?:VERIFY|COMPLETE|CMD|CONTRACT|ASSERT|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)_[^\]]*\]\s*$/gim, '')
    );
    const codeFiles = countStepCodeFilesExcludingCompanions(nonReplaceText.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []);
    if (profile === 'flash_handoff' && codeFiles.size > 1) ctx.errors.push(`Step ${stepNum} (BLOCKED_BY_FPLAN_MULTI_FILE): fplan requires <=1 code file/step (found ${codeFiles.size})`);
    else if ((profile === 'helium' || profile === 'helium_high' || profile === 'helium_xhigh' || profile === 'hydrogen' || profile === 'neon_high') && codeFiles.size > 3) ctx.errors.push(`Step ${stepNum} (BLOCKED_BY_STEP_SIZING_GATE): ${profile} requires <=3 code files/step (found ${codeFiles.size})`);
    const state = initFplanBlockState(cleanBlk);
    const repRx = /^[ \t]*<<<REPLACE[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*REPLACE>>>[ \t]*$/gm;
    let repM, lastEndIdx = 0;
    while ((repM = repRx.exec(cleanBlk)) !== null) {
      processFplanReplaceMatch(repM, cleanBlk.slice(lastEndIdx, repM.index), state, stepNum, stepExecDone, ctx);
      lastEndIdx = repRx.lastIndex;
    }
  }
  if (ctx.memFiles.size > 0) {
    const syntaxCheck = pgVerifier.validatePatchedBuffersSyntax(ctx.memFiles, workspaceRoot);
    if (!syntaxCheck.ok) ctx.errors.push(...syntaxCheck.errors);
  }
  return { ok: ctx.errors.length === 0, errors: ctx.errors, patches: ctx.patches, memFiles: ctx.memFiles };
}

module.exports = {
  countStepCodeFilesExcludingCompanions,
  stripOpSpecAndAnchorProse,
  simulateFplanDryRun
};
