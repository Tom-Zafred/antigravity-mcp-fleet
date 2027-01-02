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
const { JIT_ANCHOR_WINDOW_RADIUS } = require('./pg_state_constants');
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

function emitCompactAnchorWindow(ctx, normRel, relFile, bodySlice, sLine, eLine, symLabel) {
  if (bodySlice.length === 0) return true;
  const mkHdr = (endIdx) => symLabel
    ? `[ANCHOR_WINDOW: ${relFile} #L${sLine + 1}-L${endIdx + 1} | ${symLabel}]`
    : `[ANCHOR_WINDOW: ${relFile} #L${sLine + 1}-L${endIdx + 1}]`;
  const sep = ctx.outLines.length > 0 ? 1 : 0;
  const headerCost = Buffer.byteLength(mkHdr(eLine), 'utf8') + sep;
  if (ctx.usedBytes + headerCost + Buffer.byteLength(bodySlice[0], 'utf8') + 1 > ctx.maxBytes) {
    ctx.truncated = true;
    return false;
  }
  const fitBody = [];
  let bodyBytes = 0;
  for (const line of bodySlice) {
    const lb = Buffer.byteLength(line, 'utf8') + 1;
    if (ctx.usedBytes + headerCost + bodyBytes + lb > ctx.maxBytes) { ctx.truncated = true; break; }
    fitBody.push(line);
    bodyBytes += lb;
  }
  const actualEnd = sLine + fitBody.length - 1;
  const finalHeader = mkHdr(actualEnd);
  ctx.outLines.push(finalHeader, ...fitBody);
  ctx.usedBytes += Buffer.byteLength(finalHeader, 'utf8') + sep + bodyBytes;
  if (!ctx.emittedRangesByFile.has(normRel)) ctx.emittedRangesByFile.set(normRel, []);
  ctx.emittedRangesByFile.get(normRel).push({ sLine, eLine: actualEnd });
  return !ctx.truncated;
}

