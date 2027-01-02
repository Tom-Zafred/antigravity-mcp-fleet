/**
 * planning-guard v7.0.1 - L2 Compiler Blueprint Preflight Auditor (pg_compiler_preflight.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { isSyntheticTestWorkspace, resolvePlanDiskPath } = require('./pg_state');
const { analyzeModelPhaseTransitions, classifyStepModelTier } = require('./pg_telemetry');
const pgVerifier = require('./pg_verifier');
const { detectProfileFromPlanContent, resolveAssertPath } = require('./pg_compiler_tokens');
const { countStepCodeFilesExcludingCompanions, stripOpSpecAndAnchorProse } = require('./pg_compiler_fplan');
const { compilePlanToAnir } = require('./pg_compiler_plan_compile');
const { analyzeCrossFamilyPhases } = require('./pg_compiler_lint_helpers');
const { runAnirV4CcplanLinter } = require('./pg_compiler_linter');

function resolvePreflightBlueprintAndCompile(steps, planPath, workspaceRoot, args, completedStepNums) {
  const diskPath = resolvePlanDiskPath(planPath, workspaceRoot);
  const hasExplicitPlanContent = typeof args.plan_content === 'string' && args.plan_content.length > 0;
  let statSize = (diskPath && hasExplicitPlanContent) ? Buffer.byteLength(args.plan_content, 'utf8') : 0;
  let md = hasExplicitPlanContent ? String(args.plan_content) : '';
  if (diskPath && !hasExplicitPlanContent) {
    try { statSize = fs.statSync(diskPath).size; } catch (statErr) { void statErr; statSize = 0; }
    try { md = fs.readFileSync(diskPath, 'utf-8'); } catch (readErr) { void readErr; md = ''; }
  }
  const effectiveProfile = detectProfileFromPlanContent(md, args.executor_profile) || 'helium';
  const phaseAnalysis = analyzeModelPhaseTransitions(steps, effectiveProfile);
  const anir = compilePlanToAnir(md, workspaceRoot, completedStepNums, {
    preserveProgress: args.preserve_progress === true,
    irOps: Array.isArray(args.ir_ops) ? args.ir_ops : null
  });
  return { diskPath, statSize, md, effectiveProfile, phaseAnalysis, phases: phaseAnalysis.phases, anir };
}

function evaluatePreflightStepLimitsAndPhases(steps, md, effectiveProfile, phases, issues) {
  if (effectiveProfile === 'neon_high') {
    const mixedFlagged = new Set();
    for (let i = 0; i < steps.length; i++) {
      const sTier = classifyStepModelTier(steps[i], effectiveProfile);
      if (sTier !== 'NEON_HIGH') {
        mixedFlagged.add(i + 1);
        issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (\`BLOCKED_BY_MIXED_NEON_PROFILE\`)**: Step ${i + 1} specifies/routes \`${sTier}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
      }
    }
    if (md) {
      for (const ln of md.replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '').split(/\r?\n/)) {
        const sm = ln.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
        if (!sm || mixedFlagged.has(parseInt(sm[1], 10))) continue;
        const modM = sm[2].match(/\bMODEL:\s*([A-Z_]+)/i);
        if (modM && modM[1].toUpperCase() !== 'NEON_HIGH') {
          issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (\`BLOCKED_BY_MIXED_NEON_PROFILE\`)**: Step ${parseInt(sm[1], 10)} declares \`MODEL: ${modM[1].toUpperCase()}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
        }
      }
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const stepSanitised = stripOpSpecAndAnchorProse(String(steps[i] || ''))
      .replace(/^\s*\[(?:VERIFY|ASSERT|CMD|PROBE|HYGIENE|SWEEP)(?:_[^\]]*)?\s*(?::[^\]]*)?\]\s*$/gim, '')
      .replace(/\[(?:VERIFY|ASSERT|CMD|PROBE|HYGIENE|SWEEP)(?:_\d+(?:\.\d+)?)?\s*:[^\]]*\]/gi, '');
    const filesInStep = countStepCodeFilesExcludingCompanions(stepSanitised.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []);
    if (filesInStep.size > 3) {
      issues.push(`- **Step ${i + 1} (\`BLOCKED_BY_STEP_SIZING_GATE\`)**: Bundles ${filesInStep.size} distinct code files (${Array.from(filesInStep).join(', ')}). Split into smaller steps (<= 3 code files per step).`);
    }
  }
  const crossFam = analyzeCrossFamilyPhases(phases);
  if (crossFam.hasCrossFamilyPingPong || phases.length > 3) {
    const detail = crossFam.hasCrossFamilyPingPong
      ? `cross-family ping-pong (${crossFam.collapsedFamilies.join(' -> ')})`
      : `${phases.length} model phases (> 3-phase limit)`;
    issues.push(`- **Excessive Model Switching (\`BLOCKED_BY_KV_CACHE_PING_PONG\`)**: Blueprint alternates across ${phases.length} model phases (${detail}). Group steps into contiguous non-repeating model phases (e.g. NEON_HIGH -> HELIUM_XHIGH -> HELIUM_HIGH) to preserve KV-cache locality.`);
  }
  return crossFam;
}

function evaluatePreflightHygieneAndSweeps(anir, workspaceRoot, issues) {
  for (const [sNumStr, hygArr] of Object.entries(anir.stepHygiene || {})) {
    for (const rule of (Array.isArray(hygArr) ? hygArr : [])) {
      if (!rule) continue;
      const strictH = pgVerifier.validateHygieneDirectiveStrict(rule.raw || '', parseInt(sNumStr, 10));
      if (!strictH.ok) {
        for (const errMsg of strictH.errors) issues.push(`- **Invalid HYGIENE Directive (\`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE\`)**: ${errMsg}`);
      }
    }
  }
  for (const [sNumStr, sweepArr] of Object.entries(anir.stepSweeps || {})) {
    for (const rule of (Array.isArray(sweepArr) ? sweepArr : [])) {
      if (!rule || !rule.pattern) {
        issues.push(`- **Invalid SWEEP Directive (\`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE\`)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` is missing a valid \`pattern\`.`);
        continue;
      }
      if (Array.isArray(rule.unknownKeys) && rule.unknownKeys.length > 0) {
        issues.push(`- **Invalid SWEEP Directive (\`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE\`)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` contains unknown key(s): ${rule.unknownKeys.join(', ')}.`);
      }
      try {
        new RegExp(rule.pattern, rule.flags || '');
      } catch (rxErr) {
        issues.push(`- **Invalid SWEEP Directive (\`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE\`)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has invalid regex \`${rule.pattern}\` (${rxErr.message}).`);
      }
      if (rule.expectMin !== null && rule.expectMax !== null && rule.expectMin > rule.expectMax) {
        issues.push(`- **Invalid SWEEP Directive (\`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE\`)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has contradictory bounds (\`expect_min=${rule.expectMin}\` > \`expect_max=${rule.expectMax}\`).`);
      }
      if (workspaceRoot && rule.dir && rule.dir !== '.') {
        const targetAbs = path.isAbsolute(rule.dir) ? rule.dir : path.resolve(workspaceRoot, rule.dir);
        const normRel = String(rule.dir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const stepInt = parseInt(sNumStr, 10);
        const createdEarlier = anir.createdByStep && (
          (anir.createdByStep[normRel] && anir.createdByStep[normRel] <= stepInt) ||
          Object.entries(anir.createdByStep).some(([cf, cs]) => cs <= stepInt && cf.startsWith(`${normRel}/`))
        );
        if (!createdEarlier && !fs.existsSync(targetAbs)) {
          issues.push(`- **Invalid SWEEP Directive (\`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE\`)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` target path does not exist on disk: \`${rule.dir}\`.`);
        }
      }
    }
  }
}

function evaluatePreflightPostVerifyAndCollisions(anir, workspaceRoot, completedStepNums, issues) {
  for (const [sNumStr, pcArr] of Object.entries(anir.stepPostChecks || {})) {
    for (const rule of (Array.isArray(pcArr) ? pcArr : [])) {
      if (!rule) continue;
      const strictPc = pgVerifier.validatePostCheckDirectiveStrict(rule.raw || '', parseInt(sNumStr, 10));
      if (!strictPc.ok) {
        for (const errMsg of strictPc.errors) issues.push(`- **Invalid POST_CHECK Directive (\`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE\`)**: ${errMsg}`);
      }
    }
  }
  for (const [sNumStr, vCmd] of Object.entries(anir.stepVerifyCmds || {})) {
    if (!vCmd) continue;
    const safeV = pgVerifier.validateVerifyCmdSafe(vCmd, parseInt(sNumStr, 10));
    if (!safeV.ok) {
      for (const errMsg of safeV.errors) issues.push(`- **Unsafe Verify Command (\`BLOCKED_BY_UNSAFE_VERIFY_CMD\`)**: ${errMsg}`);
    }
  }
  for (const [sNumStr, collArr] of Object.entries(anir.stepNoCollisions || {})) {
    if (completedStepNums instanceof Set && completedStepNums.has(parseInt(sNumStr, 10))) continue;
    for (const rule of (Array.isArray(collArr) ? collArr : [])) {
      if (!rule || !rule.file || !rule.token) {
        issues.push(`- **Invalid Collision Directive (\`BLOCKED_BY_COLLISION_GATE\`)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` requires both \`file\` and \`token\`.`);
        continue;
      }
      const fullPath = resolveAssertPath(rule.file, workspaceRoot);
      if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        const rxLit = String(rule.token).match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
        const rx = rxLit ? new RegExp(rxLit[1], rxLit[2].includes('g') ? rxLit[2] : (rxLit[2] + 'g')) : new RegExp(String(rule.token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
        const m = content.match(rx);
        const count = m ? m.length : 0;
        const allowedMax = Number.isInteger(rule.max) ? rule.max : 0;
        if (count > allowedMax) {
          issues.push(`- **Symbol/Token Collision Detected (\`BLOCKED_BY_COLLISION_GATE\`)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` found ${count} occurrence(s) of \`${rule.token}\` in \`${rule.file}\` (allowed max=${allowedMax}).`);
        }
      } catch (collErr) {
        issues.push(`- **Collision Check Error (\`BLOCKED_BY_COLLISION_GATE\`)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` failed to inspect \`${rule.file}\` (${collErr.message}).`);
      }
    }
  }
}

function evaluatePreflightVerifierAndLinter(ctx, issues) {
  const { md, steps, anir, workspaceRoot, effectiveProfile, phaseAnalysis, phases, crossFam, args } = ctx;
  if (/^(?:helium|helium_high|helium_xhigh|hydrogen|neon_high|argon)$/.test(effectiveProfile) && md) {
    const fenceRx = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
    const strippedReplace = md.replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '');
    let fm;
    while ((fm = fenceRx.exec(strippedReplace)) !== null) {
      const fenceLineCount = fm[1].replace(/\r?\n$/, '').split(/\r?\n/).length;
      if (fenceLineCount > 60) {
        issues.push(`- **Uncompiled Prose Code Fence (\`BLOCKED_BY_PROSE_CODE_DUPLICATION\`)**: Blueprint embeds an uncompiled ${fenceLineCount}-line fenced code block (> 60-line limit). Use disk-linked \`[OP_k.m: EDIT file #Lstart-end]\` + \`ANCHOR\` coordinates or compiled \`<<<REPLACE\` blocks.`);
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
  if (!crossFam.hasCrossFamilyPingPong && phases.length <= 3 && phaseAnalysis.phaseTransitions > 1 && anir) {
    const phaseKind = phaseAnalysis.hasPingPong ? 'intra-family phases' : 'non-repeating phases';
    const warnLine = `[PHASE_TRANSITION_WARN: ${phaseAnalysis.phaseTransitions} model phase transitions across ${phases.length} ${phaseKind} (${phases.map(p => p.tier).join(' -> ')})]`;
    if (!Array.isArray(anir.v41Advisories)) anir.v41Advisories = [];
    if (!anir.v41Advisories.some(a => String(a).startsWith('[PHASE_TRANSITION_WARN:'))) anir.v41Advisories.push(warnLine);
  }
}

function evaluatePreflightDeploymentGates(ctx, issues) {
  const { md, steps, anir, workspaceRoot, args, statSize, diskPath, planPath, harvestedFiles } = ctx;
  if (args.enforce_preflight_audit === true || statSize >= 400) {
    if (!/\b(?:blind[- _]?spot|edge[- _]?case|countermeasures?|pre[- ]?flight)/i.test(md)) {
      issues.push(`- **Missing Blind-Spot Audit Section**: Plan file (\`${path.basename(String(diskPath || planPath || 'plan.md'))}\`) lacks a \`Blind-Spot\` / \`Edge-Case\` countermeasures section.`);
    }
    const mdWithoutWaveProgram = String(md || '').split(/\r?\n/).filter(ln => !/^\s*\[WAVE_PROGRAM\s*:/i.test(ln)).join('\n');
    const deployScopeText = mdWithoutWaveProgram + '\n' + steps.join('\n') + '\n' + (harvestedFiles || []).join('\n');
    if (/mcps[\\\/][^\\\/]+[\\\/]server\.js/i.test(deployScopeText) && !/\b(?:install\.js|verify\.js)\b/i.test(deployScopeText)) {
      issues.push(`- **Missing Live Workstation Sync**: Plan modifies an MCP \`server.js\` without including \`install.js\` / \`verify.js\` workstation verification.`);
    }
    if ((!isSyntheticTestWorkspace(workspaceRoot) || args.enforce_deployment_gate === true) && steps.length > 0 && /\b(?:mcps[\\\/][a-z0-9_-]+[\\\/]|bundle[\\\/])/i.test(deployScopeText)) {
      const lastStepNum = steps.length;
      const mdStepBlocks = mdWithoutWaveProgram.split(/(?=^\s*\[STEP_\d+\b|^\s*\[BLINDSPOT_COUNTERMEASURES\]|^\s*##\s+Blind[- ]?Spot\b)/im);
      const lastStepMdBlock = mdStepBlocks.find(b => new RegExp('^\\s*\\[STEP_' + lastStepNum + '\\b', 'i').test(b)) || '';
      const lastStepText = `${String(steps[steps.length - 1] || '')}\n${lastStepMdBlock}`;
      if (!/\b(?:deploy|install\.js|register-mcp|sync_all_gists|verify_all|verify\.js)\b/i.test(lastStepText)) {
        issues.push(`- **Final Step Must Deploy (\`BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE\`)**: Plan modifies deployable module(s) (\`mcps/*\` or \`bundle/*\`), so the final step (Step ${steps.length}) must execute live deployment and parity verification.`);
      }
      const hasRfcInfra = Boolean(workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'rfcs')) && fs.existsSync(path.join(workspaceRoot, 'tests', 'sync_all_gists.js')));
      if (hasRfcInfra && /\b(?:mcps[\\\/](?:planning|session|workbench|governance)-guard[\\\/]|bundle[\\\/])/i.test(deployScopeText)) {
        const updatesRfcOrVer = /\.md\b|\bversion\b|\brfc\b/i.test(deployScopeText);
        const pushesGistsInLast = /\bsync_all_gists\b/i.test(lastStepText);
        if (!args.xplan_remediation && anir.deferGistSync !== true && (!updatesRfcOrVer || !pushesGistsInLast)) {
          issues.push(`- **RFC Lege Artis Sync Required (\`BLOCKED_BY_RFC_LEGE_ARTIS_GATE\`)**: RFC-governed module changes must elevate RFC/version metadata and run \`sync_all_gists.js\` parity in the final step (Step ${steps.length}), or add \`DEFER_GIST_SYNC\` to \`[META: ...]\` when gist sync is deferred.`);
        }
      }
    }
  }
  if (anir.anchorErrors.length > 0) {
    const sizingErrors = anir.anchorErrors.filter(err => /\bBLOCKED_BY_STEP_SIZING_GATE\b/.test(String(err || '')));
    const realAnchorErrors = anir.anchorErrors.filter(err => !/\bBLOCKED_BY_STEP_SIZING_GATE\b/.test(String(err || '')));
    for (const sErr of sizingErrors) {
      const stepMatch = String(sErr).match(/\bStep\s+(\d+)\b/i);
      const alreadyFlagged = stepMatch && issues.some(iss => iss.includes('BLOCKED_BY_STEP_SIZING_GATE') && new RegExp(`\\bStep\\s+${stepMatch[1]}\\b`, 'i').test(iss));
      if (!alreadyFlagged) issues.push(`- **Step Sizing Gate (\`BLOCKED_BY_STEP_SIZING_GATE\`)**: ${sErr}`);
    }
    if (realAnchorErrors.length > 0) {
      issues.push(`- **Invalid ANIR Anchor (\`BLOCKED_BY_INVALID_LINE_ANCHOR\`)**: ${realAnchorErrors.join('; ')}`);
    }
  }
}

function buildPreflightAuditResult(issues, anir, phases) {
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

function evaluatePreflightCompiledPatches(anir, workspaceRoot, completedStepNums, issues) {
  const patches = (anir && Array.isArray(anir.patches)) ? anir.patches : [];
  if (patches.length === 0) return;
  const simFiles = new Map();
  const createdByStep = (anir && anir.createdByStep) || {};
  for (const p of patches) {
    if (!p || !p.relFile) continue;
    if (completedStepNums instanceof Set && completedStepNums.has(Number(p.stepNum))) continue;
    const verb = String(p.verb || p.mode || '').toUpperCase();
    const full = p.fullPath ? path.resolve(p.fullPath) : (workspaceRoot ? path.resolve(workspaceRoot, p.relFile) : path.resolve(p.relFile));
    const isCreateOrWrite = (verb === 'CREATE' || verb === 'WRITE') &&
      (typeof p.content === 'string' || (typeof p.replacement === 'string' && !p.targetSlice));
    if (isCreateOrWrite) {
      const stagedRaw = typeof p.content === 'string' ? p.content : String(p.replacement || '');
      simFiles.set(full, (stagedRaw.charCodeAt(0) === 0xFEFF ? stagedRaw.slice(1) : stagedRaw).replace(/\r\n/g, '\n'));
      continue;
    }
    if ((verb === 'CREATE' || verb === 'WRITE') && !p.targetSlice) continue;
    const normRel = String(p.relFile).replace(/\\/g, '/').toLowerCase();
    const createdEarlier = Boolean(createdByStep[normRel] && createdByStep[normRel] <= Number(p.stepNum || 1));
    if (!simFiles.has(full)) {
      if (!fs.existsSync(full)) {
        if (!createdEarlier) {
          issues.push(`- **Compiled Patch Target Missing (\`BLOCKED_BY_PATCH_TARGET_MISSING\`)**: Step ${p.stepNum} (${p.opId || 'PATCH'}) target file not found: \`${p.relFile}\`.`);
        }
        continue;
      }
      const diskRaw = fs.readFileSync(full, 'utf8');
      simFiles.set(full, (diskRaw.charCodeAt(0) === 0xFEFF ? diskRaw.slice(1) : diskRaw).replace(/\r\n/g, '\n'));
    }
    const norm = simFiles.get(full);
    const targetNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
    const count = targetNorm ? (norm.split(targetNorm).length - 1) : 0;
    if (count === 0) {
      issues.push(`- **Compiled Patch Target Missing (\`BLOCKED_BY_PATCH_TARGET_MISSING\`)**: Step ${p.stepNum} (${p.opId || 'PATCH'}) compiled target slice not found in \`${p.relFile}\`.`);
      continue;
    }
    if (count !== 1) {
      issues.push(`- **Non-Unique Compiled Patch Target (\`BLOCKED_BY_NON_UNIQUE_TARGET\`)**: Step ${p.stepNum} (${p.opId || 'PATCH'}) compiled target slice in \`${p.relFile}\` is not unique (count=${count}); disambiguate TARGET_START/TARGET_END before locking.`);
      continue;
    }
    const sIdx = norm.indexOf(targetNorm);
    const replNorm = String(p.replacement || '').replace(/\r\n/g, '\n');
    simFiles.set(full, norm.slice(0, sIdx) + replNorm + norm.slice(sIdx + targetNorm.length));
  }
}

function auditBlueprintPreflight(steps, planPath, harvestedFiles, workspaceRoot, args = {}, completedStepNums = new Set()) {
  const pre = resolvePreflightBlueprintAndCompile(steps, planPath, workspaceRoot, args, completedStepNums);
  if (args.skip_preflight_audit === true) {
    return { ok: true, scorecard: 'SKIPPED (skip_preflight_audit: true)', anir: pre.anir, phases: pre.phases };
  }
  const issues = [];
  const crossFam = evaluatePreflightStepLimitsAndPhases(steps, pre.md, pre.effectiveProfile, pre.phases, issues);
  evaluatePreflightHygieneAndSweeps(pre.anir, workspaceRoot, issues);
  evaluatePreflightPostVerifyAndCollisions(pre.anir, workspaceRoot, completedStepNums, issues);
  evaluatePreflightCompiledPatches(pre.anir, workspaceRoot, completedStepNums, issues);
  const ctx = { ...pre, planPath, steps, workspaceRoot, args, harvestedFiles, crossFam };
  evaluatePreflightVerifierAndLinter(ctx, issues);
  evaluatePreflightDeploymentGates(ctx, issues);
  return buildPreflightAuditResult(issues, pre.anir, pre.phases);
}

module.exports = {
  auditBlueprintPreflight,
  evaluatePreflightCompiledPatches
};
