/**
 * planning-guard v7.0.1 - L0 Step Scope Boundary Fence (pg_state_scope_fence.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node path + constants + backups + vcs_audit + companions)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { QUICK_FIX_MINIFIED_FILE_REGEX } = require('./pg_state_constants');
const { extractStepTargetRelPaths } = require('./pg_state_backups');
const { snapshotWorkspaceCodeStatus } = require('./pg_state_vcs_audit');
const {
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  extractExplicitSvnAddTargets,
  resolveWorkspaceCompanionFiles
} = require('./pg_state_companions');

const WRITE_CREATE_COMPACT_RX = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:(?:WRITE|CREATE):([^|\]]+)/i;
const WRITE_CREATE_MARKDOWN_RX = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:\s+(?:WRITE|CREATE)\s+([^|\]]+)/i;
const WRITE_CREATE_PIPE_RX = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\|(?:WRITE|CREATE)\|([^|\]]+)/i;
const ALIGN_FLEET_MANAGED_PATH_RX = /^(?:mcps\/(?:workbench-guard|session-guard|planning-guard|governance-guard)\/[^\/]+\.(?:js|json|md|html)|scripts\/(?:verify_all|build_session_cockpit)\.js|bundle\/(?:install\.js|uninstall\.js|README\.md|Antigravity_Universal_Fleet_Suite\.md)|rfcs\/Antigravity_[A-Za-z0-9_]+\.md|public_repo\/README\.md|docs\/(?:INDEX|GitHub_Profile_README|Antigravity_Gists_Master_Catalog)\.md|tests\/(?:sync_all_gists|test_gist_metadata_standards|sync_public_repo)\.js)$/i;

function collectDeclaredStepScopePaths(workspaceRoot, stepNum, stepOps, compiledPatches, stepBaseline, stepCmds, planOpsByStep, companionRules) {
  const declaredAbs = new Set();
  const allowedSvnAddAbs = extractExplicitSvnAddTargets(stepCmds, workspaceRoot);
  const addDeclaredRelOrAbs = (relOrAbs) => {
    const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
    declaredAbs.add(full.replace(/\\/g, '/').toLowerCase());
  };
  const addAllowedSvnAddRel = (relOrAbs) => {
    const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
    const relCheck = path.relative(path.resolve(workspaceRoot), full);
    if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
      allowedSvnAddAbs.add(full.replace(/\\/g, '/').toLowerCase());
    }
  };
  const addPackageCompanionsForRel = (rel) => {
    const relForPkg = path.isAbsolute(rel)
      ? path.relative(workspaceRoot, rel).replace(/\\/g, '/')
      : rel;
    for (const pkgComp of resolvePackageCompanionFiles(relForPkg)) {
      addDeclaredRelOrAbs(pkgComp);
    }
    if (Array.isArray(companionRules) && companionRules.length > 0) {
      for (const wsComp of resolveWorkspaceCompanionFiles(relForPkg, companionRules)) {
        addDeclaredRelOrAbs(wsComp);
      }
    }
  };

  for (const rel of extractStepTargetRelPaths(stepOps, compiledPatches, stepNum)) {
    addDeclaredRelOrAbs(rel);
    if (!QUICK_FIX_MINIFIED_FILE_REGEX.test(rel)) {
      for (const sibRel of resolveCompanionBundleSiblings(rel)) {
        if (!QUICK_FIX_MINIFIED_FILE_REGEX.test(sibRel)) continue;
        addDeclaredRelOrAbs(sibRel);
      }
    }
    addPackageCompanionsForRel(rel);
  }
  if (planOpsByStep && typeof planOpsByStep === 'object') {
    const maxStep = Math.max(1, parseInt(stepNum, 10) || 1);
    for (let s = 1; s <= maxStep; s++) {
      const sOps = planOpsByStep instanceof Map
        ? (planOpsByStep.get(s) || planOpsByStep.get(String(s)) || [])
        : (planOpsByStep[s] || planOpsByStep[String(s)] || []);
      const sOpsArr = Array.isArray(sOps) ? sOps : [];
      for (const rel of extractStepTargetRelPaths(sOpsArr, compiledPatches, s)) {
        addPackageCompanionsForRel(rel);
      }
      for (const opItem of sOpsArr) {
        if (opItem && typeof opItem === 'object') {
          const v = String(opItem.verb || '').toUpperCase();
          if (v === 'WRITE' || v === 'CREATE') {
            const rf = String(opItem.file || opItem.targetFile || opItem.target_file || '').trim().replace(/\\/g, '/');
            if (rf) addAllowedSvnAddRel(rf);
          }
          continue;
        }
        const opStr = String(opItem || '').trim();
        const wm = opStr.match(WRITE_CREATE_COMPACT_RX) || opStr.match(WRITE_CREATE_MARKDOWN_RX) || opStr.match(WRITE_CREATE_PIPE_RX);
        if (wm && wm[1]) {
          const cleanRel = wm[1].trim().replace(/(?::|\s+)#L\d+(?:-L?\d+)?.*$/i, '').replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
          if (cleanRel) addAllowedSvnAddRel(cleanRel);
        }
      }
    }
  }
  for (const rel of Object.keys(stepBaseline || {})) {
    addDeclaredRelOrAbs(rel);
    addPackageCompanionsForRel(rel);
  }
  return { declaredAbs, allowedSvnAddAbs, addDeclaredRelOrAbs };
}

function collectStepCmdScopeAllowances(stepCmds, addDeclaredRelOrAbs) {
  let allowAnyPackageChecksums = false;
  let allowAlignFleetManagedPaths = false;
  for (const cmdItem of (Array.isArray(stepCmds) ? stepCmds : [])) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr) continue;
    const cmdWithoutSyntaxCheck = cmdStr.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    const isAlignApply = /\balign_fleet_versions(?:\.js)?\b/i.test(cmdWithoutSyntaxCheck) && /(?:^|\s)--apply(?=$|[\s;&|"'`])/i.test(cmdWithoutSyntaxCheck);
    if (isAlignApply) {
      allowAlignFleetManagedPaths = true;
    }
    const isAlignRefreshChecksums = /\balign_fleet_versions(?:\.js)?\b/i.test(cmdStr) && /--refresh-checksums\b/i.test(cmdStr);
    if (/refreshStandaloneChecksums|checksums\.json/i.test(cmdStr) || isAlignRefreshChecksums) {
      let matchedPkg = false;
      for (const m of cmdStr.matchAll(/mcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+/gi)) {
        addDeclaredRelOrAbs(`mcps/${m[1]}/checksums.json`);
        matchedPkg = true;
      }
      for (const m of cmdStr.matchAll(/([^\s"'`]*checksums\.json)/gi)) {
        addDeclaredRelOrAbs(m[1].replace(/\\+/g, '/').replace(/^[(\[{,;]+/, ''));
        matchedPkg = true;
      }
      if (isAlignRefreshChecksums || (!matchedPkg && /refreshStandaloneChecksums/i.test(cmdStr))) {
        allowAnyPackageChecksums = true;
      }
    }
    for (const m of cmdWithoutSyntaxCheck.matchAll(/\bmcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+install\.js\b/gi)) {
      addDeclaredRelOrAbs(`mcps/${m[1]}/checksums.json`);
    }
    if (/\b(?:terser|esbuild|uglifyjs|cleancss|csso|lightningcss|minify|minimiser)\b/i.test(cmdStr)) {
      for (const m of cmdStr.matchAll(/(?:^|\s)(?:-o|--output|--outfile)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|]+))/gi)) {
        const outTarget = (m[1] || m[2] || m[3] || '').trim().replace(/\\+/g, '/');
        if (outTarget) addDeclaredRelOrAbs(outTarget);
      }
    }
  }
  return { allowAnyPackageChecksums, allowAlignFleetManagedPaths };
}

function isCmdAllowedScopePath(relPath, allowAnyPackageChecksums, allowAlignFleetManagedPaths) {
  if (allowAnyPackageChecksums && /^mcps\/[^\/]+\/checksums\.json$/i.test(relPath)) return true;
  if (allowAlignFleetManagedPaths && ALIGN_FLEET_MANAGED_PATH_RX.test(relPath)) return true;
  return false;
}

function diffStepScopeOffenders(workspaceRoot, startSnap, currSnap, declaredAbs, allowedSvnAddAbs, allowances) {
  const allowAnyPackageChecksums = Boolean(allowances && typeof allowances === 'object' ? allowances.allowAnyPackageChecksums : allowances);
  const allowAlignFleetManagedPaths = Boolean(allowances && typeof allowances === 'object' && allowances.allowAlignFleetManagedPaths);
  const offenders = [];
  const wsRootLower = path.resolve(workspaceRoot).toLowerCase();
  if (startSnap.mode === 'fs') {
    for (const [absKey, oldHash] of Object.entries(startSnap.files || {})) {
      const currHash = Object.prototype.hasOwnProperty.call(currSnap.files, absKey) ? currSnap.files[absKey] : 'DELETED';
      const relOut = path.relative(wsRootLower, absKey).replace(/\\/g, '/') || absKey;
      if (currHash !== oldHash && !declaredAbs.has(absKey) && !isCmdAllowedScopePath(relOut, allowAnyPackageChecksums, allowAlignFleetManagedPaths)) {
        offenders.push(relOut);
      }
    }
    return offenders;
  }

  for (const [absKey, currHash] of Object.entries(currSnap.files || {})) {
    const oldHash = Object.prototype.hasOwnProperty.call(startSnap.files || {}, absKey) ? startSnap.files[absKey] : undefined;
    const rel = path.relative(wsRootLower, absKey).replace(/\\/g, '/');
    const isPromotedSvnAdd = Boolean(
      oldHash === undefined &&
      currSnap.addedFiles &&
      currSnap.addedFiles[absKey] === true &&
      allowedSvnAddAbs.has(absKey)
    );
    if (
      currHash !== oldHash &&
      !declaredAbs.has(absKey) &&
      !isPromotedSvnAdd &&
      !isCmdAllowedScopePath(rel, allowAnyPackageChecksums, allowAlignFleetManagedPaths)
    ) {
      offenders.push(rel && !rel.startsWith('..') ? rel : absKey);
    }
  }
  return offenders;
}

function checkStepScopeBoundaryFence(workspaceRoot, stepNum, startSnap, stepOps = [], compiledPatches = [], stepBaseline = {}, precomputedVcsStatus = null, stepCmds = [], planOpsByStep = null, companionRules = null) {
  if (!startSnap || startSnap.mode === 'none' || !workspaceRoot) return { ok: true, offenders: [] };
  const currSnap = snapshotWorkspaceCodeStatus(workspaceRoot, precomputedVcsStatus);
  if (currSnap.mode === 'none') return { ok: true, offenders: [] };

  const { declaredAbs, allowedSvnAddAbs, addDeclaredRelOrAbs } = collectDeclaredStepScopePaths(
    workspaceRoot,
    stepNum,
    stepOps,
    compiledPatches,
    stepBaseline,
    stepCmds,
    planOpsByStep,
    companionRules
  );
  const allowances = collectStepCmdScopeAllowances(stepCmds, addDeclaredRelOrAbs);
  const offenders = diffStepScopeOffenders(
    workspaceRoot,
    startSnap,
    currSnap,
    declaredAbs,
    allowedSvnAddAbs,
    allowances
  );
  return { ok: offenders.length === 0, offenders };
}

module.exports = {
  checkStepScopeBoundaryFence
};
