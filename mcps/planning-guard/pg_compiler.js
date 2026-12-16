/**
 * planning-guard v5.0.0 - L2 ANIR-Plan v4.1/v4.2 Compiler, Linter & Auto-Patcher Layer (pg_compiler.js)
 * Architecture: Flat 8-File Acyclic DAG (L2: imports strictly from ./pg_state, ./pg_telemetry, ./pg_verifier)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const {
  NEXT_STEP_CONTEXT_MAX_BYTES,
  NEXT_STEP_CONTEXT_MAX_LINES,
  PATCH_SLICE_MAX_LINES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  USER_HOME,
  extractStepTargetRelPaths,
  findVcsRootUpwards,
  isSyntheticTestWorkspace,
  readVcsStatusRaw,
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  resolvePlanDiskPath
} = require('./pg_state');
const {
  analyzeModelPhaseTransitions,
  buildModelPhases,
  classifyStepModelTier
} = require('./pg_telemetry');
const pgVerifier = require('./pg_verifier');

const PATCH_DEFAULT_MAX_LINES = 15;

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
  let opId = null;
  let relFile = '';
  let startLine = NaN;
  let endLine = NaN;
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

function preLoadDiskTargets(stepOps, workspaceRoot, profile = 'hydrogen', opts = {}) {
  if (opts && opts.includeNextContext === false) return '';
  if (!Array.isArray(stepOps) || stepOps.length === 0) return '';
  const MAX_SLICE_BYTES = NEXT_STEP_CONTEXT_MAX_BYTES;
  const MAX_LINES_PER_OP = NEXT_STEP_CONTEXT_MAX_LINES;
  const seenSlices = new Set();
  const hydratedAnchorRanges = new Map();
  const opLineRangesByFile = new Map();
  const fileCache = new Map();
  const sentSliceHashes = (opts && opts.sentSliceHashes instanceof Set) ? opts.sentSliceHashes : null;
  const sliceCacheAdapter = (opts && opts.sliceCacheAdapter && typeof opts.sliceCacheAdapter.has === 'function')
    ? opts.sliceCacheAdapter
    : null;
  const outLines = [];
  let usedBytes = 0;
  let truncated = false;

  const registerOpRange = (parsed) => {
    if (!parsed || !parsed.relFile || !Number.isInteger(parsed.startLine)) return;
    const normKey = parsed.relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!opLineRangesByFile.has(normKey)) opLineRangesByFile.set(normKey, []);
    const list = opLineRangesByFile.get(normKey);
    const eLineNum = Number.isInteger(parsed.endLine) && parsed.endLine >= parsed.startLine ? parsed.endLine : parsed.startLine;
    if (!list.some(r => r.startLine === parsed.startLine && r.endLine === eLineNum)) {
      list.push({ startLine: parsed.startLine, endLine: eLineNum });
    }
  };
  for (const item of stepOps) {
    const parsedOp = parseOpLineRangeFallback(item);
    if (parsedOp) registerOpRange(parsedOp);
  }
  if (opts && Array.isArray(opts.opLineRanges)) {
    for (const extra of opts.opLineRanges) {
      const parsedExtra = parseOpLineRangeFallback(extra);
      if (parsedExtra) registerOpRange(parsedExtra);
    }
  }

  const loadFileLines = (relFile) => {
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
  };

  const emitSlice = (relFile, lines, sLine, eLine, symLabel = null) => {
    const normRel = relFile.replace(/\\/g, '/').toLowerCase();
    const dedupeKey = `${normRel}:${sLine}:${eLine}`;
    if (seenSlices.has(dedupeKey)) return true;
    seenSlices.add(dedupeKey);

    const bodySlice = lines.slice(sLine, eLine + 1);
    const sliceHash = crypto.createHash('sha256').update(bodySlice.join('\n'), 'utf8').digest('hex').slice(0, 12);
    const sessionKey = `${normRel}:${sLine + 1}:${eLine + 1}:${sliceHash}`;
    const isSliceCached = Boolean(
      (sentSliceHashes && sentSliceHashes.has(sessionKey)) ||
      (sliceCacheAdapter && sliceCacheAdapter.has(sessionKey))
    );
    if (isSliceCached) {
      if (sentSliceHashes) sentSliceHashes.add(sessionKey);
      const cachedLine = `[SLICE_CACHED: ${relFile} #L${sLine + 1}-L${eLine + 1} (${sliceHash})]`;
      const lineBytes = Buffer.byteLength(cachedLine, 'utf8') + (outLines.length > 0 ? 1 : 0);
      if (usedBytes + lineBytes > MAX_SLICE_BYTES) {
        truncated = true;
        return false;
      }
      outLines.push(cachedLine);
      usedBytes += lineBytes;
      return true;
    }

    const headerLine = symLabel
      ? `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1} | ${symLabel}]`
      : `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1}]`;
    const sliceLines = [headerLine, ...bodySlice];
    let sliceCompleted = true;
    for (const sl of sliceLines) {
      const lineBytes = Buffer.byteLength(sl, 'utf8') + (outLines.length > 0 ? 1 : 0);
      if (usedBytes + lineBytes > MAX_SLICE_BYTES) {
        truncated = true;
        sliceCompleted = false;
        break;
      }
      outLines.push(sl);
      usedBytes += lineBytes;
    }
    if (sliceCompleted) {
      if (sentSliceHashes) sentSliceHashes.add(sessionKey);
      if (sliceCacheAdapter && typeof sliceCacheAdapter.add === 'function') {
        sliceCacheAdapter.add({
          sessionKey,
          targetFile: relFile.replace(/\\/g, '/'),
          startLine: sLine + 1,
          endLine: eLine + 1,
          sliceHash
        });
      }
    }
    return !truncated;
  };

  const opFallbacks = [];
  for (const item of stepOps) {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|\s*"(.+)"\]$/);
    if (!ancM) {
      const parsedOp = parseOpLineRangeFallback(item);
      if (parsedOp) opFallbacks.push(parsedOp);
      continue;
    }
    const relFile = ancM[1].trim(), anchorStr = decodePipeAnchorToken(ancM[2]);
    const fileData = loadFileLines(relFile);
    if (!fileData) continue;
    const { content, lines } = fileData;
    const resolvedAnchor = resolveSymbolOrTextAnchor(content, anchorStr);
    if (!resolvedAnchor.found) continue;
    const pos = resolvedAnchor.pos;
    const isSym = anchorStr.startsWith('@sym:');
    const lineIdx = Number.isInteger(resolvedAnchor.line) && resolvedAnchor.line > 0
      ? (resolvedAnchor.line - 1)
      : (content.slice(0, pos).split(/\r?\n/).length - 1);
    let sLine, eLine;
    let sliceLabel = isSym ? anchorStr : null;
    const normRel = relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (isSym && Number.isInteger(resolvedAnchor.endLine) && resolvedAnchor.endLine >= lineIdx + 1) {
      const symStartIdx = Math.max(0, lineIdx);
      const symEndIdx = Math.min(lines.length - 1, resolvedAnchor.endLine - 1);
      const symSpan = symEndIdx - symStartIdx + 1;
      sLine = symStartIdx;
      eLine = Math.min(symEndIdx, symStartIdx + MAX_LINES_PER_OP - 1);
      if (symSpan > MAX_LINES_PER_OP) {
        const symStart1 = symStartIdx + 1;
        const symEnd1 = symEndIdx + 1;
        const topWindowEnd1 = symStart1 + MAX_LINES_PER_OP - 1;
        const fileOpRanges = opLineRangesByFile.get(normRel) || [];
        const beyondTopRanges = fileOpRanges.filter(r =>
          r.startLine >= symStart1 &&
          r.startLine <= symEnd1 &&
          r.endLine > topWindowEnd1
        );
        if (beyondTopRanges.length > 0) {
          let targetStart1 = beyondTopRanges[0].startLine;
          let targetEnd1 = Math.min(symEnd1, beyondTopRanges[0].endLine);
          if (beyondTopRanges.length > 1) {
            const minS = Math.min(...beyondTopRanges.map(r => r.startLine));
            const maxE = Math.min(symEnd1, Math.max(...beyondTopRanges.map(r => r.endLine)));
            if ((maxE - minS + 1) <= MAX_LINES_PER_OP) {
              targetStart1 = minS;
              targetEnd1 = maxE;
            }
          }
          const opStartIdx = Math.max(symStartIdx, targetStart1 - 1);
          const opEndIdx = Math.min(symEndIdx, Math.max(opStartIdx, targetEnd1 - 1));
          const opLen = opEndIdx - opStartIdx + 1;
          if (opLen >= MAX_LINES_PER_OP) {
            sLine = Math.max(symStartIdx, Math.min(opStartIdx, symEndIdx - MAX_LINES_PER_OP + 1));
            eLine = Math.min(symEndIdx, sLine + MAX_LINES_PER_OP - 1);
          } else {
            const beforePad = Math.floor((MAX_LINES_PER_OP - opLen) / 2);
            sLine = opStartIdx - beforePad;
            eLine = sLine + MAX_LINES_PER_OP - 1;
            if (sLine < symStartIdx) {
              sLine = symStartIdx;
              eLine = Math.min(symEndIdx, sLine + MAX_LINES_PER_OP - 1);
            } else if (eLine > symEndIdx) {
              eLine = symEndIdx;
              sLine = Math.max(symStartIdx, eLine - MAX_LINES_PER_OP + 1);
            }
          }
          sliceLabel = `${anchorStr} @L${targetStart1}-L${targetEnd1}`;
        }
      }
    } else {
      const before = profile === 'flash_handoff' ? 3 : 6;
      const after = profile === 'flash_handoff' ? 6 : 14;
      sLine = Math.max(0, lineIdx - before);
      eLine = Math.min(lines.length - 1, lineIdx + after, sLine + MAX_LINES_PER_OP - 1);
    }
    if (!hydratedAnchorRanges.has(normRel)) hydratedAnchorRanges.set(normRel, []);
    hydratedAnchorRanges.get(normRel).push({ sLine, eLine });
    if (!emitSlice(relFile, lines, sLine, eLine, sliceLabel)) break;
  }

  if (!truncated) {
    for (const opTarget of opFallbacks) {
      const fileData = loadFileLines(opTarget.relFile);
      if (!fileData || fileData.lines.length === 0) continue;
      const { lines } = fileData;
      if (opTarget.startLine > lines.length) continue;
      const baseStart = Math.max(0, opTarget.startLine - 1);
      const baseEnd = Math.min(lines.length - 1, Math.max(baseStart, opTarget.endLine - 1));
      const normRel = opTarget.relFile.replace(/\\/g, '/').toLowerCase();
      const priorRanges = hydratedAnchorRanges.get(normRel) || [];
      if (priorRanges.some(r => r.sLine <= baseEnd && r.eLine >= baseStart)) continue;
      const sLine = Math.max(0, baseStart - 6);
      const eLine = Math.min(lines.length - 1, baseEnd + 6, sLine + MAX_LINES_PER_OP - 1);
      if (!emitSlice(opTarget.relFile, lines, sLine, eLine, null)) break;
    }
  }

  if (outLines.length === 0) return '';
  const maxKbLabel = (MAX_SLICE_BYTES / 1024).toFixed(1);
  const suffix = truncated ? `\n[TARGET_SLICES_TRUNCATED: <= ${maxKbLabel} KB budget reached]` : '';
  return `\n[NEXT_STEP_CONTEXT | MAX<=${maxKbLabel}KB | <=${MAX_LINES_PER_OP}L/OP]\n[PRE_CACHED_DISK_TARGETS]:\n` + outLines.join('\n') + suffix;
}

function getPatchSignatureKey(p, idx) {
  return `${p.stepNum}:${p.opId || 'NOP'}:${p.relFile}:${idx}`;
}

function resolveCanonicalWithExistingAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  const suffixParts = [];
  for (let depth = 0; depth < 32; depth++) {
    try {
      const real = fs.realpathSync(cur);
      return suffixParts.length > 0 ? path.join(real, ...suffixParts) : real;
    } catch {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          cur = path.resolve(path.dirname(cur), linkTarget);
          continue;
        }
      } catch {
        // Entry does not exist; walk up to nearest existing ancestor
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...suffixParts);
      suffixParts.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(targetPath);
}

function assertPatchInsideWorkspace(fullPath, workspaceRoot) {
  if (!workspaceRoot) return { ok: true, canonicalPath: path.resolve(fullPath) };
  const resolvedRoot = path.resolve(workspaceRoot);
  let canonRoot = resolvedRoot;
  try {
    canonRoot = resolveCanonicalWithExistingAncestor(resolvedRoot);
  } catch (err) {
    return {
      ok: false,
      error: `BLOCKED_BY_PATCH_PATH_TRAVERSAL: Cannot resolve workspace root (${err.message})`
    };
  }
  const canonTarget = resolveCanonicalWithExistingAncestor(fullPath);
  const cmpRoot = process.platform === 'win32' ? canonRoot.toLowerCase() : canonRoot;
  const cmpTarget = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
  const rel = path.relative(cmpRoot, cmpTarget);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel)) {
    return {
      ok: false,
      error: `BLOCKED_BY_PATCH_PATH_TRAVERSAL: Patch target escapes workspace boundary (${fullPath})`
    };
  }
  return { ok: true, canonicalPath: canonTarget };
}

function detectPatchBoundaryOrTailOverlap(norm, sIdx, targetNorm, replacementNorm, relFile) {
  const endIdx = sIdx + targetNorm.length;
  if (sIdx > 0 && norm[sIdx - 1] !== '\n') {
    const startLineBegin = norm.lastIndexOf('\n', sIdx - 1) + 1;
    const leadingBefore = norm.slice(startLineBegin, sIdx);
    if (
      leadingBefore.trim().length > 0 &&
      (targetNorm.includes('\n') || replacementNorm.includes('\n')) &&
      (replacementNorm.trimStart().startsWith(leadingBefore.trim()) ||
        (/[A-Za-z0-9_$]$/.test(leadingBefore) && /^[A-Za-z0-9_$]/.test(replacementNorm)))
    ) {
      return `BLOCKED_BY_PATCH_BOUNDARY_OVERLAP: Patch in ${relFile} begins mid-line with colliding prefix`;
    }
  }
  if (endIdx < norm.length && norm[endIdx] !== '\n') {
    const lineEndIdx = norm.indexOf('\n', endIdx);
    const trailingRest = norm.slice(endIdx, lineEndIdx === -1 ? norm.length : lineEndIdx);
    if (
      trailingRest.trim().length > 0 &&
      (targetNorm.includes('\n') || replacementNorm.includes('\n') || replacementNorm.trimEnd().endsWith(trailingRest.trim()))
    ) {
      return `BLOCKED_BY_PATCH_BOUNDARY_OVERLAP: Patch in ${relFile} ends mid-line before trailing "${trailingRest.trim().slice(0, 60)}"`;
    }
  }
  const afterSlice = norm.slice(endIdx);
  const afterBody = afterSlice.startsWith('\n') ? afterSlice.slice(1) : afterSlice;
  if (afterBody.length > 0 && replacementNorm.length > 0) {
    const repLines = replacementNorm.split('\n');
    const tgtLines = targetNorm.split('\n');
    const aftLines = afterBody.split('\n');
    const maxOverlap = Math.min(repLines.length, aftLines.length, 20);
    for (let k = maxOverlap; k >= 1; k--) {
      let matches = true;
      for (let j = 0; j < k; j++) {
        if (repLines[repLines.length - k + j] !== aftLines[j]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      const sameAsTargetTail = tgtLines.length >= k && tgtLines.slice(tgtLines.length - k).every((l, idx) => l === aftLines[idx]);
      if (sameAsTargetTail) break;
      const overlappedSlice = aftLines.slice(0, k);
      if (k >= 2 && overlappedSlice.some(l => /[A-Za-z0-9_$]/.test(l))) {
        return `BLOCKED_BY_PATCH_BOUNDARY_OVERLAP: Patch replacement in ${relFile} duplicates ${k} trailing line(s) immediately following targetSlice`;
      }
      if (k === 1) {
        const singleTrim = overlappedSlice[0].trim();
        if (singleTrim.length >= 16 && /[A-Za-z0-9_$]/.test(singleTrim) && !/^[{}()[\];,]+$/.test(singleTrim)) {
          return `BLOCKED_BY_PATCH_BOUNDARY_OVERLAP: Patch replacement in ${relFile} duplicates trailing line "${singleTrim.slice(0, 60)}"`;
        }
      }
      break;
    }
  }
  return null;
}

function applyCompiledPatches(patches, workspaceRoot, stepNumFilter = null, options = {}) {
  const indexed = (Array.isArray(patches) ? patches : []).map((p, idx) => ({ p, idx }));
  const filtered = Number.isInteger(stepNumFilter)
    ? indexed.filter(x => x.p.stepNum === stepNumFilter)
    : indexed;
  const skipKeys = new Set(Array.isArray(options.alreadyAppliedKeys) ? options.alreadyAppliedKeys : (options.alreadyAppliedKeys instanceof Set ? Array.from(options.alreadyAppliedKeys) : []));
  const activeItems = filtered.filter(({ p, idx }) => !skipKeys.has(getPatchSignatureKey(p, idx)));
  if (activeItems.length === 0) {
    return { ok: true, applied: 0, files: [], appliedOpIds: [], appliedKeys: [] };
  }
  const preImages = new Map(), createdFiles = new Set(), stagedWrites = new Map();
  const appliedOpIds = new Set(), appliedKeys = [];
  for (const { p, idx } of activeItems) {
    const rawFull = p.fullPath ? path.resolve(p.fullPath) : (workspaceRoot ? path.resolve(workspaceRoot, p.relFile) : path.resolve(p.relFile));
    const containment = assertPatchInsideWorkspace(rawFull, workspaceRoot);
    if (!containment.ok) return { ok: false, error: containment.error };
    const full = containment.canonicalPath;
    const existsOnDisk = fs.existsSync(full);
    const patchVerb = String(p.verb || p.mode || '').toUpperCase();
    const isCreateOrWrite = (patchVerb === 'CREATE' || patchVerb === 'WRITE') &&
      (typeof p.content === 'string' || (typeof p.replacement === 'string' && !p.targetSlice));
    if (isCreateOrWrite) {
      if (existsOnDisk) {
        if (!preImages.has(full)) preImages.set(full, fs.readFileSync(full, 'utf8'));
      } else {
        createdFiles.add(full);
      }
      const nextContent = typeof p.content === 'string' ? p.content : String(p.replacement || '');
      stagedWrites.set(full, nextContent);
      if (p.opId) appliedOpIds.add(p.opId);
      appliedKeys.push(getPatchSignatureKey(p, idx));
      continue;
    }
    if (!existsOnDisk && !stagedWrites.has(full)) return { ok: false, error: `Patch target missing: ${p.relFile}` };
    const diskRaw = existsOnDisk ? fs.readFileSync(full, 'utf8') : '';
    const raw = stagedWrites.has(full) ? stagedWrites.get(full) : diskRaw;
    if (existsOnDisk && !preImages.has(full)) preImages.set(full, diskRaw);
    const hasBom = raw.charCodeAt(0) === 0xFEFF, eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
    const targetNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
    const expFileSha = p.expectedFileSha256 ? String(p.expectedFileSha256).trim().toLowerCase() : '';
    if (expFileSha) {
      const liveFileSha = crypto.createHash('sha256').update(diskRaw, 'utf8').digest('hex').toLowerCase();
      const diskNorm = (diskRaw.charCodeAt(0) === 0xFEFF ? diskRaw.slice(1) : diskRaw).replace(/\r\n/g, '\n');
      const liveNormSha = crypto.createHash('sha256').update(diskNorm, 'utf8').digest('hex').toLowerCase();
      if (!liveFileSha.startsWith(expFileSha) && !liveNormSha.startsWith(expFileSha)) {
        return { ok: false, error: `ERR_STALE_SLICE_SHA: ${p.relFile} drifted on disk (expectedFile=${expFileSha}, actual=${liveFileSha.slice(0, expFileSha.length)})` };
      }
    }
    const count = norm.split(targetNorm).length - 1;
    const expSliceSha = p.expectedSha256 ? String(p.expectedSha256).trim().toLowerCase() : '';
    if (expSliceSha) {
      if (count === 0) {
        let actualSliceSha = 'missing';
        if (Number.isInteger(p.sliceStartLine) && Number.isInteger(p.sliceEndLine)) {
          const diskLines = (diskRaw.charCodeAt(0) === 0xFEFF ? diskRaw.slice(1) : diskRaw).replace(/\r\n/g, '\n').split('\n');
          const liveWindow = diskLines.slice(Math.max(0, p.sliceStartLine - 1), Math.max(0, p.sliceEndLine)).join('\n');
          actualSliceSha = crypto.createHash('sha256').update(liveWindow, 'utf8').digest('hex').slice(0, expSliceSha.length);
        }
        return { ok: false, error: `ERR_STALE_SLICE_SHA: target slice in ${p.relFile} drifted on disk (expected=${expSliceSha}, actual=${actualSliceSha})` };
      }
      const sliceSha = crypto.createHash('sha256').update(targetNorm, 'utf8').digest('hex').toLowerCase();
      if (!sliceSha.startsWith(expSliceSha)) {
        return { ok: false, error: `ERR_STALE_SLICE_SHA: slice SHA mismatch in ${p.relFile} (expected=${expSliceSha}, actual=${sliceSha.slice(0, expSliceSha.length)})` };
      }
    }
    if (count !== 1) return { ok: false, error: `Patch target slice in ${p.relFile} is not unique (count=${count})` };
    const sIdx = norm.indexOf(targetNorm);
    const replacementNorm = String(p.replacement || '').replace(/\r\n/g, '\n');
    const boundaryErr = detectPatchBoundaryOrTailOverlap(norm, sIdx, targetNorm, replacementNorm, p.relFile);
    if (boundaryErr) return { ok: false, error: boundaryErr };
    const nextNorm = norm.slice(0, sIdx) + replacementNorm + norm.slice(sIdx + targetNorm.length);
    stagedWrites.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
    if (p.opId) appliedOpIds.add(p.opId);
    appliedKeys.push(getPatchSignatureKey(p, idx));
  }
  for (const [full, nextContent] of stagedWrites.entries()) {
    if (/\.(?:js|cjs|mjs)$/i.test(full)) {
      const relForErr = workspaceRoot ? path.relative(workspaceRoot, full).replace(/\\/g, '/') : path.basename(full);
      const syn = checkJsBufferSyntaxInMemory(nextContent, relForErr);
      if (!syn.ok) {
        return {
          ok: false,
          error: `BLOCKED_BY_PATCH_SYNTAX_ERROR [${relForErr}]: ${syn.error}`
        };
      }
    }
  }
  try {
    for (const [full, nextContent] of stagedWrites.entries()) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, nextContent, 'utf8');
    }
    return {
      ok: true,
      applied: activeItems.length,
      files: Array.from(stagedWrites.keys()),
      appliedOpIds: Array.from(appliedOpIds),
      appliedKeys
    };
  } catch (err) {
    for (const [full, orig] of preImages.entries()) { try { fs.writeFileSync(full, orig, 'utf8'); } catch (rbErr) { void rbErr; } }
    for (const full of createdFiles) { try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (rbErr) { void rbErr; } }
    return { ok: false, error: `Atomic patch write failed (rolled back): ${err.message}` };
  }
}

function deduplicateStepOpsWithAutoApplied(stepOps = [], appliedOpIds = [], appliedPatchesMeta = []) {
  const opsList = Array.isArray(stepOps) ? stepOps : [];
  const appliedSet = new Set((Array.isArray(appliedOpIds) ? appliedOpIds : []).map(x => String(x).toUpperCase()));
  if (appliedSet.size === 0) {
    return { remainingOps: opsList, dedupBanner: '' };
  }
  const remainingOps = [];
  const remainingFiles = new Set();
  for (const item of opsList) {
    const s = String(item || '');
    const opM = s.match(/^\[(OP_[0-9.]+):(?:EDIT|WRITE):([^:\]]+)/i);
    if (opM) {
      const idUpper = opM[1].toUpperCase();
      if (appliedSet.has(idUpper)) continue;
      remainingFiles.add(opM[2].trim().toLowerCase());
    }
    remainingOps.push(item);
  }
  const filteredOps = remainingOps.filter(item => {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|/i);
    if (!ancM) return true;
    return remainingFiles.has(ancM[1].trim().toLowerCase());
  });
  const detailParts = [];
  for (const opId of appliedSet) {
    const matching = (Array.isArray(appliedPatchesMeta) ? appliedPatchesMeta : []).filter(p => String(p.opId || '').toUpperCase() === opId);
    if (matching.length > 0) {
      const files = Array.from(new Set(matching.map(m => m.relFile))).join(', ');
      detailParts.push(`${opId} (${matching.length} slice(s) on ${files})`);
    } else {
      detailParts.push(opId);
    }
  }
  const dedupBanner = `[AUTO_APPLIED_PATCHES | DO_NOT_REAPPLY: ${detailParts.join('; ')}]`;
  return { remainingOps: filteredOps, dedupBanner };
}

const DELEGATION_PATTERNS = [
  {
    regex: /\b(?:please\s+run|now\s+execute|you\s+should\s+run|you\s+can\s+run|you\s+need\s+to\s+run|run\s+the\s+command|run\s+the\s+following|go\s+ahead\s+and\s+run|try\s+running|execute\s+the\s+following|feel\s+free\s+to\s+run|make\s+sure\s+to\s+run|kindly\s+run|simply\s+run|please\s+execute)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'DIRECT_USER_INSTRUCTION'
  },
  {
    regex: /\b(?:in\s+(?:powershell|terminal|cmd|pwsh|bash|your\s+shell)[,\s]+(?:run|execute)|run\s+in\s+(?:powershell|terminal|cmd|pwsh|bash))\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'SHELL_DELEGATION'
  },
  {
    regex: /\b(?:please\s+(?:verify|test|check|build|commit)|you\s+can\s+(?:verify|test|check|build|commit))\s+(?:by\s+running|with)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'VERIFICATION_DELEGATION'
  },
  {
    regex: /(?:^|[\n\r])\s*(?:[-*]\s+|\d+\.\s+)?(?:Run|Execute)\s+(?:`([^`\n]+`)|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))/gi,
    category: 'IMPERATIVE_COMMAND_DIRECTIVE'
  }
];

const AUTOMATABLE_BINARIES = new Set([
  'node', 'npm', 'npx', 'svn', 'git', 'curl', 'msbuild', 'dotnet', 'python', 'python3', 'py',
  'pwsh', 'powershell', 'cmd', 'bash', 'sh', '7z', 'terser', 'rg', 'fd', 'cat', 'dir', 'ls',
  'grep', 'eslint', 'pytest', 'jest', 'mocha', 'cargo', 'go', 'make'
]);

function extractCandidateCommand(match) {
  return match[1] || match[2] || match[3] || match[4] || null;
}

function lintStepsAgainstDelegation(stepList) {
  if (!Array.isArray(stepList) || stepList.length === 0) return null;
  const violations = [];
  stepList.forEach((stepItem, idx) => {
    const text = typeof stepItem === 'string' ? stepItem : (stepItem?.summary || stepItem?.description || JSON.stringify(stepItem));
    for (const pat of DELEGATION_PATTERNS) {
      pat.regex.lastIndex = 0;
      let m;
      while ((m = pat.regex.exec(text)) !== null) {
        const cmd = extractCandidateCommand(m);
        const isBackticked = m[1] !== undefined;
        const firstToken = (cmd || '').split(/\s+/)[0].toLowerCase().replace(/^[.\\\/]+/, '');
        const isKnownBinary = AUTOMATABLE_BINARIES.has(firstToken);

        // For IMPERATIVE_COMMAND_DIRECTIVE, only flag if it targets a backticked command or known automatable CLI binary
        if (pat.category === 'IMPERATIVE_COMMAND_DIRECTIVE' && !isBackticked && !isKnownBinary) {
          continue;
        }

        violations.push({
          stepIndex: idx + 1,
          phrase: m[0].trim(),
          command: cmd,
          text: text
        });
      }
    }
  });
  return violations.length > 0 ? violations : null;
}

function formatStepDirectiveBlock(plan, stepNum) {
  if (!plan || !stepNum) return '';
  const parts = [];
  const c = plan.step_contracts && plan.step_contracts[stepNum];
  const a = plan.step_asserts && plan.step_asserts[stepNum];
  const v = plan.verify_cmd_by_step && plan.verify_cmd_by_step[stepNum];
  const cmds = (plan.step_cmds && Array.isArray(plan.step_cmds[stepNum])) ? plan.step_cmds[stepNum] : [];
  const dupVerify = Boolean(v && cmds.some(item => String((item && item.cmd) || item || '').trim() === String(v).trim()));
  const stepFlags = (plan.step_complete_flags && plan.step_complete_flags[stepNum]) || {};
  const autoVerifyEnabled = stepFlags.auto_verify === true;
  if (c) parts.push(`[CONTRACT_${stepNum}: ${c}]`);
  // Forward prior active [CONTRACT_*] signatures onto test/verify/integration steps (capped at 1200 chars)
  if (stepNum > 1 && plan.step_contracts && typeof plan.step_contracts === 'object') {
    const stepText = String((Array.isArray(plan.steps) && plan.steps[stepNum - 1]) || '');
    const stepOpsArr = (plan.anir_ops_by_step && Array.isArray(plan.anir_ops_by_step[stepNum])) ? plan.anir_ops_by_step[stepNum] : [];
    const isTestOrIntegStep = /\b(?:test|tests|verify|verification|integration|regression|e2e|spec)\b/i.test(stepText) ||
      stepOpsArr.some(op => /(?:^|[\\/:])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/:\]]*|[^\\/:\]]*[._-](?:test|spec))\.(?:js|ts|py|cs)/i.test(String(op || '')));
    if (isTestOrIntegStep) {
      const priorEntries = Object.keys(plan.step_contracts)
        .map(k => parseInt(k, 10))
        .filter(k => Number.isInteger(k) && k > 0 && k < stepNum && plan.step_contracts[k])
        .sort((x, y) => x - y)
        .map(k => `[CONTRACT_${k}: ${plan.step_contracts[k]}]`);
      if (priorEntries.length > 0) {
        let joined = priorEntries.join(' | ');
        if (joined.length > 1200) joined = joined.slice(0, 1197) + '...';
        parts.push(`[PRIOR_CONTRACTS: ${joined}]`);
      }
    }
  }
  if (a) parts.push(`[ASSERT_${stepNum}: ${a}]`);
  if (v) parts.push(dupVerify ? `[VERIFY_${stepNum}: ${v} | AUTO_VERIFY_DEDUP_WITH_CMD]` : `[VERIFY_${stepNum}: ${v}]`);
  if (autoVerifyEnabled) {
    parts.push(`[AUTO_VERIFY_HANDLES_CHECK: Step ${stepNum} auto_verify runs node --check / verify_cmd inside planning_step_complete; skip redundant manual node --check/verify commands]`);
  }
  return parts.length > 0 ? '\n' + parts.join('\n') : '';
}

function detectProfileFromPlanContent(mdText, explicitProfile) {
  const raw = String(explicitProfile || '').trim().toLowerCase();
  if (raw === 'neon_high' || raw === 'neon' || raw === 'nplan') return 'neon_high';
  if (raw === 'hydrogen' || raw === 'cplan') return 'hydrogen';
  if (raw === 'argon' || raw === 'aplan') return 'argon';
  if (raw === 'flash_handoff' || raw === 'fplan') return 'flash_handoff';
  if (raw === 'flash_classic') return 'flash_classic';
  const m = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(?:2\.[012]|3\.0|4\.[012]|5\.0)|[^\]]*\bVER:\s*(?:4\.[012]|5\.0))?[^\]]*\bPROFILE:\s*(NEON_HIGH|NEON|NPLAN|HYDROGEN|ARGON|FLASH_HANDOFF|FLASH_CLASSIC|FPLAN)\b/i);
  if (m) {
    const pUp = m[1].toUpperCase();
    if (pUp === 'FPLAN') return 'flash_handoff';
    if (pUp === 'NEON_HIGH' || pUp === 'NEON' || pUp === 'NPLAN') return 'neon_high';
    return m[1].toLowerCase();
  }
  return null;
}

function extractStepsFromAnirContent(mdText) {
  const out = [];
  for (const line of String(mdText || '').split(/\r?\n/)) {
    const am = line.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
    if (am) {
      const num = am[1];
      const body = am[2];
      const fileM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
      const sumM = body.match(/\bSUMMARY:\s*([^|\]\n]+)/i);
      const modM = body.match(/\bMODEL:\s*([A-Z_]+)/i);
      const summary = sumM ? sumM[1].trim() : body.trim();
      const fileTag = (fileM && !summary.includes(fileM[1].trim())) ? ` (${fileM[1].trim()})` : '';
      const modTag = (modM && !/\bMODEL:\s*[A-Z_]+/i.test(summary)) ? ` [MODEL: ${modM[1].toUpperCase()}]` : '';
      out.push(`Step ${num}: ${summary}${fileTag}${modTag} [WAITING APPROVAL]`);
      continue;
    }
    const sm = line.match(/^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?(Step\s+\d+\b[^\n]*)/i);
    if (sm) out.push(sm[1].replace(/\*\*/g, '').trim());
  }
  return out;
}

