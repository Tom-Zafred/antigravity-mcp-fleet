/**
 * planning-guard v7.0.1 - L2 ANIR-Plan v4.1/v4.2/v5.0 Compiler Facade (pg_compiler.js)
 * Architecture: Flat 185-File Acyclic DAG (re-exports 43 exact symbols; keeps direct ./code_hygiene import for Gate 70)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { findOffendingCharPositions } = require('./code_hygiene');

let _tokens = null;
let _anchors = null;
let _delegation = null;
let _preload = null;
let _patchApply = null;
let _directives = null;
let _asserts = null;
let _checks = null;
let _fplan = null;
let _irEmit = null;
let _irDryrun = null;
let _planCompile = null;
let _lintHelpers = null;
let _linter = null;
let _preflight = null;

function getTokens() { if (!_tokens) _tokens = require('./pg_compiler_tokens'); return _tokens; }
function getAnchors() { if (!_anchors) _anchors = require('./pg_compiler_anchors'); return _anchors; }
function getDelegation() { if (!_delegation) _delegation = require('./pg_compiler_delegation'); return _delegation; }
function getPreload() { if (!_preload) _preload = require('./pg_compiler_preload'); return _preload; }
function getPatchApply() { if (!_patchApply) _patchApply = require('./pg_compiler_patch_apply'); return _patchApply; }
function getDirectives() { if (!_directives) _directives = require('./pg_compiler_directives'); return _directives; }
function getAsserts() { if (!_asserts) _asserts = require('./pg_compiler_asserts'); return _asserts; }
function getChecks() { if (!_checks) _checks = require('./pg_compiler_checks'); return _checks; }
function getFplan() { if (!_fplan) _fplan = require('./pg_compiler_fplan'); return _fplan; }
function getIrEmit() { if (!_irEmit) _irEmit = require('./pg_compiler_ir_emit'); return _irEmit; }
function getIrDryrun() { if (!_irDryrun) _irDryrun = require('./pg_compiler_ir_dryrun'); return _irDryrun; }
function getPlanCompile() { if (!_planCompile) _planCompile = require('./pg_compiler_plan_compile'); return _planCompile; }
function getLintHelpers() { if (!_lintHelpers) _lintHelpers = require('./pg_compiler_lint_helpers'); return _lintHelpers; }
function getLinter() { if (!_linter) _linter = require('./pg_compiler_linter'); return _linter; }
function getPreflight() { if (!_preflight) _preflight = require('./pg_compiler_preflight'); return _preflight; }

const compilerExports = {};
const getterSpecs = {
  preLoadDiskTargets: () => getPreload().preLoadDiskTargets,
  getPatchSignatureKey: () => getPatchApply().getPatchSignatureKey,
  applyCompiledPatches: () => getPatchApply().applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied: () => getPatchApply().deduplicateStepOpsWithAutoApplied,
  DELEGATION_PATTERNS: () => getDelegation().DELEGATION_PATTERNS,
  AUTOMATABLE_BINARIES: () => getDelegation().AUTOMATABLE_BINARIES,
  extractCandidateCommand: () => getDelegation().extractCandidateCommand,
  lintStepsAgainstDelegation: () => getDelegation().lintStepsAgainstDelegation,
  formatStepDirectiveBlock: () => getTokens().formatStepDirectiveBlock,
  detectProfileFromPlanContent: () => getTokens().detectProfileFromPlanContent,
  extractStepsFromAnirContent: () => getTokens().extractStepsFromAnirContent,
  stripBlindspotSections: () => getTokens().stripBlindspotSections,
  detectSymbolBlockEndLine: () => getAnchors().detectSymbolBlockEndLine,
  resolveSymbolOrTextAnchor: () => getAnchors().resolveSymbolOrTextAnchor,
  resolveSymbolAnchor: () => getAnchors().resolveSymbolAnchor,
  unquoteAssertToken: () => getTokens().unquoteAssertToken,
  parseMachineAssertionsFromLine: () => getAsserts().parseMachineAssertionsFromLine,
  resolveAssertPath: () => getTokens().resolveAssertPath,
  evaluateStepMachineAsserts: () => getAsserts().evaluateStepMachineAsserts,
  simulateFplanDryRun: () => getFplan().simulateFplanDryRun,
  normalizeVerifyCmd: () => getTokens().normalizeVerifyCmd,
  normalizeVerifyCmdForShell: () => getTokens().normalizeVerifyCmdForShell,
  parseHygieneDirective: () => getDirectives().parseHygieneDirective,
  splitAnirSegments: () => getTokens().splitAnirSegments,
  parseSweepDirective: () => getDirectives().parseSweepDirective,
  parseNoCollisionDirective: () => getDirectives().parseNoCollisionDirective,
  findOffendingCharPositions: () => findOffendingCharPositions,
  PATCH_DEFAULT_MAX_LINES: () => getTokens().PATCH_DEFAULT_MAX_LINES,
  parsePostCheckDirective: () => getDirectives().parsePostCheckDirective,
  evaluateStepPostChecks: () => getChecks().evaluateStepPostChecks,
  evaluateStepHygieneChecks: () => getChecks().evaluateStepHygieneChecks,
  evaluateStepSweepChecks: () => getChecks().evaluateStepSweepChecks,
  queryEncyclopediaKnownTraps: () => getDelegation().queryEncyclopediaKnownTraps,
  compileIrOpsToAnirPlan: () => getIrEmit().compileIrOpsToAnirPlan,
  validateIrOpsDryRunInMemory: () => getIrDryrun().validateIrOpsDryRunInMemory,
  compilePlanToAnir: () => getPlanCompile().compilePlanToAnir,
  extractCallArgKeys: () => getLintHelpers().extractCallArgKeys,
  resolveMcpToolSchema: () => getLintHelpers().resolveMcpToolSchema,
  extractNodeScriptTargets: () => getLintHelpers().extractNodeScriptTargets,
  runAnirV4CcplanLinter: () => getLinter().runAnirV4CcplanLinter,
  auditBlueprintPreflight: () => getPreflight().auditBlueprintPreflight,
  normalisePlanBritishEnglish: () => getDelegation().normalisePlanBritishEnglish,
  queryEncyclopediaPreFlight: () => getDelegation().queryEncyclopediaPreFlight
};
const compilerDescriptors = {};
for (const [key, getterFn] of Object.entries(getterSpecs)) {
  let overrideVal;
  let hasOverride = false;
  compilerDescriptors[key] = {
    get: () => (hasOverride ? overrideVal : getterFn()),
    set: (val) => { overrideVal = val; hasOverride = true; },
    enumerable: true,
    configurable: true
  };
}
Object.defineProperties(compilerExports, compilerDescriptors);

module.exports = compilerExports;
