/**
 * planning-guard v7.0.1 - L2 Compiler ANIR-Plan v4/v5 Linter (pg_compiler_linter.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { extractStepTargetRelPaths } = require('./pg_state');
const { analyzeModelPhaseTransitions, classifyStepModelTier } = require('./pg_telemetry');
const { stripBlindspotSections } = require('./pg_compiler_tokens');
const {
  analyzeCrossFamilyPhases,
  lintNodeScriptTargetsAndCmdSafety,
  lintMcpDeployOrderHazards,
  lintMcpCallArgsAgainstSchemas,
  lintVersionBumpManifest,
  lintCompiledPatchSizeAndFormat
} = require('./pg_compiler_lint_helpers');

const CANONICAL_ANIR_HINT = [
  '\nCanonical ANIR-Plan v4.1 template:',
  '[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM]',
  '[META: FEATURE := <Title> | WORKSPACE := <Path> | VCS := SVN]',
  '[BLIND_SPOTS: BS_01: <Countermeasure>]',
  '[STEP_1 | MODEL: HELIUM_XHIGH | TITLE: <Action>]',
  '[OP_1.1: EDIT path/file.js #L1-L20 | ANCHOR: "<anchor>" | SPEC: <Change>]',
  '[VERIFY_1: node --check path/file.js] / [COMPLETE_1: auto_verify: true | verify_tree_change: true]'
].join('\n');

function lintPlanHeaderAndProse(mdLines, issues) {
  let consecutiveProse = 0;
  let proseStartLine = 0;
  let prosePreview = [];
  for (let i = 0; i < mdLines.length; i++) {
    const ln = mdLines[i];
    const lineNo = i + 1;
    const trimmed = ln.trim();
    if (!trimmed) { consecutiveProse = 0; proseStartLine = 0; prosePreview = []; continue; }
    if (/^\s*#{1,6}\s+(?:Architectural|Overview|Summary)\b/i.test(ln)) {
      const safeHeading = trimmed.replace(/`/g, "'");
      issues.push(`- **Prose Plan Forbidden Heading (\`BLOCKED_BY_PROSE_PLAN_VIOLATION\`)**: Rejecting prose heading \`${safeHeading}\` at line ${lineNo}. Use pure ANIR-Plan v4.1 opcode tags.${CANONICAL_ANIR_HINT}`);
      break;
    }
    if (/^\s*(?:\[|`?\[?(?:POST_CHECK|DEPS|DEPENDS_ON|DEPENDS)(?:_\d+(?:\.\d+)?)?\s*:|TARGET_START:|TARGET_END:|`?TARGET_ANCHOR`?:|<<<REPLACE|REPLACE>>>|```|#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b)/i.test(ln)) {
      consecutiveProse = 0;
      proseStartLine = 0;
      prosePreview = [];
      continue;
    }
    if (consecutiveProse === 0) proseStartLine = lineNo;
    consecutiveProse++;
    if (prosePreview.length < 3) prosePreview.push(trimmed.slice(0, 80).replace(/`/g, "'"));
    if (consecutiveProse > 2) {
      const preview = prosePreview.join(' | ');
      issues.push(`- **Prose Plan Violation (\`BLOCKED_BY_PROSE_PLAN_VIOLATION\`)**: Detected ${consecutiveProse} consecutive non-tag prose lines (lines ${proseStartLine}-${lineNo}: \`${preview}\`) outside \`<<<REPLACE\` blocks. Encode all instructions in \`[STEP_k]\`, \`[OP_k.m]\`, \`[CONTRACT_k]\`, \`[VERIFY_k]\`, and \`[COMPLETE_k]\` tags.${CANONICAL_ANIR_HINT}`);
      break;
    }
  }
}

function lintStepOpBlocksAndGuards(strippedMd, steps, anir, issues) {
  const hasNonCompanionCodeFileRefs = (text) => {
    const matched = String(text || '').match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/gi) || [];
    return matched.some(f => path.basename(String(f).replace(/\\/g, '/')).toLowerCase() !== 'checksums.json');
  };
  const codeEditVerbRx = /\b(?:edit|write|modify|update|patch|refactor|create|rewrite|replace|insert|delete|remove)\b/i;
  const isStepOpcodeExempt = (sNum, headerLine, nonDirectiveText) => {
    if (/\bFILES?\s*:\s*0\b/i.test(headerLine) || /\bKIND\s*:\s*(?:VERIFY|DEPLOY|TEST|BUILD)\b/i.test(headerLine)) return true;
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
    if (!isStepOpcodeExempt(sNum, blk.split(/\r?\n/)[0] || '', nonDirectiveBlk) && hasNonCompanionCodeFileRefs(nonDirectiveBlk) && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (\`BLOCKED_BY_MISSING_ANIR_OPCODES\`)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const sNum = i + 1;
    if (checkedStepNums.has(sNum)) continue;
    const sTxt = String(steps[i] || '');
    if (!isStepOpcodeExempt(sNum, sTxt, sTxt) && hasNonCompanionCodeFileRefs(sTxt) && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (\`BLOCKED_BY_MISSING_ANIR_OPCODES\`)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }
  const invalidOpVerbRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)\b/gim;
  let iovM;
  while ((iovM = invalidOpVerbRx.exec(strippedMd)) !== null) {
    const rawVerb = String(iovM[2] || '').toUpperCase();
    const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
    if (verb !== 'EDIT' && verb !== 'WRITE' && verb !== 'DELETE') {
      issues.push(`- **Invalid ANIR OP Verb (\`BLOCKED_BY_INVALID_OP_VERB\`)**: \`[OP_${iovM[1]}: ${rawVerb} ...]\` uses unsupported verb \`${rawVerb}\`. Only \`EDIT\`, \`WRITE\`, and \`DELETE\` (plus lossless alias \`CREATE\`) are valid for \`[OP_k.m]\`; use \`[CMD_k.m: ...]\` for shell commands.`);
    }
  }
}

function collectLinterCmdEntries(anir) {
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
  return cmdEntries;
}

function lintVersionSkewAndDirectives(strippedMd, anir, issues) {
  if (anir.metaBump && anir.metaBump.oldVersion !== anir.metaBump.newVersion && anir.verifyCmd) {
    const globalVerifyNoCheck = String(anir.verifyCmd).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (/(?:^|[\s"'\/\\])verify\.js\b/i.test(globalVerifyNoCheck)) {
      const step1EditsVerify = ((anir.stepOps && anir.stepOps[1]) || []).some(op => /^\[OP_[0-9.]+:(?:EDIT|WRITE):[^\]]*verify\.js\b/i.test(op));
      const step1Override = (anir.stepCompleteFlags && anir.stepCompleteFlags[1] && anir.stepCompleteFlags[1].verify_cmd) || (anir.stepVerifyCmds && anir.stepVerifyCmds[1]);
      if (!step1EditsVerify && (!step1Override || /(?:^|[\s"'\/\\])verify\.js\b/i.test(String(step1Override).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '')))) {
        issues.push(`- **Version Skew in Global Verify Command (\`BLOCKED_BY_VERSION_SKEW_VERIFY_CMD\`)**: Global \`VERIFY_CMD\` executes \`verify.js\` on Step 1 before \`verify.js\` is updated to \`${anir.metaBump.newVersion}\`. Use syntax/firewall checks in \`[VERIFY_CMD]\` and move \`verify.js\` execution to Step 2+ \`[VERIFY_k]\`.`);
      }
    }
  }
  const zeroFileRx = /^\s*\[STEP_(\d+)\s*\|[^\]]*\bFILES?\s*:\s*0\b/gim;
  let zfM;
  while ((zfM = zeroFileRx.exec(strippedMd)) !== null) {
    const sNum = parseInt(zfM[1], 10);
    const flags = (anir.stepCompleteFlags && anir.stepCompleteFlags[sNum]) || null;
    if (!flags || flags.verify_tree_change !== false || flags.skip_delta_check !== true) {
      issues.push(`- **Missing Zero-Delta Directive (\`BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE\`)**: Step ${sNum} declares \`FILES: 0\` without \`[COMPLETE_${sNum}: verify_tree_change=false skip_delta_check=true]\`.`);
    }
  }
  for (const [k, hygList] of Object.entries((anir && anir.stepHygiene) || {})) {
    const sNum = parseInt(k, 10) || 1;
    if (extractStepTargetRelPaths((anir.stepOps && anir.stepOps[sNum]) || [], anir.patches, sNum).length > 0) continue;
    for (const h of (Array.isArray(hygList) ? hygList : [])) {
      if (h && !h.file) {
        issues.push(`- **Orphan Hygiene Directive (\`BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE\`)**: \`[HYGIENE_${sNum}: ${h.raw}]\` omits an explicit target file (\`file="..."\`), and Step ${sNum} has no \`[OP_${sNum}.m]\` target files to infer.`);
      }
    }
  }
}

function lintStepDirectivesAndScope(steps, anir, resolvedProfile, isV41, options, issues, advisories) {
  if (Array.isArray(steps) && steps.length > 0) {
    let neonCount = 0, hXHighCount = 0, hHighCount = 0;
    for (let i = 0; i < steps.length; i++) {
      const tier = classifyStepModelTier(steps[i], resolvedProfile);
      if (tier === 'NEON_HIGH') neonCount++;
      else if (tier === 'HELIUM_XHIGH' || tier === 'HYDROGEN_XHIGH') hXHighCount++;
      else hHighCount++;
    }
    if (anir) anir.effortMapBanner = `[EFFORT_MAP: NEON_HIGH=${neonCount} | HELIUM_XHIGH=${hXHighCount} | HELIUM_HIGH=${hHighCount} | NEON_SHARE: ${Math.round((neonCount / steps.length) * 100)}%]`;
    if ((resolvedProfile === 'helium' || resolvedProfile === 'helium_high' || resolvedProfile === 'helium_xhigh' || resolvedProfile === 'hydrogen') && steps.length >= 2 && neonCount === steps.length) {
      issues.push(`- **Unbalanced Default cplan Profile (\`BLOCKED_BY_UNBALANCED_CPLAN_PROFILE\`)**: Default \`cplan\` (\`PROFILE: HELIUM\`) tagged 100% of steps (${neonCount}/${steps.length}) as \`NEON_HIGH\`. Route standard/doc/test steps to \`HELIUM_XHIGH\` / \`HELIUM_HIGH\`, or wait for explicit operator \`nplan\` for exclusive \`PROFILE: NEON_HIGH\`.`);
    }
  }
  if (anir && Array.isArray(steps) && steps.length >= 2) {
    const coalescePairs = [];
    for (let i = 1; i < steps.length; i++) {
      const prevFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i]) || [], anir.patches, i);
      const currFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i + 1]) || [], anir.patches, i + 1);
      if (prevFiles.length === 1 && currFiles.length === 1 && prevFiles[0].toLowerCase() === currFiles[0].toLowerCase() &&
          classifyStepModelTier(steps[i - 1], resolvedProfile) === classifyStepModelTier(steps[i], resolvedProfile)) {
        coalescePairs.push(`S${i}+S${i + 1}(${path.basename(prevFiles[0])})`);
      }
    }
    if (coalescePairs.length > 0) advisories.push(`[STEP_COALESCING_ADVISORY: Adjacent same-file/same-tier steps can be merged to cut round-trips: ${coalescePairs.join(', ')}]`);
  }
  if (anir && Array.isArray(anir.opMetaList)) {
    const SYNTAX_ONLY_VERIFY_PART_RE = /^(?:node\s+(?:--check|-c)\s+|(?:python3?|py)\s+-m\s+py_compile\s+)/i;
    const stepVerifyMap = (anir && anir.stepVerifyCmds) || {};
    const hasDownstreamBehaviouralVerify = (stepNum) => {
      for (const [k, rawLaterCmd] of Object.entries(stepVerifyMap)) {
        const laterNum = parseInt(k, 10);
        if (!Number.isFinite(laterNum) || laterNum <= stepNum) continue;
        const laterCmd = String(rawLaterCmd || '').trim();
        if (!laterCmd) continue;
        const laterParts = laterCmd.split(/\s*(?:&&|;)\s*/).map(p => p.trim()).filter(Boolean);
        if (laterParts.some(p => !SYNTAX_ONLY_VERIFY_PART_RE.test(p))) return true;
      }
      return false;
    };
    const execCodeSteps = new Set();
    for (const om of anir.opMetaList) {
      if (om && !om.executed && /\.(?:js|mjs|cjs|ts|cs|py|ps1)$/i.test(String(om.relFile || '')) && !/\.min\.(?:js|css)$/i.test(String(om.relFile || ''))) execCodeSteps.add(om.stepNum);
    }
    for (const sNum of execCodeSteps) {
      const vCmd = String(stepVerifyMap[sNum] || '').trim();
      const parts = vCmd ? vCmd.split(/\s*(?:&&|;)\s*/).map(p => p.trim()).filter(Boolean) : [];
      if (!parts.length || !parts.every(p => SYNTAX_ONLY_VERIFY_PART_RE.test(p))) continue;
      const hasAssert = Boolean((anir.stepAsserts && anir.stepAsserts[sNum]) || (anir.stepMachineAsserts && Array.isArray(anir.stepMachineAsserts[sNum]) && anir.stepMachineAsserts[sNum].length > 0));
      const hasSweep = Boolean(anir.stepSweeps && Array.isArray(anir.stepSweeps[sNum]) && anir.stepSweeps[sNum].length > 0);
      if (!hasAssert && !hasSweep && !hasDownstreamBehaviouralVerify(sNum)) {
        if (isV41 && options && options.enforcePreflightAudit === true) issues.push(`- **Syntax-Only Verification Gate (\`BLOCKED_BY_SYNTAX_ONLY_VERIFY\`)**: Step ${sNum} modifies executable code with syntax-only \`[VERIFY_${sNum}: ${vCmd}]\` and no \`[ASSERT_${sNum}]\` or \`[SWEEP_${sNum}]\`. Add a behavioural assertion, smoke test, or \`[ASSERT_${sNum}]\` / \`[SWEEP_${sNum}]\`.`);
        else advisories.push(`[SYNTAX_ONLY_VERIFY_ADVISORY: Step ${sNum} uses syntax-only VERIFY (${vCmd}) without [ASSERT_${sNum}] or [SWEEP_${sNum}]; consider adding a behavioural assertion or smoke check.]`);
      }
    }
  }
}