function stripBlindspotSections(txt) {
  const saved = [];
  const masked = String(txt || '').replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, (m) => {
    saved.push(m);
    return `__ANIR_REPLACE_BLOCK_${saved.length - 1}__`;
  });
  const stripped = masked
    .replace(/^\s*\[BLINDSPOT_COUNTERMEASURES\][\s\S]*/im, '')
    .replace(/^\s*#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b[\s\S]*/im, '')
    .replace(/^\s*\[BLINDSPOT\s*:[^\r\n]*$/gim, '')
    .replace(/^\s*##\s+[\s\S]*/m, '');
  return stripped.replace(/__ANIR_REPLACE_BLOCK_(\d+)__/g, (_, i) => saved[Number(i)] || '');
}

function detectSymbolBlockEndLine(lines, startIdx, langKind = 'brace') {
  if (!Array.isArray(lines) || startIdx < 0 || startIdx >= lines.length) return startIdx + 1;
  const maxIdx = Math.min(lines.length - 1, startIdx + 500);
  if (langKind === 'python') {
    const baseIndent = (lines[startIdx].match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
    let lastBodyIdx = startIdx;
    for (let j = startIdx + 1; j <= maxIdx; j++) {
      const ln = lines[j];
      if (/^\s*(?:#.*)?$/.test(ln)) continue;
      const indent = (ln.match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
      if (indent <= baseIndent) break;
      lastBodyIdx = j;
    }
    return lastBodyIdx + 1;
  }
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;
  for (let j = startIdx; j <= maxIdx; j++) {
    const ln = lines[j];
    let inQuote = null;
    for (let k = 0; k < ln.length; k++) {
      const ch = ln[k];
      const next = k + 1 < ln.length ? ln[k + 1] : '';
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; k++; }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') { k++; continue; }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; k++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; continue; }
      if (ch === '{') { depth++; seenOpen = true; }
      else if (ch === '}') {
        depth--;
        if (seenOpen && depth <= 0) return j + 1;
      }
    }
    if (!seenOpen && j > startIdx && /;\s*$/.test(ln)) return j + 1;
  }
  return startIdx + 1;
}

function resolveSymbolOrTextAnchor(fileContent, anchorToken) {
  const fc = String(fileContent || '').replace(/^\uFEFF/, '');
  const tok = String(anchorToken || '');
  if (!tok) return { found: false, pos: -1, line: -1, endLine: -1 };
  if (!tok.startsWith('@sym:')) {
    const pos = fc.indexOf(tok);
    if (pos === -1) return { found: false, pos: -1, line: -1, endLine: -1 };
    const line = fc.slice(0, pos).split(/\r?\n/).length;
    return { found: true, pos, line, endLine: line };
  }
  const symName = tok.slice(5).trim();
  if (!symName) return { found: false, pos: -1, line: -1, endLine: -1 };
  const esc = symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternDefs = [
    { rx: new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\s*\\(`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*class\\s+${esc}\\b[^\\r\\n{]*:`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(?:global:|script:|local:)?${esc}\\s*(?:\\(|\\{)`, 'im'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_]\\w*\\s*=>)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?(?:class|interface|enum|struct)\\s+${esc}\\b`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)+[A-Za-z0-9_<>\\[\\],.?\\s]+\\s+${esc}\\s*(?:\\(|=>|\\{)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`CREATE\\s+(?:OR\\s+ALTER\\s+)?(?:PROCEDURE|PROC|FUNCTION|VIEW|TRIGGER|TABLE)\\s+(?:\\[?\\w+\\]?\\.)?\\[?${esc}\\]?\\b`, 'im'), lang: 'brace' },
    { rx: new RegExp(`(?:^\\s*(?:(?:static|async)\\s+)*(?:(?:get|set)\\s+|\\*\\s*)?${esc}\\s*\\([^)]*\\)\\s*\\{|\\bexports\\.${esc}\\s*=|\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b)`, 'm'), lang: 'brace' }
  ];
  const lines = fc.split(/\r?\n/);
  for (const def of patternDefs) {
    const m = def.rx.exec(fc);
    if (m) {
      const startIdx = fc.slice(0, m.index).split(/\r?\n/).length - 1;
      const line = startIdx + 1;
      const endLine = detectSymbolBlockEndLine(lines, startIdx, def.lang);
      return { found: true, pos: m.index, line, endLine };
    }
  }
  return { found: false, pos: -1, line: -1, endLine: -1 };
}

function resolveSymbolAnchor(anchorToken, fileContent) {
  return resolveSymbolOrTextAnchor(fileContent, anchorToken);
}

function unquoteAssertToken(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    const inner = s.slice(1, -1);
    return inner.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\(["'`\\])/g, '$1');
  }
  return s;
}

function parseMachineAssertionsFromLine(assertBody, stepNum = 1) {
  const s = String(assertBody || '');
  const out = [];
  const fnRx = /(!?(?:CONTAINS|REGEX)|LIVE_MATCH)\s*\(/gi;
  let m;
  while ((m = fnRx.exec(s)) !== null) {
    const kind = m[1].toUpperCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 1, i = openIdx + 1;
    const args = [];
    let argStart = i;
    let expectRegex = true;
    while (i < s.length && depth > 0) {
      const ch = s[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const q = ch;
        i++;
        while (i < s.length) {
          if (s[i] === '\\') { i += 2; continue; }
          if (s[i] === q) { i++; break; }
          i++;
        }
        expectRegex = false;
        continue;
      }
      if (ch === '/' && expectRegex) {
        let j = i + 1, inClass = false, closed = false;
        while (j < s.length) {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '[') { inClass = true; j++; continue; }
          if (s[j] === ']' && inClass) { inClass = false; j++; continue; }
          if (s[j] === '/' && !inClass) { closed = true; j++; break; }
          j++;
        }
        if (closed) {
          while (j < s.length && /[gimsuy]/.test(s[j])) j++;
          i = j;
          expectRegex = false;
          continue;
        }
      }
      if (ch === '(') { depth++; expectRegex = true; i++; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) {
          const tail = s.slice(argStart, i).trim();
          if (tail) args.push(tail);
          i++;
          break;
        }
        expectRegex = false;
        i++;
        continue;
      }
      if (ch === ',' && depth === 1) {
        args.push(s.slice(argStart, i).trim());
        argStart = i + 1;
        expectRegex = true;
        i++;
        continue;
      }
      if (!/\s/.test(ch)) expectRegex = false;
      i++;
    }
    fnRx.lastIndex = i;
    if (args.length === 0) continue;
    const rawExpr = s.slice(m.index, i);
    if (kind === 'LIVE_MATCH') {
      out.push({
        stepNum,
        kind,
        file: unquoteAssertToken(args[0]),
        targetFile: args[1] ? unquoteAssertToken(args[1]) : null,
        value: '',
        flags: '',
        raw: rawExpr
      });
    } else {
      const fileArg = args.length >= 2 ? unquoteAssertToken(args[0]) : null;
      const patRaw = (args.length >= 2 ? args.slice(1).join(',') : args[0]).trim();
      if (kind === 'REGEX' || kind === '!REGEX') {
        const rxLit = patRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
        out.push({
          stepNum,
          kind,
          file: fileArg,
          targetFile: null,
          value: rxLit ? rxLit[1] : unquoteAssertToken(patRaw),
          flags: rxLit ? rxLit[2] : '',
          raw: rawExpr
        });
      } else {
        out.push({
          stepNum,
          kind,
          file: fileArg,
          targetFile: null,
          value: unquoteAssertToken(patRaw),
          flags: '',
          raw: rawExpr
        });
      }
    }
  }
  return out;
}

function resolveAssertPath(fileSpec, workspaceRoot) {
  const s = String(fileSpec || '').trim();
  if (!s) return '';
  if (/^~[\\\/]/.test(s) && USER_HOME) return path.resolve(USER_HOME, s.slice(2));
  return path.isAbsolute(s) ? path.resolve(s) : (workspaceRoot ? path.resolve(workspaceRoot, s) : path.resolve(s));
}

function evaluateStepMachineAsserts(assertList = [], workspaceRoot = '', defaultRelFiles = []) {
  if (!Array.isArray(assertList) || assertList.length === 0) return { ok: true, failures: [] };
  const failures = [];
  for (const item of assertList) {
    if (!item || !item.kind) continue;
    if (item.kind === 'LIVE_MATCH') {
      const srcPath = resolveAssertPath(item.file, workspaceRoot);
      let destSpec = item.targetFile;
      if (!destSpec && USER_HOME) {
        const mcpM = String(item.file || '').replace(/\\/g, '/').match(/^mcps\/([^\/]+)\/(.+)$/i);
        if (mcpM) destSpec = path.join(USER_HOME, '.gemini', 'mcp-servers', mcpM[1], mcpM[2]);
      }
      const destPath = resolveAssertPath(destSpec, workspaceRoot);
      if (!srcPath || !fs.existsSync(srcPath)) {
        failures.push(`${item.raw}: source file missing (${item.file})`);
        continue;
      }
      if (!destPath || !fs.existsSync(destPath)) {
        failures.push(`${item.raw}: live target missing (${destSpec || 'unresolved'})`);
        continue;
      }
      try {
        const b1 = fs.readFileSync(srcPath);
        const b2 = fs.readFileSync(destPath);
        if (Buffer.compare(b1, b2) !== 0) {
          failures.push(`${item.raw}: workspace bytes differ from live target`);
        }
      } catch (cmpErr) {
        failures.push(`${item.raw}: read comparison failed (${cmpErr.message})`);
      }
      continue;
    }

    const candidateFiles = item.file ? [item.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []);
    if (candidateFiles.length === 0) {
      failures.push(`${item.raw}: no target file specified or inferable from [OP_k.m]`);
      continue;
    }
    const checkSingleFile = (fRel) => {
      const full = resolveAssertPath(fRel, workspaceRoot);
      const exists = Boolean(full && fs.existsSync(full) && fs.statSync(full).isFile());
      if (item.kind === 'CONTAINS' || item.kind === 'REGEX') {
        if (!exists) return `${item.raw}: target file missing (${fRel})`;
      }
      if (!exists) return null;
      const normContent = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      if (item.kind === 'CONTAINS') {
        const needle = String(item.value || '').replace(/\r\n/g, '\n');
        if (!normContent.includes(needle)) return `${item.raw}: missing expected text in ${fRel}`;
      } else if (item.kind === '!CONTAINS') {
        const needle = String(item.value || '').replace(/\r\n/g, '\n');
        if (normContent.includes(needle)) return `${item.raw}: forbidden text still present in ${fRel}`;
      } else if (item.kind === 'REGEX') {
        try {
          const rx = new RegExp(item.value, item.flags || '');
          if (!rx.test(normContent)) return `${item.raw}: pattern not matched in ${fRel}`;
        } catch (rxErr) {
          return `${item.raw}: invalid regex (${rxErr.message})`;
        }
      } else if (item.kind === '!REGEX') {
        try {
          const rx = new RegExp(item.value, item.flags || '');
          if (rx.test(normContent)) return `${item.raw}: forbidden pattern matched in ${fRel}`;
        } catch (rxErr) {
          return `${item.raw}: invalid regex (${rxErr.message})`;
        }
      }
      return null;
    };

    for (const fRel of candidateFiles) {
      const failMsg = checkSingleFile(fRel);
      if (failMsg) failures.push(failMsg);
    }
  }
  return { ok: failures.length === 0, failures };
}

function countStepCodeFilesExcludingCompanions(matchedFiles = []) {
  const uniqueEntries = new Map();
  for (const raw of (matchedFiles || [])) {
    const norm = String(raw || '').trim().replace(/\\/g, '/');
    if (!norm) continue;
    const baseKey = path.basename(norm).toLowerCase();
    const normKey = norm.toLowerCase();
    if (!uniqueEntries.has(baseKey)) {
      uniqueEntries.set(baseKey, { norm, normKey, baseKey });
    }
  }
  const nonMinEntries = new Map();
  const minEntries = [];
  const checksumCompanions = [];
  for (const item of uniqueEntries.values()) {
    if (QUICK_FIX_MINIFIED_FILE_REGEX.test(item.baseKey)) {
      minEntries.push(item);
    } else if (item.baseKey === 'checksums.json') {
      checksumCompanions.push(item);
    } else {
      nonMinEntries.set(item.baseKey, item);
    }
  }
  const result = new Set(nonMinEntries.keys());
  for (const minItem of minEntries) {
    const siblings = resolveCompanionBundleSiblings(minItem.norm);
    const hasPairedSource = siblings.some(sib => {
      const sibBase = path.basename(sib).toLowerCase();
      const paired = nonMinEntries.get(sibBase);
      if (!paired) return false;
      const minDir = minItem.normKey.includes('/') ? path.dirname(minItem.normKey) : '';
      const srcDir = paired.normKey.includes('/') ? path.dirname(paired.normKey) : '';
      return !minDir || !srcDir || minDir === srcDir;
    });
    if (!hasPairedSource) {
      result.add(minItem.baseKey);
    }
  }
  for (const chkItem of checksumCompanions) {
    const chkDir = chkItem.normKey.includes('/') ? path.dirname(chkItem.normKey) : '';
    const hasPairedPkgFile = Array.from(nonMinEntries.values()).some(paired => {
      const pkgComps = resolvePackageCompanionFiles(paired.norm);
      if (pkgComps.some(c => c.toLowerCase() === chkItem.normKey)) return true;
      const srcDir = paired.normKey.includes('/') ? path.dirname(paired.normKey) : '';
      return !chkDir || !srcDir || chkDir === srcDir;
    });
    if (!hasPairedPkgFile) {
      result.add(chkItem.baseKey);
    }
  }
  return result;
}

function simulateFplanDryRun(mdText, workspaceRoot, profile = 'flash_handoff', executedSteps = new Set(), seedIrOps = null) {
  const errors = [], patches = [];
  const stepBlocks = String(mdText || '').split(/(?=^\s*\[STEP_\d+\b|^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+\d+\b)/m);
  const memFiles = new Map();
  const seedCreatesByStep = new Map();
  if (Array.isArray(seedIrOps)) {
    for (const op of seedIrOps) {
      if (!op || typeof op !== 'object') continue;
      const verb = String(op.verb || 'EDIT').toUpperCase();
      if ((verb !== 'CREATE' && verb !== 'WRITE') || typeof op.content !== 'string') continue;
      const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/');
      if (!relFile) continue;
      const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
      const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
      if (!seedCreatesByStep.has(sNum)) seedCreatesByStep.set(sNum, []);
      seedCreatesByStep.get(sNum).push({ fullPath, content: op.content });
    }
  }
  const appliedSeedSteps = new Set();
  const stripOuterDirectiveBackticks = (rawVal) => {
    const trimmed = String(rawVal || '').trim();
    if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`') && !trimmed.slice(1, -1).includes('`')) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };
  const fileLineEdits = new Map();
  const getPriorLineShift = (fullPathKey, declaredOrigLine) => {
    const edits = fileLineEdits.get(fullPathKey);
    if (!edits || edits.length === 0) return 0;
    let total = 0;
    for (const ed of edits) {
      if (ed.origLine < declaredOrigLine) total += ed.delta;
    }
    return total;
  };
  const mapCurrentToOrigLine = (fullPathKey, currLine) => {
    const edits = fileLineEdits.get(fullPathKey);
    if (!edits || edits.length === 0) return currLine;
    const sorted = edits.slice().sort((a, b) => a.origLine - b.origLine);
    let shift = 0;
    for (const ed of sorted) {
      if (ed.origLine + shift < currLine) shift += ed.delta;
      else break;
    }
    return Math.max(1, currLine - shift);
  };
  const escapeRxLiteral = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const blk of stepBlocks) {
    const sm = blk.match(/^\s*(?:\[STEP_(\d+)\b|(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b)/i);
    if (!sm) continue;
    const stepNum = parseInt(sm[1] || sm[2], 10);
    if (seedCreatesByStep.size > 0) {
      const pendingSeedSteps = Array.from(seedCreatesByStep.keys())
        .filter(s => s <= stepNum && !appliedSeedSteps.has(s))
        .sort((a, b) => a - b);
      for (const s of pendingSeedSteps) {
        appliedSeedSteps.add(s);
        for (const item of seedCreatesByStep.get(s)) {
          memFiles.set(item.fullPath, item.content);
        }
      }
    }
    const stepExecDone = (executedSteps instanceof Set && executedSteps.has(stepNum)) || /\[\s*(?:EXECUTED|COMPLETED)\s*\]/i.test(blk.split(/\r?\n/)[0]);
    const cleanBlk = stripBlindspotSections(blk);
    const nonReplaceText = cleanBlk
      .replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '')
      .replace(/^\s*\[(?:VERIFY|COMPLETE|CMD|CONTRACT|ASSERT|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)_[^\]]*\]\s*$/gim, '');
    const codeFiles = countStepCodeFilesExcludingCompanions(nonReplaceText.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []);
    if (profile === 'flash_handoff' && codeFiles.size > 1) {
      errors.push(`Step ${stepNum} (BLOCKED_BY_FPLAN_MULTI_FILE): fplan requires <=1 code file/step (found ${codeFiles.size})`);
    } else if ((profile === 'hydrogen' || profile === 'neon_high') && codeFiles.size > 3) {
      errors.push(`Step ${stepNum} (BLOCKED_BY_STEP_SIZING_GATE): ${profile} requires <=3 code files/step (found ${codeFiles.size})`);
    }

    const defaultFileM = cleanBlk.match(/\bFILE:\s*`?([^\s|\]`]+)`?/i)
      || cleanBlk.match(/\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE|CREATE)\s+`?([^\s\]#|`]+)`?/i)
      || cleanBlk.match(/\[ISA_OP\|[0-9.]+\|S\d+\|(?:EDIT|WRITE|CREATE)\|([^|\]\s]+)/i);
    const defaultOpM = cleanBlk.match(/\[OP_([0-9.]+)\s*:([^\]]*)\]/i)
      || cleanBlk.match(/\[ISA_OP\|([0-9.]+)\|([^\]]*)\]/i);
    let activeRelFile = defaultFileM ? defaultFileM[1].trim() : null;
    let activeOpId = defaultOpM ? `OP_${defaultOpM[1]}` : null;
    let activeOpStartLine = null;
    let activeOpEndLine = null;
    let activeAllowLargeRefactor = false;
    if (defaultOpM) {
      const defLr = defaultOpM[2].match(/(?:#|\|)L(\d+)(?:-L?(\d+))?/i);
      if (defLr) {
        activeOpStartLine = parseInt(defLr[1], 10);
        activeOpEndLine = parseInt(defLr[2] || defLr[1], 10);
      }
      activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(defaultOpM[2]);
    }
    const repRx = /<<<REPLACE\r?\n([\s\S]*?)\r?\nREPLACE>>>/g;
    let repM, lastEndIdx = 0;
    while ((repM = repRx.exec(cleanBlk)) !== null) {
      const seg = cleanBlk.slice(lastEndIdx, repM.index);
      lastEndIdx = repRx.lastIndex;
      const segFileMatches = Array.from(seg.matchAll(/(?:\bFILE:\s*`?([^\s|\]`]+)`?|\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE|CREATE)\s+`?([^\s\]#|`]+)`?|\[ISA_OP\|[0-9.]+\|S\d+\|(?:EDIT|WRITE|CREATE)\|([^|\]\s]+))/gi));
      if (segFileMatches.length > 0) {
        const lastFM = segFileMatches[segFileMatches.length - 1];
        activeRelFile = (lastFM[1] || lastFM[2] || lastFM[3]).trim();
      }
      const segOpMatches = Array.from(seg.matchAll(/(?:\[OP_([0-9.]+)\s*:([^\]]*)\]|\[ISA_OP\|([0-9.]+)\|([^\]]*)\])/gi));
      if (segOpMatches.length > 0) {
        const lastOp = segOpMatches[segOpMatches.length - 1];
        activeOpId = `OP_${lastOp[1] || lastOp[3]}`;
        const opBody = lastOp[2] || lastOp[4] || '';
        const lrM = opBody.match(/(?:#|\|)L(\d+)(?:-L?(\d+))?/i);
        activeOpStartLine = lrM ? parseInt(lrM[1], 10) : null;
        activeOpEndLine = lrM ? parseInt(lrM[2] || lrM[1], 10) : null;
        activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(opBody);
      } else if (segFileMatches.length > 0) {
        activeOpStartLine = null;
        activeOpEndLine = null;
        activeAllowLargeRefactor = false;
      }
      const tsMatches = Array.from(seg.matchAll(/TARGET_START:[ \t]*([^\r\n]+)/gi));
      const teMatches = Array.from(seg.matchAll(/TARGET_END:[ \t]*([^\r\n]+)/gi));
      const parsedDual = parsePatchBlockToTargetReplacement(repM[0]);
      const tStart = tsMatches.length > 0 ? stripOuterDirectiveBackticks(tsMatches[tsMatches.length - 1][1]) : '';
      const tEnd = teMatches.length > 0 ? stripOuterDirectiveBackticks(teMatches[teMatches.length - 1][1]) : tStart;
      const isDualBlock = Boolean(
        parsedDual &&
        typeof parsedDual.target === 'string' &&
        parsedDual.target.length > 0 &&
        (tsMatches.length === 0 || parsedDual.target.replace(/\r\n/g, '\n').includes(tStart.replace(/\r\n/g, '\n')))
      );
      if (!activeRelFile || (!isDualBlock && tsMatches.length === 0)) continue;

      const full = workspaceRoot ? path.resolve(workspaceRoot, activeRelFile) : path.resolve(activeRelFile);
      const replacementNorm = (isDualBlock ? parsedDual.replacement : repM[1]).replace(/\r\n/g, '\n');
      if (stepExecDone) {
        const doneSlice = isDualBlock ? parsedDual.target.replace(/\r\n/g, '\n') : tStart;
        const doneSliceSha = crypto.createHash('sha256').update(doneSlice, 'utf8').digest('hex').slice(0, 12);
        patches.push({ stepNum, opId: activeOpId, relFile: activeRelFile, fullPath: full, targetSlice: doneSlice, replacement: replacementNorm, expectedSha256: doneSliceSha });
        continue;
      }
      if (!memFiles.has(full) && !fs.existsSync(full)) { errors.push(`Step ${stepNum}: target file not found (${activeRelFile})`); continue; }
      const raw = memFiles.has(full) ? memFiles.get(full) : fs.readFileSync(full, 'utf8');
      const hasBom = raw.charCodeAt(0) === 0xFEFF, eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');

      let sIdx = -1;
      let sliceEndPos = -1;
      let slice = '';
      if (isDualBlock) {
        const exactTargetNorm = parsedDual.target.replace(/\r\n/g, '\n');
        const rawStartIdx = norm.indexOf(exactTargetNorm);
        if (rawStartIdx === -1) { errors.push(`Step ${stepNum}: exact <<<REPLACE target not found in ${activeRelFile}`); continue; }
        sIdx = rawStartIdx;
        slice = exactTargetNorm;
        sliceEndPos = sIdx + slice.length;
      } else {
        const rawStartIdx = norm.indexOf(tStart);
        if (rawStartIdx === -1) { errors.push(`Step ${stepNum}: TARGET_START "${tStart}" not found in ${activeRelFile}`); continue; }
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
            if (endPositions.length > 1 && Number.isInteger(activeOpEndLine) && activeOpEndLine > 0) {
              const expectedEndLine = activeOpEndLine + getPriorLineShift(full, activeOpEndLine);
              let bestPos = endPositions[0];
              let bestDist = Infinity;
              for (const pos of endPositions) {
                const candLine = norm.slice(0, pos + tEnd.length).split('\n').length;
                const dist = Math.abs(candLine - expectedEndLine);
                if (dist < bestDist) {
                  bestDist = dist;
                  bestPos = pos;
                }
              }
              eIdx = bestPos;
            } else {
              eIdx = endPositions[0];
            }
          }
        }
        if (eIdx === -1) { errors.push(`Step ${stepNum}: TARGET_END "${tEnd}" not found in ${activeRelFile}`); continue; }
        sIdx = rawStartIdx;
        const lineStartPos = norm.lastIndexOf('\n', rawStartIdx) + 1;
        const leadingBeforeStart = norm.slice(lineStartPos, rawStartIdx);
        if (leadingBeforeStart.length > 0 && /^[ \t]+$/.test(leadingBeforeStart) && /^[ \t]/.test(replacementNorm)) {
          sIdx = lineStartPos;
        }
        sliceEndPos = tEnd === tStart ? eIdx : eIdx + tEnd.length;
        slice = norm.slice(sIdx, sliceEndPos);
      }
      const count = norm.split(slice).length - 1;
      if (count !== 1) { errors.push(`Step ${stepNum} (BLOCKED_BY_NON_UNIQUE_TARGET): slice count=${count} in ${activeRelFile}`); continue; }

      const sliceStartLine = norm.slice(0, sIdx).split('\n').length;
      const sliceEndLine = norm.slice(0, sliceEndPos).split('\n').length;
      const sliceLineSpan = sliceEndLine - sliceStartLine + 1;
      const opTag = activeOpId || 'PATCH';

      if (!isDualBlock) {
        const nextStartIdx = tEnd !== tStart ? norm.indexOf(tStart, sIdx + tStart.length) : -1;
        if (!activeAllowLargeRefactor && nextStartIdx !== -1 && nextStartIdx < sliceEndPos - tEnd.length) {
          errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" occurs again inside matched slice (#L${sliceStartLine}-L${sliceEndLine}) in ${activeRelFile}; matched an earlier occurrence. Disambiguate TARGET_START.`);
          continue;
        }
        if (!activeAllowLargeRefactor && Number.isInteger(activeOpStartLine) && activeOpStartLine > 0) {
          const expectedStartLine = activeOpStartLine + getPriorLineShift(full, activeOpStartLine);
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
              errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" matched earlier occurrence at #L${sliceStartLine} instead of declared #L${activeOpStartLine} (closer match at #L${closerLine}) in ${activeRelFile}. Disambiguate TARGET_START.`);
              continue;
            }
          }
        }
      }
      if (!activeAllowLargeRefactor && sliceLineSpan > PATCH_SLICE_MAX_LINES) {
        errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled TARGET_START..TARGET_END slice spans ${sliceLineSpan} lines (#L${sliceStartLine}-L${sliceEndLine}, >${PATCH_SLICE_MAX_LINES} ceiling) in ${activeRelFile}. Narrow TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.`);
        continue;
      }
      if (!activeAllowLargeRefactor && sliceLineSpan > 1) {
        const interiorLines = slice.split('\n').slice(1);
        const droppedBoundaries = [];
        for (const rawLn of interiorLines) {
          const caseM = rawLn.match(/^\s*case\s+(['"`][^'"`\r\n]+['"`]|\d+)\s*:/);
          if (caseM) {
            const caseRx = new RegExp(`^\\s*case\\s+${escapeRxLiteral(caseM[1])}\\s*:`, 'm');
            if (!caseRx.test(replacementNorm)) droppedBoundaries.push(`case ${caseM[1]}:`);
            continue;
          }
          const symM = rawLn.match(/^(?:export\s+)?(?:async\s+)?(function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
          if (symM) {
            const tok = `${symM[1]} ${symM[2]}`;
            if (!new RegExp(`\\b${symM[1]}\\s+${escapeRxLiteral(symM[2])}\\b`).test(replacementNorm)) droppedBoundaries.push(tok);
          }
        }
        if (droppedBoundaries.length > 0) {
          errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled slice (#L${sliceStartLine}-L${sliceEndLine}) in ${activeRelFile} drops interior handler/symbol boundary (${droppedBoundaries.slice(0, 3).join(', ')}); verify TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.`);
          continue;
        }
      }

      const nextNorm = norm.slice(0, sIdx) + replacementNorm + norm.slice(sIdx + slice.length);
      const lineDelta = replacementNorm.split('\n').length - slice.split('\n').length;
      if (lineDelta !== 0) {
        if (!fileLineEdits.has(full)) fileLineEdits.set(full, []);
        fileLineEdits.get(full).push({ origLine: mapCurrentToOrigLine(full, sliceStartLine), delta: lineDelta });
      }
      memFiles.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
      const expectedSha256 = crypto.createHash('sha256').update(slice, 'utf8').digest('hex').slice(0, 12);
      patches.push({ stepNum, opId: activeOpId, relFile: activeRelFile, fullPath: full, targetSlice: slice, replacement: replacementNorm, sliceStartLine, sliceEndLine, sliceLineSpan, expectedSha256 });
    }
  }
  if (memFiles.size > 0) {
    const syntaxCheck = pgVerifier.validatePatchedBuffersSyntax(memFiles, workspaceRoot);
    if (!syntaxCheck.ok) {
      errors.push(...syntaxCheck.errors);
    }
  }
  return { ok: errors.length === 0, errors, patches, memFiles };
}

function normalizeVerifyCmd(raw) {
  if (raw === null || raw === undefined) return null;
  let cleaned = String(raw).trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^\s*VERIFY_CMD\s*[:=]\s*/i, '');
  cleaned = cleaned.replace(/\s*\|\s*EXPECT\s*:[\s\S]*$/i, '');
  cleaned = cleaned.trim().replace(/^`([^`]+)`$/, '$1').trim();
  if (!cleaned || /^(?:none|n\/a|null|noop|skip|-|\u2014)$/i.test(cleaned)) return null;
  return cleaned;
}

function normalizeVerifyCmdForShell(cmd, platform = process.platform) {
  const cleaned = normalizeVerifyCmd(cmd);
  if (!cleaned) return null;
  if (platform !== 'win32') return cleaned;
  if (/^(?:pwsh|powershell)(?:\.exe)?\b/i.test(cleaned)) return cleaned;

  const hasPsCmdletOrVar = /(?:\$(?:env:|ErrorActionPreference\b|LASTEXITCODE\b|PSVersionTable\b|PSScriptRoot\b|PSCommandPath\b|null\b|true\b|false\b)|\b(?:Get|Select|Set|Where|ForEach|Out|New|Remove|Test|Write)-[A-Za-z]+)/i.test(cleaned);
  const bareAmpersandDoubleQuoted = cleaned.match(/^&\s*("[^"]+"[^\r\n]*)$/);
  if (bareAmpersandDoubleQuoted && !hasPsCmdletOrVar && !/[;\n|]/.test(cleaned)) {
    return bareAmpersandDoubleQuoted[1].trim();
  }
  const hasPsCallSyntax = /^&\s*(?:"[^"]+"|'[^']+')/.test(cleaned);
  if (hasPsCmdletOrVar || hasPsCallSyntax) {
    const encoded = Buffer.from(cleaned, 'utf16le').toString('base64');
    return `pwsh -NoProfile -EncodedCommand ${encoded}`;
  }
  return cleaned;
}

function parseHygieneDirective(body, stepNum = 1) {
  const raw = String(body || '').trim().replace(/;+\s*$/, '').trim();
  const parts = splitAnirSegments(raw);
  let file = null, bom = null, eol = null, noEmdash = false, noNonAscii = false, freshMini = null;
  const unknownTokens = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const fileM = seg.match(/^file\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fileM) { file = fileM[1].trim(); continue; }
    const bomM = seg.match(/^BOM\s*[:=]\s*(0|1|true|false)$/i);
    if (bomM) { bom = (bomM[1] === '1' || bomM[1].toLowerCase() === 'true') ? 1 : 0; continue; }
    if (/^!BOM$/i.test(seg) || /^NO_BOM$/i.test(seg)) { bom = 0; continue; }
    const noBomM = seg.match(/^NO_BOM\s*[:=]\s*(0|1|true|false)$/i);
    if (noBomM) { bom = (noBomM[1] === '1' || noBomM[1].toLowerCase() === 'true') ? 0 : 1; continue; }
    const eolM = seg.match(/^EOL\s*[:=]\s*(CRLF|LF)$/i);
    if (eolM) { eol = eolM[1].toUpperCase(); continue; }
    if (/^!EMDASH$/i.test(seg) || /^NO_EMDASH$/i.test(seg) || /^EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg)) { noEmdash = true; continue; }
    if (/^EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg)) { noEmdash = false; continue; }
    if (/^!NONASCII$/i.test(seg) || /^NO_NONASCII$/i.test(seg) || /^ASCII_ONLY$/i.test(seg) || /^ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)$/i.test(seg) || /^(?:NONASCII|NO_NONASCII)\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
      noNonAscii = !/^(?:NO_NONASCII\s*[:=]\s*(?:0|false)|NONASCII\s*[:=]\s*(?:1|true))$/i.test(seg);
      continue;
    }
    if (/^ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) { noNonAscii = false; continue; }
    const fmM = seg.match(/^FRESH_MINI\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fmM) {
      const val = fmM[1].trim();
      freshMini = val.toLowerCase() === 'true' ? true : (val.toLowerCase() === 'false' ? false : val);
      continue;
    }
    if (i === 0 && !file && !seg.includes('=') && !seg.includes(':') && !seg.startsWith('!') && !/\s/.test(seg) && /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(seg.replace(/^["'`]|["'`]$/g, ''))) {
      file = seg.replace(/^["'`]|["'`]$/g, '').trim();
      continue;
    }
    unknownTokens.push(seg);
  }
  return { stepNum, raw, file, bom, eol, noEmdash, noNonAscii, freshMini, unknownTokens };
}

function splitAnirSegments(raw) {
  const s = String(raw || '');
  const parts = [];
  let buf = '';
  let inQuote = null;
  let inRegex = false;
  let inCharClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inRegex) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === '[') {
        inCharClass = true;
      } else if (ch === ']' && inCharClass) {
        inCharClass = false;
      } else if (ch === '/' && !inCharClass) {
        inRegex = false;
      }
      continue;
    }
    if (inQuote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      buf += ch;
      continue;
    }
    if (ch === '/' && (i === 0 || /[\s:=|]/.test(s[i - 1]))) {
      let cc = false;
      let closeIdx = -1;
      for (let j = i + 1; j < s.length; j++) {
        const cj = s[j];
        if (cj === '\\') { j++; continue; }
        if (cj === '[') { cc = true; continue; }
        if (cj === ']' && cc) { cc = false; continue; }
        if (cj === '/' && !cc) { closeIdx = j; break; }
      }
      if (closeIdx > i + 1) {
        const tail = s.slice(closeIdx + 1);
        if (/^[gimsuy]*(?:\s*(?:\||$))/.test(tail)) {
          inRegex = true;
          inCharClass = false;
          buf += ch;
          continue;
        }
      }
    }
    if (ch === '|') {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tailTrimmed = buf.trim();
  if (tailTrimmed) parts.push(tailTrimmed);
  return parts;
}

function parseSweepDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let dir = '.', hasExplicitDir = false, pattern = null, flags = '', expectMax = 0, expectMin = null, glob = null;
  let hasExplicitMax = false, hasExplicitMin = false;
  const unknownKeys = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const dirM = seg.match(/^(?:dir|path|scope|file|target)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (dirM) { dir = dirM[1].trim(); hasExplicitDir = true; continue; }
    const patM = seg.match(/^(?:pattern|regex|match)\s*[:=]\s*(.+)$/i);
    if (patM) {
      const pRaw = patM[1].trim();
      const rxLit = pRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(pRaw); flags = ''; }
      continue;
    }
    const flagsM = seg.match(/^flags\s*[:=]\s*["'`]?([gimsuy]*)["'`]?$/i);
    if (flagsM) { flags = flagsM[1].trim(); continue; }
    const maxM = seg.match(/^(?:expect_max|expect|max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { expectMax = parseInt(maxM[1], 10); hasExplicitMax = true; continue; }
    const minM = seg.match(/^(?:expect_min|min)\s*[:=]\s*(\d+)$/i);
    if (minM) { expectMin = parseInt(minM[1], 10); hasExplicitMin = true; continue; }
    const globM = seg.match(/^(?:glob|ext)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (globM) { glob = globM[1].trim(); continue; }
    if (i === 0 && !seg.includes('=') && !seg.includes(':')) {
      dir = seg.replace(/^["'`]|["'`]$/g, '').trim();
      hasExplicitDir = true;
      continue;
    }
    if (i === 1 && !pattern && !seg.includes('=') && !seg.includes(':')) {
      const rxLit = seg.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(seg); }
      continue;
    }
    const kvM = seg.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:=]/);
    unknownKeys.push(kvM ? kvM[1] : seg);
  }
  if (hasExplicitMin && !hasExplicitMax) expectMax = null;
  return { stepNum, raw, dir, hasExplicitDir, pattern, flags, expectMax, expectMin, glob, unknownKeys };
}

function inferSweepDirFromStepOps(stepOpsList) {
  const files = [];
  const seen = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || op.verb === 'DELETE' || !op.file) continue;
    const norm = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm) continue;
    const k = norm.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      files.push(norm);
    }
  }
  if (files.length === 0) return null;
  if (files.length === 1) return files[0];
  const dirSegsList = files.map(f => {
    const d = path.posix.dirname(f);
    return d === '.' ? [] : d.split('/').filter(Boolean);
  });
  let common = dirSegsList[0];
  for (let i = 1; i < dirSegsList.length; i++) {
    const next = dirSegsList[i];
    let len = 0;
    while (len < common.length && len < next.length && common[len] === next[len]) len++;
    common = common.slice(0, len);
  }
  return common.length > 0 ? common.join('/') : '.';
}

function parseNoCollisionDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let file = null, token = null, max = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const fileM = seg.match(/^(?:file|path)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fileM) { file = fileM[1].trim(); continue; }
    const tokM = seg.match(/^(?:token|symbol|pattern|name)\s*[:=]\s*(.+)$/i);
    if (tokM) { token = unquoteAssertToken(tokM[1].trim()); continue; }
    const maxM = seg.match(/^(?:max|expect_max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { max = parseInt(maxM[1], 10); continue; }
    if (!file && i === 0 && !seg.includes('=')) {
      file = seg.replace(/^["'`]|["'`]$/g, '').trim();
    } else if (!token && i <= 1) {
      token = unquoteAssertToken(seg);
    }
  }
  return { stepNum, raw, file, token, max };
}

function findOffendingCharPositions(txt, predicate, maxHits = 5) {
  const s = String(txt || '');
  const cap = Number.isInteger(maxHits) && maxHits > 0 ? maxHits : 5;
  const hits = [];
  let total = 0;
  let line = 1;
  let col = 1;
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const step = cp > 0xFFFF ? 2 : 1;
    if (typeof predicate === 'function' && predicate(ch, cp, i)) {
      total++;
      if (hits.length < cap) {
        const lineStart = i > 0 ? s.lastIndexOf('\n', i - 1) + 1 : 0;
        const rawEnd = s.indexOf('\n', i);
        const lineEnd = rawEnd === -1 ? s.length : (rawEnd > 0 && s[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd);
        let winStart = Math.max(lineStart, i - 16);
        let winEnd = Math.min(lineEnd, i + step + 16);
        if (winStart > lineStart && s.charCodeAt(winStart) >= 0xDC00 && s.charCodeAt(winStart) <= 0xDFFF) winStart--;
        if (winEnd < lineEnd && s.charCodeAt(winEnd - 1) >= 0xD800 && s.charCodeAt(winEnd - 1) <= 0xDBFF) winEnd++;
        const rawSnip = s.slice(winStart, winEnd).trim();
        let safeSnip = '';
        for (let j = 0; j < rawSnip.length;) {
          const scp = rawSnip.codePointAt(j);
          const sch = String.fromCodePoint(scp);
          if (sch === '"') safeSnip += '\\"';
          else if (scp === 0x09) safeSnip += ' ';
          else if (scp < 0x20 || scp === 0x7F) safeSnip += `\\x${scp.toString(16).toUpperCase().padStart(2, '0')}`;
          else if (scp > 0x7F) safeSnip += scp <= 0xFFFF ? `\\u${scp.toString(16).toUpperCase().padStart(4, '0')}` : `\\u{${scp.toString(16).toUpperCase()}}`;
          else safeSnip += sch;
          j += scp > 0xFFFF ? 2 : 1;
        }
        const hex = cp.toString(16).toUpperCase().padStart(4, '0');
        hits.push({ line, col, codePoint: cp, hex, snippet: safeSnip, label: `L${line}:${col} (U+${hex} "${safeSnip}")` });
      }
    }
    if (ch === '\n') {
      line++;
      col = 1;
    } else if (ch !== '\r') {
      col++;
    }
    i += step;
  }
  return { total, hits };
}

function evaluateStepHygieneChecks(hygieneList = [], workspaceRoot = '', defaultRelFiles = []) {
  if (!Array.isArray(hygieneList) || hygieneList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  for (const rule of hygieneList) {
    if (!rule) continue;
    const targets = rule.file ? [rule.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []);
    if (targets.length === 0) {
      failures.push(`[HYGIENE_${rule.stepNum}]: no target file specified or inferable`);
      continue;
    }
    for (const rel of targets) {
      const full = resolveAssertPath(rel, workspaceRoot);
      if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        failures.push(`${rel}: target file missing for HYGIENE check`);
        continue;
      }
      checked++;
      const buf = fs.readFileSync(full);
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      const hasDoubleBom = buf.length >= 6 && hasBom && buf[3] === 0xEF && buf[4] === 0xBB && buf[5] === 0xBF;
      if (rule.bom === 1) {
        if (!hasBom) failures.push(`${rel}: missing required UTF-8 BOM (BOM=1)`);
        else if (hasDoubleBom) failures.push(`${rel}: duplicate double UTF-8 BOM detected (BOM=1)`);
      } else if (rule.bom === 0 && hasBom) {
        failures.push(`${rel}: unexpected UTF-8 BOM present (BOM=0)`);
      }
      const txt = buf.toString('utf8');
      if (rule.eol === 'CRLF' && /(?<!\r)\n/.test(txt)) {
        failures.push(`${rel}: LF-only line ending(s) detected (EOL=CRLF required)`);
      } else if (rule.eol === 'LF' && /\r/.test(txt)) {
        failures.push(`${rel}: CR/CRLF line ending(s) detected (EOL=LF required)`);
      }
      if (rule.noEmdash && txt.includes('\u2014')) {
        const pos = findOffendingCharPositions(txt, ch => ch === '\u2014', 5);
        const detail = pos.hits.length > 0
          ? ` at ${pos.hits.map(h => h.label).join(', ')}${pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more, ${pos.total} total)` : ''}`
          : '';
        failures.push(`${rel}: forbidden U+2014 em-dash detected (!EMDASH)${detail}`);
      }
      if (rule.noNonAscii && /[^\x00-\x7F]/.test(txt)) {
        const pos = findOffendingCharPositions(txt, ch => ch.codePointAt(0) > 0x7F, 5);
        const detail = pos.hits.length > 0
          ? ` at ${pos.hits.map(h => h.label).join(', ')}${pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more, ${pos.total} total)` : ''}`
          : '';
        failures.push(`${rel}: forbidden non-ASCII character (byte > 127) detected (!NONASCII)${detail}`);
      }
      if (rule.freshMini) {
        const miniSuffixRx = /(?:\.min|-mini)\.[^./\\]+$/i;
        let sourcePath = full;
        let derivPath = '';
        if (typeof rule.freshMini === 'string') {
          const otherPath = resolveAssertPath(rule.freshMini, workspaceRoot);
          if (miniSuffixRx.test(full) && otherPath && !miniSuffixRx.test(otherPath)) {
            sourcePath = otherPath;
            derivPath = full;
          } else {
            sourcePath = full;
            derivPath = otherPath;
          }
        } else if (miniSuffixRx.test(full)) {
          derivPath = full;
          sourcePath = full.replace(/(?:\.min|-mini)(\.[^./\\]+)$/i, '$1');
        } else {
          const ext = path.extname(full);
          derivPath = ext ? full.slice(0, -ext.length) + '.min' + ext : full + '.min';
        }
        if (!sourcePath || !fs.existsSync(sourcePath)) {
          failures.push(`${rel}: source file missing for FRESH_MINI (${path.basename(sourcePath || 'unknown')})`);
        } else if (!derivPath || !fs.existsSync(derivPath)) {
          failures.push(`${rel}: minified derivative missing (${path.basename(derivPath || 'unknown')})`);
        } else {
          const srcSt = fs.statSync(sourcePath);
          const minSt = fs.statSync(derivPath);
          if (minSt.mtimeMs + 5 < srcSt.mtimeMs) {
            failures.push(`${rel}: stale minified derivative (${path.basename(derivPath)} older than source ${path.basename(sourcePath)})`);
          }
        }
      }
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function evaluateStepSweepChecks(sweepList = [], workspaceRoot = '') {
  if (!Array.isArray(sweepList) || sweepList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  const skipDirs = new Set(['node_modules', '.svn', '.git', 'scratch', 'temp', '.gemini']);
  for (const rule of sweepList) {
    if (!rule || !rule.pattern) continue;
    checked++;
    const baseDir = resolveAssertPath(rule.dir || '.', workspaceRoot);
    if (!baseDir || !fs.existsSync(baseDir)) {
      failures.push(`[SWEEP_${rule.stepNum}]: directory not found (${rule.dir})`);
      continue;
    }
    let rx;
    try {
      rx = new RegExp(rule.pattern, rule.flags.includes('g') ? rule.flags : (rule.flags + 'g'));
    } catch (rxErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: invalid pattern (${rxErr.message})`);
      continue;
    }
    let globRx = null;
    if (rule.glob) {
      const esc = rule.glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      globRx = new RegExp(`^${esc}$`, 'i');
    }
    let totalMatches = 0;
    const hitFiles = [];
    const scanTarget = (curPath, depth) => {
      if (depth > 6) return;
      const st = fs.statSync(curPath);
      if (st.isFile()) {
        const bName = path.basename(curPath);
        if (globRx && !globRx.test(bName)) return;
        if (st.size > 2 * 1024 * 1024) return;
        const content = fs.readFileSync(curPath, 'utf8');
        rx.lastIndex = 0;
        const m = content.match(rx);
        if (m && m.length > 0) {
          totalMatches += m.length;
          if (hitFiles.length < 5) hitFiles.push(`${path.relative(workspaceRoot || baseDir, curPath).replace(/\\/g, '/')}(${m.length})`);
        }
        return;
      }
      if (!st.isDirectory()) return;
      for (const ent of fs.readdirSync(curPath, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          if (skipDirs.has(ent.name.toLowerCase()) || /^__mock/i.test(ent.name)) continue;
          scanTarget(path.join(curPath, ent.name), depth + 1);
        } else if (ent.isFile()) {
          scanTarget(path.join(curPath, ent.name), depth + 1);
        }
      }
    };
    try {
      scanTarget(baseDir, 0);
    } catch (scanErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: scan error (${scanErr.message})`);
      continue;
    }
    if (rule.expectMax !== null && totalMatches > rule.expectMax) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${totalMatches} time(s) in ${rule.dir} (> expect_max=${rule.expectMax}; hits: ${hitFiles.join(', ')})`);
    }
    if (rule.expectMin !== null && totalMatches < rule.expectMin) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${totalMatches} time(s) in ${rule.dir} (< expect_min=${rule.expectMin})`);
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function queryEncyclopediaKnownTraps(featureTitle, targetFiles = []) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    const tokens = new Set();
    const raw = `${featureTitle || ''} ${(Array.isArray(targetFiles) ? targetFiles.join(' ') : '')}`.toLowerCase();
    for (const tok of (raw.match(/[a-z0-9_]{3,}/g) || []).slice(0, 12)) {
      if (!/^(?:the|and|for|with|from|step|edit|file|test|spec|plan|docs|mcps)$/.test(tok)) tokens.add(tok);
    }
    if (tokens.size === 0) return '';
    const ftsQ = `(${Array.from(tokens).slice(0, 8).map(t => `"${t}"*`).join(' OR ')}) AND ("trap"* OR "gotcha"* OR "pitfall"* OR "defect"* OR "regression"* OR "bug"* OR "failure"*)`;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT e.canonical_topic_key, e.title, e.zoom0_gist
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC
        LIMIT 2;
      `).all(ftsQ);
      if (!rows || rows.length === 0) return '';
      return '\n' + rows.map(r => `[KNOWN_TRAP: ${r.canonical_topic_key} | ${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 130)}]`).join('\n');
    } finally {
      try { db.close(); } catch (_) {}
    }
  } catch (_) {
    return '';
  }
}

function encodePipeAnchorToken(raw) {
  return String(raw ?? '').replace(/\|/g, '{{PIPE}}');
}

function decodePipeAnchorToken(raw) {
  return String(raw ?? '').replace(/\{\{PIPE\}\}/g, '|');
}

function parseIsaOpLine(line) {
  const s = String(line || '').trim();
  const isaWrapM = s.match(/^\s*(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?\s*$/i);
  if (!isaWrapM) return null;
  const body = isaWrapM[1];
  const specIdx = body.search(/\|SPEC\s*:/i);
  const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
  let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : '';
  const parts = headStr.split('|').map(p => p.trim());
  if (parts.length < 4) return null;
  const rawSeq = parts[0];
  const stepMatch = parts[1].match(/^S?(\d+)$/i);
  const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
  const relFile = parts[3].replace(/\\/g, '/').trim();
  if (!stepMatch || !verbMatch || !relFile) return null;
  const stepNum = parseInt(stepMatch[1], 10);
  const normSeq = rawSeq.replace(/^OP_/i, '').trim();
  const opId = normSeq.includes('.') ? normSeq : `${stepNum}.${normSeq || '1'}`;
  let anchorText = null;
  let startLine = null;
  let endLine = null;
  let expectedSha256 = null;
  for (let i = 4; i < parts.length; i++) {
    const tok = parts[i];
    if (!tok) continue;
    const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (lineM && startLine === null) {
      startLine = parseInt(lineM[1], 10);
      endLine = lineM[2] ? parseInt(lineM[2], 10) : startLine;
      continue;
    }
    const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
    if (shaM && expectedSha256 === null) {
      expectedSha256 = shaM[1].toLowerCase();
      continue;
    }
    if (i === 4 && anchorText === null) {
      const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
      anchorText = unquoted ? decodePipeAnchorToken(unquoted) : null;
      continue;
    }
    specText = specText ? `${specText} | ${tok}` : tok;
  }
  return {
    opId,
    stepNum,
    verb: verbMatch[1].toUpperCase(),
    relFile,
    startLine,
    endLine,
    anchorText,
    expectedSha256,
    specText
  };
}

function parseStepDepsField(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s || /^(?:none|nil|null|-)$/i.test(s)) return [];
  const out = [];
  const seen = new Set();
  const rx = /(?:^|[\s,;|\[])(?:STEP_?|S)?(\d+)\b/gi;
  let m;
  while ((m = rx.exec(s)) !== null) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function formatCompleteDirectiveValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || v === null) continue;
      parts.push(`${k}: ${String(v).trim()}`);
    }
    return parts.join(' | ');
  }
  return String(val).trim();
}

function expandDefaultHygieneRulesForCompiler(defaultHygiene, stepOpsList) {
  if (!defaultHygiene) return [];
  const rawArr = (Array.isArray(defaultHygiene) ? defaultHygiene : [defaultHygiene])
    .map(v => String(v || '').trim())
    .filter(Boolean);
  if (rawArr.length === 0) return [];
  const files = [];
  const seen = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || op.verb === 'DELETE' || !op.file) continue;
    const k = op.file.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      files.push(op.file);
    }
  }
  const out = [];
  for (const rule of rawArr) {
    if (/\bfile\s*=/i.test(rule)) {
      out.push(rule);
    } else if (files.length > 0) {
      for (const f of files) out.push(`file="${f}" | ${rule}`);
    }
  }
  return out;
}

function compileIrOpsToAnirPlan(irSpec, featureTitle = 'Structured ANIR-ISA v5.0 Blueprint', opts = {}) {
  const isArr = Array.isArray(irSpec);
  const specObj = isArr ? {} : ((irSpec && typeof irSpec === 'object') ? irSpec : {});
  const rawOps = isArr ? irSpec : (specObj.ir_ops || specObj.irOps || specObj.ops || opts.ir_ops || opts.irOps || []);
  const rawDeps = opts.step_deps || opts.stepDeps || specObj.step_deps || specObj.stepDeps || null;
  const wsDefaults = opts.workspaceDefaults || opts.workspace_defaults || specObj.workspaceDefaults || specObj.workspace_defaults || null;
  const wsDefaultProfile = (wsDefaults && typeof wsDefaults === 'object' && (wsDefaults.executor_profile || wsDefaults.default_executor_profile))
    ? String(wsDefaults.executor_profile || wsDefaults.default_executor_profile)
    : 'hydrogen';
  const profileRaw = String(opts.profile || opts.executor_profile || specObj.profile || specObj.executor_profile || wsDefaultProfile).toUpperCase();
  const profileLabel = profileRaw === 'NEON_HIGH' ? 'NEON_HIGH' : 'HYDROGEN';
  const titleText = String(featureTitle || specObj.feature || 'Structured ANIR-ISA v5.0 Blueprint').replace(/[\r\n|\]]+/g, ' ').trim();
  const wsPath = String(opts.workspace || specObj.workspace || '.').replace(/\\/g, '/');

  const opsByStep = new Map();
  const pushNormOp = (item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rawStep = item.step ?? item.stepNum ?? item.step_num ?? 1;
    const sNum = Math.max(1, parseInt(String(rawStep).replace(/^S/i, ''), 10) || 1);
    if (!opsByStep.has(sNum)) opsByStep.set(sNum, []);
    const bucket = opsByStep.get(sNum);
    const seq = String(item.seq || item.opCode || item.op_code || `${sNum}.${bucket.length + 1}`).replace(/^OP_/i, '').trim();
    const verb = String(item.verb || 'EDIT').toUpperCase();
    const file = String(item.file || item.targetFile || item.target_file || '').trim().replace(/\\/g, '/');
    if (!file) return;
    const locator = encodePipeAnchorToken(String(item.locator ?? item.anchor ?? item.anchorText ?? item.anchor_text ?? '').trim());
    let lineRange = '';
    if (item.lines && /^L?\d+(?:-L?\d+)?$/i.test(String(item.lines).trim())) {
      const cleanL = String(item.lines).trim().replace(/^L/i, '');
      lineRange = `L${cleanL.replace(/-L/i, '-')}`;
    } else if (Number.isFinite(Number(item.startLine ?? item.start_line))) {
      const sL = parseInt(item.startLine ?? item.start_line, 10);
      const eL = Number.isFinite(Number(item.endLine ?? item.end_line)) ? parseInt(item.endLine ?? item.end_line, 10) : sL;
      lineRange = `L${sL}-${eL}`;
    }
    const shaVal = String(item.sha || item.expectedSha256 || item.expected_sha256 || '').trim().toLowerCase();
    const specVal = String(item.spec || item.specText || item.spec_text || `Execute ${verb} on ${file}`).replace(/[\r\n\]]+/g, ' ').trim();
    let rawTarget = item.target !== undefined ? item.target : item.old_text;
    let rawReplacement = item.replacement !== undefined ? item.replacement : item.new_text;
    if (rawTarget === undefined && rawReplacement === undefined && typeof item.patch === 'string' && item.patch.trim()) {
      const parsedPatch = parsePatchBlockToTargetReplacement(item.patch);
      if (parsedPatch) {
        rawTarget = parsedPatch.target;
        rawReplacement = parsedPatch.replacement;
      }
    }
    const rawContent = item.content;
    bucket.push({
      seq: seq.includes('.') ? seq : `${sNum}.${seq || (bucket.length + 1)}`,
      stepNum: sNum,
      verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
      file,
      locator,
      lineRange,
      sha: /^[a-f0-9]{6,64}$/.test(shaVal) ? shaVal : '',
      spec: specVal,
      target: typeof rawTarget === 'string' ? rawTarget : null,
      replacement: typeof rawReplacement === 'string' ? rawReplacement : null,
      content: typeof rawContent === 'string' ? rawContent : null,
      idx
    });
  };
  if (Array.isArray(rawOps)) {
    rawOps.forEach((op, idx) => pushNormOp(op, idx));
  }

  const depsByStep = new Map();
  const addDeps = (k, val) => {
    const sNum = parseInt(String(k).replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum) || sNum < 1) return;
    const list = Array.isArray(val) ? val : parseStepDepsField(String(val || ''));
    if (!depsByStep.has(sNum)) depsByStep.set(sNum, []);
    const arr = depsByStep.get(sNum);
    for (const d of list) {
      const dn = parseInt(String(d).replace(/^S/i, ''), 10);
      if (Number.isFinite(dn) && !arr.includes(dn)) arr.push(dn);
    }
  };
  if (rawDeps instanceof Map) {
    for (const [k, v] of rawDeps.entries()) addDeps(k, v);
  } else if (Array.isArray(rawDeps)) {
    for (const row of rawDeps) {
      if (Array.isArray(row) && row.length >= 2) addDeps(row[0], row.slice(1));
      else if (row && typeof row === 'object') addDeps(row.step ?? row.stepNum ?? row.step_num, row.deps ?? row.depends_on ?? row.dependsOn ?? []);
    }
  } else if (rawDeps && typeof rawDeps === 'object') {
    for (const [k, v] of Object.entries(rawDeps)) addDeps(k, v);
  }

  const stepsMetaInput = Array.isArray(opts.steps || specObj.steps) ? (opts.steps || specObj.steps) : [];
  const stepCfgByNum = new Map();
  let maxExplicitStep = 0;
  for (let idx = 0; idx < stepsMetaInput.length; idx++) {
    const st = stepsMetaInput[idx];
    if (!st) continue;
    const explicitNum = (st && typeof st === 'object')
      ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10)
      : NaN;
    const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
    if (sNum > maxExplicitStep) maxExplicitStep = sNum;
    stepCfgByNum.set(sNum, st);
    if (st && typeof st === 'object' && (st.deps || st.depends_on || st.dependsOn)) {
      addDeps(sNum, st.deps || st.depends_on || st.dependsOn);
    }
  }

  const maxOpStep = opsByStep.size > 0 ? Math.max(...Array.from(opsByStep.keys())) : 0;
  const maxDepStep = depsByStep.size > 0 ? Math.max(...Array.from(depsByStep.keys())) : 0;
  const totalSteps = Math.max(1, stepsMetaInput.length, maxExplicitStep, maxOpStep, maxDepStep);

  const vcsVal = String((wsDefaults && wsDefaults.extras && wsDefaults.extras.vcs) || opts.vcs || specObj.vcs || 'SVN').replace(/[\r\n|\]]+/g, '').trim() || 'SVN';
  const deferGist = Boolean(
    opts.deferGistSync === true ||
    specObj.deferGistSync === true ||
    (wsDefaults && wsDefaults.extras && wsDefaults.extras.defer_gist_sync === true)
  );
  const lines = [
    `[ANIR_PLAN | VER: 5.0 | PROFILE: ${profileLabel} | GROUNDING: VERIFIED]`,
    `[META: FEATURE := ${titleText} | WORKSPACE := ${wsPath} | VCS := ${vcsVal}${deferGist ? ' | DEFER_GIST_SYNC' : ''}]`
  ];
  const waveProg = opts.waveProgram || specObj.waveProgram || specObj.wave_program;
  if (typeof waveProg === 'string' && waveProg.trim()) {
    lines.push(waveProg.trim().startsWith('[') ? waveProg.trim() : `[WAVE_PROGRAM: ${waveProg.trim()}]`);
  }
  const rawBs = opts.blindSpots || opts.blind_spots || specObj.blindSpots || specObj.blind_spots;
  const bsList = (Array.isArray(rawBs) && rawBs.length > 0)
    ? rawBs.map((x, i) => {
      if (x && typeof x === 'object') {
        const id = x.id || `BS_${String(i + 1).padStart(2, '0')}`;
        return `${id}: ${String(x.text || x.detail || x.description || '').replace(/[\r\n\]]+/g, ' ').trim()}`;
      }
      return String(x).replace(/[\r\n\]]+/g, ' ').trim();
    }).filter(Boolean)
    : ['BS_01: Structured ISA v5.0 opcodes compiled deterministically in memory with step_deps DAG cycle checks and line/anchor guards'];
  lines.push(`[BLIND_SPOTS: ${bsList.join(' | ')}]`);

  const verifyMap = { ...(opts.verifyByStep || specObj.verifyByStep || specObj.verify_by_step || {}) };
  const fastVerifyMap = { ...(opts.fastVerifyByStep || specObj.fastVerifyByStep || specObj.fast_verify_by_step || {}) };
  const contractMap = { ...(opts.contractByStep || specObj.contractByStep || specObj.contract_by_step || {}) };
  const assertMap = { ...(opts.assertByStep || specObj.assertByStep || specObj.assert_by_step || {}) };
  const hygieneMap = { ...(opts.hygieneByStep || specObj.hygieneByStep || specObj.hygiene_by_step || {}) };
  const sweepMap = { ...(opts.sweepByStep || specObj.sweepByStep || specObj.sweep_by_step || {}) };
  const probeMap = { ...(opts.probeByStep || specObj.probeByStep || specObj.probe_by_step || {}) };
  const cmdMap = { ...(opts.cmdByStep || specObj.cmdByStep || specObj.cmd_by_step || {}) };
  const noCollisionMap = { ...(opts.noCollisionByStep || specObj.noCollisionByStep || specObj.no_collision_by_step || {}) };
  const completeMap = { ...(opts.completeByStep || specObj.completeByStep || specObj.complete_by_step || {}) };

  const wsDefHygiene = wsDefaults ? (wsDefaults.hygiene !== undefined ? wsDefaults.hygiene : wsDefaults.default_hygiene) : null;
  const wsDefSweep = wsDefaults ? (wsDefaults.sweep !== undefined ? wsDefaults.sweep : wsDefaults.default_sweep) : null;
  const wsDefComplete = wsDefaults ? (wsDefaults.complete !== undefined ? wsDefaults.complete : wsDefaults.default_complete) : null;
  const wsDefExtras = (wsDefaults && wsDefaults.extras && typeof wsDefaults.extras === 'object') ? wsDefaults.extras : {};

  for (let sNum = 1; sNum <= totalSteps; sNum++) {
    const stepCfg = stepCfgByNum.get(sNum);
    const stepOpsList = opsByStep.get(sNum) || [];
    const isStepObj = Boolean(stepCfg && typeof stepCfg === 'object');
    const stepModel = (isStepObj && (stepCfg.model || stepCfg.modelTier))
      ? String(stepCfg.model || stepCfg.modelTier).toUpperCase()
      : (profileLabel === 'NEON_HIGH' ? 'NEON_HIGH' : 'HYDROGEN_HIGH');
    let stepTitle = `Execute step ${sNum}`;
    if (typeof stepCfg === 'string' && stepCfg.trim()) {
      stepTitle = stepCfg.trim().replace(/^Step\s+\d+\s*:\s*/i, '');
    } else if (isStepObj && stepCfg.title) {
      stepTitle = String(stepCfg.title).trim();
    } else if (stepOpsList.length > 0) {
      stepTitle = `${stepOpsList[0].verb} ${stepOpsList.map(o => o.file).slice(0, 3).join(', ')}`;
    }
    const depsList = depsByStep.get(sNum) || [];
    const depsSegment = depsList.length > 0 ? ` | DEPS: ${depsList.map(d => `S${d}`).join(', ')}` : '';
    lines.push('');
    lines.push(`[STEP_${sNum} | MODEL: ${stepModel} | TITLE: ${stepTitle.replace(/[\r\n|\]]+/g, ' ')}${depsSegment}]`);
    for (const op of stepOpsList) {
      const segs = [op.seq, `S${sNum}`, op.verb, op.file, op.locator || ''];
      if (op.lineRange) segs.push(op.lineRange);
      if (op.sha) segs.push(`SHA:${op.sha}`);
      segs.push(`SPEC:${op.spec}`);
      lines.push(`[ISA_OP|${segs.join('|')}]`);
      if (op.verb === 'EDIT' && typeof op.target === 'string' && op.target.length > 0 && typeof op.replacement === 'string') {
        const targetNorm = op.target.replace(/\r\n/g, '\n');
        const replacementNorm = op.replacement.replace(/\r\n/g, '\n');
        const nonEmptyTargetLines = targetNorm.split('\n').map(l => l.trim()).filter(Boolean);
        if (nonEmptyTargetLines.length > 0) {
          lines.push(`TARGET_START: ${nonEmptyTargetLines[0]}`);
          if (nonEmptyTargetLines.length > 1) {
            lines.push(`TARGET_END: ${nonEmptyTargetLines[nonEmptyTargetLines.length - 1]}`);
          }
          const canEmitDual =
            !/^===[ \t]*$/m.test(targetNorm) &&
            !/^[ \t]*REPLACE>>>[ \t]*$/m.test(targetNorm) &&
            !/^[ \t]*REPLACE>>>[ \t]*$/m.test(replacementNorm);
          lines.push('<<<REPLACE');
          if (canEmitDual) {
            lines.push(targetNorm);
            lines.push('===');
          }
          lines.push(replacementNorm);
          lines.push('REPLACE>>>');
        }
      }
    }
    const pushArr = (val, fn) => {
      if (!val) return;
      let outIdx = 0;
      for (const item of (Array.isArray(val) ? val : [val])) {
        const trimmed = (item !== null && item !== undefined) ? String(item).trim() : '';
        if (trimmed) lines.push(fn(trimmed, outIdx++));
      }
    };

    const effContract = (isStepObj && stepCfg.contract) || contractMap[sNum] || wsDefExtras.contract || null;
    const effNoCollision = (isStepObj && (stepCfg.no_collision ?? stepCfg.noCollision)) || noCollisionMap[sNum] || wsDefExtras.no_collision || null;
    const effProbeRaw = (isStepObj && stepCfg.probe) || probeMap[sNum] || wsDefExtras.probe || null;
    const effProbe = effProbeRaw || (() => {
      const testJsFiles = [];
      for (const op of stepOpsList) {
        if (!op || op.verb === 'DELETE' || !op.file) continue;
        if (/\.(?:js|mjs|cjs)$/i.test(op.file) && /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|mjs|cjs)$/i.test(op.file)) {
          if (!testJsFiles.includes(op.file)) testJsFiles.push(op.file);
        }
      }
      if (testJsFiles.length === 0) return null;
      return testJsFiles.map(f => `node --check ${f}`).join(' && ');
    })();
    const explicitHygiene = (isStepObj && stepCfg.hygiene) || hygieneMap[sNum] || null;
    const effHygiene = explicitHygiene || (wsDefHygiene ? expandDefaultHygieneRulesForCompiler(wsDefHygiene, stepOpsList) : null);
    const effSweep = (isStepObj && stepCfg.sweep) || sweepMap[sNum] || wsDefSweep || null;
    const effAssert = (isStepObj && stepCfg.assert) || assertMap[sNum] || wsDefExtras.assert || null;
    const effCmd = (isStepObj && (stepCfg.cmd ?? stepCfg.cmds)) || cmdMap[sNum] || null;
    const effFastVerify = (isStepObj && (stepCfg.fast_verify ?? stepCfg.fastVerify)) || fastVerifyMap[sNum] || wsDefExtras.fast_verify || null;
    const effVerify = (isStepObj && stepCfg.verify) || verifyMap[sNum] || null;
    const effCompleteRaw = (isStepObj && stepCfg.complete !== undefined)
      ? stepCfg.complete
      : (completeMap[sNum] !== undefined ? completeMap[sNum] : wsDefComplete);

    pushArr(effContract, v => `[CONTRACT_${sNum}: ${v}]`);
    pushArr(effNoCollision, (v, idx) => idx === 0 ? `[NO_COLLISION_${sNum}: ${v}]` : `[NO_COLLISION_${sNum}.${idx + 1}: ${v}]`);
    pushArr(effProbe, (v, idx) => idx === 0 ? `[PROBE_${sNum}: ${v}]` : `[PROBE_${sNum}.${idx + 1}: ${v}]`);
    pushArr(effHygiene, (v, idx) => idx === 0 ? `[HYGIENE_${sNum}: ${v}]` : `[HYGIENE_${sNum}.${idx + 1}: ${v}]`);
    const inferredSweepDir = inferSweepDirFromStepOps(stepOpsList);
    pushArr(effSweep, (v, idx) => {
      let sweepBody = v;
      if (inferredSweepDir) {
        const parsedSw = parseSweepDirective(v, sNum);
        if (parsedSw && !parsedSw.hasExplicitDir) {
          sweepBody = `dir="${inferredSweepDir}" | ${v}`;
        }
      }
      return idx === 0 ? `[SWEEP_${sNum}: ${sweepBody}]` : `[SWEEP_${sNum}.${idx + 1}: ${sweepBody}]`;
    });
    pushArr(effAssert, v => `[ASSERT_${sNum}: ${v}]`);
    pushArr(effCmd, (v, idx) => `[CMD_${sNum}.${idx + 1}: ${v}]`);
    if (effFastVerify) {
      lines.push(`[FAST_VERIFY_${sNum}: ${String(effFastVerify).trim()}]`);
    }
    if (effVerify) {
      lines.push(`[VERIFY_${sNum}: ${String(effVerify).trim()}]`);
    } else if (stepOpsList.length > 0) {
      const firstJs = stepOpsList.find(o => /\.js$/i.test(o.file) && o.verb !== 'DELETE');
      if (firstJs) {
        lines.push(`[VERIFY_${sNum}: node --check ${firstJs.file}]`);
      }
    }
    const completeText = formatCompleteDirectiveValue(effCompleteRaw);
    if (completeText) {
      lines.push(`[COMPLETE_${sNum}: ${completeText}]`);
    } else {
      lines.push(`[COMPLETE_${sNum}: auto_verify: true | verify_tree_change: true]`);
    }
  }
  return lines.join('\n') + '\n';
}

function countSymbolAnchorMatches(fileContent, symName) {
  if (!symName) return 0;
  const fc = String(fileContent || '').replace(/^\uFEFF/, '');
  const esc = symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternDefs = [
    new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\s*\\(`, 'gm'),
    new RegExp(`^[ \\t]*class\\s+${esc}\\b[^\\r\\n{]*:`, 'gm'),
    new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(?:global:|script:|local:)?${esc}\\s*(?:\\(|\\{)`, 'gim'),
    new RegExp(`^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_]\\w*\\s*=>)`, 'gm'),
    new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?(?:class|interface|enum|struct)\\s+${esc}\\b`, 'gm'),
    new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)+[A-Za-z0-9_<>\\[\\],.?\\s]+\\s+${esc}\\s*(?:\\(|=>|\\{)`, 'gm'),
    new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)*(?:(?:get|set)\\s+|\\*\\s*)?${esc}\\s*\\([^\\r\\n)]*\\)\\s*\\{`, 'gm'),
    new RegExp(`(?:\\bexports\\.${esc}\\s*=|\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b)`, 'gm'),
    new RegExp(`CREATE\\s+(?:OR\\s+ALTER\\s+)?(?:PROCEDURE|PROC|FUNCTION|VIEW|TRIGGER|TABLE)\\s+(?:\\[?\\w+\\]?\\.)?\\[?${esc}\\]?\\b`, 'gim')
  ];
  const matchedLines = new Set();
  for (const rx of patternDefs) {
    let m;
    while ((m = rx.exec(fc)) !== null) {
      const lineNum = fc.slice(0, m.index).split(/\r?\n/).length;
      matchedLines.add(lineNum);
      if (m.index === rx.lastIndex) rx.lastIndex++;
    }
  }
  return matchedLines.size;
}

function maskTopLevelEsmSyntaxPreservingLines(sourceCode) {
  const blankSameLines = (s) => s.replace(/[^\r\n]/g, ' ');
  let masked = String(sourceCode || '');
  masked = masked.replace(/^[ \t]*import(?:\s+[\s\S]*?\s+from\s+|\s+)['"][^'"\r\n]+['"][ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s+['"][^'"\r\n]+['"][ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+\{[\s\S]*?\}(?:\s+from\s+['"][^'"\r\n]+['"])?[ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+default\s+/gm, 'var __esm_default__ = ');
  masked = masked.replace(/^[ \t]*export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, blankSameLines);
  masked = masked.replace(/\bimport\.meta\b/g, '({ url: "" })');
  return masked;
}

function checkJsBufferSyntaxInMemory(sourceCode, filename) {
  const cleaned = String(sourceCode || '').replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, '');
  try {
    new vm.Script(cleaned, { filename: String(filename || 'dryrun.js') });
    return { ok: true, error: null };
  } catch (err) {
    const msg = String((err && err.message) || err);
    // On classic-script ESM syntax error, mask top-level ESM import/export statements while preserving lines
    // so genuine syntax errors later in the ESM file are still caught.
    if (/\b(?:Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module)/i.test(msg)) {
      try {
        const masked = maskTopLevelEsmSyntaxPreservingLines(cleaned);
        new vm.Script(masked, { filename: String(filename || 'dryrun.js') });
        return { ok: true, error: null, skippedEsm: true };
      } catch (err2) {
        const msg2 = String((err2 && err2.message) || err2);
        return { ok: false, error: msg2 };
      }
    }
    return { ok: false, error: msg };
  }
}

function parsePatchBlockToTargetReplacement(rawPatch) {
  if (typeof rawPatch !== 'string' || !rawPatch.trim()) return null;
  const norm = rawPatch.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const openM = norm.match(/^([ \t]*)<<<REPLACE[ \t]*\n/m);
  if (!openM) return null;
  const markerIndent = openM[1] || '';
  const bodyStart = openM.index + openM[0].length;
  const rest = norm.slice(bodyStart);
  const sepRx = new RegExp(`^${markerIndent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}===[ \\t]*$`, 'm');
  const sepM = rest.match(sepRx) || rest.match(/^===[ \t]*$/m);
  if (!sepM) return null;
  const targetRaw = rest.slice(0, sepM.index);
  const afterSep = rest.slice(sepM.index + sepM[0].length);
  const afterSepBody = afterSep.startsWith('\n') ? afterSep.slice(1) : afterSep;
  const closeRx = new RegExp(`^${markerIndent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}REPLACE>>>[ \\t]*$`, 'm');
  const closeM = afterSepBody.match(closeRx) || afterSepBody.match(/^[ \t]*REPLACE>>>[ \t]*$/m);
  if (!closeM) return null;
  const replacementRaw = afterSepBody.slice(0, closeM.index);
  const stripTrailingNl = (s) => (s.endsWith('\n') ? s.slice(0, -1) : s);
  const snapIndent = (s) => {
    if (!markerIndent) return s;
    const lines = s.split('\n');
    const allHaveIndent = lines.every(l => l === '' || l.startsWith(markerIndent));
    return allHaveIndent ? lines.map(l => (l === '' ? '' : l.slice(markerIndent.length))).join('\n') : s;
  };
  return {
    target: snapIndent(stripTrailingNl(targetRaw)),
    replacement: snapIndent(stripTrailingNl(replacementRaw))
  };
}

function validateIrOpsDryRunInMemory(irOps, workspaceRoot, opts = {}) {
  const rawOps = Array.isArray(irOps)
    ? irOps
    : ((irOps && typeof irOps === 'object' && Array.isArray(irOps.ir_ops || irOps.irOps || irOps.ops))
      ? (irOps.ir_ops || irOps.irOps || irOps.ops)
      : []);
  const wsAbs = workspaceRoot ? path.resolve(String(workspaceRoot)) : null;
  const checkAnchorUniqueness = opts.checkAnchorUniqueness !== false;
  const blockers = [];
  const warnings = [];
  const fileContentCache = new Map();
  const virtualFileBuffers = new Map();
  const createdByStep = new Map();
  const deletedByStep = new Map();
  let syntaxCheckedCount = 0;

  const stepSeqCounter = new Map();
  const normaliseDryRunOp = (item, idx, isContextOnly) => {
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
    const opCode = `OP_${canonicalSeq}`;
    const locator = decodePipeAnchorToken(String(item.locator ?? item.anchor ?? item.anchorText ?? item.anchor_text ?? '').trim());
    let startLine = Number.isFinite(Number(item.startLine ?? item.start_line)) ? parseInt(item.startLine ?? item.start_line, 10) : null;
    let endLine = Number.isFinite(Number(item.endLine ?? item.end_line)) ? parseInt(item.endLine ?? item.end_line, 10) : startLine;
    if (!startLine && item.lines) {
      const lm = String(item.lines).trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
      if (lm) {
        startLine = parseInt(lm[1], 10);
        endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
      }
    }
    let targetVal = item.target !== undefined ? item.target : item.old_text;
    let replacementVal = item.replacement !== undefined ? item.replacement : item.new_text;
    let patchParseError = false;
    if (targetVal === undefined && replacementVal === undefined && typeof item.patch === 'string' && item.patch.trim()) {
      const parsedPatch = parsePatchBlockToTargetReplacement(item.patch);
      if (parsedPatch) {
        targetVal = parsedPatch.target;
        replacementVal = parsedPatch.replacement;
      } else {
        patchParseError = true;
      }
    }
    return {
      idx,
      isContextOnly: Boolean(isContextOnly),
      stepNum: sNum,
      opCode,
      verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
      file,
      locator,
      startLine,
      endLine,
      target: targetVal,
      replacement: replacementVal,
      patchParseError,
      content: item.content
    };
  };

  const contextRaw = Array.isArray(opts.contextOps) ? opts.contextOps : [];
  const contextNorm = contextRaw.map((item, idx) => normaliseDryRunOp(item, idx, true)).filter(Boolean);
  const mainNorm = rawOps.map((item, idx) => normaliseDryRunOp(item, idx, false)).filter(Boolean);
  const normOps = [...contextNorm, ...mainNorm].sort((a, b) =>
    (a.stepNum - b.stepNum) || (a.isContextOnly === b.isContextOnly ? (a.idx - b.idx) : (a.isContextOnly ? -1 : 1))
  );

  const readCachedFile = (relFile) => {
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
    } catch (_) {
      return null;
    }
  };

  for (const op of normOps) {
    if (!op.file) {
      if (!op.isContextOnly) {
        blockers.push({ code: 'MISSING_TARGET_PATH', step: op.stepNum, op: op.opCode, file: '', detail: `Op ${op.opCode} has an empty target file path.` });
      }
      continue;
    }
    if (wsAbs) {
      const absPath = path.isAbsolute(op.file) ? path.resolve(op.file) : path.resolve(wsAbs, op.file);
      const relCheck = path.relative(wsAbs, absPath);
      if ((relCheck.startsWith('..') || path.isAbsolute(relCheck)) && opts.allowOutsideWorkspace !== true) {
        if (!op.isContextOnly) {
          blockers.push({ code: 'OUTSIDE_WORKSPACE_PATH', step: op.stepNum, op: op.opCode, file: op.file, detail: `Target path "${op.file}" escapes workspace root.` });
        }
        continue;
      }
    }
    const fileKey = op.file.toLowerCase();
    const absPath = wsAbs ? (path.isAbsolute(op.file) ? path.resolve(op.file) : path.resolve(wsAbs, op.file)) : null;
    const existsOnDisk = Boolean(absPath && fs.existsSync(absPath));
    const createdEarlier = createdByStep.has(fileKey) && createdByStep.get(fileKey) <= op.stepNum;
    const deletedEarlier = deletedByStep.has(fileKey) && deletedByStep.get(fileKey) <= op.stepNum;

    if (op.verb === 'CREATE' || op.verb === 'WRITE') {
      deletedByStep.delete(fileKey);
      createdByStep.set(fileKey, op.stepNum);
      if (typeof op.content === 'string') {
        virtualFileBuffers.set(fileKey, op.content);
        if (!op.isContextOnly && /\.(?:js|cjs|mjs)$/i.test(op.file)) {
          syntaxCheckedCount++;
          const syn = checkJsBufferSyntaxInMemory(op.content, op.file);
          if (!syn.ok) {
            blockers.push({ code: 'PATCH_SYNTAX_ERROR', step: op.stepNum, op: op.opCode, file: op.file, detail: `In-memory JS syntax error on ${op.file}: ${syn.error}` });
          }
        }
      }
      continue;
    }

    if (deletedEarlier) {
      if (!op.isContextOnly) {
        blockers.push({
          code: 'DELETED_TARGET_FILE',
          step: op.stepNum,
          op: op.opCode,
          file: op.file,
          detail: `${op.verb} target "${op.file}" was deleted in an earlier operation (Step ${deletedByStep.get(fileKey)}).`
        });
      }
      continue;
    }

    if (!existsOnDisk && !createdEarlier) {
      if (!op.isContextOnly) {
        blockers.push({
          code: 'MISSING_TARGET_FILE',
          step: op.stepNum,
          op: op.opCode,
          file: op.file,
          detail: `${op.verb} target "${op.file}" does not exist on disk and is not created by an earlier step.`
        });
      }
      continue;
    }

    if (op.verb === 'DELETE') {
      deletedByStep.set(fileKey, op.stepNum);
      virtualFileBuffers.delete(fileKey);
      createdByStep.delete(fileKey);
      fileContentCache.delete(fileKey);
      continue;
    }

    const content = readCachedFile(op.file);
    if (typeof content !== 'string') {
      continue;
    }

    const lineCount = content.split(/\r?\n/).length;
    if (!op.isContextOnly && op.startLine && op.startLine > lineCount) {
      warnings.push({
        code: 'LINE_OUT_OF_BOUNDS',
        step: op.stepNum,
        op: op.opCode,
        file: op.file,
        detail: `Declared startLine ${op.startLine} exceeds current line count ${lineCount} in ${op.file}.`
      });
    }

    if (!op.isContextOnly && op.locator) {
      const resolved = resolveSymbolOrTextAnchor(content, op.locator);
      if (!resolved.found) {
        blockers.push({
          code: 'MISSING_ANCHOR',
          step: op.stepNum,
          op: op.opCode,
          file: op.file,
          anchor: op.locator,
          detail: `Anchor "${op.locator}" not found in "${op.file}".`
        });
      } else if (checkAnchorUniqueness) {
        if (op.locator.startsWith('@sym:')) {
          const symName = op.locator.slice(5).trim();
          const symMatches = countSymbolAnchorMatches(content, symName);
          if (symMatches > 1 && !op.startLine) {
            blockers.push({
              code: 'AMBIGUOUS_SYMBOL_ANCHOR',
              step: op.stepNum,
              op: op.opCode,
              file: op.file,
              anchor: op.locator,
              detail: `Symbol anchor "${op.locator}" matched ${symMatches} definitions in "${op.file}" without line bounds.`
            });
          }
        } else {
          const contentNoBom = content.replace(/^\uFEFF/, '');
          const secondPos = contentNoBom.indexOf(op.locator, resolved.pos + 1);
          if (secondPos !== -1) {
            const hasUniqueInlineTarget = (() => {
              if (typeof op.target !== 'string' || !op.target.trim() || op.patchParseError) return false;
              const normC = contentNoBom.replace(/\r\n/g, '\n');
              const normT = op.target.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
              const firstT = normC.indexOf(normT);
              return firstT !== -1 && normC.indexOf(normT, firstT + 1) === -1;
            })();
            if (!hasUniqueInlineTarget) {
              if (!op.startLine) {
                const matchLines = [];
                let scanPos = contentNoBom.indexOf(op.locator);
                while (scanPos !== -1) {
                  matchLines.push(contentNoBom.slice(0, scanPos).split(/\r?\n/).length);
                  scanPos = contentNoBom.indexOf(op.locator, scanPos + 1);
                }
                const linePreview = matchLines.slice(0, 3).map(ln => `L${ln}`).join(', ');
                const moreText = matchLines.length > 3 ? ` (+${matchLines.length - 3} more)` : '';
                blockers.push({
                  code: 'AMBIGUOUS_ANCHOR',
                  step: op.stepNum,
                  op: op.opCode,
                  file: op.file,
                  anchor: op.locator,
                  detail: `Literal anchor "${op.locator}" matches ${matchLines.length} locations in "${op.file}" (${linePreview}${moreText}) without disambiguating line bounds or a unique inline target.`
                });
              } else {
                // Check how many occurrences fall within [startLine - 15, (endLine || startLine) + 15]
                const winStart = Math.max(1, op.startLine - 15);
                const winEnd = (op.endLine || op.startLine) + 15;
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
                  blockers.push({
                    code: 'AMBIGUOUS_ANCHOR',
                    step: op.stepNum,
                    op: op.opCode,
                    file: op.file,
                    anchor: op.locator,
                    detail: `Literal anchor "${op.locator}" matched ${winMatchLines.length} times inside L${winStart}-L${winEnd} of "${op.file}" (${linePreview}${moreText}).`
                  });
                } else if (winMatchLines.length === 0) {
                  warnings.push({
                    code: 'ANCHOR_OUT_OF_RANGE',
                    step: op.stepNum,
                    op: op.opCode,
                    file: op.file,
                    anchor: op.locator,
                    detail: `Anchor "${op.locator}" found at L${resolved.line}, outside declared window L${winStart}-L${winEnd} in "${op.file}".`
                  });
                }
              }
            }
          }
        }
      }
    }

    if (op.patchParseError) {
      if (!op.isContextOnly) {
        blockers.push({
          code: 'PATCH_PARSE_ERROR',
          step: op.stepNum,
          op: op.opCode,
          file: op.file,
          detail: `Malformed op.patch block on "${op.file}": expected <<<REPLACE ... === ... REPLACE>>>.`
        });
      }
    } else if (typeof op.target === 'string' && typeof op.replacement === 'string') {
      const hadBom = content.startsWith('\uFEFF');
      const normContent = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const normTarget = op.target.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const normReplacement = op.replacement.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const tPos = normContent.indexOf(normTarget);
      if (tPos === -1) {
        if (!op.isContextOnly) {
          blockers.push({
            code: 'PATCH_TARGET_NOT_FOUND',
            step: op.stepNum,
            op: op.opCode,
            file: op.file,
            detail: `Inline mechanical patch target slice not found in "${op.file}".`
          });
        }
      } else if (normContent.indexOf(normTarget, tPos + 1) !== -1) {
        if (!op.isContextOnly) {
          blockers.push({
            code: 'AMBIGUOUS_PATCH_TARGET',
            step: op.stepNum,
            op: op.opCode,
            file: op.file,
            detail: `Inline mechanical patch target slice matches multiple locations in "${op.file}".`
          });
        }
      } else {
        const patchedLf = normContent.slice(0, tPos) + normReplacement + normContent.slice(tPos + normTarget.length);
        const patched = hadBom ? ('\uFEFF' + patchedLf) : patchedLf;
        virtualFileBuffers.set(fileKey, patched);
        if (!op.isContextOnly && /\.(?:js|cjs|mjs)$/i.test(op.file)) {
          syntaxCheckedCount++;
          const syn = checkJsBufferSyntaxInMemory(patched, op.file);
          if (!syn.ok) {
            blockers.push({
              code: 'PATCH_SYNTAX_ERROR',
              step: op.stepNum,
              op: op.opCode,
              file: op.file,
              detail: `In-memory JS syntax error after patch on ${op.file}: ${syn.error}`
            });
          }
        }
      }
    }
  }

  // Also check any externally supplied compiledPatches in memory
  const extPatches = Array.isArray(opts.compiledPatches) ? opts.compiledPatches : [];
  for (const p of extPatches) {
    if (!p || typeof p !== 'object') continue;
    const relF = String(p.relFile || p.file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const replRaw = p.replacementSlice ?? p.replacement;
    if (!relF || typeof p.targetSlice !== 'string' || typeof replRaw !== 'string') continue;
    const content = readCachedFile(relF);
    if (typeof content !== 'string') continue;
    const hadBom = content.startsWith('\uFEFF');
    const normContent = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const normTarget = p.targetSlice.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const normReplacement = replRaw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const tPos = normContent.indexOf(normTarget);
    if (tPos === -1) continue;
    if (normContent.indexOf(normTarget, tPos + 1) !== -1) {
      blockers.push({
        code: 'AMBIGUOUS_PATCH_TARGET',
        step: Number(p.stepNum) || 1,
        op: String(p.opId || 'PATCH'),
        file: relF,
        detail: `Compiled patch target slice matches multiple locations in "${relF}".`
      });
      continue;
    }
    const patchedLf = normContent.slice(0, tPos) + normReplacement + normContent.slice(tPos + normTarget.length);
    const patched = hadBom ? ('\uFEFF' + patchedLf) : patchedLf;
    virtualFileBuffers.set(relF.toLowerCase(), patched);
    if (/\.(?:js|cjs|mjs)$/i.test(relF)) {
      syntaxCheckedCount++;
      const syn = checkJsBufferSyntaxInMemory(patched, relF);
      if (!syn.ok) {
        blockers.push({
          code: 'PATCH_SYNTAX_ERROR',
          step: Number(p.stepNum) || 1,
          op: String(p.opId || 'PATCH'),
          file: relF,
          detail: `In-memory JS syntax error on compiled patch for ${relF}: ${syn.error}`
        });
      }
    }
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    checkedOps: mainNorm.length,
    checkedFiles: fileContentCache.size,
    syntaxCheckedCount
  };
}

function parsePostCheckDirective(body, stepNum = 1) {
  const res = pgVerifier.validatePostCheckDirectiveStrict(body, stepNum);
  return {
    stepNum,
    raw: res.parsed.raw,
    kind: res.parsed.kind,
    file: res.parsed.file,
    mirror: res.parsed.mirror,
    pattern: res.parsed.pattern,
    flags: res.parsed.flags,
    unknownTokens: res.unknownTokens,
    errors: res.errors
  };
}

function evaluateStepPostChecks(postCheckList = [], workspaceRoot = '') {
  if (!Array.isArray(postCheckList) || postCheckList.length === 0) {
    return { ok: true, checked: 0, failures: [] };
  }
  const failures = [];
  let checked = 0;
  const skipDirs = new Set(['node_modules', '.svn', '.git', 'scratch', 'temp', '.gemini']);

  for (const rawRule of postCheckList) {
    const rule = (rawRule && typeof rawRule === 'object' && rawRule.kind)
      ? rawRule
      : parsePostCheckDirective(typeof rawRule === 'string' ? rawRule : (rawRule && rawRule.raw) || '', (rawRule && rawRule.stepNum) || 1);
    const stepLabel = `[POST_CHECK_${rule.stepNum || 1}]`;
    if (Array.isArray(rule.errors) && rule.errors.length > 0) {
      failures.push(...rule.errors);
      continue;
    }
    if (!rule.kind) {
      failures.push(`${stepLabel}: missing POST_CHECK kind`);
      continue;
    }

    checked++;
    if (rule.kind === 'JSON_VALID') {
      const fullPath = resolveAssertPath(rule.file, workspaceRoot);
      if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        failures.push(`${stepLabel}: target file missing for JSON_VALID (${rule.file})`);
        continue;
      }
      try {
        const rawTxt = fs.readFileSync(fullPath, 'utf8');
        JSON.parse(rawTxt);
      } catch (jsonErr) {
        failures.push(`${stepLabel}: invalid JSON in ${rule.file} (${jsonErr.message})`);
      }
    } else if (rule.kind === 'MIRROR_PARITY') {
      const srcPath = resolveAssertPath(rule.file, workspaceRoot);
      const dstPath = resolveAssertPath(rule.mirror, workspaceRoot);
      if (!srcPath || !fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
        failures.push(`${stepLabel}: source file missing for MIRROR_PARITY (${rule.file})`);
        continue;
      }
      if (!dstPath || !fs.existsSync(dstPath) || !fs.statSync(dstPath).isFile()) {
        failures.push(`${stepLabel}: mirror file missing for MIRROR_PARITY (${rule.mirror})`);
        continue;
      }
      const b1 = fs.readFileSync(srcPath);
      const b2 = fs.readFileSync(dstPath);
      if (Buffer.compare(b1, b2) !== 0) {
        failures.push(`${stepLabel}: mirror parity mismatch between ${rule.file} and ${rule.mirror}`);
      }
    } else if (rule.kind === 'FILE_ABSENT') {
      const targetPath = resolveAssertPath(rule.file, workspaceRoot);
      if (targetPath && fs.existsSync(targetPath)) {
        failures.push(`${stepLabel}: file still exists on disk (${rule.file})`);
      }
    } else if (rule.kind === 'REGEX_ABSENT') {
      const targetPath = resolveAssertPath(rule.file, workspaceRoot);
      if (!targetPath || !fs.existsSync(targetPath)) {
        failures.push(`${stepLabel}: target path missing for REGEX_ABSENT (${rule.file})`);
        continue;
      }
      let rx;
      try {
        const flags = rule.flags && rule.flags.includes('g') ? rule.flags : `${rule.flags || ''}g`;
        rx = new RegExp(rule.pattern, flags);
      } catch (rxErr) {
        failures.push(`${stepLabel}: invalid regex (${rxErr.message})`);
        continue;
      }
      const hits = [];
      const scanNode = (curPath, depth) => {
        if (depth > 6) return;
        const st = fs.statSync(curPath);
        if (st.isFile()) {
          if (st.size > 2 * 1024 * 1024) return;
          const content = fs.readFileSync(curPath, 'utf8');
          rx.lastIndex = 0;
          const m = content.match(rx);
          if (m && m.length > 0) {
            const rel = path.relative(workspaceRoot || path.dirname(targetPath), curPath).replace(/\\/g, '/') || path.basename(curPath);
            hits.push(`${rel}(${m.length})`);
          }
          return;
        }
        if (!st.isDirectory()) return;
        for (const ent of fs.readdirSync(curPath, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            if (skipDirs.has(ent.name.toLowerCase()) || /^__mock/i.test(ent.name)) continue;
            scanNode(path.join(curPath, ent.name), depth + 1);
          } else if (ent.isFile()) {
            scanNode(path.join(curPath, ent.name), depth + 1);
          }
        }
      };
      try {
        scanNode(targetPath, 0);
      } catch (scanErr) {
        failures.push(`${stepLabel}: scan error (${scanErr.message})`);
        continue;
      }
      if (hits.length > 0) {
        failures.push(`${stepLabel}: forbidden pattern /${rule.pattern}/${rule.flags || ''} matched in ${hits.slice(0, 5).join(', ')}`);
      }
    }
  }

  return { ok: failures.length === 0, checked, failures };
}

function compilePlanToAnir(mdText, workspaceRoot, completedStepNums = new Set(), opts = {}) {
  const ops = [], anchorErrors = [], stepOps = {}, stepDeps = {};
  const stepVerifyCmds = {}, stepContracts = {}, stepAsserts = {}, stepMachineAsserts = {}, stepCompleteFlags = {}, stepCmds = {}, stepCalls = {};
  const stepProbes = {}, stepHygiene = {}, stepSweeps = {}, stepPostChecks = {}, stepFastVerify = {}, stepNoCollisions = {};
  const opMetaList = [];
  const explicitOpSteps = new Set();
  const createdByStep = new Map();
  let metaBump = null;
  let deferGistSync = false;
  const addStepDeps = (sNum, rawDeps) => {
    const nums = parseStepDepsField(rawDeps);
    if (nums.length === 0) return;
    if (!stepDeps[sNum]) stepDeps[sNum] = [];
    for (const n of nums) {
      if (!stepDeps[sNum].includes(n)) stepDeps[sNum].push(n);
    }
  };
  let inFlightModifiedSet = null;
  const isFileInFlightMutated = (relPath) => {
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
  const verMatch = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(4\.[012]|5\.0)|[^\]]*\bVER:\s*(4\.[012]|5\.0))\b/i);
  const planVersion = verMatch ? (verMatch[1] || verMatch[2]) : '4.0';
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

  const executedSteps = new Set(completedStepNums);
  const lines = String(mdText || '').split(/\r?\n/);
  const profile = detectProfileFromPlanContent(mdText);
  const hasReplaceBlocks = /<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/.test(String(mdText || ''));
  const dryRun = (profile === 'flash_handoff' || (hasReplaceBlocks && (profile === 'hydrogen' || profile === 'neon_high' || profile === 'flash_handoff' || profile === 'argon')))
    ? simulateFplanDryRun(mdText, workspaceRoot, profile || 'hydrogen', executedSteps, (opts && (opts.irOps || opts.ir_ops)) || null)
    : { ok: true, errors: [], patches: [], memFiles: new Map() };
  if (!dryRun.ok) anchorErrors.push(...dryRun.errors);

  const getFileContentAtStep = (fullPath, stepNum) => {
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

  let currentStepNum = 1, verifyCmd = null, inReplaceBlock = false;
  const vcMatch = String(mdText || '').replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '').match(/\bVERIFY_CMD:\s*([^|\]\r\n]+)/i);
  if (vcMatch) verifyCmd = normalizeVerifyCmd(vcMatch[1]);
  const stepHeaderRx = /^\s*(?:[-*+]|\d+\.|\#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b[^:]*?(?:\[([A-Z_ ]+)\])?/i;
  const anirStepRx = /^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i;
  const opRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?(?:\s+#L(\d+)(?:-L?(\d+))?)?(?:\s*\|(.*))?\]`?\s*$/i;
  const opPipeRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)(?:-L?(\d+))?)?(?:\|SHA:([a-f0-9]{6,64}))?(?:\|([^\]]*))?\]`?\s*$/i;
  const anchorRx = /`?TARGET_ANCHOR`?\s*:\s*`([^`\n]+)`\s*\(?\s*in\s+`([^`\n]+)`\s*\)?/i;
  const metaRx = /^\s*\[META(?:\s*:|\s*\|)\s*(.+)\]\s*$/i;
  const stepTagRx = /^\s*\[(VERIFY|CONTRACT|ASSERT|COMPLETE|CMD|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)_(\d+)(?:\.(\d+))?\s*:\s*(.+)\]\s*;?\s*$/i;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^\s*<<<REPLACE\s*$/.test(line)) { inReplaceBlock = true; continue; }
    if (/^\s*REPLACE>>>\s*$/.test(line)) { inReplaceBlock = false; continue; }
    if (inReplaceBlock) continue;

    const metaM = line.match(metaRx);
    if (metaM) {
      const mBody = metaM[1];
      if (/\bDEFER_GIST_SYNC\b/i.test(mBody)) deferGistSync = true;
      const bumpM = mBody.match(/\bBUMP\s*(?:=|:|\s)\s*([0-9]+\.[0-9]+\.[0-9]+)\s*->\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const modM = mBody.match(/\bMODULE\s*(?:=|:|\s)\s*([^\s|\]]+)/i);
      if (bumpM) {
        metaBump = {
          oldVersion: bumpM[1],
          newVersion: bumpM[2],
          module: modM ? modM[1].trim() : (metaBump && metaBump.module) || null
        };
      } else if (modM && metaBump && !metaBump.module) {
        metaBump.module = modM[1].trim();
      }
      continue;
    }

    const stTagM = line.match(stepTagRx);
    if (stTagM) {
      const tagKind = stTagM[1].toUpperCase();
      const sNum = parseInt(stTagM[2], 10);
      const subId = stTagM[3] ? `${stTagM[2]}.${stTagM[3]}` : stTagM[2];
      const body = stTagM[4].trim();
      if (tagKind === 'VERIFY') stepVerifyCmds[sNum] = normalizeVerifyCmd(body);
      else if (tagKind === 'CONTRACT') stepContracts[sNum] = stepContracts[sNum] ? `${stepContracts[sNum]} | ${body}` : body;
      else if (tagKind === 'ASSERT') {
        stepAsserts[sNum] = stepAsserts[sNum] ? `${stepAsserts[sNum]} | ${body}` : body;
        const parsedAsserts = parseMachineAssertionsFromLine(body, sNum);
        if (parsedAsserts.length > 0) {
          if (!stepMachineAsserts[sNum]) stepMachineAsserts[sNum] = [];
          stepMachineAsserts[sNum].push(...parsedAsserts);
        }
      } else if (tagKind === 'CMD') {
        if (!stepCmds[sNum]) stepCmds[sNum] = [];
        stepCmds[sNum].push({ id: subId, cmd: body });
      } else if (tagKind === 'CALL') {
        if (!stepCalls[sNum]) stepCalls[sNum] = [];
        stepCalls[sNum].push({ id: subId, raw: body });
      } else if (tagKind === 'PROBE') {
        if (!stepProbes[sNum]) stepProbes[sNum] = [];
        stepProbes[sNum].push(body);
      } else if (tagKind === 'HYGIENE') {
        if (!stepHygiene[sNum]) stepHygiene[sNum] = [];
        stepHygiene[sNum].push(parseHygieneDirective(body, sNum));
      } else if (tagKind === 'SWEEP') {
        if (!stepSweeps[sNum]) stepSweeps[sNum] = [];
        stepSweeps[sNum].push(parseSweepDirective(body, sNum));
      } else if (tagKind === 'NO_COLLISION') {
        if (!stepNoCollisions[sNum]) stepNoCollisions[sNum] = [];
        stepNoCollisions[sNum].push(parseNoCollisionDirective(body, sNum));
      } else if (tagKind === 'POST_CHECK') {
        if (!stepPostChecks[sNum]) stepPostChecks[sNum] = [];
        stepPostChecks[sNum].push(parsePostCheckDirective(body, sNum));
      } else if (tagKind === 'FAST_VERIFY') {
        stepFastVerify[sNum] = normalizeVerifyCmd(body);
      } else if (tagKind === 'DEPS' || tagKind === 'DEPENDS_ON' || tagKind === 'DEPENDS') {
        addStepDeps(sNum, body);
      } else if (tagKind === 'COMPLETE') {
        const vtcM = body.match(/\bverify_tree_change\s*[:=]\s*(true|false)/i);
        const sdcM = body.match(/\bskip_delta_check\s*[:=]\s*(true|false)/i);
        const avM = body.match(/\bauto_verify\s*[:=]\s*(true|false)/i);
        const vcM = body.match(/\bverify_cmd\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/i);
        const rawCompleteVc = vcM ? (vcM[1] !== undefined ? vcM[1].replace(/\\"/g, '"') : vcM[2]) : undefined;
        stepCompleteFlags[sNum] = {
          raw: body,
          verify_tree_change: vtcM ? vtcM[1].toLowerCase() === 'true' : undefined,
          skip_delta_check: sdcM ? sdcM[1].toLowerCase() === 'true' : undefined,
          auto_verify: avM ? avM[1].toLowerCase() === 'true' : undefined,
          verify_cmd: rawCompleteVc !== undefined ? normalizeVerifyCmd(rawCompleteVc) : undefined
        };
      }
      continue;
    }

    const asm = line.match(anirStepRx);
    if (asm) {
      currentStepNum = parseInt(asm[1], 10);
      const body = asm[2];
      const depsInlineM = body.match(/\b(?:DEPS|DEPENDS_ON|DEPENDS)\s*:\s*([^|\]]+)/i);
      if (depsInlineM) addStepDeps(currentStepNum, depsInlineM[1]);
      const fM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
      const isSingleFileSpec = /\bFILE:\s*`?([^\s|\]`]+)`?/i.test(body);
      const opM = body.match(/\bOP:\s*(EDIT|WRITE|CREATE|DELETE)/i);
      const ancM = body.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
      const ancToken = ancM ? decodePipeAnchorToken(ancM[1] ? ancM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : ancM[2]) : null;
      if (isSingleFileSpec && fM) {
        const rawAsmVerb = opM ? opM[1].toUpperCase() : 'EDIT';
        const relFile = fM[1].trim(), verb = rawAsmVerb === 'CREATE' ? 'WRITE' : rawAsmVerb;
        const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
        if (verb === 'WRITE') {
          const rk = relFile.replace(/\\/g, '/').toLowerCase();
          if (!createdByStep.has(rk) || currentStepNum < createdByStep.get(rk)) createdByStep.set(rk, currentStepNum);
        }
        let lRange = '';
        if (ancToken) {
          const fc = getFileContentAtStep(fullPath, currentStepNum);
          if (fc !== null) {
            const resolved = resolveSymbolOrTextAnchor(fc, ancToken);
            if (!resolved.found && verb === 'EDIT' && !executedSteps.has(currentStepNum)) anchorErrors.push(`ANCHOR "${ancToken}" not found in ${relFile}`);
            else if (resolved.found) { const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length; lRange = `:#L${ln}-${ln + 15}`; }
          }
        }
        const fOp = `[OP_${currentStepNum}.1:${verb}:${relFile}${lRange}]`;
        ops.push(fOp);
        if (!stepOps[currentStepNum]) stepOps[currentStepNum] = [];
        stepOps[currentStepNum].push(fOp);
        if (ancToken) stepOps[currentStepNum].push(`[ANCHOR: ${relFile} | "${ancToken}"]`);
      }
      continue;
    }
    const sm = line.match(stepHeaderRx);
    if (sm) {
      currentStepNum = parseInt(sm[1], 10);
      const tag = sm[2] ? sm[2].toUpperCase().replace(/\s+/g, '_') : '';
      if (tag === 'EXECUTED' || tag === 'COMPLETED') executedSteps.add(currentStepNum);
    }
    const opMatch = line.match(opRx);
    const opPipeMatch = !opMatch ? line.match(opPipeRx) : null;
    const isaOpMatch = (!opMatch && !opPipeMatch) ? parseIsaOpLine(line) : null;
    if (opMatch || opPipeMatch || isaOpMatch) {
      let opId, verb, relFile, lStart, lEnd, trailingMeta, inlineAnchor = null, pipeSha = null, explicitStepNum = null;
      if (opMatch) {
        [, opId, verb, relFile, lStart, lEnd, trailingMeta] = opMatch;
        const beforeSpec = trailingMeta ? trailingMeta.split(/\|\s*SPEC\s*:/i)[0] : '';
        const inlineAncM = beforeSpec.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
        inlineAnchor = inlineAncM ? decodePipeAnchorToken(inlineAncM[1] ? inlineAncM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inlineAncM[2]) : null;
      } else if (opPipeMatch) {
        [, opId, verb, relFile, inlineAnchor, lStart, lEnd, pipeSha, trailingMeta] = opPipeMatch;
        relFile = relFile.trim();
        inlineAnchor = inlineAnchor && inlineAnchor.trim() ? decodePipeAnchorToken(inlineAnchor.trim()) : null;
        pipeSha = pipeSha ? pipeSha.trim().toLowerCase() : null;
      } else {
        opId = isaOpMatch.opId;
        verb = isaOpMatch.verb;
        relFile = isaOpMatch.relFile;
        inlineAnchor = isaOpMatch.anchorText;
        lStart = isaOpMatch.startLine !== null ? String(isaOpMatch.startLine) : null;
        lEnd = isaOpMatch.endLine !== null ? String(isaOpMatch.endLine) : null;
        pipeSha = isaOpMatch.expectedSha256;
        trailingMeta = isaOpMatch.specText;
        explicitStepNum = isaOpMatch.stepNum;
      }
      const stepIdx = explicitStepNum || parseInt(opId.split('.')[0], 10) || currentStepNum;
      const rawOpVerb = verb.toUpperCase();
      verb = rawOpVerb === 'CREATE' ? 'WRITE' : rawOpVerb;
      explicitOpSteps.add(stepIdx);
      if (verb === 'WRITE') {
        const rk = relFile.replace(/\\/g, '/').toLowerCase();
        if (!createdByStep.has(rk) || stepIdx < createdByStep.get(rk)) createdByStep.set(rk, stepIdx);
      }
      const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
      let startNum = lStart ? parseInt(lStart, 10) : null, endNum = lEnd ? parseInt(lEnd, 10) : startNum;
      const fc = getFileContentAtStep(fullPath, stepIdx);
      if (!executedSteps.has(stepIdx) && verb === 'EDIT' && fc !== null) {
        const fcLines = fc.split(/\r?\n/);
        if (startNum) {
          const totalLines = fcLines.length;
          if (startNum > totalLines || (endNum && endNum > totalLines + 50)) {
            anchorErrors.push(`OP_${opId} #L${startNum}-${endNum} exceeds ${relFile} (${totalLines} lines)`);
          }
        }
        if (inlineAnchor) {
          const resolved = resolveSymbolOrTextAnchor(fc, inlineAnchor);
          if (!resolved.found) {
            if (!executedSteps.has(currentStepNum) && !isFileInFlightMutated(relFile)) {
              anchorErrors.push(`ANCHOR "${inlineAnchor}" not found in ${relFile}`);
            }
          } else if (!startNum) {
            startNum = fc.slice(0, resolved.pos).split(/\r?\n/).length;
            endNum = startNum + 15;
          }
        }
        if (pipeSha && startNum && endNum && endNum >= startNum && !isFileInFlightMutated(relFile)) {
          const sliceStr = fcLines.slice(startNum - 1, endNum).join('\n');
          const actualSha = crypto.createHash('sha256').update(sliceStr, 'utf8').digest('hex');
          if (!actualSha.startsWith(pipeSha)) {
            anchorErrors.push(`OP_${opId} SHA mismatch in ${relFile} #L${startNum}-${endNum} (expected ${pipeSha}, got ${actualSha.slice(0, pipeSha.length)})`);
          }
        }
      }
      const formattedOp = `[OP_${opId}:${verb.toUpperCase()}:${relFile}${startNum ? `:#L${startNum}-${endNum}` : ''}]`;
      ops.push(formattedOp);
      if (!stepOps[stepIdx]) stepOps[stepIdx] = [];
      stepOps[stepIdx].push(formattedOp);
      if (inlineAnchor) stepOps[stepIdx].push(`[ANCHOR: ${relFile} | "${inlineAnchor}"]`);
      const lineSpan = (startNum && endNum && endNum >= startNum) ? (endNum - startNum + 1) : 0;
      const allowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(trailingMeta || '');
      const hasReplace = (dryRun.patches || []).some(p =>
        p.stepNum === stepIdx && (
          String(p.opId || '').toUpperCase() === `OP_${String(opId).toUpperCase()}` ||
          String(p.relFile || '').replace(/\\/g, '/').toLowerCase() === relFile.replace(/\\/g, '/').toLowerCase()
        )
      );
      opMetaList.push({
        opId: `OP_${opId}`,
        stepNum: stepIdx,
        verb: verb.toUpperCase(),
        relFile,
        startNum,
        endNum,
        lineSpan,
        hasAnchor: Boolean(inlineAnchor),
        hasReplace,
        allowLargeRefactor,
        executed: executedSteps.has(stepIdx)
      });
    }
    const ancMatch = line.match(anchorRx);
    if (ancMatch) {
      const [, rawAnchorStr, relFile] = ancMatch;
      const anchorStr = decodePipeAnchorToken(rawAnchorStr);
      const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
      let resolvedRange = '';
      const fc = getFileContentAtStep(fullPath, currentStepNum);
      if (fc !== null) {
        const resolved = resolveSymbolOrTextAnchor(fc, anchorStr);
        if (!resolved.found && !executedSteps.has(currentStepNum)) anchorErrors.push(`TARGET_ANCHOR "${anchorStr}" not found in ${relFile}`);
        else if (resolved.found) { const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length; resolvedRange = `:#L${ln}-${ln + 15}`; }
      }
      if (!stepOps[currentStepNum]) stepOps[currentStepNum] = [];
      if (resolvedRange) {
        const barePrefix = `:${relFile}]`;
        for (let k = 0; k < stepOps[currentStepNum].length; k++) {
          if (stepOps[currentStepNum][k].endsWith(barePrefix)) stepOps[currentStepNum][k] = stepOps[currentStepNum][k].slice(0, -1) + resolvedRange + ']';
        }
        for (let k = 0; k < ops.length; k++) {
          if (ops[k].endsWith(barePrefix)) ops[k] = ops[k].slice(0, -1) + resolvedRange + ']';
        }
      }
      stepOps[currentStepNum].push(`[ANCHOR: ${relFile} | "${anchorStr}"]`);
      for (const om of opMetaList) {
        if (om.stepNum === currentStepNum && om.relFile.replace(/\\/g, '/').toLowerCase() === relFile.replace(/\\/g, '/').toLowerCase()) {
          om.hasAnchor = true;
        }
      }
    }
  }
  for (const [sNumStr, swArr] of Object.entries(stepSweeps)) {
    if (!Array.isArray(swArr) || swArr.length === 0) continue;
    const sNumInt = parseInt(sNumStr, 10);
    const stepOpFiles = opMetaList
      .filter(o => o && o.stepNum === sNumInt && o.verb !== 'DELETE' && o.relFile)
      .map(o => ({ verb: o.verb, file: o.relFile }));
    const inferredDir = inferSweepDirFromStepOps(stepOpFiles);
    if (!inferredDir) continue;
    for (const swRule of swArr) {
      if (swRule && !swRule.hasExplicitDir) {
        swRule.dir = inferredDir;
      }
    }
  }
  const editableUnexecOps = opMetaList.filter(o => o.verb === 'EDIT' && !o.executed);
  const compiledOpsCount = editableUnexecOps.filter(o => o.hasReplace).length;
  const patchCoverage = { compiledOps: compiledOpsCount, totalEditableOps: editableUnexecOps.length };
  return {
    planVersion,
    ops,
    opMetaList,
    patchCoverage,
    stepOps,
    stepDeps,
    stepVerifyCmds,
    stepContracts,
    stepAsserts,
    stepMachineAsserts,
    stepCompleteFlags,
    stepCmds,
    stepCalls,
    stepProbes,
    stepHygiene,
    stepSweeps,
    stepPostChecks,
    stepNoCollisions,
    stepFastVerify,
    metaBump,
    deferGistSync,
    createdByStep: Object.fromEntries(createdByStep),
    explicitOpSteps,
    anchorErrors,
    profile,
    verifyCmd,
    patches: dryRun.patches
  };
}

