/**
 * planning-guard v7.0.1 - L2 Compiler Disk Target Pre-Loader (pg_compiler_preload.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  NEXT_STEP_CONTEXT_MAX_BYTES,
  NEXT_STEP_CONTEXT_MAX_LINES
} = require('./pg_state');
const { decodePipeAnchorToken } = require('./pg_compiler_tokens');
const { resolveSymbolOrTextAnchor } = require('./pg_compiler_anchors');

function parseOpLineRangeFallback(item) {
  if (item && typeof item === 'object') {
    const verb = String(item.verb || 'EDIT').toUpperCase();
    if (verb === 'DELETE') return null;
    const relFile = String(item.relFile || item.file || item.targetFile || item.target_file || '').trim().replace(/\\/g, '/');
    let startLine = Number.isFinite(Number(item.startLine ?? item.start_line)) ? parseInt(item.startLine ?? item.start_line, 10) : null;
    let endLine = Number.isFinite(Number(item.endLine ?? item.end_line)) ? parseInt(item.endLine ?? item.end_line, 10) : startLine;
    if (!startLine && item.lines) {
      const lm = String(item.lines).trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
      if (lm) {
        startLine = parseInt(lm[1], 10);
        endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
      }
    }
    if (!relFile || !Number.isInteger(startLine) || startLine < 1) return null;
    const rawId = item.opId ?? item.seq ?? item.opCode ?? item.op_code ?? '';
    const opId = rawId ? (String(rawId).toUpperCase().startsWith('OP_') ? String(rawId).toUpperCase() : `OP_${rawId}`) : null;
    return {
      opId,
      relFile,
      startLine,
      endLine: Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine
    };
  }
  const raw = String(item || '').trim();
  if (!raw) return null;
  let opId = null, relFile = '', startLine = NaN, endLine = NaN;
  let m = raw.match(/^\[OP_([^:\]]+):EDIT:([^\]]+?):#L(\d+)(?:-L?(\d+))?\]$/i);
  if (m) {
    opId = `OP_${m[1].toUpperCase()}`;
    relFile = m[2].trim();
    startLine = parseInt(m[3], 10);
    endLine = m[4] ? parseInt(m[4], 10) : startLine;
  } else {
    m = raw.match(/^\[OP_([^:\s\]]+):\s*EDIT\s+([^\s|\]]+)\s+#L(\d+)(?:-L?(\d+))?(?:\s*\||\s*\])/i);
    if (m) {
      opId = `OP_${m[1].toUpperCase()}`;
      relFile = m[2].trim();
      startLine = parseInt(m[3], 10);
      endLine = m[4] ? parseInt(m[4], 10) : startLine;
    } else {
      m = raw.match(/^\[OP_([^|\]]+)\|EDIT\|([^|\]]+)\|(?:[^|\]]*\|)?L(\d+)(?:-L?(\d+))?(?:\||])/i);
      if (m) {
        opId = `OP_${m[1].replace(/^OP_/i, '').toUpperCase()}`;
        relFile = m[2].trim();
        startLine = parseInt(m[3], 10);
        endLine = m[4] ? parseInt(m[4], 10) : startLine;
      }
    }
  }
  if (!relFile || !Number.isInteger(startLine) || startLine < 1) return null;
  return {
    opId,
    relFile,
    startLine,
    endLine: Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine
  };
}

function collectPreloadOpRanges(stepOps, opts) {
  const opLineRangesByFile = new Map();
  const register = (parsed) => {
    if (!parsed || !parsed.relFile || !Number.isInteger(parsed.startLine)) return;
    const normKey = parsed.relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!opLineRangesByFile.has(normKey)) opLineRangesByFile.set(normKey, []);
    const list = opLineRangesByFile.get(normKey);
    const eLineNum = Number.isInteger(parsed.endLine) && parsed.endLine >= parsed.startLine ? parsed.endLine : parsed.startLine;
    if (!list.some(r => r.startLine === parsed.startLine && r.endLine === eLineNum)) {
      list.push({ startLine: parsed.startLine, endLine: eLineNum });
    }
  };
  for (const item of stepOps) register(parseOpLineRangeFallback(item));
  if (opts && Array.isArray(opts.opLineRanges)) {
    for (const extra of opts.opLineRanges) register(parseOpLineRangeFallback(extra));
  }
  return opLineRangesByFile;
}

function loadPreloadFileLines(relFile, workspaceRoot, fileCache) {
  const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
  const key = fullPath.replace(/\\/g, '/').toLowerCase();
  if (fileCache.has(key)) return fileCache.get(key);
  if (!fs.existsSync(fullPath)) {
    fileCache.set(key, null);
    return null;
  }
  try {
    const content = fs.readFileSync(fullPath, 'utf8');
    const data = { content, lines: content.split(/\r?\n/) };
    fileCache.set(key, data);
    return data;
  } catch (readErr) {
    void readErr;
    fileCache.set(key, null);
    return null;
  }
}

function recordCachedSlice(ctx, normRel, relFile, sLine, eLine, sliceHash, sessionKey) {
  const inMemHit = Boolean(ctx.sentSliceHashes && ctx.sentSliceHashes.has(sessionKey));
  const inSqliteHit = Boolean(ctx.sliceCacheAdapter && ctx.sliceCacheAdapter.has(sessionKey));
  const priorEmitted = ctx.emittedRangesByFile.get(normRel) || [];
  const containedInEmitted = priorEmitted.some(r => r.sLine <= sLine && r.eLine >= eLine);
  if (ctx.sentSliceHashes) ctx.sentSliceHashes.add(sessionKey);
  if (inMemHit && !inSqliteHit && ctx.sliceCacheAdapter && typeof ctx.sliceCacheAdapter.add === 'function') {
    ctx.sliceCacheAdapter.add({ sessionKey, targetFile: relFile.replace(/\\/g, '/'), startLine: sLine + 1, endLine: eLine + 1, sliceHash });
  }
  const cachedLine = `[SLICE_CACHED: ${relFile} #L${sLine + 1}-L${eLine + 1} (${sliceHash})]`;
  const lineBytes = Buffer.byteLength(cachedLine, 'utf8') + (ctx.outLines.length > 0 ? 1 : 0);
  if (ctx.usedBytes + lineBytes > ctx.maxBytes) {
    ctx.truncated = true;
    return false;
  }
  ctx.outLines.push(cachedLine);
  ctx.usedBytes += lineBytes;
  if (!containedInEmitted) {
    if (!ctx.emittedRangesByFile.has(normRel)) ctx.emittedRangesByFile.set(normRel, []);
    ctx.emittedRangesByFile.get(normRel).push({ sLine, eLine });
  }
  return true;
}

function emitPreloadSlice(ctx, relFile, lines, sLine, eLine, symLabel = null) {
  const normRel = relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const dedupeKey = `${normRel}:${sLine}:${eLine}`;
  if (ctx.seenSlices.has(dedupeKey)) return true;
  ctx.seenSlices.add(dedupeKey);

  const bodySlice = lines.slice(sLine, eLine + 1);
  const sliceHash = crypto.createHash('sha256').update(bodySlice.join('\n'), 'utf8').digest('hex').slice(0, 12);
  const sessionKey = `${normRel}:${sLine + 1}:${eLine + 1}:${sliceHash}`;
  const inMemHit = Boolean(ctx.sentSliceHashes && ctx.sentSliceHashes.has(sessionKey));
  const inSqliteHit = Boolean(ctx.sliceCacheAdapter && ctx.sliceCacheAdapter.has(sessionKey));
  const priorEmitted = ctx.emittedRangesByFile.get(normRel) || [];
  const containedInEmitted = priorEmitted.some(r => r.sLine <= sLine && r.eLine >= eLine);
  if (inMemHit || inSqliteHit || containedInEmitted) {
    return recordCachedSlice(ctx, normRel, relFile, sLine, eLine, sliceHash, sessionKey);
  }

  const headerLine = symLabel
    ? `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1} | ${symLabel}]`
    : `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1}]`;
  let sliceCompleted = true;
  for (const sl of [headerLine, ...bodySlice]) {
    const lineBytes = Buffer.byteLength(sl, 'utf8') + (ctx.outLines.length > 0 ? 1 : 0);
    if (ctx.usedBytes + lineBytes > ctx.maxBytes) {
      ctx.truncated = true;
      sliceCompleted = false;
      break;
    }
    ctx.outLines.push(sl);
    ctx.usedBytes += lineBytes;
  }
  if (sliceCompleted) {
    if (!ctx.emittedRangesByFile.has(normRel)) ctx.emittedRangesByFile.set(normRel, []);
    ctx.emittedRangesByFile.get(normRel).push({ sLine, eLine });
    if (ctx.sentSliceHashes) ctx.sentSliceHashes.add(sessionKey);
    if (ctx.sliceCacheAdapter && typeof ctx.sliceCacheAdapter.add === 'function') {
      ctx.sliceCacheAdapter.add({ sessionKey, targetFile: relFile.replace(/\\/g, '/'), startLine: sLine + 1, endLine: eLine + 1, sliceHash });
    }
  }
  return !ctx.truncated;
}

function resolvePreloadSymbolWindow(anchorStr, lineIdx, resolvedAnchor, lines, normRel, opLineRangesByFile, maxLines) {
  const symStartIdx = Math.max(0, lineIdx);
  const symEndIdx = Math.min(lines.length - 1, resolvedAnchor.endLine - 1);
  const symSpan = symEndIdx - symStartIdx + 1;
  let sLine = symStartIdx;
  let eLine = Math.min(symEndIdx, symStartIdx + maxLines - 1);
  let sliceLabel = anchorStr;
  if (symSpan <= maxLines) return { sLine, eLine, sliceLabel };

  const symStart1 = symStartIdx + 1;
  const symEnd1 = symEndIdx + 1;
  const topWindowEnd1 = symStart1 + maxLines - 1;
  const beyondTopRanges = (opLineRangesByFile.get(normRel) || []).filter(r =>
    r.startLine >= symStart1 && r.startLine <= symEnd1 && r.endLine > topWindowEnd1
  );
  if (beyondTopRanges.length === 0) return { sLine, eLine, sliceLabel };

  let targetStart1 = beyondTopRanges[0].startLine;
  let targetEnd1 = Math.min(symEnd1, beyondTopRanges[0].endLine);
  if (beyondTopRanges.length > 1) {
    const minS = Math.min(...beyondTopRanges.map(r => r.startLine));
    const maxE = Math.min(symEnd1, Math.max(...beyondTopRanges.map(r => r.endLine)));
    if ((maxE - minS + 1) <= maxLines) {
      targetStart1 = minS;
      targetEnd1 = maxE;
    }
  }
  const opStartIdx = Math.max(symStartIdx, targetStart1 - 1);
  const opEndIdx = Math.min(symEndIdx, Math.max(opStartIdx, targetEnd1 - 1));
  const opLen = opEndIdx - opStartIdx + 1;
  if (opLen >= maxLines) {
    sLine = Math.max(symStartIdx, Math.min(opStartIdx, symEndIdx - maxLines + 1));
    eLine = Math.min(symEndIdx, sLine + maxLines - 1);
  } else {
    sLine = opStartIdx - Math.floor((maxLines - opLen) / 2);
    eLine = sLine + maxLines - 1;
    if (sLine < symStartIdx) {
      sLine = symStartIdx;
      eLine = Math.min(symEndIdx, sLine + maxLines - 1);
    } else if (eLine > symEndIdx) {
      eLine = symEndIdx;
      sLine = Math.max(symStartIdx, eLine - maxLines + 1);
    }
  }
  sliceLabel = `${anchorStr} @L${targetStart1}-L${targetEnd1}`;
  return { sLine, eLine, sliceLabel };
}

function emitMissingAnchorFallbacks(ctx, relFile, lines) {
  const normRelFallback = relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const matchingRanges = ctx.opLineRangesByFile.get(normRelFallback) || [];
  for (const mr of matchingRanges) {
    if (mr.startLine > lines.length) continue;
    const baseStart = Math.max(0, mr.startLine - 1);
    const baseEnd = Math.min(lines.length - 1, Math.max(baseStart, mr.endLine - 1));
    const priorRanges = ctx.hydratedAnchorRanges.get(normRelFallback) || [];
    if (priorRanges.some(r => r.sLine <= baseEnd && r.eLine >= baseStart)) continue;
    const fbStart = Math.max(0, baseStart - 6);
    const fbEnd = Math.min(lines.length - 1, baseEnd + 6, fbStart + ctx.maxLines - 1);
    if (!ctx.hydratedAnchorRanges.has(normRelFallback)) ctx.hydratedAnchorRanges.set(normRelFallback, []);
    ctx.hydratedAnchorRanges.get(normRelFallback).push({ sLine: fbStart, eLine: fbEnd });
    if (!emitPreloadSlice(ctx, relFile, lines, fbStart, fbEnd, null)) {
      ctx.truncated = true;
      return false;
    }
  }
  return true;
}

function processPreloadAnchorItem(ctx, relFile, anchorStr) {
  const fileData = loadPreloadFileLines(relFile, ctx.workspaceRoot, ctx.fileCache);
  if (!fileData) return true;
  const { content, lines } = fileData;
  const resolvedAnchor = resolveSymbolOrTextAnchor(content, anchorStr);
  if (!resolvedAnchor.found) {
    return emitMissingAnchorFallbacks(ctx, relFile, lines);
  }
  const isSym = anchorStr.startsWith('@sym:');
  const lineIdx = Number.isInteger(resolvedAnchor.line) && resolvedAnchor.line > 0
    ? (resolvedAnchor.line - 1)
    : (content.slice(0, resolvedAnchor.pos).split(/\r?\n/).length - 1);
  const normRel = relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  let sLine, eLine, sliceLabel = isSym ? anchorStr : null;
  if (isSym && Number.isInteger(resolvedAnchor.endLine) && resolvedAnchor.endLine >= lineIdx + 1) {
    const win = resolvePreloadSymbolWindow(anchorStr, lineIdx, resolvedAnchor, lines, normRel, ctx.opLineRangesByFile, ctx.maxLines);
    sLine = win.sLine;
    eLine = win.eLine;
    sliceLabel = win.sliceLabel;
  } else {
    const before = ctx.profile === 'flash_handoff' ? 3 : 6;
    const after = ctx.profile === 'flash_handoff' ? 6 : 14;
    sLine = Math.max(0, lineIdx - before);
    eLine = Math.min(lines.length - 1, lineIdx + after, sLine + ctx.maxLines - 1);
    const opRanges = ctx.opLineRangesByFile.get(normRel) || [];
    const anchorLine = lineIdx + 1;
    const matched = opRanges.find(r => r.startLine <= anchorLine && r.endLine >= anchorLine)
      || opRanges.find(r => r.startLine <= eLine + 1 && r.endLine >= sLine + 1);
    if (matched) {
      const expStart = Math.max(0, matched.startLine - 1 - before);
      const expEnd = Math.min(lines.length - 1, matched.endLine - 1 + before);
      if (expStart < sLine || expEnd > eLine) {
        const rawStart = Math.min(sLine, expStart);
        const rawEnd = Math.min(lines.length - 1, Math.max(eLine, expEnd));
        sLine = (rawEnd - rawStart + 1) <= ctx.maxLines ? rawStart : Math.max(rawStart, Math.min(sLine, rawEnd - ctx.maxLines + 1));
        eLine = Math.min(rawEnd, sLine + ctx.maxLines - 1);
      }
    }
  }
  if (!ctx.hydratedAnchorRanges.has(normRel)) ctx.hydratedAnchorRanges.set(normRel, []);
  ctx.hydratedAnchorRanges.get(normRel).push({ sLine, eLine });
  return emitPreloadSlice(ctx, relFile, lines, sLine, eLine, sliceLabel);
}

function preLoadDiskTargets(stepOps, workspaceRoot, profile = 'helium', opts = {}) {
  if (opts && opts.includeNextContext === false) return '';
  if (!Array.isArray(stepOps) || stepOps.length === 0) return '';
  const requestedMaxBytes = opts && Number.isFinite(Number(opts.maxBytes)) ? Math.trunc(Number(opts.maxBytes)) : 0;
  const maxBytes = requestedMaxBytes > 0
    ? Math.max(1024, Math.min(NEXT_STEP_CONTEXT_MAX_BYTES, requestedMaxBytes))
    : NEXT_STEP_CONTEXT_MAX_BYTES;
  const maxLines = NEXT_STEP_CONTEXT_MAX_LINES;
  const maxKbLabel = (maxBytes / 1024).toFixed(1);
  const headerBanner = `\n[NEXT_STEP_CONTEXT | MAX<=${maxKbLabel}KB | <=${maxLines}L/OP]\n[PRE_CACHED_DISK_TARGETS]:\n`;
  const truncSuffix = `\n[TARGET_SLICES_TRUNCATED: <= ${maxKbLabel} KB budget reached]`;
  const ctx = {
    workspaceRoot,
    profile,
    maxBytes,
    maxLines,
    seenSlices: new Set(),
    emittedRangesByFile: new Map(),
    hydratedAnchorRanges: new Map(),
    opLineRangesByFile: collectPreloadOpRanges(stepOps, opts),
    fileCache: new Map(),
    sentSliceHashes: (opts && opts.sentSliceHashes instanceof Set) ? opts.sentSliceHashes : null,
    sliceCacheAdapter: (opts && opts.sliceCacheAdapter && typeof opts.sliceCacheAdapter.has === 'function') ? opts.sliceCacheAdapter : null,
    outLines: [],
    usedBytes: requestedMaxBytes > 0 ? (Buffer.byteLength(headerBanner, 'utf8') + Buffer.byteLength(truncSuffix, 'utf8')) : 0,
    truncated: false
  };
  const opFallbacks = [];
  for (const item of stepOps) {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|\s*"(.+)"\]$/);
    if (!ancM) {
      const parsedOp = parseOpLineRangeFallback(item);
      if (parsedOp) opFallbacks.push(parsedOp);
      continue;
    }
    if (!processPreloadAnchorItem(ctx, ancM[1].trim(), decodePipeAnchorToken(ancM[2]))) break;
  }
  if (!ctx.truncated) {
    for (const opTarget of opFallbacks) {
      const fileData = loadPreloadFileLines(opTarget.relFile, workspaceRoot, ctx.fileCache);
      if (!fileData || fileData.lines.length === 0 || opTarget.startLine > fileData.lines.length) continue;
      const baseStart = Math.max(0, opTarget.startLine - 1);
      const baseEnd = Math.min(fileData.lines.length - 1, Math.max(baseStart, opTarget.endLine - 1));
      const normRel = opTarget.relFile.replace(/\\/g, '/').toLowerCase();
      if ((ctx.hydratedAnchorRanges.get(normRel) || []).some(r => r.sLine <= baseEnd && r.eLine >= baseStart)) continue;
      const sLine = Math.max(0, baseStart - 6);
      const eLine = Math.min(fileData.lines.length - 1, baseEnd + 6, sLine + maxLines - 1);
      if (!emitPreloadSlice(ctx, opTarget.relFile, fileData.lines, sLine, eLine, null)) break;
    }
  }
  if (ctx.outLines.length === 0) return '';
  return headerBanner + ctx.outLines.join('\n') + (ctx.truncated ? truncSuffix : '');
}

module.exports = {
  parseOpLineRangeFallback,
  preLoadDiskTargets
};
