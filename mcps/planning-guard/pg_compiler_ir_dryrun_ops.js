/**
 * planning-guard v7.0.1 - L2 Compiler IR Dry-Run Operation Helpers (pg_compiler_ir_dryrun_ops.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { decodePipeAnchorToken } = require('./pg_compiler_tokens');
const {
  resolveSymbolOrTextAnchor,
  countSymbolAnchorMatches,
  checkJsBufferSyntaxInMemory,
  parsePatchBlockToTargetReplacement
} = require('./pg_compiler_anchors');

function normaliseDryRunOp(item, idx, isContextOnly, stepSeqCounter) {
  if (!item || typeof item !== 'object') return null;
  const sNum = Math.max(1, parseInt(String(item.step ?? item.stepNum ?? item.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
  const perStepIdx = (stepSeqCounter.get(sNum) || 0) + 1;
  stepSeqCounter.set(sNum, perStepIdx);
  const verb = String(item.verb || 'EDIT').toUpperCase();
  const file = String(item.file || item.targetFile || item.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const rawSeq = item.seq ?? item.opId ?? item.op_id ?? item.opCode ?? item.op_code;
  let canonicalSeq = rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim()
    ? String(rawSeq).replace(/^OP_/i, '').trim()
    : `${sNum}.${perStepIdx}`;
  if (!canonicalSeq.includes('.')) canonicalSeq = `${sNum}.${canonicalSeq}`;
  const locator = decodePipeAnchorToken(String(item.locator ?? item.anchor ?? item.anchorText ?? item.anchor_text ?? '').trim());
  let startLine = Number.isFinite(Number(item.startLine ?? item.start_line)) ? parseInt(item.startLine ?? item.start_line, 10) : null;
  let endLine = Number.isFinite(Number(item.endLine ?? item.end_line)) ? parseInt(item.endLine ?? item.end_line, 10) : startLine;
  if (!startLine && item.lines) {
    const lm = String(item.lines).trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
    if (lm) { startLine = parseInt(lm[1], 10); endLine = lm[2] ? parseInt(lm[2], 10) : startLine; }
  }
  let targetVal = item.target !== undefined ? item.target : item.old_text;
  let replacementVal = item.replacement !== undefined ? item.replacement : item.new_text;
  let patchParseError = false;
  if (targetVal === undefined && replacementVal === undefined && typeof item.patch === 'string' && item.patch.trim()) {
    const parsedPatch = parsePatchBlockToTargetReplacement(item.patch);
    if (parsedPatch) { targetVal = parsedPatch.target; replacementVal = parsedPatch.replacement; }
    else patchParseError = true;
  }
  return {
    idx, isContextOnly: Boolean(isContextOnly), stepNum: sNum, opCode: `OP_${canonicalSeq}`,
    verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
    file, locator, startLine, endLine, target: targetVal, replacement: replacementVal, patchParseError, content: item.content
  };
}

function resolveIrOpVirtualBuffer(relFile, wsAbs, virtualFileBuffers, fileContentCache) {
  const key = relFile.toLowerCase();
  if (virtualFileBuffers.has(key)) return virtualFileBuffers.get(key);
  if (fileContentCache.has(key)) return fileContentCache.get(key);
  if (!wsAbs) return null;
  const absPath = path.isAbsolute(relFile) ? path.resolve(relFile) : path.resolve(wsAbs, relFile);
  if (!fs.existsSync(absPath)) return null;
  try {
    const txt = fs.readFileSync(absPath, 'utf8');
    fileContentCache.set(key, txt);
    return txt;
  } catch (readErr) {
    void readErr;
    return null;
  }
}

function applyIrCreateOrWriteOp(op, fileKey, ctx) {
  ctx.deletedByStep.delete(fileKey);
  ctx.createdByStep.set(fileKey, op.stepNum);
  if (typeof op.content === 'string') {
    ctx.virtualFileBuffers.set(fileKey, op.content);
    if (!op.isContextOnly && /\.(?:js|cjs|mjs)$/i.test(op.file)) {
      ctx.syntaxCheckedCount++;
      const syn = checkJsBufferSyntaxInMemory(op.content, op.file);
      if (!syn.ok) {
        ctx.blockers.push({ code: 'PATCH_SYNTAX_ERROR', step: op.stepNum, op: op.opCode, file: op.file, detail: `In-memory JS syntax error on ${op.file}: ${syn.error}` });
      }
    }
  }
}

function applyIrDeleteOrRenameOp(op, fileKey, ctx) {
  ctx.deletedByStep.set(fileKey, op.stepNum);
  ctx.virtualFileBuffers.delete(fileKey);
  ctx.createdByStep.delete(fileKey);
  ctx.fileContentCache.delete(fileKey);
}

function checkIrLiteralAnchorAmbiguity(op, contentNoBom, ctx) {
  const hasUniqueInlineTarget = (() => {
    if (typeof op.target !== 'string' || !op.target.trim() || op.patchParseError) return false;
    const normC = contentNoBom.replace(/\r\n/g, '\n');
    const normT = op.target.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const firstT = normC.indexOf(normT);
    return firstT !== -1 && normC.indexOf(normT, firstT + 1) === -1;
  })();
  if (hasUniqueInlineTarget) return;
  if (!op.startLine) {
    const matchLines = [];
    let scanPos = contentNoBom.indexOf(op.locator);
    while (scanPos !== -1) { matchLines.push(contentNoBom.slice(0, scanPos).split(/\r?\n/).length); scanPos = contentNoBom.indexOf(op.locator, scanPos + 1); }
    const linePreview = matchLines.slice(0, 3).map(ln => `L${ln}`).join(', ');
    const moreText = matchLines.length > 3 ? ` (+${matchLines.length - 3} more)` : '';
    ctx.blockers.push({ code: 'AMBIGUOUS_ANCHOR', step: op.stepNum, op: op.opCode, file: op.file, anchor: op.locator, detail: `Literal anchor "${op.locator}" matches ${matchLines.length} locations in "${op.file}" (${linePreview}${moreText}) without disambiguating line bounds or a unique inline target.` });
    return;
  }
  const winStart = Math.max(1, op.startLine - 15), winEnd = (op.endLine || op.startLine) + 15;
  let idxPos = contentNoBom.indexOf(op.locator);
  const winMatchLines = [];
  while (idxPos !== -1) {
    const ln = contentNoBom.slice(0, idxPos).split(/\r?\n/).length;
    if (ln >= winStart && ln <= winEnd) winMatchLines.push(ln);
    idxPos = contentNoBom.indexOf(op.locator, idxPos + 1);
  }
  if (winMatchLines.length > 1) {
    const linePreview = winMatchLines.slice(0, 3).map(ln => `L${ln}`).join(', ');
    const moreText = winMatchLines.length > 3 ? ` (+${winMatchLines.length - 3} more)` : '';
    ctx.blockers.push({ code: 'AMBIGUOUS_ANCHOR', step: op.stepNum, op: op.opCode, file: op.file, anchor: op.locator, detail: `Literal anchor "${op.locator}" matched ${winMatchLines.length} times inside L${winStart}-L${winEnd} of "${op.file}" (${linePreview}${moreText}).` });
  } else if (winMatchLines.length === 0) {
    const resolved = resolveSymbolOrTextAnchor(contentNoBom, op.locator);
    ctx.warnings.push({ code: 'ANCHOR_OUT_OF_RANGE', step: op.stepNum, op: op.opCode, file: op.file, anchor: op.locator, detail: `Anchor "${op.locator}" found at L${resolved.line}, outside declared window L${winStart}-L${winEnd} in "${op.file}".` });
  }
}

function applyIrEditAnchorOrPatchOp(op, fileKey, content, ctx) {
  const lineCount = content.split(/\r?\n/).length;
  if (!op.isContextOnly && op.startLine && op.startLine > lineCount) {
    ctx.warnings.push({ code: 'LINE_OUT_OF_BOUNDS', step: op.stepNum, op: op.opCode, file: op.file, detail: `Declared startLine ${op.startLine} exceeds current line count ${lineCount} in ${op.file}.` });
  }
  if (!op.isContextOnly && op.locator) {
    const resolved = resolveSymbolOrTextAnchor(content, op.locator);
    if (!resolved.found) {
      ctx.blockers.push({ code: 'MISSING_ANCHOR', step: op.stepNum, op: op.opCode, file: op.file, anchor: op.locator, detail: `Anchor "${op.locator}" not found in "${op.file}".` });
    } else if (ctx.checkAnchorUniqueness) {
      if (op.locator.startsWith('@sym:')) {
        const symMatches = countSymbolAnchorMatches(content, op.locator.slice(5).trim());
        if (symMatches > 1 && !op.startLine) {
          ctx.blockers.push({ code: 'AMBIGUOUS_SYMBOL_ANCHOR', step: op.stepNum, op: op.opCode, file: op.file, anchor: op.locator, detail: `Symbol anchor "${op.locator}" matched ${symMatches} definitions in "${op.file}" without line bounds.` });
        }
      } else {
        const contentNoBom = content.replace(/^\uFEFF/, '');
        if (contentNoBom.indexOf(op.locator, resolved.pos + 1) !== -1) checkIrLiteralAnchorAmbiguity(op, contentNoBom, ctx);
      }
    }
  }
  if (op.patchParseError) {
    if (!op.isContextOnly) ctx.blockers.push({ code: 'PATCH_PARSE_ERROR', step: op.stepNum, op: op.opCode, file: op.file, detail: `Malformed op.patch block on "${op.file}": expected <<<REPLACE ... === ... REPLACE>>>.` });
    return;
  }
  if (typeof op.target !== 'string' || typeof op.replacement !== 'string') return;
  const hadBom = content.startsWith('\uFEFF');
  const normContent = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const normTarget = op.target.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const normReplacement = op.replacement.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const tPos = normContent.indexOf(normTarget);
  if (tPos === -1) {
    if (!op.isContextOnly) ctx.blockers.push({ code: 'PATCH_TARGET_NOT_FOUND', step: op.stepNum, op: op.opCode, file: op.file, detail: `Inline mechanical patch target slice not found in "${op.file}".` });
  } else if (normContent.indexOf(normTarget, tPos + 1) !== -1) {
    if (!op.isContextOnly) ctx.blockers.push({ code: 'AMBIGUOUS_PATCH_TARGET', step: op.stepNum, op: op.opCode, file: op.file, detail: `Inline mechanical patch target slice matches multiple locations in "${op.file}".` });
  } else {
    const patched = (hadBom ? '\uFEFF' : '') + normContent.slice(0, tPos) + normReplacement + normContent.slice(tPos + normTarget.length);
    ctx.virtualFileBuffers.set(fileKey, patched);
    if (!op.isContextOnly && /\.(?:js|cjs|mjs)$/i.test(op.file)) {
      ctx.syntaxCheckedCount++;
      const syn = checkJsBufferSyntaxInMemory(patched, op.file);
      if (!syn.ok) ctx.blockers.push({ code: 'PATCH_SYNTAX_ERROR', step: op.stepNum, op: op.opCode, file: op.file, detail: `In-memory JS syntax error after patch on ${op.file}: ${syn.error}` });
    }
  }
}

function validateVirtualJsBuffersSyntax(extPatches, ctx) {
  for (const p of extPatches) {
    if (!p || typeof p !== 'object') continue;
    const relF = String(p.relFile || p.file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const replRaw = p.replacementSlice ?? p.replacement;
    if (!relF || typeof p.targetSlice !== 'string' || typeof replRaw !== 'string') continue;
    const content = resolveIrOpVirtualBuffer(relF, ctx.wsAbs, ctx.virtualFileBuffers, ctx.fileContentCache);
    if (typeof content !== 'string') continue;
    const hadBom = content.startsWith('\uFEFF');
    const normContent = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const normTarget = p.targetSlice.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const normReplacement = replRaw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const tPos = normContent.indexOf(normTarget);
    if (tPos === -1) continue;
    if (normContent.indexOf(normTarget, tPos + 1) !== -1) {
      ctx.blockers.push({ code: 'AMBIGUOUS_PATCH_TARGET', step: Number(p.stepNum) || 1, op: String(p.opId || 'PATCH'), file: relF, detail: `Compiled patch target slice matches multiple locations in "${relF}".` });
      continue;
    }
    const patched = (hadBom ? '\uFEFF' : '') + normContent.slice(0, tPos) + normReplacement + normContent.slice(tPos + normTarget.length);
    ctx.virtualFileBuffers.set(relF.toLowerCase(), patched);
    if (/\.(?:js|cjs|mjs)$/i.test(relF)) {
      ctx.syntaxCheckedCount++;
      const syn = checkJsBufferSyntaxInMemory(patched, relF);
      if (!syn.ok) ctx.blockers.push({ code: 'PATCH_SYNTAX_ERROR', step: Number(p.stepNum) || 1, op: String(p.opId || 'PATCH'), file: relF, detail: `In-memory JS syntax error on compiled patch for ${relF}: ${syn.error}` });
    }
  }
}

module.exports = {
  normaliseDryRunOp,
  resolveIrOpVirtualBuffer,
  applyIrCreateOrWriteOp,
  applyIrEditAnchorOrPatchOp,
  applyIrDeleteOrRenameOp,
  validateVirtualJsBuffersSyntax
};