function extractCallArgKeys(argListStr) {
  const keys = [];
  const s = String(argListStr || '');
  let inQuote = null, depth = 0, i = 0;
  const trimmed = s.trim();
  const baseDepth = trimmed.startsWith('{') ? 1 : 0;
  let tokenStart = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const restBefore = s.slice(tokenStart, i).trim();
      if (depth === baseDepth && restBefore === '' && baseDepth === 1) {
        const endQ = s.indexOf(ch, i + 1);
        if (endQ !== -1 && /^\s*:/.test(s.slice(endQ + 1))) {
          const qKey = s.slice(i + 1, endQ).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(qKey)) keys.push(qKey);
          i = endQ + 1;
          continue;
        }
      }
      inQuote = ch;
      i++;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; i++; tokenStart = i; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); i++; tokenStart = i; continue; }
    if (ch === ',' && depth === baseDepth) { tokenStart = i + 1; i++; continue; }
    if ((ch === '=' || ch === ':') && depth === baseDepth && s[i + 1] !== '=') {
      const cand = s.slice(tokenStart, i).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cand)) keys.push(cand);
      tokenStart = i + 1;
    }
    i++;
  }
  return keys;
}

function resolveMcpToolSchema(toolName) {
  const mcpDir = USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'mcp') : '';
  if (!mcpDir || !fs.existsSync(mcpDir)) return null;
  let srvHint = null, baseTool = String(toolName || '').trim();
  const prefM = baseTool.match(/^mcp_([a-z0-9_-]+?)_(.+)$/i);
  if (prefM) {
    srvHint = prefM[1];
    baseTool = prefM[2];
  }
  const candidates = [];
  if (srvHint) candidates.push(path.join(mcpDir, srvHint, `${baseTool}.json`));
  try {
    for (const dir of fs.readdirSync(mcpDir)) {
      const p = path.join(mcpDir, dir, `${baseTool}.json`);
            if (!candidates.includes(p)) candidates.push(p);
    }
  } catch (scanErr) {
    void scanErr;
  }
  for (const fp of candidates) {
    if (fs.existsSync(fp)) {
      try {
        return { server: path.basename(path.dirname(fp)), schema: JSON.parse(fs.readFileSync(fp, 'utf8')) };
      } catch (parseErr) {
        void parseErr;
      }
    }
  }
  return null;
}