function runAnirV4CcplanLinter(md, steps, anir, workspaceRoot, effectiveProfile = 'helium', options = {}) {
  const issues = [];
  const advisories = [];
  const rawMd = String(md || '');
  const strippedMd = rawMd.replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '');
  const mdLines = strippedMd.split(/\r?\n/);
  const proseLines = rawMd
    .replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n(?:[\s\S]*?\r?\n)?[ \t]*REPLACE>>>[ \t]*$/gm, (m) => m.replace(/[^\r\n]/g, ''))
    .split(/\r?\n/);
  lintPlanHeaderAndProse(proseLines, issues);
  lintStepOpBlocksAndGuards(strippedMd, steps, anir, issues);
  const syncScriptFull = workspaceRoot ? path.join(workspaceRoot, 'tests', 'sync_all_gists.js') : '';
  const syncIsFailClosed = Boolean(syncScriptFull && fs.existsSync(syncScriptFull) && /--apply\b/.test(fs.readFileSync(syncScriptFull, 'utf8')));
  lintNodeScriptTargetsAndCmdSafety(collectLinterCmdEntries(anir), workspaceRoot, syncIsFailClosed, anir.createdByStep || {}, issues, Array.isArray(steps) ? steps.length : 0);
  lintVersionSkewAndDirectives(strippedMd, anir, issues);
  lintMcpDeployOrderHazards(mdLines, issues);
  lintMcpCallArgsAgainstSchemas(anir, issues);
  lintVersionBumpManifest(anir, workspaceRoot, issues);
  const isV41 = Boolean(anir && (anir.planVersion === '4.1' || anir.planVersion === '4.2' || anir.planVersion === '5.0'));
  lintCompiledPatchSizeAndFormat(anir, isV41, options, issues, advisories);
  const resolvedProfile = String(effectiveProfile || (anir && anir.profile) || 'helium').toLowerCase();
  lintStepDirectivesAndScope(steps, anir, resolvedProfile, isV41, options, issues, advisories);
  if (Array.isArray(steps) && steps.length > 0) {
    const linterPhaseAnalysis = analyzeModelPhaseTransitions(steps, resolvedProfile);
    const linterCrossFamily = analyzeCrossFamilyPhases(linterPhaseAnalysis.phases);
    if (!linterCrossFamily.hasCrossFamilyPingPong && linterPhaseAnalysis.phases.length <= 3 && linterPhaseAnalysis.phaseTransitions > 1) {
      const phaseKind = linterPhaseAnalysis.hasPingPong ? 'intra-family phases' : 'non-repeating phases';
      advisories.push(`[PHASE_TRANSITION_WARN: ${linterPhaseAnalysis.phaseTransitions} model phase transitions across ${linterPhaseAnalysis.phases.length} ${phaseKind} (${linterPhaseAnalysis.phases.map(p => p.tier).join(' -> ')})]`);
    }
  }
  if (anir) anir.v41Advisories = advisories;
  issues.advisories = advisories;
  return issues;
}

module.exports = {
  runAnirV4CcplanLinter
};
