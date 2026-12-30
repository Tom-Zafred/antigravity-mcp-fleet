'use strict';

/**
 * planning-guard v7.0.1 - L3 Safe Write Governance & Blast-Radius Handler (pg_handler_safe_write.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_handler_common, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { invalidateTreeHashCache } = require('./pg_state');
const { extractTargetFilesForStep } = require('./pg_handler_common');
const { findShiftLeftQualityViolations } = require('./pg_handler_lanes');

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const trailing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (_) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function validateSafeWriteGovernanceAndFence(args, entry, state, targetFileRaw) {
  if (state.stage !== 'STAGE_2_EXECUTION') {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_DISCUSSION_MODE**: Cannot modify "${targetFileRaw}". Session is currently locked in ${state.stage}.\n\nYou must present candidate trade-offs and receive developer approval via planning_approve_execution before modifying files.`
        }]
      }
    };
  }

  if (!targetFileRaw) {
    return {
      errorResult: {
        isError: true,
        content: [{ type: 'text', text: `[BLOCKED] **INVALID_TARGET_FILE**: target_file path is required.` }]
      }
    };
  }

  const rawResolvedTarget = path.isAbsolute(targetFileRaw)
    ? path.resolve(targetFileRaw)
    : path.resolve(entry.workspaceRoot, targetFileRaw);
  const resolvedTarget = resolveCanonicalPath(rawResolvedTarget);
  const normTarget = resolvedTarget.replace(/\\/g, '/');
  const rawBaseLower = path.basename(rawResolvedTarget.replace(/\\/g, '/')).toLowerCase();
  const baseTargetLower = path.basename(normTarget).toLowerCase();

  const isProtectedGovName = (name) =>
    name === 'gemini.md' ||
    name === 'agents.md' ||
    name === '.gemini-instructions.md' ||
    name.endsWith('.anir');

  if (
    !args.allow_governance_override &&
    (isProtectedGovName(baseTargetLower) || isProtectedGovName(rawBaseLower))
  ) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_GOVERNANCE_LOCK**: Direct raw file mutation of protected governance file "${resolvedTarget}" is forbidden.\n*Remediation*: Use \`governance-guard\` MCP tools (\`governance_commit_rule\`, \`governance_edit_rule\`, \`governance_revoke_rule\`, or \`governance_audit_hierarchy\`) so rules are canonically shaped via \`adaptRuleForAgent\` and \`formatCanonicalAnir\`.`
        }]
      }
    };
  }

  if (
    /(?:^|\/)\.(?:svn|git)(?:\/|$)/i.test(normTarget) ||
    /^(?:[A-Za-z]:\/?$|\/$)/.test(normTarget) ||
    /^(?:[A-Za-z]:\/(?:Windows|Program Files|Program Files \(x86\)|System32)|\/(?:etc|bin|sbin|usr|boot|proc|sys))(?:\/|$)/i.test(normTarget)
  ) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SYSTEM_PATH_GUARD**: Refusing to overwrite protected VCS metadata or operating system path "${resolvedTarget}".`
        }]
      }
    };
  }

  return { resolvedTarget, normTarget };
}

function checkWorkspaceBoundary(entry, resolvedTarget, wsRootNorm, normTargetLower) {
  if (fs.existsSync(entry.workspaceRoot) && !normTargetLower.startsWith(wsRootNorm + '/') && normTargetLower !== wsRootNorm) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_SAFE_WRITE_FENCE** (Tier 1 Workspace Boundary): Target file "${resolvedTarget}" is outside active workspace "${entry.workspaceRoot}".\n*Remediation*: Target files inside the workspace or pass \`bypass_blast_radius: true\` if an external write was explicitly authorised.`
      }]
    };
  }
  return null;
}

function checkBlastRadiusScope(entry, state, resolvedTarget, normTargetLower) {
  const brFiles = (state.blast_radius && Array.isArray(state.blast_radius.affected_files))
    ? state.blast_radius.affected_files
    : [];
  let scopeFiles = brFiles;
  if (scopeFiles.length === 0 && state.plan) {
    const activeStepNum = Math.max(1, Number(state.next_step) || 1);
    const activeTargets = extractTargetFilesForStep(state, activeStepNum);
    if (activeTargets.length > 0) {
      scopeFiles = activeTargets;
    } else if (Array.isArray(state.plan.steps)) {
      const allStepTargets = [];
      for (let sIdx = 1; sIdx <= state.plan.steps.length; sIdx++) {
        allStepTargets.push(...extractTargetFilesForStep(state, sIdx));
      }
      scopeFiles = Array.from(new Set(allStepTargets));
    }
  }
  if (scopeFiles.length === 0) return null;
  const allowedSet = scopeFiles.map(f => {
    const abs = path.isAbsolute(f) ? path.resolve(f) : path.resolve(entry.workspaceRoot, f);
    return resolveCanonicalPath(abs).replace(/\\/g, '/').toLowerCase();
  });
  const matchesScope = allowedSet.some(allowed =>
    normTargetLower === allowed || normTargetLower.startsWith(allowed.replace(/\/+$/, '') + '/')
  );
  if (matchesScope) return null;
  return {
    isError: true,
    content: [{
      type: 'text',
      text: `[BLOCKED] **BLOCKED_BY_SAFE_WRITE_FENCE** (Tier 2 Blast-Radius Scope): Target file "${resolvedTarget}" is outside the approved blueprint blast radius.\n*Remediation*: Update the blueprint via \`planning_cplan\` (\`preserve_progress: true\`) or pass \`bypass_blast_radius: true\`.`
    }]
  };
}

function checkSafeWriteContentQuality(args, entry, state, targetCtx, fileContent) {
  const { resolvedTarget, normTarget } = targetCtx;
  const planFileNorm = (state.plan && state.plan.plan_path && !/^sqlite:\/\//i.test(String(state.plan.plan_path).trim()))
    ? resolveCanonicalPath(path.resolve(entry.workspaceRoot, state.plan.plan_path.replace(/^file:\/\/\//i, ''))).replace(/\\/g, '/').toLowerCase()
    : '';
  const normTargetLower = normTarget.toLowerCase();
  const wsRootNorm = resolveCanonicalPath(entry.workspaceRoot).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  const relToWs = normTargetLower.startsWith(wsRootNorm + '/') ? normTargetLower.slice(wsRootNorm.length + 1) : '';

  const rawHome = process.env.USERPROFILE || process.env.HOME || os.homedir() || '';
  const canonicalHomeNorm = rawHome
    ? resolveCanonicalPath(rawHome).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
    : '';
  const brainRootPrefix = canonicalHomeNorm ? `${canonicalHomeNorm}/.gemini/antigravity/brain/` : '';
  const isAnchoredBrainScratch = Boolean(
    brainRootPrefix &&
    normTargetLower.startsWith(brainRootPrefix) &&
    /^[^/]+\/scratch\/.+/.test(normTargetLower.slice(brainRootPrefix.length))
  );
  const isPlanFile = Boolean(planFileNorm && normTargetLower === planFileNorm);
  const isExternalAllowed = isPlanFile || isAnchoredBrainScratch;

  // Tier 1 Workspace Boundary: strictly enforced before any in-workspace scratch/test exemptions
  if (!isExternalAllowed && !args.bypass_blast_radius) {
    const boundaryBlock = checkWorkspaceBoundary(entry, resolvedTarget, wsRootNorm, normTargetLower);
    if (boundaryBlock) return boundaryBlock;
  }

  const isInWorkspaceScratchOrTest = Boolean(relToWs) && (
    /^(?:scratch|temp|tmp)\//i.test(relToWs) ||
    /(?:^|\/)(?:temp_|test_)[^/]*\.(?:tmp|txt)$/i.test(relToWs) ||
    /\.tmp$/i.test(relToWs)
  );
  const isExemptScratchOrTest = isExternalAllowed || isInWorkspaceScratchOrTest;

  // Tier 2 Blast-Radius Scope
  if (!isExemptScratchOrTest && !args.bypass_blast_radius) {
    const scopeBlock = checkBlastRadiusScope(entry, state, resolvedTarget, normTargetLower);
    if (scopeBlock) return scopeBlock;
  }

  if (!isExemptScratchOrTest) {
    const slRel = relToWs || normTarget;
    const slViolations = findShiftLeftQualityViolations(slRel, fileContent, { skipEmdashOnTest: true });
    if (slViolations.length > 0) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE**: Target file "${resolvedTarget}" failed shift-left quality check(s):\n- ${slViolations.join('\n- ')}\n\n*Remediation*: Replace U+2014 em-dashes with ASCII hyphens and remove jQuery / $(...) calls in favour of Pure Vanilla JS.`
        }]
      };
    }
  }
  return null;
}

function handleSafeWriteFile(args, entry, state) {
  const targetFileRaw = String(args.target_file || args.file_path || args.path || args.file || '').trim();
  const fileContent = args.content !== undefined ? String(args.content) : (args.code !== undefined ? String(args.code) : String(args.text || ''));

  const targetCtx = validateSafeWriteGovernanceAndFence(args, entry, state, targetFileRaw);
  if (targetCtx.errorResult) return targetCtx.errorResult;

  const qualityBlock = checkSafeWriteContentQuality(args, entry, state, targetCtx, fileContent);
  if (qualityBlock) return qualityBlock;

  const { resolvedTarget } = targetCtx;
  try {
    const dir = path.dirname(resolvedTarget);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let hadBom = false;
    if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile()) {
      const existingBuf = fs.readFileSync(resolvedTarget);
      hadBom = existingBuf.length >= 3 && existingBuf[0] === 0xEF && existingBuf[1] === 0xBB && existingBuf[2] === 0xBF;
    }
    const finalContent = (hadBom && !fileContent.startsWith('\uFEFF')) ? '\uFEFF' + fileContent : fileContent;
    fs.writeFileSync(resolvedTarget, finalContent, 'utf-8');
    invalidateTreeHashCache(entry.workspaceRoot);
    return {
      content: [{
        type: 'text',
        text: `[OK] Successfully wrote ${Buffer.byteLength(finalContent, 'utf-8')} bytes to "${resolvedTarget}".`
      }]
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Write failed: ${err.message}` }]
    };
  }
}

module.exports = {
  handleSafeWriteFile
};