function extractNodeScriptTargets(cmdStr) {
  const targets = [];
  const raw = String(cmdStr || '');
  const nodeRx = /\bnode(?:\.exe)?\s+([^\r\n;|&]+)/gi;
  let nm;
  while ((nm = nodeRx.exec(raw)) !== null) {
    const tokens = nm[1].trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    let stopEval = false;
    for (const tok of tokens) {
      const clean = tok.replace(/^['"]|['"]$/g, '');
      if (!clean) continue;
      if (/^(?:-e|--eval|-p|--print|-v|--version|-h|--help)$/i.test(clean)) { stopEval = true; break; }
      if (clean.startsWith('-')) continue;
      if (/\.(?:js|mjs|cjs)$/i.test(clean) && !clean.startsWith('~/')) {
        targets.push(clean);
      }
      break;
    }
    if (stopEval) continue;
  }
  return targets;
}

/**
 * Collapse contiguous model phases into NEON vs HYDROGEN families to detect cross-family KV-cache ping-pong.
 */
function analyzeCrossFamilyPhases(phases) {
  const collapsedFamilies = [];
  for (const ph of (Array.isArray(phases) ? phases : [])) {
    const fam = /^NEON/i.test(String((ph && ph.tier) || '')) ? 'NEON' : 'HYDROGEN';
    if (collapsedFamilies.length === 0 || collapsedFamilies[collapsedFamilies.length - 1] !== fam) {
      collapsedFamilies.push(fam);
    }
  }
  return {
    collapsedFamilies,
    hasCrossFamilyPingPong: new Set(collapsedFamilies).size < collapsedFamilies.length
  };
}

function runAnirV4CcplanLinter(md, steps, anir, workspaceRoot, effectiveProfile = 'hydrogen', options = {}) {
  const issues = [];
  const advisories = [];
  const rawMd = String(md || '');
  const strippedMd = rawMd.replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '');
  const mdLines = strippedMd.split(/\r?\n/);

  // 1. BLOCKED_BY_PROSE_PLAN_VIOLATION
  const canonicalAnirHint = [
    '\nCanonical ANIR-Plan v4.1 template:',
    '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
    '[META: FEATURE := <Title> | WORKSPACE := <Path> | VCS := SVN]',
    '[BLIND_SPOTS: BS_01: <Countermeasure>]',
    '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: <Action>]',
    '[OP_1.1: EDIT path/file.js #L1-L20 | ANCHOR: "<anchor>" | SPEC: <Change>]',
    '[VERIFY_1: node --check path/file.js] / [COMPLETE_1: auto_verify: true | verify_tree_change: true]'
  ].join('\n');
  let consecutiveProse = 0;
  for (const ln of mdLines) {
    const trimmed = ln.trim();
    if (!trimmed) { consecutiveProse = 0; continue; }
    if (/^\s*#{1,6}\s+(?:Architectural|Overview|Summary)\b/i.test(ln)) {
      issues.push(`- **Prose Plan Forbidden Heading (` + '`BLOCKED_BY_PROSE_PLAN_VIOLATION`' + `)**: Rejecting prose heading \`${trimmed}\`. Use pure ANIR-Plan v4.1 opcode tags.${canonicalAnirHint}`);
      break;
    }
    if (/^\s*(?:\[|`?\[?(?:POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)(?:_\d+(?:\.\d+)?)?\s*:|TARGET_START:|TARGET_END:|`?TARGET_ANCHOR`?:|<<<REPLACE|REPLACE>>>|```|#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b)/i.test(ln)) {
      consecutiveProse = 0;
      continue;
    }
    consecutiveProse++;
    if (consecutiveProse > 2) {
      issues.push(`- **Prose Plan Violation (` + '`BLOCKED_BY_PROSE_PLAN_VIOLATION`' + `)**: Detected ${consecutiveProse} consecutive non-tag prose lines outside \`<<<REPLACE\` blocks. Encode all instructions in \`[STEP_k]\`, \`[OP_k.m]\`, \`[CONTRACT_k]\`, \`[VERIFY_k]\`, and \`[COMPLETE_k]\` tags.${canonicalAnirHint}`);
      break;
    }
  }

  // 2. BLOCKED_BY_MISSING_ANIR_OPCODES
  const hasNonCompanionCodeFileRefs = (text) => {
    const matched = String(text || '').match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/gi) || [];
    return matched.some(f => path.basename(String(f).replace(/\\/g, '/')).toLowerCase() !== 'checksums.json');
  };
  const codeEditVerbRx = /\b(?:edit|write|modify|update|patch|refactor|create|rewrite|replace|insert|delete|remove)\b/i;
  const isStepOpcodeExempt = (sNum, headerLine, nonDirectiveText) => {
    const filesZero = /\bFILES?\s*:\s*0\b/i.test(headerLine);
    const kindExempt = /\bKIND\s*:\s*(?:VERIFY|DEPLOY|TEST|BUILD)\b/i.test(headerLine);
    if (filesZero || kindExempt) return true;
    const hasExplicitCmd = Boolean(anir.stepCmds && Array.isArray(anir.stepCmds[sNum]) && anir.stepCmds[sNum].length > 0);
    const hasExplicitVerify = Boolean(anir.stepVerifyCmds && anir.stepVerifyCmds[sNum]);
    return Boolean(hasExplicitCmd && hasExplicitVerify && !codeEditVerbRx.test(nonDirectiveText));
  };
  const stepBlocks = strippedMd.split(/(?=^\s*\[STEP_\d+\b|^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+\d+\b)/m);
  const checkedStepNums = new Set();
  for (const blk of stepBlocks) {
    const sm = blk.match(/^\s*(?:\[STEP_(\d+)\b|(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b)/i);
    if (!sm) continue;
    const sNum = parseInt(sm[1] || sm[2], 10);
    checkedStepNums.add(sNum);
    const nonDirectiveBlk = stripBlindspotSections(blk)
      .replace(/^\s*\[(?:VERIFY|COMPLETE|CMD|CONTRACT|ASSERT|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)_[^\]]*\]\s*;?\s*$/gim, '');
    const headerLine = blk.split(/\r?\n/)[0] || '';
    const refsCode = hasNonCompanionCodeFileRefs(nonDirectiveBlk);
    if (!isStepOpcodeExempt(sNum, headerLine, nonDirectiveBlk) && refsCode && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (` + '`BLOCKED_BY_MISSING_ANIR_OPCODES`' + `)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const sNum = i + 1;
    if (checkedStepNums.has(sNum)) continue;
    const sTxt = String(steps[i] || '');
    if (!isStepOpcodeExempt(sNum, sTxt, sTxt) && hasNonCompanionCodeFileRefs(sTxt) && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (` + '`BLOCKED_BY_MISSING_ANIR_OPCODES`' + `)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }

  // 2b. BLOCKED_BY_INVALID_OP_VERB
  const invalidOpVerbRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)\b/gim;
  let iovM;
  while ((iovM = invalidOpVerbRx.exec(strippedMd)) !== null) {
    const opId = iovM[1];
    const rawVerb = String(iovM[2] || '').toUpperCase();
    const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
    if (verb !== 'EDIT' && verb !== 'WRITE' && verb !== 'DELETE') {
      issues.push(`- **Invalid ANIR OP Verb (` + '`BLOCKED_BY_INVALID_OP_VERB`' + `)**: \`[OP_${opId}: ${rawVerb} ...]\` uses unsupported verb \`${rawVerb}\`. Only \`EDIT\`, \`WRITE\`, and \`DELETE\` (plus lossless alias \`CREATE\`) are valid for \`[OP_k.m]\`; use \`[CMD_k.m: ...]\` for shell commands.`);
    }
  }

  // 3. BLOCKED_BY_UNSAFE_PWSH_CMD, 4. BLOCKED_BY_MUTATING_VERIFY_CMD, SLOW_AUTO_VERIFY, MISSING_CMD_TARGET & VERSION_SKEW_VERIFY_CMD
  const cmdEntries = [];
  if (anir.verifyCmd) cmdEntries.push({ tag: 'VERIFY_CMD', stepNum: Infinity, cmd: anir.verifyCmd, isVerify: true, isGlobalVerify: true, isAssert: false });
  for (const [k, v] of Object.entries(anir.stepVerifyCmds || {})) {
    if (v) cmdEntries.push({ tag: `VERIFY_${k}`, stepNum: parseInt(k, 10) || 1, cmd: v, isVerify: true, isGlobalVerify: false, isAssert: false });
  }
  for (const [k, list] of Object.entries(anir.stepCmds || {})) {
    const sNum = parseInt(k, 10) || 1;
    for (const item of list) {
      if (item && item.cmd) cmdEntries.push({ tag: `CMD_${item.id || k}`, stepNum: sNum, cmd: item.cmd, isVerify: false, isGlobalVerify: false, isAssert: false });
    }
  }
  for (const [k, list] of Object.entries(anir.stepProbes || {})) {
    const sNum = parseInt(k, 10) || 1;
    for (const probeCmd of (Array.isArray(list) ? list : [list])) {
      if (probeCmd) cmdEntries.push({ tag: `PROBE_${k}`, stepNum: sNum, cmd: probeCmd, isVerify: false, isGlobalVerify: false, isAssert: false });
    }
  }
  for (const [k, assertStr] of Object.entries(anir.stepAsserts || {})) {
    if (assertStr) cmdEntries.push({ tag: `ASSERT_${k}`, stepNum: parseInt(k, 10) || 1, cmd: assertStr, isVerify: false, isGlobalVerify: false, isAssert: true });
  }
  const syncScriptFull = workspaceRoot ? path.join(workspaceRoot, 'tests', 'sync_all_gists.js') : '';
  const syncIsFailClosed = Boolean(
    syncScriptFull &&
    fs.existsSync(syncScriptFull) &&
    /--apply\b/.test(fs.readFileSync(syncScriptFull, 'utf8'))
  );
  const createdByStep = anir.createdByStep || {};

  for (const entry of cmdEntries) {
    const cmdStr = String(entry.cmd || '');
    const isPureMachineAssert = Boolean(
      entry.isAssert &&
      !/\bnode\s+(?:-e|--eval)\b/i.test(cmdStr) &&
      /\b(?:CONTAINS|NOT_CONTAINS|REGEX_MATCH|REGEX|FILE_EXISTS|EXPORTS|LIVE_MATCH|file_contains)\s*\(/i.test(cmdStr)
    );
    const nodeEvalRx = /\bnode\s+(?:-e|--eval)\s+"((?:[^"\\]|\\.)*)"/g;
    let nm;
    let unsafePwshReason = null;
    while ((nm = nodeEvalRx.exec(cmdStr)) !== null) {
      if (/(?:=>|[<>|&]|\\'|\$[A-Za-z_])/.test(nm[1])) {
        unsafePwshReason = 'unsafe operator (=>, <, >, |, &, \\\', or $var interpolation) inside double-quoted node -e';
        break;
      }
    }
    if (!unsafePwshReason) {
      const singleEvalRx = /\bnode\s+(?:-e|--eval)\s+'([^']*)'/g;
      let smEval;
      while ((smEval = singleEvalRx.exec(cmdStr)) !== null) {
        if (/(?:=>|[<>|&]|\\")/.test(smEval[1])) {
          unsafePwshReason = 'fragile inline node -e single-quoted script containing =>, <, >, |, &, or escaped quotes (use a script file or MCP tool)';
          break;
        }
      }
    }
    if (!unsafePwshReason && /\bpowershell(?:\.exe)?\s+(?:-c|-Command)\s+"[^"]*(?:&&|\$[A-Za-z_])/i.test(cmdStr)) {
      unsafePwshReason = 'legacy powershell.exe -Command with && or unescaped $ interpolation';
    }
    if (!unsafePwshReason && !isPureMachineAssert && /"~\/|(?:\s|^)~\//.test(cmdStr)) {
      unsafePwshReason = 'unexpanded POSIX "~/..." path in Windows PowerShell command';
    }
    if (unsafePwshReason) {
      issues.push(`- **Unsafe PowerShell Command (` + '`BLOCKED_BY_UNSAFE_PWSH_CMD`' + `)**: \`[${entry.tag}]\` contains ${unsafePwshReason}. Remediation: use \`node --check\`, a script file, \`workbench_run_tests\`, or \`CONTAINS(...)\` (use \`process.env.USERPROFILE\` instead of \`~/\`).`);
    }
    const withoutSyntaxCheck = cmdStr.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (entry.isVerify) {
      const hasSyncGists = /\bsync_all_gists\.js\b/i.test(withoutSyntaxCheck);
      const hasSyncGistsMut = hasSyncGists && (
        /--apply\b/i.test(withoutSyntaxCheck) ||
        (!syncIsFailClosed && !/--check-only\b/i.test(withoutSyntaxCheck))
      );
      const hasInstallMut = /\binstall\.js\b/i.test(withoutSyntaxCheck);
      const hasVcsPush = /\b(?:svn\s+(?:commit|ci)|git\s+push)\b/i.test(cmdStr);
      if (hasSyncGistsMut || hasInstallMut || hasVcsPush) {
        issues.push(`- **Mutating Verification Command (` + '`BLOCKED_BY_MUTATING_VERIFY_CMD`' + `)**: \`[${entry.tag}]\` executes a mutating command (\`${cmdStr}\`). Verification commands must be read-only (use \`--check-only\` or \`node -c\`).`);
      }
      const hasSlowVerifyCmd = /\b(?:sync_all_gists\.js|audit_gists_full\.js|verify_remote_gists\.js)\b/i.test(withoutSyntaxCheck) ||
        /\bgh\s+api\b/i.test(withoutSyntaxCheck);
      if (hasSlowVerifyCmd) {
        issues.push(`- **Slow Network/Suite Auto-Verify Command (` + '`BLOCKED_BY_SLOW_AUTO_VERIFY_CMD`' + `)**: \`[${entry.tag}]\` invokes \`sync_all_gists\`/\`audit_gists_full\`/\`verify_remote_gists\`/\`gh api\` inside a \`[VERIFY_*]\` gate. Move slow or remote parity commands to \`[CMD_k]\` and keep \`[VERIFY_k]\` fast and deterministic.`);
      }
    }
    if (!entry.isAssert && workspaceRoot && fs.existsSync(workspaceRoot)) {
      for (const scriptTarget of extractNodeScriptTargets(cmdStr)) {
        const fullTarget = path.isAbsolute(scriptTarget) ? path.resolve(scriptTarget) : path.resolve(workspaceRoot, scriptTarget);
        const relNorm = scriptTarget.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        const createdStep = Object.prototype.hasOwnProperty.call(createdByStep, relNorm) ? createdByStep[relNorm] : undefined;
        const createdInPriorOrSameStep = createdStep !== undefined && (entry.stepNum === Infinity || createdStep <= entry.stepNum);
        if (!fs.existsSync(fullTarget) && !createdInPriorOrSameStep) {
          issues.push(`- **Missing Command Target (` + '`BLOCKED_BY_MISSING_CMD_TARGET`' + `)**: \`[${entry.tag}]\` invokes \`node ${scriptTarget}\`, but \`${scriptTarget}\` does not exist on disk and is not created by an earlier \`WRITE\` op.`);
        }
      }
    }
  }

  // BLOCKED_BY_VERSION_SKEW_VERIFY_CMD: global VERIFY_CMD invoking unbumped verify.js on Step 1
  if (anir.metaBump && anir.metaBump.oldVersion !== anir.metaBump.newVersion && anir.verifyCmd) {
    const globalVerifyNoCheck = String(anir.verifyCmd).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (/(?:^|[\s"'\/\\])verify\.js\b/i.test(globalVerifyNoCheck)) {
      const step1Ops = (anir.stepOps && anir.stepOps[1]) || [];
      const step1EditsVerify = step1Ops.some(op => /^\[OP_[0-9.]+:(?:EDIT|WRITE):[^\]]*verify\.js\b/i.test(op));
      const step1Override = (anir.stepCompleteFlags && anir.stepCompleteFlags[1] && anir.stepCompleteFlags[1].verify_cmd) || (anir.stepVerifyCmds && anir.stepVerifyCmds[1]);
      if (!step1EditsVerify && (!step1Override || /(?:^|[\s"'\/\\])verify\.js\b/i.test(String(step1Override).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '')))) {
        issues.push(`- **Version Skew in Global Verify Command (` + '`BLOCKED_BY_VERSION_SKEW_VERIFY_CMD`' + `)**: Global \`VERIFY_CMD\` executes \`verify.js\` on Step 1 before \`verify.js\` is updated to \`${anir.metaBump.newVersion}\`. Use syntax/firewall checks in \`[VERIFY_CMD]\` and move \`verify.js\` execution to Step 2+ \`[VERIFY_k]\`.`);
      }
    }
  }

  // 5. BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD
  const unguardedSrvInstalls = new Map();
  let envSkipActive = false;
  const detectCallServer = (callRaw) => {
    const fnM = String(callRaw || '').trim().match(/^([A-Za-z0-9_-]+)\s*\(/);
    if (!fnM) return null;
    const toolName = fnM[1];
    const prefM = toolName.match(/^mcp_([a-z0-9_-]+?)_/i);
    if (prefM) return prefM[1].toLowerCase();
    const resolved = resolveMcpToolSchema(toolName);
    if (resolved && resolved.server) return resolved.server.toLowerCase();
    if (/^planning_/i.test(toolName)) return 'planning-guard';
    if (/^session_/i.test(toolName)) return 'session-guard';
    if (/^workbench_/i.test(toolName)) return 'workbench-guard';
    if (/^governance_/i.test(toolName)) return 'governance-guard';
    return null;
  };
  for (let li = 0; li < mdLines.length; li++) {
    const ln = mdLines[li];
    if (/^\s*\[STEP_\d+\b/i.test(ln)) envSkipActive = false;
    const isCompleteOrCall = /^\s*\[(?:CALL|COMPLETE)_/i.test(ln);
    if (isCompleteOrCall) {
      let calledSrv = null;
      const callM = ln.match(/^\s*\[CALL_\d+(?:\.\d+)?\s*:\s*(.+)\]\s*$/i);
      if (callM) calledSrv = detectCallServer(callM[1]);
      else if (/planning_step_complete/i.test(ln)) calledSrv = 'planning-guard';
      if (calledSrv && unguardedSrvInstalls.has(calledSrv)) {
        issues.push(`- **MCP Deploy Order Hazard (` + '`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD`' + `)**: \`mcps/${calledSrv}/install.js\` executes before MCP calls to \`${calledSrv}\` without \`AGY_SKIP_MCP_REFRESH=1\`.`);
        unguardedSrvInstalls.delete(calledSrv);
      }
    }
    const isCommandTagLine = /^\s*\[(?:CMD|VERIFY)_(?:\d+(?:\.\d+)?|CMD)\s*:/i.test(ln) || /^\s*(?:[-*+]|\d+\.)?\s*(?:Run|Execute)\s+/i.test(ln);
    if (isCommandTagLine) {
      const lnWithoutSyntaxCheck = ln.replace(/\bnode\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
      const instMatches = Array.from(lnWithoutSyntaxCheck.matchAll(/\bmcps[\\\/]([a-z0-9_-]+)[\\\/]install\.js\b/gi));
      const hasSkipHere = /AGY_SKIP_MCP_REFRESH\s*=\s*['"]?1['"]?/i.test(ln);
      if (hasSkipHere && !/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = true;
      for (const im of instMatches) {
        const srv = im[1].toLowerCase();
        if (!hasSkipHere && !envSkipActive) {
          unguardedSrvInstalls.set(srv, li + 1);
        }
      }
      if (/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = false;
    }
  }
  if (unguardedSrvInstalls.has('planning-guard')) {
    issues.push(`- **MCP Deploy Order Hazard (` + '`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD`' + `)**: \`mcps/planning-guard/install.js\` runs without \`AGY_SKIP_MCP_REFRESH=1\`, which severs the active \`planning-guard\` stdio pipe before \`planning_step_complete\`.`);
  }

  // 6. BLOCKED_BY_INVALID_MCP_ARG
  for (const [k, calls] of Object.entries(anir.stepCalls || {})) {
    for (const c of calls) {
      const cm = String(c.raw || '').match(/^([A-Za-z0-9_-]+)\s*\(([\s\S]*)\)\s*$/);
      if (!cm) continue;
      const toolName = cm[1], argBody = cm[2];
      const found = resolveMcpToolSchema(toolName);
      if (!found || !found.schema) continue;
      const props = (found.schema.parameters && found.schema.parameters.properties) || (found.schema.inputSchema && found.schema.inputSchema.properties);
      if (!props || typeof props !== 'object') continue;
      const keys = extractCallArgKeys(argBody);
      const badKeys = keys.filter(key => key !== 'toolSummary' && !Object.prototype.hasOwnProperty.call(props, key));
      if (badKeys.length > 0) {
        issues.push(`- **Invalid MCP Tool Argument (` + '`BLOCKED_BY_INVALID_MCP_ARG`' + `)**: \`[CALL_${c.id || k}]\` passes unknown key(s) (${badKeys.join(', ')}) to \`${toolName}\`.`);
      }
    }
  }

  // 7. BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST
  if (anir.metaBump && anir.metaBump.module) {
    const modM = String(anir.metaBump.module).match(/^mcps\/([a-z0-9_-]+)/i);
    if (modM) {
      const modPrefix = `mcps/${modM[1].toLowerCase()}`;
      const editedTargets = new Set(
        (anir.ops || []).map(op => {
          const m = op.match(/^\[OP_[0-9.]+:(?:EDIT|WRITE):([^:\]]+)/i);
          return m ? m[1].trim().replace(/\\/g, '/').toLowerCase() : '';
        }).filter(Boolean)
      );
      const requiredFiles = [`${modPrefix}/verify.js`, `${modPrefix}/package.json`, `${modPrefix}/install.js`];
      if (workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'bundle', 'install.js'))) {
        requiredFiles.push('bundle/install.js');
      }
      const missingManifest = requiredFiles.filter(rf => !editedTargets.has(rf));
      if (missingManifest.length > 0) {
        issues.push(`- **Incomplete Version Bump Manifest (` + '`BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST`' + `)**: \`[META: BUMP ${anir.metaBump.oldVersion}->${anir.metaBump.newVersion}]\` for \`${modPrefix}\` is missing required manifest/harness target(s): ${missingManifest.join(', ')}.`);
      }
    }
  }

  // 8. BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE
  const zeroFileRx = /^\s*\[STEP_(\d+)\s*\|[^\]]*\bFILES?\s*:\s*0\b/gim;
  let zfM;
  while ((zfM = zeroFileRx.exec(strippedMd)) !== null) {
    const sNum = parseInt(zfM[1], 10);
    const flags = (anir.stepCompleteFlags && anir.stepCompleteFlags[sNum]) || null;
    if (!flags || flags.verify_tree_change !== false || flags.skip_delta_check !== true) {
      issues.push(`- **Missing Zero-Delta Directive (` + '`BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE`' + `)**: Step ${sNum} declares \`FILES: 0\` without \`[COMPLETE_${sNum}: verify_tree_change=false skip_delta_check=true]\`.`);
    }
  }

  // 8b. BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE
  for (const [k, hygList] of Object.entries((anir && anir.stepHygiene) || {})) {
    const sNum = parseInt(k, 10) || 1;
    const stepTargets = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[sNum]) || [], anir.patches, sNum);
    if (stepTargets.length > 0) continue;
    for (const h of (Array.isArray(hygList) ? hygList : [])) {
      if (h && !h.file) {
        issues.push(`- **Orphan Hygiene Directive (` + '`BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE`' + `)**: \`[HYGIENE_${sNum}: ${h.raw}]\` omits an explicit target file (\`file="..."\`), and Step ${sNum} has no \`[OP_${sNum}.m]\` target files to infer.`);
      }
    }
  }

  // 9. ANIR-Plan v4.1/v4.2/v5.0 Precision Gates (hard blocks on VER: 4.1/4.2/5.0; non-blocking advisories on legacy VER: 4.0)
  const isV41 = Boolean(anir && (anir.planVersion === '4.1' || anir.planVersion === '4.2' || anir.planVersion === '5.0'));
  const isCodeFileOp = (f) => /\.(?:js|mjs|cjs|ts|cs|sql|py|json)$/i.test(String(f || '')) && !/\.min\.(?:js|css)$/i.test(String(f || ''));
  const isTestFileOp = (f) => /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(String(f || ''));
  const testStepNumbers = new Set();

  for (const om of (anir && Array.isArray(anir.opMetaList) ? anir.opMetaList : [])) {
    if (!om || om.executed) continue;
    if (isTestFileOp(om.relFile)) testStepNumbers.add(om.stepNum);
    if (om.verb !== 'EDIT' || !isCodeFileOp(om.relFile) || om.allowLargeRefactor) continue;
    if (om.lineSpan > 200) {
      if (isV41) {
        issues.push(`- **Oversized OP Span (` + '`BLOCKED_BY_OVERSIZED_OP_SPAN`' + `)**: \`${om.opId}\` on \`${om.relFile}\` spans ${om.lineSpan} lines (>200-line precision ceiling). Narrow line coordinates, split into targeted ops, or tag \`ALLOW_LARGE_REFACTOR\`.`);
      } else {
        advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) spans ${om.lineSpan} lines (>200)]`);
      }
    } else if (!om.hasAnchor && !om.hasReplace) {
      if (isV41) {
        issues.push(`- **Unanchored Code OP (` + '`BLOCKED_BY_OVERSIZED_OP_SPAN`' + `)**: \`${om.opId}\` on \`${om.relFile}\` lacks both \`ANCHOR:\` and compiled \`<<<REPLACE\` patch block.`);
      } else {
        advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) lacks ANCHOR and <<<REPLACE]`);
      }
    } else if (om.lineSpan > 0 && om.lineSpan <= PATCH_DEFAULT_MAX_LINES && !om.hasReplace) {
      if (isV41 && options && options.strictPatchPromote === true) {
        issues.push(`- **Uncompiled Small Patch (` + '`BLOCKED_BY_PATCH_PROMOTE_GATE`' + `)**: \`${om.opId}\` on \`${om.relFile}\` spans ${om.lineSpan} lines (<=${PATCH_DEFAULT_MAX_LINES}L) without a compiled \`<<<REPLACE\` block.`);
      } else {
        advisories.push(`[PATCH_PROMOTE_ADVISORY: ${om.opId} (${om.relFile}) spans ${om.lineSpan}L (<=${PATCH_DEFAULT_MAX_LINES}L) without <<<REPLACE; consider compiling as 2-tier PATCH block]`);
      }
    }
  }

  for (const sNum of testStepNumbers) {
    const hasProbe = Boolean(anir && anir.stepProbes && Array.isArray(anir.stepProbes[sNum]) && anir.stepProbes[sNum].length > 0);
    if (!hasProbe) {
      if (isV41) {
        issues.push(`- **Ungrounded Test Step (` + '`BLOCKED_BY_UNGROUNDED_TEST_STEP`' + `)**: Step ${sNum} modifies test/verify file(s) without declaring a grounding \`[PROBE_${sNum}: ...]\` directive.`);
      } else {
        advisories.push(`[UNGROUNDED_TEST_STEP_ADVISORY: Step ${sNum} edits test file(s) without [PROBE_${sNum}]]`);
      }
    }
  }

  // 10. Balanced Default cplan Effort Guard (BLOCKED_BY_UNBALANCED_CPLAN_PROFILE) & [EFFORT_MAP]
  const resolvedProfile = String(effectiveProfile || (anir && anir.profile) || 'hydrogen').toLowerCase();
  if (Array.isArray(steps) && steps.length > 0) {
    let neonCount = 0, hXHighCount = 0, hHighCount = 0;
    for (let i = 0; i < steps.length; i++) {
      const tier = classifyStepModelTier(steps[i], resolvedProfile);
      if (tier === 'NEON_HIGH') neonCount++;
      else if (tier === 'HYDROGEN_XHIGH') hXHighCount++;
      else hHighCount++;
    }
    const neonPct = Math.round((neonCount / steps.length) * 100);
    if (anir) {
      anir.effortMapBanner = `[EFFORT_MAP: NEON_HIGH=${neonCount} | HYDROGEN_XHIGH=${hXHighCount} | HYDROGEN_HIGH=${hHighCount} | NEON_SHARE: ${neonPct}%]`;
    }
    if (resolvedProfile === 'hydrogen' && steps.length >= 2 && neonCount === steps.length) {
      issues.push(`- **Unbalanced Default cplan Profile (` + '`BLOCKED_BY_UNBALANCED_CPLAN_PROFILE`' + `)**: Default \`cplan\` (\`PROFILE: HYDROGEN\`) tagged 100% of steps (${neonCount}/${steps.length}) as \`NEON_HIGH\`. Route standard/doc/test steps to \`HYDROGEN_XHIGH\` / \`HYDROGEN_HIGH\`, or wait for explicit operator \`nplan\` for exclusive \`PROFILE: NEON_HIGH\`.`);
    }
  }

  // 11. Step Coalescing Advisory (adjacent single-file steps on identical model tier)
  if (anir && Array.isArray(steps) && steps.length >= 2) {
    const coalescePairs = [];
    for (let i = 1; i < steps.length; i++) {
      const prevFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i]) || [], anir.patches, i);
      const currFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i + 1]) || [], anir.patches, i + 1);
      if (prevFiles.length === 1 && currFiles.length === 1 && prevFiles[0].toLowerCase() === currFiles[0].toLowerCase()) {
        const prevTier = classifyStepModelTier(steps[i - 1], resolvedProfile);
        const currTier = classifyStepModelTier(steps[i], resolvedProfile);
        if (prevTier === currTier) {
          coalescePairs.push(`S${i}+S${i + 1}(${path.basename(prevFiles[0])})`);
        }
      }
    }
    if (coalescePairs.length > 0) {
      advisories.push(`[STEP_COALESCING_ADVISORY: Adjacent same-file/same-tier steps can be merged to cut round-trips: ${coalescePairs.join(', ')}]`);
    }
  }

  // 12. Shift-Left Behavioural VERIFY Gate (syntax-only VERIFY on executable code steps without ASSERT/SWEEP)
  if (anir && Array.isArray(anir.opMetaList)) {
    const isExecutableCodeOp = (f) => /\.(?:js|mjs|cjs|ts|cs|py|ps1)$/i.test(String(f || '')) && !/\.min\.(?:js|css)$/i.test(String(f || ''));
    const execCodeSteps = new Set();
    for (const om of anir.opMetaList) {
      if (!om || om.executed) continue;
      if (isExecutableCodeOp(om.relFile)) execCodeSteps.add(om.stepNum);
    }
    const isSyntaxOnlyCommand = (cmdStr) => {
      const parts = String(cmdStr || '').split(/\s*(?:&&|;)\s*/).map(p => p.trim()).filter(Boolean);
      if (parts.length === 0) return false;
      return parts.every(p => /^(?:node\s+(?:--check|-c)\s+|(?:python3?|py)\s+-m\s+py_compile\s+)/i.test(p));
    };
    for (const sNum of execCodeSteps) {
      const vCmd = String((anir.stepVerifyCmds && anir.stepVerifyCmds[sNum]) || '').trim();
      if (!vCmd || !isSyntaxOnlyCommand(vCmd)) continue;
      const hasAssert = Boolean(
        (anir.stepAsserts && anir.stepAsserts[sNum]) ||
        (anir.stepMachineAsserts && Array.isArray(anir.stepMachineAsserts[sNum]) && anir.stepMachineAsserts[sNum].length > 0)
      );
      const hasSweep = Boolean(anir.stepSweeps && Array.isArray(anir.stepSweeps[sNum]) && anir.stepSweeps[sNum].length > 0);
      if (!hasAssert && !hasSweep) {
        if (isV41 && options && options.enforcePreflightAudit === true) {
          issues.push(`- **Syntax-Only Verification Gate (` + '`BLOCKED_BY_SYNTAX_ONLY_VERIFY`' + `)**: Step ${sNum} modifies executable code with syntax-only \`[VERIFY_${sNum}: ${vCmd}]\` and no \`[ASSERT_${sNum}]\` or \`[SWEEP_${sNum}]\`. Add a behavioural assertion, smoke test, or \`[ASSERT_${sNum}]\` / \`[SWEEP_${sNum}]\`.`);
        } else {
          advisories.push(`[SYNTAX_ONLY_VERIFY_ADVISORY: Step ${sNum} uses syntax-only VERIFY (${vCmd}) without [ASSERT_${sNum}] or [SWEEP_${sNum}]; consider adding a behavioural assertion or smoke check.]`);
        }
      }
    }
  }

  if (Array.isArray(steps) && steps.length > 0) {
    const linterPhaseAnalysis = analyzeModelPhaseTransitions(steps, resolvedProfile);
    const linterCrossFamily = analyzeCrossFamilyPhases(linterPhaseAnalysis.phases);
    if (!linterCrossFamily.hasCrossFamilyPingPong && linterPhaseAnalysis.phases.length <= 3 && linterPhaseAnalysis.phaseTransitions > 1) {
      const phaseKind = linterPhaseAnalysis.hasPingPong ? 'intra-family phases' : 'non-repeating phases';
      advisories.push(`[PHASE_TRANSITION_WARN: ${linterPhaseAnalysis.phaseTransitions} model phase transitions across ${linterPhaseAnalysis.phases.length} ${phaseKind} (${linterPhaseAnalysis.phases.map(p => p.tier).join(' -> ')})]`);
    }
  }

  if (anir) {
    anir.v41Advisories = advisories;
  }
  issues.advisories = advisories;
  return issues;
}

