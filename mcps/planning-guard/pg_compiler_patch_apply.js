/**
 * planning-guard v7.0.1 - L2 Compiler Atomic Patch Application Helpers (pg_compiler_patch_apply.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { checkJsBufferSyntaxInMemory } = require('./pg_compiler_anchors');

function checkPyBufferSyntaxInMemory(sourceText, filenameLabel) {
  const pyCode = 'import ast, sys; ast.parse(sys.stdin.buffer.read(), sys.argv[1])';
  const label = String(filenameLabel || '<patch.py>');
  const bins = ['python', 'python3'];
  for (const bin of bins) {
    try {
      const res = spawnSync(
        bin,
        ['-c', pyCode, label],
        { input: Buffer.from(String(sourceText || ''), 'utf8'), encoding: 'utf8', timeout: 5000, windowsHide: true }
      );
      if (res.error) {
        if (res.error.code === 'ENOENT') continue;
        return { ok: true, skipped: true };
      }
      if (res.status !== 0) {
        const msg = String(res.stderr || res.stdout || 'Python syntax error').trim().split(/\r?\n/).slice(-2).join(' | ');
        return { ok: false, error: msg || 'Python syntax error' };
      }
      return { ok: true };
    } catch (err) {
      void err;
      return { ok: true, skipped: true };
    }
  }
  return { ok: true, skipped: true };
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
    } catch (realErr) {
      void realErr;
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          cur = path.resolve(path.dirname(cur), linkTarget);
          continue;
        }
      } catch (lstatErr) {
        void lstatErr;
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

function validateSliceShaGuards(p, diskRaw, norm, targetNorm, count) {
  const expFileSha = p.expectedFileSha256 ? String(p.expectedFileSha256).trim().toLowerCase() : '';
  if (expFileSha) {
    const liveFileSha = crypto.createHash('sha256').update(diskRaw, 'utf8').digest('hex').toLowerCase();
    const diskNorm = (diskRaw.charCodeAt(0) === 0xFEFF ? diskRaw.slice(1) : diskRaw).replace(/\r\n/g, '\n');
    const liveNormSha = crypto.createHash('sha256').update(diskNorm, 'utf8').digest('hex').toLowerCase();
    if (!liveFileSha.startsWith(expFileSha) && !liveNormSha.startsWith(expFileSha)) {
      return `ERR_STALE_SLICE_SHA: ${p.relFile} drifted on disk (expectedFile=${expFileSha}, actual=${liveFileSha.slice(0, expFileSha.length)})`;
    }
  }
  const expSliceSha = p.expectedSha256 ? String(p.expectedSha256).trim().toLowerCase() : '';
  if (expSliceSha) {
    if (count === 0) {
      let actualSliceSha = 'missing';
      if (Number.isInteger(p.sliceStartLine) && Number.isInteger(p.sliceEndLine)) {
        const diskLines = (diskRaw.charCodeAt(0) === 0xFEFF ? diskRaw.slice(1) : diskRaw).replace(/\r\n/g, '\n').split('\n');
        const liveWindow = diskLines.slice(Math.max(0, p.sliceStartLine - 1), Math.max(0, p.sliceEndLine)).join('\n');
        actualSliceSha = crypto.createHash('sha256').update(liveWindow, 'utf8').digest('hex').slice(0, expSliceSha.length);
      }
      return `ERR_STALE_SLICE_SHA: target slice in ${p.relFile} drifted on disk (expected=${expSliceSha}, actual=${actualSliceSha})`;
    }
    const sliceSha = crypto.createHash('sha256').update(targetNorm, 'utf8').digest('hex').toLowerCase();
    if (!sliceSha.startsWith(expSliceSha)) {
      return `ERR_STALE_SLICE_SHA: slice SHA mismatch in ${p.relFile} (expected=${expSliceSha}, actual=${sliceSha.slice(0, expSliceSha.length)})`;
    }
  }
  return null;
}

function applySingleCompiledPatch(p, idx, workspaceRoot, state) {
  const rawFull = p.fullPath ? path.resolve(p.fullPath) : (workspaceRoot ? path.resolve(workspaceRoot, p.relFile) : path.resolve(p.relFile));
  const containment = assertPatchInsideWorkspace(rawFull, workspaceRoot);
  if (!containment.ok) return containment.error;
  const full = containment.canonicalPath;
  const existsOnDisk = fs.existsSync(full);
  const patchVerb = String(p.verb || p.mode || '').toUpperCase();
  const isCreateOrWrite = (patchVerb === 'CREATE' || patchVerb === 'WRITE') &&
    (typeof p.content === 'string' || (typeof p.replacement === 'string' && !p.targetSlice));
  if (isCreateOrWrite) {
    if (existsOnDisk) {
      if (!state.preImages.has(full)) state.preImages.set(full, fs.readFileSync(full, 'utf8'));
    } else {
      state.createdFiles.add(full);
    }
    state.stagedWrites.set(full, typeof p.content === 'string' ? p.content : String(p.replacement || ''));
    if (p.opId) state.appliedOpIds.add(p.opId);
    state.appliedKeys.push(getPatchSignatureKey(p, idx));
    return null;
  }
  if (!existsOnDisk && !state.stagedWrites.has(full)) return `Patch target missing: ${p.relFile}`;
  const diskRaw = existsOnDisk ? fs.readFileSync(full, 'utf8') : '';
  const raw = state.stagedWrites.has(full) ? state.stagedWrites.get(full) : diskRaw;
  if (existsOnDisk && !state.preImages.has(full)) state.preImages.set(full, diskRaw);
  const hasBom = raw.charCodeAt(0) === 0xFEFF;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
  const targetNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
  const count = norm.split(targetNorm).length - 1;
  const shaErr = validateSliceShaGuards(p, diskRaw, norm, targetNorm, count);
  if (shaErr) return shaErr;
  if (count !== 1) return `Patch target slice in ${p.relFile} is not unique (count=${count})`;
  const sIdx = norm.indexOf(targetNorm);
  const replacementNorm = String(p.replacement || '').replace(/\r\n/g, '\n');
  const boundaryErr = detectPatchBoundaryOrTailOverlap(norm, sIdx, targetNorm, replacementNorm, p.relFile);
  if (boundaryErr) return boundaryErr;
  const nextNorm = norm.slice(0, sIdx) + replacementNorm + norm.slice(sIdx + targetNorm.length);
  state.stagedWrites.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
  if (p.opId) state.appliedOpIds.add(p.opId);
  state.appliedKeys.push(getPatchSignatureKey(p, idx));
  return null;
}

function applyCompiledPatches(patches, workspaceRoot, stepNumFilter = null, options = {}) {
  const indexed = (Array.isArray(patches) ? patches : []).map((p, idx) => ({ p, idx }));
  const filtered = Number.isInteger(stepNumFilter) ? indexed.filter(x => x.p.stepNum === stepNumFilter) : indexed;
  const skipKeys = new Set(
    Array.isArray(options.alreadyAppliedKeys)
      ? options.alreadyAppliedKeys
      : (options.alreadyAppliedKeys instanceof Set ? Array.from(options.alreadyAppliedKeys) : [])
  );
  const activeItems = filtered.filter(({ p, idx }) => !skipKeys.has(getPatchSignatureKey(p, idx)));
  if (activeItems.length === 0) {
    return { ok: true, applied: 0, files: [], appliedOpIds: [], appliedKeys: [] };
  }
  const state = { preImages: new Map(), createdFiles: new Set(), stagedWrites: new Map(), appliedOpIds: new Set(), appliedKeys: [] };
  for (const { p, idx } of activeItems) {
    const err = applySingleCompiledPatch(p, idx, workspaceRoot, state);
    if (err) return { ok: false, error: err };
  }
  for (const [full, nextContent] of state.stagedWrites.entries()) {
    const relForErr = workspaceRoot ? path.relative(workspaceRoot, full).replace(/\\/g, '/') : path.basename(full);
    if (/\.(?:js|cjs|mjs)$/i.test(full)) {
      const syn = checkJsBufferSyntaxInMemory(nextContent, relForErr);
      if (!syn.ok) return { ok: false, error: `BLOCKED_BY_PATCH_SYNTAX_ERROR [${relForErr}]: ${syn.error}` };
    } else if (/\.py$/i.test(full)) {
      const pySyn = checkPyBufferSyntaxInMemory(nextContent, relForErr);
      if (!pySyn.ok) return { ok: false, error: `BLOCKED_BY_PATCH_SYNTAX_ERROR [${relForErr}]: ${pySyn.error}` };
    }
  }
  if (options && options.dryRun === true) {
    return {
      ok: true,
      applied: 0,
      checked: activeItems.length,
      files: Array.from(state.stagedWrites.keys()),
      appliedOpIds: Array.from(state.appliedOpIds),
      appliedKeys: state.appliedKeys
    };
  }
  try {
    for (const [full, nextContent] of state.stagedWrites.entries()) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, nextContent, 'utf8');
    }
    return {
      ok: true,
      applied: activeItems.length,
      files: Array.from(state.stagedWrites.keys()),
      appliedOpIds: Array.from(state.appliedOpIds),
      appliedKeys: state.appliedKeys
    };
  } catch (err) {
    for (const [full, orig] of state.preImages.entries()) { try { fs.writeFileSync(full, orig, 'utf8'); } catch (rbErr) { void rbErr; } }
    for (const full of state.createdFiles) { try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (rbErr) { void rbErr; } }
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
  return { remainingOps: filteredOps, dedupBanner: `[AUTO_APPLIED_PATCHES | DO_NOT_REAPPLY: ${detailParts.join('; ')}]` };
}

module.exports = {
  getPatchSignatureKey,
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied
};
