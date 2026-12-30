/**
 * planning-guard v7.0.1 - Verifier Blueprint Critical Contract Gates (pg_verifier_bp_contracts.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins + tokens/postcheck/arity)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { escapeRegExp, isTestFilePath } = require('./pg_verifier_tokens');
const { extractBlindSpotText } = require('./pg_verifier_postcheck');
const {
  extractReplaceBlocksAndOps,
  extractNamedJsFunctionArities,
  findUntouchedJsCallersBounded
} = require('./pg_verifier_arity');

function checkSpecBeforePatchSameFile(editOps, replaceBlocks, blockers) {
  const unsimulatedSpecByFile = new Map();
  for (const eop of editOps) {
    if (!eop.hasReplace && eop.file) {
      const k = eop.file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (!unsimulatedSpecByFile.has(k)) unsimulatedSpecByFile.set(k, []);
      unsimulatedSpecByFile.get(k).push(eop.stepNum);
    }
  }
  const seen = new Set();
  for (const blk of replaceBlocks) {
    if (!blk.file) continue;
    const k = blk.file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const prevSteps = unsimulatedSpecByFile.get(k);
    if (!prevSteps || prevSteps.length === 0) continue;
    const earlier = prevSteps.filter(s => s < blk.stepNum).sort((a, b) => a - b);
    if (earlier.length > 0) {
      const dedupKey = `${blk.stepNum}:${k}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        blockers.push(`SPEC_BEFORE_PATCH_SAME_FILE [Step ${blk.stepNum} | ${blk.file}]: Earlier Step ${earlier[0]} applies an unsimulated SPEC edit to ${blk.file} before Step ${blk.stepNum} uses <<<REPLACE on the same file.`);
      }
    }
  }
}

function checkTestAssertionDeletionRisk(replaceBlocks, hasExemption, blockers) {
  if (hasExemption('ASSERT_REDUCTION_EXEMPT')) return;
  const assertRx = /\b(?:assert\s*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\()|runGate\s*\(|expect\s*\()/g;
  for (const blk of replaceBlocks) {
    if (!blk.isDual || !blk.file || !isTestFilePath(blk.file)) continue;
    const oldCount = (blk.target.match(assertRx) || []).length;
    const newCount = (blk.replacement.match(assertRx) || []).length;
    if (newCount < oldCount) {
      blockers.push(`TEST_ASSERTION_DELETION_RISK [Step ${blk.stepNum} | ${blk.file}]: <<<REPLACE reduces test assertion count from ${oldCount} to ${newCount}; preserve assertions or declare [ASSERT_REDUCTION_EXEMPT: reason].`);
    }
  }
}

const KNOWN_SHARED_MIRRORS = Object.freeze({
  'shared/context_telemetry.js': Object.freeze([
    'mcps/planning-guard/context_telemetry.js',
    'mcps/session-guard/context_telemetry.js',
    'mcps/workbench-guard/context_telemetry.js'
  ]),
  'shared/code_hygiene.js': Object.freeze([
    'mcps/planning-guard/code_hygiene.js',
    'mcps/workbench-guard/code_hygiene.js'
  ]),
  'shared/receipt_hmac.js': Object.freeze([
    'mcps/planning-guard/receipt_hmac.js',
    'mcps/workbench-guard/receipt_hmac.js'
  ]),
  'shared/plans_db_contract.js': Object.freeze([
    'mcps/planning-guard/plans_db_contract.js',
    'mcps/session-guard/plans_db_contract.js',
    'mcps/workbench-guard/plans_db_contract.js'
  ]),
  'shared/policy_predicates.js': Object.freeze([
    'mcps/governance-guard/policy_predicates.js',
    'mcps/planning-guard/policy_predicates.js',
    'mcps/workbench-guard/policy_predicates.js'
  ])
});

function checkOpCompanionMirrors(op, workspaceRoot, allNonDeleteFilesLower, allCmdsNorm, seenMissing, blockers) {
  if (!op || !op.file || op.verb === 'DELETE') return;
  const normRel = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '');
  const ext = path.posix.extname(normRel).toLowerCase();
  if ((ext !== '.js' && ext !== '.css') || /(?:\.min|-mini)\.(?:js|css)$/i.test(normRel)) return;
  const dir = path.posix.dirname(normRel);
  const dirPrefix = dir === '.' ? '' : dir;
  const base = path.posix.basename(normRel);
  const stem = base.slice(0, -ext.length);
  const candidates = [];
  const addCand = (rel, isBundle) => {
    const clean = rel.replace(/^\/+/, '');
    if (clean.toLowerCase() !== normRel.toLowerCase() && !candidates.some(c => c.rel.toLowerCase() === clean.toLowerCase())) {
      candidates.push({ rel: clean, isBundle });
    }
  };
  addCand(dirPrefix ? `${dirPrefix}/${stem}.min${ext}` : `${stem}.min${ext}`, false);
  addCand(dirPrefix ? `${dirPrefix}/${stem}-mini${ext}` : `${stem}-mini${ext}`, false);
  if (!/(?:^|\/)bundle$/i.test(dirPrefix)) {
    if (dirPrefix) addCand(`${dirPrefix}/bundle/${base}`, true);
    addCand(`bundle/${base}`, true);
  }
  for (const cand of candidates) {
    if (!fs.existsSync(path.resolve(workspaceRoot, cand.rel))) continue;
    const candLower = cand.rel.toLowerCase();
    const candBaseLower = path.posix.basename(candLower);
    const coveredByOp = allNonDeleteFilesLower.has(candLower);
    const coveredByCmd = cand.isBundle
      ? (allCmdsNorm.includes(candLower) || allCmdsNorm.includes(`bundle/${base.toLowerCase()}`))
      : (allCmdsNorm.includes(candLower) || allCmdsNorm.includes(candBaseLower));
    if (!coveredByOp && !coveredByCmd) {
      const dk = `${normRel.toLowerCase()}->${candLower}`;
      if (!seenMissing.has(dk)) {
        seenMissing.add(dk);
        blockers.push(`COMPANION_MIRROR_MISSING [${normRel}]: On-disk companion mirror "${cand.rel}" exists but is omitted from planned [OP]/[CMD]s; include it or declare [MIRROR_EXEMPT: reason].`);
      }
    }
  }
  checkOpSharedAndChecksumMirrors(normRel, workspaceRoot, allNonDeleteFilesLower, allCmdsNorm, seenMissing, blockers);
}

function checkOpSharedAndChecksumMirrors(normRel, workspaceRoot, allNonDeleteFilesLower, allCmdsNorm, seenMissing, blockers) {
  const normLower = normRel.toLowerCase();
  const cmdSegments = allCmdsNorm.split(/[\r\n]+|&&|;/);
  const syncSegs = cmdSegments.filter(seg => seg.includes('sync_shared_contracts'));
  const parseSyncOnlyPkgs = (seg) => {
    const matches = seg.matchAll(/--only(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g);
    let found = false;
    const pkgs = new Set();
    for (const m of matches) {
      found = true;
      const raw = String(m[1] || m[2] || m[3] || '');
      for (const part of raw.split(',')) {
        const cleaned = part.trim().toLowerCase();
        if (cleaned) pkgs.add(cleaned);
      }
    }
    return found ? pkgs : null;
  };
  const segCoversPkg = (seg, pkgLower) => {
    const onlyPkgs = parseSyncOnlyPkgs(seg);
    return !onlyPkgs || (Boolean(pkgLower) && onlyPkgs.has(pkgLower));
  };
  const hasSyncWriteForPkg = (pkgLower) => syncSegs.some(
    seg => /--sync\b/.test(seg) && !/--dry-run\b/.test(seg) && segCoversPkg(seg, pkgLower)
  );
  const hasRefreshChecksumsForPkg = (pkgLower) => syncSegs.some(
    seg => /--refresh-checksums\b/.test(seg) && !/--dry-run\b/.test(seg) && segCoversPkg(seg, pkgLower)
  );
  const sharedTargets = KNOWN_SHARED_MIRRORS[normLower];
  if (sharedTargets) {
    for (const targetRel of sharedTargets) {
      if (!fs.existsSync(path.resolve(workspaceRoot, targetRel))) continue;
      const targetLower = targetRel.toLowerCase();
      const targetPkgMatch = targetLower.match(/^mcps\/([a-z0-9_-]+)\//);
      const targetPkgLower = targetPkgMatch ? targetPkgMatch[1] : '';
      if (!allNonDeleteFilesLower.has(targetLower) && !hasSyncWriteForPkg(targetPkgLower)) {
        const dk = `${normLower}->${targetLower}`;
        if (!seenMissing.has(dk)) {
          seenMissing.add(dk);
          blockers.push(`COMPANION_MIRROR_MISSING [${normRel}]: On-disk companion mirror "${targetRel}" exists but is omitted from planned [OP]/[CMD]s; include it or run sync_shared_contracts --sync or declare [MIRROR_EXEMPT: reason].`);
        }
      }
    }
  }
  const pkgM = normRel.match(/^mcps\/([a-z0-9_-]+)\//i);
  if (pkgM) {
    const pkgLower = pkgM[1].toLowerCase();
    const checksumRel = `mcps/${pkgLower}/checksums.json`;
    const runsInstallForPkg = cmdSegments.some(seg => new RegExp(`mcps[\\\\/]${escapeRegExp(pkgLower)}[\\\\/]install\\.js`).test(seg));
    const runsSyncForPkg = syncSegs.some(
      seg => /--sync\b/.test(seg) && !/--dry-run\b/.test(seg) && segCoversPkg(seg, pkgLower)
    );
    if ((runsInstallForPkg || runsSyncForPkg) && fs.existsSync(path.resolve(workspaceRoot, checksumRel))) {
      const checksumLower = checksumRel.toLowerCase();
      if (!allNonDeleteFilesLower.has(checksumLower) && !hasRefreshChecksumsForPkg(pkgLower)) {
        const dk = `${normLower}->${checksumLower}`;
        if (!seenMissing.has(dk)) {
          seenMissing.add(dk);
          blockers.push(`COMPANION_MIRROR_MISSING [${normRel}]: On-disk companion mirror "${checksumRel}" exists but is omitted from planned [OP]/[CMD]s; include it or run sync_shared_contracts --refresh-checksums or declare [MIRROR_EXEMPT: reason].`);
        }
      }
    }
  }
}

function checkCompanionMirrorsMissing(sortedStepEntries, workspaceRoot, allNonDeleteFilesLower, allCmdsLowerParts, hasExemption, blockers) {
  if (!workspaceRoot || hasExemption('MIRROR_EXEMPT')) return;
  const allCmdsNorm = allCmdsLowerParts.join('\n');
  const seenMissing = new Set();
  for (const [, bucket] of sortedStepEntries) {
    for (const op of bucket.ops) {
      checkOpCompanionMirrors(op, workspaceRoot, allNonDeleteFilesLower, allCmdsNorm, seenMissing, blockers);
    }
  }
}

function checkSignatureDriftUncovered(replaceBlocks, workspaceRoot, allPlannedFilesLower, hasExemption, blockers) {
  if (!workspaceRoot || hasExemption('CALLERS_EXEMPT')) return;
  const drifted = [];
  for (const blk of replaceBlocks) {
    if (!blk.isDual || !blk.file || !/\.(?:js|cjs|mjs)$/i.test(blk.file)) continue;
    const oldFns = extractNamedJsFunctionArities(blk.target);
    if (oldFns.size === 0) continue;
    const newFns = extractNamedJsFunctionArities(blk.replacement);
    for (const [fnName, newArity] of newFns.entries()) {
      if (oldFns.has(fnName) && oldFns.get(fnName) !== newArity) {
        drifted.push({ stepNum: blk.stepNum, file: blk.file, fnName, oldArity: oldFns.get(fnName), newArity });
      }
    }
  }
  if (drifted.length === 0) return;
  const callersMap = findUntouchedJsCallersBounded(workspaceRoot, Array.from(new Set(drifted.map(d => d.fnName))), allPlannedFilesLower);
  const seenDrift = new Set();
  for (const d of drifted) {
    const untouched = callersMap.get(d.fnName) || [];
    if (untouched.length === 0) continue;
    const dk = `${d.stepNum}:${d.file}:${d.fnName}`;
    if (!seenDrift.has(dk)) {
      seenDrift.add(dk);
      blockers.push(`SIGNATURE_DRIFT_UNCOVERED [Step ${d.stepNum} | ${d.file}]: Function "${d.fnName}" arity changed (${d.oldArity} -> ${d.newArity}) with untouched non-test caller(s): ${untouched.slice(0, 5).join(', ')}; update callers or declare [CALLERS_EXEMPT: reason].`);
    }
  }
}

function checkStrictTestAndBlindSpotGates(text, allPlannedFiles, allPlannedSymbols, strictMode, hasExemption, blockers) {
  if (!strictMode) return 0;
  if (!hasExemption('TEST_EXEMPT')) {
    const prodCodeRx = /\.(?:js|cjs|mjs|ts|py|cs|sql)$/i;
    const prodFiles = allPlannedFiles.filter(f => prodCodeRx.test(f) && !isTestFilePath(f));
    const testFiles = allPlannedFiles.filter(f => isTestFilePath(f));
    if (prodFiles.length > 0 && testFiles.length === 0) {
      blockers.push(`NO_TEST_COVERAGE_DELTA: Plan mutates production code file(s) (${prodFiles.slice(0, 3).join(', ')}) with zero test files in planned [OP]s; add a test OP or declare [TEST_EXEMPT: reason].`);
    }
  }
  if (allPlannedFiles.length > 0) {
    const blindSpotText = extractBlindSpotText(text).toLowerCase();
    const plannedBasenames = Array.from(new Set(allPlannedFiles.map(f => path.posix.basename(f).toLowerCase()).filter(Boolean)));
    const hasAnchoredFile = plannedBasenames.some(bn => blindSpotText.includes(bn));
    const hasAnchoredSym = Array.from(allPlannedSymbols).some(sym => blindSpotText.includes(sym));
    if (!blindSpotText.trim() || (!hasAnchoredFile && !hasAnchoredSym)) {
      blockers.push('BLIND_SPOT_UNANCHORED: [BLIND_SPOTS] / Blind-Spot section must reference at least one planned file basename or @sym symbol.');
    }
  }
  return 2;
}

function collectHistoricalFileRisk(allPlannedFiles, opts, warnings, fileRiskHistory) {
  const histDefects = Array.isArray(opts.historicalDefects) ? opts.historicalDefects : [];
  if (histDefects.length === 0 || allPlannedFiles.length === 0) return;
  for (const pf of allPlannedFiles) {
    const pfLower = pf.toLowerCase();
    const pfBase = path.posix.basename(pfLower);
    const baseRx = pfBase.length >= 4
      ? new RegExp(`(?:^|[^a-z0-9_./-])${escapeRegExp(pfBase)}(?:$|[^a-z0-9_.-])`, 'i')
      : null;
    const matched = histDefects.filter(d => {
      if (!d) return false;
      const df = String(d.file || d.target_file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (df && (df === pfLower || df.endsWith('/' + pfLower) || pfLower.endsWith('/' + df) || (pfBase.length >= 4 && path.posix.basename(df) === pfBase))) {
        return true;
      }
      const sum = String(d.summary || '').replace(/\\/g, '/').toLowerCase();
      return Boolean(sum && (sum.includes(pfLower) || (baseRx && baseRx.test(sum))));
    });
    if (matched.length > 0) {
      const latestText = String(matched[0].summary || matched[0].id || 'prior defect').replace(/\s+/g, ' ').trim().slice(0, 120);
      const advisory = `[FILE_RISK_HISTORY: ${pf} | ${matched.length} prior defect(s): ${latestText}]`;
      warnings.push(advisory);
      fileRiskHistory.push({ file: pf, count: matched.length, latest: latestText, advisory });
    }
  }
}

function runBlueprintContractGates(text, workspaceRoot, opts, ctx) {
  const { editOps, replaceBlocks } = extractReplaceBlocksAndOps(text);
  checkSpecBeforePatchSameFile(editOps, replaceBlocks, ctx.blockers);
  checkTestAssertionDeletionRisk(replaceBlocks, ctx.hasExemption, ctx.blockers);
  checkCompanionMirrorsMissing(
    ctx.sortedStepEntries, workspaceRoot, ctx.state.allNonDeleteFilesLower,
    ctx.state.allCmdsLowerParts, ctx.hasExemption, ctx.blockers
  );
  checkSignatureDriftUncovered(
    replaceBlocks, workspaceRoot, ctx.state.allPlannedFilesLower, ctx.hasExemption, ctx.blockers
  );
  const strictChecks = checkStrictTestAndBlindSpotGates(
    text, ctx.state.allPlannedFiles, ctx.state.allPlannedSymbols,
    ctx.strictMode, ctx.hasExemption, ctx.blockers
  );
  collectHistoricalFileRisk(ctx.state.allPlannedFiles, opts, ctx.warnings, ctx.fileRiskHistory);
  return 5 + strictChecks;
}

module.exports = {
  KNOWN_SHARED_MIRRORS,
  checkSpecBeforePatchSameFile,
  checkTestAssertionDeletionRisk,
  checkCompanionMirrorsMissing,
  checkSignatureDriftUncovered,
  checkStrictTestAndBlindSpotGates,
  collectHistoricalFileRisk,
  runBlueprintContractGates
};