function auditBlueprintPreflight(steps, planPath, harvestedFiles, workspaceRoot, args = {}, completedStepNums = new Set()) {
  const diskPath = resolvePlanDiskPath(planPath, workspaceRoot);
  const statSize = diskPath ? (() => { try { return fs.statSync(diskPath).size; } catch (_) { return 0; } })() : 0;
  const md = diskPath ? (() => { try { return fs.readFileSync(diskPath, 'utf-8'); } catch (_) { return ''; } })() : String(args.plan_content || '');
  const effectiveProfile = detectProfileFromPlanContent(md, args.executor_profile) || 'hydrogen';
  const phaseAnalysis = analyzeModelPhaseTransitions(steps, effectiveProfile);
  const phases = phaseAnalysis.phases;
  const anir = compilePlanToAnir(md, workspaceRoot, completedStepNums, {
    preserveProgress: args.preserve_progress === true,
    irOps: Array.isArray(args.ir_ops) ? args.ir_ops : null
  });
  if (args.skip_preflight_audit === true) return { ok: true, scorecard: 'SKIPPED (skip_preflight_audit: true)', anir, phases };
  const issues = [];
  if (effectiveProfile === 'neon_high') {
    const mixedFlagged = new Set();
    for (let i = 0; i < steps.length; i++) {
      const sTier = classifyStepModelTier(steps[i], effectiveProfile);
      if (sTier !== 'NEON_HIGH') {
        mixedFlagged.add(i + 1);
        issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (` + '`BLOCKED_BY_MIXED_NEON_PROFILE`' + `)**: Step ${i + 1} specifies/routes \`${sTier}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
      }
    }
    if (md) {
      for (const ln of md.replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '').split(/\r?\n/)) {
        const sm = ln.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
        if (!sm) continue;
        const sNum = parseInt(sm[1], 10);
        if (mixedFlagged.has(sNum)) continue;
        const modM = sm[2].match(/\bMODEL:\s*([A-Z_]+)/i);
        if (modM && modM[1].toUpperCase() !== 'NEON_HIGH') {
          issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (` + '`BLOCKED_BY_MIXED_NEON_PROFILE`' + `)**: Step ${sNum} declares \`MODEL: ${modM[1].toUpperCase()}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
        }
      }
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const s = String(steps[i] || '');
    const filesInStep = countStepCodeFilesExcludingCompanions(s.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []);
    if (filesInStep.size > 3) {
      issues.push(`- **Step ${i + 1} (` + '`BLOCKED_BY_STEP_SIZING_GATE`' + `)**: Bundles ${filesInStep.size} distinct code files (${Array.from(filesInStep).join(', ')}). Split into smaller steps (<= 3 code files per step).`);
    }
  }
  const { collapsedFamilies, hasCrossFamilyPingPong } = analyzeCrossFamilyPhases(phases);
  if (hasCrossFamilyPingPong || phases.length > 3) {
    const detail = hasCrossFamilyPingPong
      ? `cross-family ping-pong (${collapsedFamilies.join(' -> ')})`
      : `${phases.length} model phases (> 3-phase limit)`;
    issues.push(`- **Excessive Model Switching (` + '`BLOCKED_BY_KV_CACHE_PING_PONG`' + `)**: Blueprint alternates across ${phases.length} model phases (${detail}). Group steps into contiguous non-repeating model phases (e.g. NEON_HIGH -> HYDROGEN_XHIGH -> HYDROGEN_HIGH) to preserve KV-cache locality.`);
  }
  // Preflight HYGIENE strict DSL validation (rejects unknown tokens / shell commands)
  for (const [sNumStr, hygArr] of Object.entries(anir.stepHygiene || {})) {
    if (!Array.isArray(hygArr)) continue;
    for (const rule of hygArr) {
      if (!rule) continue;
      const strictH = pgVerifier.validateHygieneDirectiveStrict(rule.raw || '', parseInt(sNumStr, 10));
      if (!strictH.ok) {
        for (const errMsg of strictH.errors) {
          issues.push(`- **Invalid HYGIENE Directive (` + '`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE`' + `)**: ${errMsg}`);
        }
      }
    }
  }
  // Preflight SWEEP regex compilation, strict key validation & target existence check
  for (const [sNumStr, sweepArr] of Object.entries(anir.stepSweeps || {})) {
    if (!Array.isArray(sweepArr)) continue;
    for (const rule of sweepArr) {
      if (!rule || !rule.pattern) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` is missing a valid \`pattern\`.`);
        continue;
      }
      if (Array.isArray(rule.unknownKeys) && rule.unknownKeys.length > 0) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` contains unknown key(s): ${rule.unknownKeys.join(', ')}.`);
      }
      try {
        new RegExp(rule.pattern, rule.flags || '');
      } catch (rxErr) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has invalid regex \`${rule.pattern}\` (${rxErr.message}).`);
      }
      if (rule.expectMin !== null && rule.expectMax !== null && rule.expectMin > rule.expectMax) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has contradictory bounds (\`expect_min=${rule.expectMin}\` > \`expect_max=${rule.expectMax}\`).`);
      }
      if (workspaceRoot && rule.dir && rule.dir !== '.') {
        const targetAbs = path.isAbsolute(rule.dir) ? rule.dir : path.resolve(workspaceRoot, rule.dir);
        const normRel = String(rule.dir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const normPrefix = `${normRel}/`;
        const stepInt = parseInt(sNumStr, 10);
        const createdEarlier = anir.createdByStep && (
          (anir.createdByStep[normRel] && anir.createdByStep[normRel] <= stepInt) ||
          Object.entries(anir.createdByStep).some(([cf, cs]) => cs <= stepInt && cf.startsWith(normPrefix))
        );
        if (!createdEarlier && !fs.existsSync(targetAbs)) {
          issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` target path does not exist on disk: \`${rule.dir}\`.`);
        }
      }
    }
  }
  // Preflight POST_CHECK strict DSL validation (JSON_VALID, MIRROR_PARITY, FILE_ABSENT, REGEX_ABSENT)
  for (const [sNumStr, pcArr] of Object.entries(anir.stepPostChecks || {})) {
    if (!Array.isArray(pcArr)) continue;
    for (const rule of pcArr) {
      if (!rule) continue;
      const strictPc = pgVerifier.validatePostCheckDirectiveStrict(rule.raw || '', parseInt(sNumStr, 10));
      if (!strictPc.ok) {
        for (const errMsg of strictPc.errors) {
          issues.push(`- **Invalid POST_CHECK Directive (` + '`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE`' + `)**: ${errMsg}`);
        }
      }
    }
  }
  // Preflight VERIFY command safety check (cmd /c, ~/, shell redirections, bare semicolons)
  for (const [sNumStr, vCmd] of Object.entries(anir.stepVerifyCmds || {})) {
    if (!vCmd) continue;
    const safeV = pgVerifier.validateVerifyCmdSafe(vCmd, parseInt(sNumStr, 10));
    if (!safeV.ok) {
      for (const errMsg of safeV.errors) {
        issues.push(`- **Unsafe Verify Command (` + '`BLOCKED_BY_UNSAFE_VERIFY_CMD`' + `)**: ${errMsg}`);
      }
    }
  }
  // Preflight NO_COLLISION duplicate-definition / token collision gate
  for (const [sNumStr, collArr] of Object.entries(anir.stepNoCollisions || {})) {
    const sNum = parseInt(sNumStr, 10);
    if (completedStepNums instanceof Set && completedStepNums.has(sNum)) continue;
    if (!Array.isArray(collArr)) continue;
    for (const rule of collArr) {
      if (!rule || !rule.file || !rule.token) {
        issues.push(`- **Invalid Collision Directive (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` requires both \`file\` and \`token\`.`);
        continue;
      }
      const fullPath = resolveAssertPath(rule.file, workspaceRoot);
      if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        let count = 0;
        const rxLit = String(rule.token).match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
        if (rxLit) {
          const rx = new RegExp(rxLit[1], rxLit[2].includes('g') ? rxLit[2] : (rxLit[2] + 'g'));
          const m = content.match(rx);
          count = m ? m.length : 0;
        } else {
          const esc = String(rule.token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const m = content.match(new RegExp(esc, 'g'));
          count = m ? m.length : 0;
        }
        const allowedMax = Number.isInteger(rule.max) ? rule.max : 0;
        if (count > allowedMax) {
          issues.push(`- **Symbol/Token Collision Detected (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` found ${count} occurrence(s) of \`${rule.token}\` in \`${rule.file}\` (allowed max=${allowedMax}).`);
        }
      } catch (collErr) {
        issues.push(`- **Collision Check Error (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` failed to inspect \`${rule.file}\` (${collErr.message}).`);
      }
    }
  }
  if ((effectiveProfile === 'hydrogen' || effectiveProfile === 'neon_high' || effectiveProfile === 'argon') && md) {
    const strippedReplace = md.replace(/<<<REPLACE[\s\S]*?REPLACE>>>/g, '');
    const fenceRx = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
    let fm;
    while ((fm = fenceRx.exec(strippedReplace)) !== null) {
      const fenceLineCount = fm[1].replace(/\r?\n$/, '').split(/\r?\n/).length;
      if (fenceLineCount > 60) {
        issues.push(`- **Uncompiled Prose Code Fence (` + '`BLOCKED_BY_PROSE_CODE_DUPLICATION`' + `)**: Blueprint embeds an uncompiled ${fenceLineCount}-line fenced code block (> 60-line limit). Use disk-linked \`[OP_k.m: EDIT file #Lstart-end]\` + \`ANCHOR\` coordinates or compiled \`<<<REPLACE\` blocks.`);
        break;
      }
    }
  }
  const isAnirV4LinterActive = !isSyntheticTestWorkspace(workspaceRoot) || args.enforce_anir_v4 === true || /VER:\s*(?:4\.[012]|5\.0)|ANIR_PLAN\s+v(?:4\.[012]|5\.0)/i.test(md);
  if (isAnirV4LinterActive && md) {
    issues.push(...runAnirV4CcplanLinter(md, steps, anir, workspaceRoot, effectiveProfile, {
      enforcePreflightAudit: args.enforce_preflight_audit === true,
      strictPatchPromote: args.strict_patch_promote === true
    }));
  }
  if (!hasCrossFamilyPingPong && phases.length <= 3 && phaseAnalysis.phaseTransitions > 1 && anir) {
    const phaseKind = phaseAnalysis.hasPingPong ? 'intra-family phases' : 'non-repeating phases';
    const warnLine = `[PHASE_TRANSITION_WARN: ${phaseAnalysis.phaseTransitions} model phase transitions across ${phases.length} ${phaseKind} (${phases.map(p => p.tier).join(' -> ')})]`;
    if (!Array.isArray(anir.v41Advisories)) anir.v41Advisories = [];
    if (!anir.v41Advisories.some(a => String(a).startsWith('[PHASE_TRANSITION_WARN:'))) {
      anir.v41Advisories.push(warnLine);
    }
  }
  if (args.enforce_preflight_audit === true || statSize >= 400) {
    if (!/\b(?:blind[- _]?spot|edge[- _]?case|countermeasures?|pre[- ]?flight)/i.test(md)) {
      issues.push(`- **Missing Blind-Spot Audit Section**: Plan file (\`${path.basename(diskPath || planPath)}\`) lacks a \`Blind-Spot\` / \`Edge-Case\` countermeasures section.`);
    }
    const allText = md + '\n' + steps.join('\n') + '\n' + (harvestedFiles || []).join('\n');
    if (/mcps[\\\/][^\\\/]+[\\\/]server\.js/i.test(allText) && !/\b(?:install\.js|verify\.js)\b/i.test(allText)) {
      issues.push(`- **Missing Live Workstation Sync**: Plan modifies an MCP \`server.js\` without including \`install.js\` / \`verify.js\` workstation verification.`);
    }
    if ((!isSyntheticTestWorkspace(workspaceRoot) || args.enforce_deployment_gate === true) && steps.length > 0 && /\b(?:mcps[\\\/][a-z0-9_-]+[\\\/]|bundle[\\\/])/i.test(allText)) {
      const lastStepNum = steps.length;
      const mdStepBlocks = String(md || '').split(/(?=^\s*\[STEP_\d+\b|^\s*\[BLINDSPOT_COUNTERMEASURES\]|^\s*##\s+Blind[- ]?Spot\b)/im);
      const lastStepMdBlock = mdStepBlocks.find(b => new RegExp('^\\s*\\[STEP_' + lastStepNum + '\\b', 'i').test(b)) || '';
      const lastStepText = `${String(steps[steps.length - 1] || '')}\n${lastStepMdBlock}`;
      if (!/\b(?:deploy|install\.js|register-mcp|sync_all_gists|verify_all|verify\.js)\b/i.test(lastStepText)) {
        issues.push(`- **Final Step Must Deploy (` + '`BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE`' + `)**: Plan modifies deployable module(s) (\`mcps/*\` or \`bundle/*\`), so the final step (Step ${steps.length}) must execute live deployment and parity verification.`);
      }
      const hasRfcInfra = Boolean(workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'rfcs')) && fs.existsSync(path.join(workspaceRoot, 'tests', 'sync_all_gists.js')));
      if (hasRfcInfra && /\b(?:mcps[\\\/](?:planning|session|workbench|governance)-guard[\\\/]|bundle[\\\/])/i.test(allText)) {
        const updatesRfcOrVer = /\.md\b|\bversion\b|\brfc\b/i.test(allText);
        const pushesGistsInLast = /\bsync_all_gists\b/i.test(lastStepText);
        const isRemediationOrDeferred = Boolean(args.xplan_remediation === true || anir.deferGistSync === true);
        if (!isRemediationOrDeferred && (!updatesRfcOrVer || !pushesGistsInLast)) {
          issues.push(`- **RFC Lege Artis Sync Required (` + '`BLOCKED_BY_RFC_LEGE_ARTIS_GATE`' + `)**: RFC-governed module changes must elevate RFC/version metadata and run \`sync_all_gists.js\` parity in the final step (Step ${steps.length}).`);
        }
      }
    }
  }
  if (anir.anchorErrors.length > 0) {
    issues.push(`- **Invalid ANIR Anchor (` + '`BLOCKED_BY_INVALID_LINE_ANCHOR`' + `)**: ${anir.anchorErrors.join('; ')}`);
  }
  if (issues.length > 0) {
    return {
      ok: false,
      errorText: `[BLOCKED] **BLOCKED_BY_PREFLIGHT_PLAN_AUDIT**: Blueprint rejected by Autonomous Pre-Flight & Blind-Spot Gate:\n\n${issues.join('\n')}\n\n*Remediation*: Update the plan artefact and step definitions to resolve all pre-flight findings, then re-run \`planning_cplan\`.`,
      anir,
      phases
    };
  }
  return {
    ok: true,
    scorecard: `[PASS] 5/5 Pre-Flight Gates Verified (Step Sizing <=3 files | Zero Delegation | Blind-Spot Section | Live Sync | Rollback)`,
    anir,
    phases
  };
}