function emitPreloadSlice(ctx, relFile, lines, sLine, eLine, symLabel = null) {
  const normRel = relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const dedupeKey = `${normRel}:${sLine}:${eLine}`;
  if (ctx.seenSlices.has(dedupeKey)) return true;
  ctx.seenSlices.add(dedupeKey);
  const bodySlice = lines.slice(sLine, eLine + 1);
  const containedInEmitted = (ctx.emittedRangesByFile.get(normRel) || []).some(r => r.sLine <= sLine && r.eLine >= eLine);
  if (ctx.compactAnchorMode) {
    return containedInEmitted ? true : emitCompactAnchorWindow(ctx, normRel, relFile, bodySlice, sLine, eLine, symLabel);
  }
  const sliceHash = crypto.createHash('sha256').update(bodySlice.join('\n'), 'utf8').digest('hex').slice(0, 12);
  const sessionKey = `${normRel}:${sLine + 1}:${eLine + 1}:${sliceHash}`;
  const inMemHit = Boolean(ctx.sentSliceHashes && ctx.sentSliceHashes.has(sessionKey));
  const inSqliteHit = Boolean(ctx.sliceCacheAdapter && ctx.sliceCacheAdapter.has(sessionKey));
  if (inMemHit || inSqliteHit || containedInEmitted) {
    return recordCachedSlice(ctx, normRel, relFile, sLine, eLine, sliceHash, sessionKey);
  }
  const headerLine = symLabel
    ? `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1} | ${symLabel}]`
    : `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1}]`;
  let sliceCompleted = true;
  for (const sl of [headerLine, ...bodySlice]) {
    const lineBytes = Buffer.byteLength(sl, 'utf8') + (ctx.outLines.length > 0 ? 1 : 0);
    if (ctx.usedBytes + lineBytes > ctx.maxBytes) { ctx.truncated = true; sliceCompleted = false; break; }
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
  const radius = Number.isInteger(JIT_ANCHOR_WINDOW_RADIUS) && JIT_ANCHOR_WINDOW_RADIUS > 0 ? JIT_ANCHOR_WINDOW_RADIUS : 25;
  const anchorWindowMax = (radius * 2) + 1;
  const cap = Number.isInteger(maxLines) && maxLines > 0 ? Math.min(maxLines, anchorWindowMax) : anchorWindowMax;
  let sliceLabel = anchorStr;
  if (symSpan <= cap) return { sLine: symStartIdx, eLine: symEndIdx, sliceLabel };

  const symStart1 = symStartIdx + 1;
  const symEnd1 = symEndIdx + 1;
  const topWindowEnd1 = symStart1 + cap - 1;
  const beyondTopRanges = (opLineRangesByFile.get(normRel) || []).filter(r =>
    r.startLine >= symStart1 && r.startLine <= symEnd1 && r.endLine > topWindowEnd1
  );
  if (beyondTopRanges.length === 0) {
    const effRadius = Math.min(radius, Math.floor((cap - 1) / 2));
    let sLine = Math.max(0, symStartIdx - effRadius);
    let eLine = Math.min(lines.length - 1, sLine + cap - 1);
    if (eLine - sLine + 1 < cap && sLine > 0) sLine = Math.max(0, eLine - cap + 1);
    return { sLine, eLine, sliceLabel };
  }

  let targetStart1 = beyondTopRanges[0].startLine;
  let targetEnd1 = Math.min(symEnd1, beyondTopRanges[0].endLine);
  if (beyondTopRanges.length > 1) {
    const minS = Math.min(...beyondTopRanges.map(r => r.startLine));
    const maxE = Math.min(symEnd1, Math.max(...beyondTopRanges.map(r => r.endLine)));
    if ((maxE - minS + 1) <= cap) {
      targetStart1 = minS;
      targetEnd1 = maxE;
    }
  }
  const opStartIdx = Math.max(symStartIdx, targetStart1 - 1);
  const opEndIdx = Math.min(symEndIdx, Math.max(opStartIdx, targetEnd1 - 1));
  const opLen = opEndIdx - opStartIdx + 1;
  let sLine;
  let eLine;
  if (opLen >= cap) {
    sLine = Math.max(symStartIdx, Math.min(opStartIdx, symEndIdx - cap + 1));
    eLine = Math.min(symEndIdx, sLine + cap - 1);
  } else {
    sLine = Math.max(0, opStartIdx - Math.min(radius, Math.floor((cap - opLen) / 2)));
    eLine = Math.min(lines.length - 1, sLine + cap - 1);
    if (eLine > symEndIdx) {
      eLine = symEndIdx;
      sLine = Math.max(symStartIdx, eLine - cap + 1);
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
    const fbBefore = ctx.compactAnchorMode ? ctx.windowBefore : 6;
    const fbAfter = ctx.compactAnchorMode ? ctx.windowAfter : 6;
    const fbStart = Math.max(0, baseStart - fbBefore);
    const fbEnd = Math.min(lines.length - 1, baseEnd + fbAfter, fbStart + ctx.maxLines - 1);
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
    const before = ctx.windowBefore;
    const after = ctx.windowAfter;
    sLine = Math.max(0, lineIdx - before);
    eLine = Math.min(lines.length - 1, lineIdx + after, sLine + ctx.maxLines - 1);
    if (!ctx.compactAnchorMode) {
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
  }
  if (!ctx.hydratedAnchorRanges.has(normRel)) ctx.hydratedAnchorRanges.set(normRel, []);
  ctx.hydratedAnchorRanges.get(normRel).push({ sLine, eLine });
  return emitPreloadSlice(ctx, relFile, lines, sLine, eLine, sliceLabel);
}

function preLoadDiskTargets(stepOps, workspaceRoot, profile = 'helium', opts = {}) {
  if ((opts && opts.includeNextContext === false) || !Array.isArray(stepOps) || stepOps.length === 0) return '';
  const compact = Boolean(opts && opts.compactAnchorMode);
  const reqBytes = opts && Number.isFinite(Number(opts.maxBytes)) ? Math.trunc(Number(opts.maxBytes)) : 0;
  if (compact && opts && opts.maxBytes !== undefined && reqBytes <= 0) return '';
  const maxBytes = compact
    ? (reqBytes > 0 ? Math.min(NEXT_STEP_CONTEXT_MAX_BYTES, reqBytes) : 2048)
    : (reqBytes > 0 ? Math.max(1024, Math.min(NEXT_STEP_CONTEXT_MAX_BYTES, reqBytes)) : NEXT_STEP_CONTEXT_MAX_BYTES);
  const reqLines = opts && Number.isFinite(Number(opts.maxLines)) ? Math.trunc(Number(opts.maxLines)) : 0;
  const maxLines = Math.max(1, Math.min(NEXT_STEP_CONTEXT_MAX_LINES, reqLines > 0 ? reqLines : (compact ? 8 : NEXT_STEP_CONTEXT_MAX_LINES)));
  const windowBefore = (opts && Number.isFinite(Number(opts.windowBefore))) ? Math.max(0, Math.trunc(Number(opts.windowBefore))) : (compact ? 2 : (profile === 'flash_handoff' ? 3 : 6));
  const windowAfter = (opts && Number.isFinite(Number(opts.windowAfter))) ? Math.max(0, Math.trunc(Number(opts.windowAfter))) : (compact ? 5 : (profile === 'flash_handoff' ? 6 : 14));
  const maxKbLabel = (maxBytes / 1024).toFixed(1);
  const headerBanner = compact ? '\n' : `\n[NEXT_STEP_CONTEXT | MAX<=${maxKbLabel}KB | <=${maxLines}L/OP]\n[PRE_CACHED_DISK_TARGETS]:\n`;
  const truncSuffix = compact ? '' : `\n[TARGET_SLICES_TRUNCATED: <= ${maxKbLabel} KB budget reached]`;
  const ctx = {
    workspaceRoot, profile, compactAnchorMode: compact, maxBytes, maxLines, windowBefore, windowAfter,
    seenSlices: new Set(), emittedRangesByFile: new Map(), hydratedAnchorRanges: new Map(),
    opLineRangesByFile: collectPreloadOpRanges(stepOps, opts), fileCache: new Map(),
    sentSliceHashes: (!compact && opts && opts.sentSliceHashes instanceof Set) ? opts.sentSliceHashes : null,
    sliceCacheAdapter: (!compact && opts && opts.sliceCacheAdapter && typeof opts.sliceCacheAdapter.has === 'function') ? opts.sliceCacheAdapter : null,
    outLines: [],
    usedBytes: compact ? Buffer.byteLength(headerBanner, 'utf8') : (reqBytes > 0 ? (Buffer.byteLength(headerBanner, 'utf8') + Buffer.byteLength(truncSuffix, 'utf8')) : 0),
    truncated: false
  };
  const opFallbacks = [];
  for (const item of stepOps) {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|\s*"(.+)"\]$/);
    if (!ancM) { const p = parseOpLineRangeFallback(item); if (p) opFallbacks.push(p); continue; }
    if (!processPreloadAnchorItem(ctx, ancM[1].trim(), decodePipeAnchorToken(ancM[2]))) break;
  }
  if (!ctx.truncated) {
    const fbBefore = compact ? windowBefore : 6;
    const fbAfter = compact ? windowAfter : 6;
    for (const opTarget of opFallbacks) {
      const fileData = loadPreloadFileLines(opTarget.relFile, workspaceRoot, ctx.fileCache);
      if (!fileData || fileData.lines.length === 0 || opTarget.startLine > fileData.lines.length) continue;
      const baseStart = Math.max(0, opTarget.startLine - 1);
      const baseEnd = Math.min(fileData.lines.length - 1, Math.max(baseStart, opTarget.endLine - 1));
      const normRel = opTarget.relFile.replace(/\\/g, '/').toLowerCase();
      if ((ctx.hydratedAnchorRanges.get(normRel) || []).some(r => r.sLine <= baseEnd && r.eLine >= baseStart)) continue;
      const sLine = Math.max(0, baseStart - fbBefore);
      const eLine = Math.min(fileData.lines.length - 1, baseEnd + fbAfter, sLine + maxLines - 1);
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
