/**
 * planning-guard v7.0.1 - Verifier Blueprint Header, Directive & Firewall Gates (pg_verifier_bp_directives.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path + verifier leaf modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { stripQuotedStrings } = require('./pg_verifier_tokens');
const {
  validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict,
  validateVerifyCmdSafe
} = require('./pg_verifier_directives');
const { validatePostCheckDirectiveStrict } = require('./pg_verifier_postcheck');
const { splitUnquotedAnd } = require('./pg_verifier_probe_parse');

function validateBlueprintHeaderAndSteps(text, steps, blockers) {
  if (text.charCodeAt(0) === 0xFEFF || text.includes('\uFEFF')) {
    blockers.push('BLUEPRINT_HYGIENE: Blueprint contains UTF-8 BOM (0xFEFF); save plan without BOM.');
  }
  if (text.includes('\u2014')) {
    blockers.push('BLUEPRINT_HYGIENE: Blueprint contains U+2014 em-dash character(s); use ASCII hyphens.');
  }
  if (steps.size === 0) {
    blockers.push('BLUEPRINT_ZERO_STEPS: Blueprint declares zero [STEP_k] directives.');
  }
  return 3;
}

function recordStepPlannedOps(bucket, state) {
  const runtimeTargetRx = /\.(?:config|asax|ashx|js|cjs|mjs)$/i;
  const authCsRx = /(?:^|[\\\/])(?:auth|login|session|token|security|account|identity)[^\\\/]*\.cs$/i;
  for (const op of bucket.ops) {
    if (!op || !op.file) continue;
    const normRel = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '');
    const normLower = normRel.toLowerCase();
    if (!state.allPlannedFilesLower.has(normLower)) {
      state.allPlannedFilesLower.add(normLower);
      state.allPlannedFiles.push(normRel);
    }
    if (op.verb !== 'DELETE') state.allNonDeleteFilesLower.add(normLower);
    if (op.anchor) {
      const symM = String(op.anchor).trim().match(/^@sym:([A-Za-z0-9_$]+)$/);
      if (symM) state.allPlannedSymbols.add(symM[1].toLowerCase());
    }
    if (op.verb === 'WRITE') state.createdFilesByStep.add(normLower);
    if (runtimeTargetRx.test(op.file) || authCsRx.test(op.file)) {
      state.runtimeTargetFiles.push(op.file);
    }
  }
}

function validateStepDirectiveBuckets(stepNum, bucket, createdFilesByStep, workspaceRoot, blockers) {
  if (bucket.ops.length === 0 && bucket.cmds.length === 0 && bucket.verifyCmds.length === 0) {
    blockers.push(`STEP_ZERO_OPS [Step ${stepNum}]: Step declares zero [OP], [CMD], and [VERIFY] directives.`);
  }
  const stepDelFiles = new Set(
    bucket.ops.filter(op => op.verb === 'DELETE')
      .map(op => String(op.file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
  );
  for (const h of bucket.hygiene) {
    const res = validateHygieneDirectiveStrict(h.raw, stepNum, { deletedFiles: stepDelFiles });
    if (!res.ok) blockers.push(...res.errors);
  }
  for (const sw of bucket.sweeps) {
    const res = validateSweepDirectiveStrict(sw.raw, workspaceRoot, stepNum, { createdFiles: createdFilesByStep });
    if (!res.ok) blockers.push(...res.errors);
  }
  for (const pc of (bucket.postChecks || [])) {
    const res = validatePostCheckDirectiveStrict(pc.raw, stepNum);
    if (!res.ok) blockers.push(...res.errors);
  }
  for (const vc of bucket.verifyCmds) {
    const res = validateVerifyCmdSafe(vc.cmd, stepNum);
    if (!res.ok) blockers.push(...res.errors);
  }
  for (const prb of bucket.probes) {
    const res = validateVerifyCmdSafe(prb.cmd, stepNum);
    if (!res.ok) blockers.push(...res.errors);
  }
}

function collectStepMetadataAndValidate(sortedStepEntries, workspaceRoot, blockers) {
  const state = {
    totalCmds: 0,
    maxStepNum: 0,
    runtimeTargetFiles: [],
    createdFilesByStep: new Set(),
    allPlannedFiles: [],
    allPlannedFilesLower: new Set(),
    allNonDeleteFilesLower: new Set(),
    allPlannedSymbols: new Set(),
    allCmdsLowerParts: []
  };
  for (const [stepNum, bucket] of sortedStepEntries) {
    if (stepNum > state.maxStepNum) state.maxStepNum = stepNum;
    state.totalCmds += bucket.cmds.length;
    for (const cmdObj of (bucket.cmds || [])) {
      if (cmdObj && cmdObj.cmd) {
        state.allCmdsLowerParts.push(String(cmdObj.cmd).replace(/\\/g, '/').toLowerCase());
      }
    }
    recordStepPlannedOps(bucket, state);
    validateStepDirectiveBuckets(stepNum, bucket, state.createdFilesByStep, workspaceRoot, blockers);
  }
  return state;
}

function validateTieredAndSmokePolicies(sortedStepEntries, steps, state, strictMode, hasExemption, blockers, warnings) {
  if (state.maxStepNum > 1 && !hasExemption('TIERED_VERIFY_EXEMPT')) {
    for (const [stepNum, bucket] of sortedStepEntries) {
      if (stepNum >= state.maxStepNum) continue;
      for (const vc of (bucket.verifyCmds || [])) {
        const cmdStr = String((vc && vc.cmd) || '').trim();
        if (!cmdStr) continue;
        const isFullReleaseReadiness = /verify_release_readiness(?:\.js)?\b/i.test(cmdStr) && /(?:^|\s)--full(?:\s|$)/i.test(cmdStr);
        const verifyJsCount = (cmdStr.match(/\bverify\.js\b/gi) || []).length;
        if (isFullReleaseReadiness || verifyJsCount >= 3) {
          const reasonDetail = isFullReleaseReadiness
            ? 'verify_release_readiness --full'
            : `${verifyJsCount} chained verify.js commands`;
          const msg = `Non-final Step ${stepNum} of ${state.maxStepNum} invokes ${reasonDetail}; defer --full/multi-fleet verification to final Step ${state.maxStepNum} or declare [TIERED_VERIFY_EXEMPT: reason].`;
          if (strictMode) blockers.push(`BLOCKED_BY_NON_FINAL_FULL_VERIFY: ${msg}`);
          else warnings.push(`TIERED_VERIFY_ADVISORY: ${msg}`);
        }
      }
    }
  }
  if (state.runtimeTargetFiles.length > 0 && !hasExemption('SMOKE_EXEMPT') && state.maxStepNum > 0) {
    const finalBucket = steps.get(state.maxStepNum);
    const finalVerifies = finalBucket ? (finalBucket.verifyCmds || []) : [];
    const hasBehaviouralVerify = finalVerifies.some(v => {
      const c = String((v && v.cmd) || '').trim();
      if (!c) return false;
      return splitUnquotedAnd(c).some(seg => !/^\s*node(?:\.exe)?\s+--check\b/i.test(seg));
    });
    if (!hasBehaviouralVerify) {
      const msg = `Plan targets runtime/UI/config/auth file(s) (${state.runtimeTargetFiles.slice(0, 3).join(', ')}) without a final-step behavioural [VERIFY_${state.maxStepNum}] or [SMOKE_EXEMPT: reason].`;
      if (strictMode) blockers.push(`BLOCKED_BY_MISSING_BEHAVIOURAL_VERIFY: ${msg}`);
      else warnings.push(`SMOKE_PROBE_ADVISORY: ${msg}`);
    }
  }
  return 2;
}

function validateStepCmdFirewall(stepNum, bucket, blockers) {
  const privPathRx = /(?:^|[\s"'`=,(])(?:\.\/)?(?:private[\\\/]|secrets[\\\/]|\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'`,)\r\n])|credentials(?:\.(?:json|ya?ml|xml|txt|env|ini|cfg))?(?=$|[\s"'`,)\/\\\r\n]))/i;
  const redirRx = /(?:^|\s)[12]?>>?\s*[^\s&|;]+/;
  const rootDestRx = /\brm\s+-rf\s+(?:\/|[A-Za-z]:\\|\.\s*$|\.\.)|Remove-Item\b[^\r\n]*-Recurse[^\r\n]*(?:\/|[A-Za-z]:\\)/i;
  const driveRootWriteRx = /(?:^|[\s"'`(])(?:[A-Za-z]:\\(?:\s|$|['"`])|\/(?:etc|usr|bin|sbin|root)\/|\/var\/(?!(?:folders|tmp)\/))/;
  const forbiddenGitRx = /\bgit(?:\.exe)?\s+(?:commit|push|add|checkout)\b/i;
  const declaredStepFiles = new Set(bucket.ops.map(o => String(o.file || '').replace(/\\/g, '/').toLowerCase()));
  for (const cmdObj of bucket.cmds) {
    const rawCmd = String((cmdObj && cmdObj.cmd) || '').trim();
    if (!rawCmd) continue;
    const unquotedCmd = stripQuotedStrings(rawCmd);
    if (forbiddenGitRx.test(rawCmd)) {
      blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: Forbidden git command detected ("${rawCmd.slice(0, 60)}"); repository uses exclusive Apache Subversion (SVN).`);
    }
    if (privPathRx.test(rawCmd)) {
      blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] references restricted private/credential path (private/, .env, secrets/, or credentials).`);
    }
    if (redirRx.test(unquotedCmd) || rootDestRx.test(rawCmd) || driveRootWriteRx.test(rawCmd)) {
      blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] performs unguarded shell redirection or root filesystem write.`);
    }
    const fsWriteMatch = rawCmd.match(/fs\.(?:writeFileSync|writeFile|appendFileSync)\s*\(\s*['"]([^'"]+)['"]/i);
    if (fsWriteMatch) {
      const targetArg = fsWriteMatch[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const isRootSingle = !targetArg.includes('/') && !declaredStepFiles.has(targetArg.toLowerCase());
      if (isRootSingle || path.isAbsolute(targetArg)) {
        blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] writes to undeclared root/absolute path "${targetArg}".`);
      }
    }
  }
  for (const vc of (bucket.verifyCmds || [])) {
    const rawVerify = String((vc && vc.cmd) || '').trim();
    if (rawVerify && forbiddenGitRx.test(rawVerify)) {
      blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | VERIFY_${stepNum}]: Forbidden git command detected in [VERIFY_${stepNum}] ("${rawVerify.slice(0, 60)}"); repository uses exclusive Apache Subversion (SVN).`);
    }
  }
}

function validateBlueprintCmdFirewall(steps, hasExemption, blockers) {
  if (!hasExemption('CMD_FIREWALL_EXEMPT')) {
    for (const [stepNum, bucket] of steps.entries()) {
      validateStepCmdFirewall(stepNum, bucket, blockers);
    }
  }
  return 1;
}

module.exports = {
  validateBlueprintHeaderAndSteps,
  collectStepMetadataAndValidate,
  validateTieredAndSmokePolicies,
  validateBlueprintCmdFirewall
};