function normalisePlanBritishEnglish(text) {
  if (!text || typeof text !== 'string') return text;
  const protectedSpans = [];
  const protect = (match) => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\x00PG_SPAN_${idx}\x00`;
  };
  let working = text.replace(
    /<<<REPLACE[\s\S]*?REPLACE>>>|\[PATCH:[\s\S]*?\[\/PATCH\]|\[(?:STEP_\d+|META|ANIR_PLAN|GROUNDING)[^\]]*\]|\[(?:ISA_OP\||OP_[0-9.]+\s*(?::|\|)|(?:CMD|PROBE|VERIFY|FAST_VERIFY|SWEEP|ASSERT|HYGIENE|NO_COLLISION|POST_CHECK|DEPS|DEPENDS_ON|DEPENDS|CALL)_\d+(?:\.\d+)?\s*:)(?:\[[^\r\n\[\]]*\]|[^\r\n\]])*\]|```[\s\S]*?```|`[^`\r\n]+`|\]\([^)\r\n]+\)|\b(?:https?|file|conversation|artifact__file):\/\/[^\s)\]>]+/g,
    protect
  );
  const exactMap = {
    artifact: 'artefact', artifacts: 'artefacts',
    behavior: 'behaviour', behaviors: 'behaviours', behavioral: 'behavioural',
    color: 'colour', colors: 'colours', colored: 'coloured', coloring: 'colouring',
    normaliz: 'normalis', initializ: 'initialis', synchroniz: 'synchronis',
    optimiz: 'optimis', authoriz: 'authoris', standardiz: 'standardis',
    centraliz: 'centralis', serializ: 'serialis', sanitiz: 'sanitis',
    analyz: 'analys', paralyz: 'paralys',
    fulfill: 'fulfil', fulfillment: 'fulfilment',
    enroll: 'enrol', enrollment: 'enrolment',
    canceled: 'cancelled', canceling: 'cancelling',
    modeled: 'modelled', modeling: 'modelling',
    labeled: 'labelled', labeling: 'labelling',
    signaled: 'signalled', signaling: 'signalling',
    traveled: 'travelled', traveling: 'travelling'
  };
  working = working.replace(
    /\b(artifacts?|behaviors?|behavioral|colors?|colored|coloring|(?:normal|initial|synchron|optim|author|standard|central|serial|sanit)iz(?:e|es|ed|ing|ation|ations|er|ers)|(?:anal|paral)yz(?:e|es|ed|ing|er|ers)|fulfill(?:ment)?|enroll(?:ment)?|cancel(?:ed|ing)|model(?:ed|ing)|label(?:ed|ing)|signal(?:ed|ing)|travel(?:ed|ing))\b/gi,
    (m) => {
      const low = m.toLowerCase();
      let rep = exactMap[low];
      if (!rep) {
        rep = low
          .replace(/iz(e|es|ed|ing|ation|ations|er|ers)$/, 'is$1')
          .replace(/yz(e|es|ed|ing|er|ers)$/, 'ys$1');
      }
      if (m === m.toUpperCase()) return rep.toUpperCase();
      if (m[0] === m[0].toUpperCase()) return rep[0].toUpperCase() + rep.slice(1);
      return rep;
    }
  );
  working = working.replace(/[ \t]*[\u2014\u2013][ \t]*/g, ' - ');
  working = working
    .split('\n')
    .map((ln) => (/^\s*\|/.test(ln) ? ln : ln.replace(/(?<=[ \t])--(?=[ \t])/g, '-')))
    .join('\n');
  return working.replace(/\x00PG_SPAN_(\d+)\x00/g, (_, idx) => protectedSpans[Number(idx)]);
}

