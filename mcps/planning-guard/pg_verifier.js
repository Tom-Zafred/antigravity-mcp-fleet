/**
 * planning-guard v7.0.1 - L1 Deterministic Blueprint & Patch Verifier Facade (pg_verifier.js)
 * Architecture: Flat 185-File Acyclic DAG (pure re-exporting facade over 15 pg_verifier_* modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

let _buffers = null;
let _directives = null;
let _postcheck = null;
let _hygieneSpan = null;
let _probes = null;
let _blueprint = null;

function getBuffers() { if (!_buffers) _buffers = require('./pg_verifier_buffers'); return _buffers; }
function getDirectives() { if (!_directives) _directives = require('./pg_verifier_directives'); return _directives; }
function getPostcheck() { if (!_postcheck) _postcheck = require('./pg_verifier_postcheck'); return _postcheck; }
function getHygieneSpan() { if (!_hygieneSpan) _hygieneSpan = require('./pg_verifier_hygiene_span'); return _hygieneSpan; }
function getProbes() { if (!_probes) _probes = require('./pg_verifier_probes'); return _probes; }
function getBlueprint() { if (!_blueprint) _blueprint = require('./pg_verifier_blueprint'); return _blueprint; }

const verifierExports = {};
const verifierGetterSpecs = {
  validatePatchedBuffersContracts: () => getBuffers().validatePatchedBuffersContracts,
  validatePatchedBuffersSyntax: () => getBuffers().validatePatchedBuffersSyntax,
  validateHygieneDirectiveStrict: () => getDirectives().validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict: () => getDirectives().validateSweepDirectiveStrict,
  validatePostCheckDirectiveStrict: () => getPostcheck().validatePostCheckDirectiveStrict,
  validateVerifyCmdSafe: () => getDirectives().validateVerifyCmdSafe,
  validateProbeReadOnly: () => getProbes().validateProbeReadOnly,
  checkTargetFileHygienePreflight: () => getHygieneSpan().checkTargetFileHygienePreflight,
  verifyOpSpanCoverage: () => getHygieneSpan().verifyOpSpanCoverage,
  probeBaselineVerifyCommands: () => getProbes().probeBaselineVerifyCommands,
  detectStrictAutoCcplanMode: () => getPostcheck().detectStrictAutoCcplanMode,
  verifyBlueprintDeterministic: () => getBlueprint().verifyBlueprintDeterministic
};
const verifierDescriptors = {};
for (const [key, getterFn] of Object.entries(verifierGetterSpecs)) {
  let overrideVal;
  let hasOverride = false;
  verifierDescriptors[key] = {
    get: () => (hasOverride ? overrideVal : getterFn()),
    set: (val) => { overrideVal = val; hasOverride = true; },
    enumerable: true,
    configurable: true
  };
}
Object.defineProperties(verifierExports, verifierDescriptors);

module.exports = verifierExports;