function queryEncyclopediaPreFlight(featureTitle, stepsList) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    let aliasMap = { deadlock: 'wal', lock: 'wal' };
    try {
      const cfgPath = path.join(spineDir, 'encyclopedia_config.json');
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && parsed.alias_map) aliasMap = parsed.alias_map;
      }
    } catch (_) {}
    const raw = `${featureTitle || ''} ${Array.isArray(stepsList) ? stepsList.join(' ') : ''}`.toLowerCase();
    const stop = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'step', 'waiting', 'approval', 'add', 'update', 'verify']);
    const baseTokens = (raw.match(/[a-z0-9_]{3,}/g) || []).filter(t => !stop.has(t)).slice(0, 10);
    const expanded = [...baseTokens];
    for (const t of baseTokens) {
      const al = aliasMap[t];
      if (Array.isArray(al)) expanded.push(...al);
      else if (typeof al === 'string') expanded.push(al);
    }
    const unique = [...new Set(expanded)].slice(0, 12);
    if (unique.length === 0) return '';
    const ftsQ = unique.map(t => `"${t}"*`).join(' OR ');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare(`
        SELECT e.canonical_topic_key, e.title, e.zoom0_gist
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC
        LIMIT 2;
      `).all(ftsQ);
      if (!rows || rows.length === 0) return '';
      const items = rows.map(r => `\`${r.canonical_topic_key}\` (${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 140)})`).join(' | ');
      return `\n[ENCYCLOPEDIA_PREFLIGHT_CONTEXT]: ${items}`;
    } finally {
      try { db.close(); } catch (_) {}
    }
  } catch (_) {
    return '';
  }
}

module.exports = {
  preLoadDiskTargets,
  getPatchSignatureKey,
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied,
  DELEGATION_PATTERNS,
  AUTOMATABLE_BINARIES,
  extractCandidateCommand,
  lintStepsAgainstDelegation,
  formatStepDirectiveBlock,
  detectProfileFromPlanContent,
  extractStepsFromAnirContent,
  stripBlindspotSections,
  detectSymbolBlockEndLine,
  resolveSymbolOrTextAnchor,
  resolveSymbolAnchor,
  unquoteAssertToken,
  parseMachineAssertionsFromLine,
  resolveAssertPath,
  evaluateStepMachineAsserts,
  simulateFplanDryRun,
  normalizeVerifyCmd,
  normalizeVerifyCmdForShell,
  parseHygieneDirective,
  splitAnirSegments,
  parseSweepDirective,
  parseNoCollisionDirective,
  findOffendingCharPositions,
  PATCH_DEFAULT_MAX_LINES,
  parsePostCheckDirective,
  evaluateStepPostChecks,
  evaluateStepHygieneChecks,
  evaluateStepSweepChecks,
  queryEncyclopediaKnownTraps,
  compileIrOpsToAnirPlan,
  validateIrOpsDryRunInMemory,
  compilePlanToAnir,
  extractCallArgKeys,
  resolveMcpToolSchema,
  extractNodeScriptTargets,
  runAnirV4CcplanLinter,
  auditBlueprintPreflight,
  normalisePlanBritishEnglish,
  queryEncyclopediaPreFlight
};
