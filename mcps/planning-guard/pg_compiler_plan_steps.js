/**
 * planning-guard v7.0.1 - L2 Compiler Plan Step & Directive Parsers (pg_compiler_plan_steps.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { decodePipeAnchorToken, normalizeVerifyCmd } = require('./pg_compiler_tokens');
const { resolveSymbolOrTextAnchor } = require('./pg_compiler_anchors');
const {
  parseHygieneDirective,
  parseSweepDirective,
  inferSweepDirFromStepOps,
  parseNoCollisionDirective,
  parsePostCheckDirective
} = require('./pg_compiler_directives');
const { parseMachineAssertionsFromLine } = require('./pg_compiler_asserts');
const { parseIsaOpLine, parseStepDepsField } = require('./pg_compiler_ir_helpers');

const OP_RX = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?(?:\s+#L(\d+)(?:-L?(\d+))?)?(?:\s*\|(.*))?\]`?\s*$/i;
const OP_PIPE_RX = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)(?:-L?(\d+))?)?(?:\|SHA:([a-f0-9]{6,64}))?(?:\|([^\]]*))?\]`?\s*$/i;

function initCompiledStepBucket() {
  return {
    ops: [],
    anchorErrors: [],
    stepOps: {},
    stepDeps: {},
    stepVerifyCmds: {},
    stepContracts: {},
    stepAsserts: {},
    stepMachineAsserts: {},
    stepCompleteFlags: {},
    stepCmds: {},
    stepCalls: {},
    stepProbes: {},
    stepHygiene: {},
    stepSweeps: {},
    stepPostChecks: {},
    stepFastVerify: {},
    stepNoCollisions: {},
    opMetaList: [],
    explicitOpSteps: new Set(),
    createdByStep: new Map(),
    metaBump: null,
    deferGistSync: false,
    currentStepNum: 1
  };
}

function addStepDepsToBucket(state, sNum, rawDeps) {
  const nums = parseStepDepsField(rawDeps);
  if (nums.length === 0) return;
  if (!state.stepDeps[sNum]) state.stepDeps[sNum] = [];
  for (const n of nums) {
    if (!state.stepDeps[sNum].includes(n)) state.stepDeps[sNum].push(n);
  }
}

function parseCompiledMetaLine(mBody, state) {
  if (/\bDEFER_GIST_SYNC\b/i.test(mBody)) state.deferGistSync = true;
  const bumpM = mBody.match(/\bBUMP\s*(?:=|:|\s)\s*([0-9]+\.[0-9]+\.[0-9]+)\s*->\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
  const modM = mBody.match(/\bMODULE\s*(?:=|:|\s)\s*([^\s|\]]+)/i);
  if (bumpM) {
    state.metaBump = {
      oldVersion: bumpM[1],
      newVersion: bumpM[2],
      module: modM ? modM[1].trim() : (state.metaBump && state.metaBump.module) || null
    };
  } else if (modM && state.metaBump && !state.metaBump.module) {
    state.metaBump.module = modM[1].trim();
  }
}

function parseCompleteStepDirective(body) {
  const vtcM = body.match(/\bverify_tree_change\s*[:=]\s*(true|false)/i);
  const sdcM = body.match(/\bskip_delta_check\s*[:=]\s*(true|false)/i);
  const avM = body.match(/\bauto_verify\s*[:=]\s*(true|false)/i);
  const vcM = body.match(/\bverify_cmd\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/i);
  const rawCompleteVc = vcM ? (vcM[1] !== undefined ? vcM[1].replace(/\\"/g, '"') : vcM[2]) : undefined;
  return {
    raw: body,
    verify_tree_change: vtcM ? vtcM[1].toLowerCase() === 'true' : undefined,
    skip_delta_check: sdcM ? sdcM[1].toLowerCase() === 'true' : undefined,
    auto_verify: avM ? avM[1].toLowerCase() === 'true' : undefined,
    verify_cmd: rawCompleteVc !== undefined ? normalizeVerifyCmd(rawCompleteVc) : undefined
  };
}

function pushStepArrayEntry(mapObj, sNum, item) {
  if (!mapObj[sNum]) mapObj[sNum] = [];
  mapObj[sNum].push(item);
}

function parseCompiledStepDirectiveLine(stTagM, state) {
  const tagKind = stTagM[1].toUpperCase();
  const sNum = parseInt(stTagM[2], 10);
  const subId = stTagM[3] ? `${stTagM[2]}.${stTagM[3]}` : stTagM[2];
  const body = stTagM[4].trim();
  if (tagKind === 'VERIFY') state.stepVerifyCmds[sNum] = normalizeVerifyCmd(body);
  else if (tagKind === 'CONTRACT') state.stepContracts[sNum] = state.stepContracts[sNum] ? `${state.stepContracts[sNum]} | ${body}` : body;
  else if (tagKind === 'ASSERT') {
    state.stepAsserts[sNum] = state.stepAsserts[sNum] ? `${state.stepAsserts[sNum]} | ${body}` : body;
    const parsedAsserts = parseMachineAssertionsFromLine(body, sNum);
    if (parsedAsserts.length > 0) {
      if (!state.stepMachineAsserts[sNum]) state.stepMachineAsserts[sNum] = [];
      state.stepMachineAsserts[sNum].push(...parsedAsserts);
    }
  } else if (tagKind === 'CMD') pushStepArrayEntry(state.stepCmds, sNum, { id: subId, cmd: body });
  else if (tagKind === 'CALL') pushStepArrayEntry(state.stepCalls, sNum, { id: subId, raw: body });
  else if (tagKind === 'PROBE') pushStepArrayEntry(state.stepProbes, sNum, body);
  else if (tagKind === 'HYGIENE') pushStepArrayEntry(state.stepHygiene, sNum, parseHygieneDirective(body, sNum));
  else if (tagKind === 'SWEEP') pushStepArrayEntry(state.stepSweeps, sNum, parseSweepDirective(body, sNum));
  else if (tagKind === 'NO_COLLISION') pushStepArrayEntry(state.stepNoCollisions, sNum, parseNoCollisionDirective(body, sNum));
  else if (tagKind === 'POST_CHECK') pushStepArrayEntry(state.stepPostChecks, sNum, parsePostCheckDirective(body, sNum));
  else if (tagKind === 'FAST_VERIFY') state.stepFastVerify[sNum] = normalizeVerifyCmd(body);
  else if (tagKind === 'DEPS' || tagKind === 'DEPENDS_ON' || tagKind === 'DEPENDS') addStepDepsToBucket(state, sNum, body);
  else if (tagKind === 'COMPLETE') state.stepCompleteFlags[sNum] = parseCompleteStepDirective(body);
}

function parseAnirStepHeader(asm, state, ctx) {
  state.currentStepNum = parseInt(asm[1], 10);
  const body = asm[2];
  const depsInlineM = body.match(/\b(?:DEPS|DEPENDS_ON|DEPENDS)\s*:\s*([^|\]]+)/i);
  if (depsInlineM) addStepDepsToBucket(state, state.currentStepNum, depsInlineM[1]);
  const fM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
  if (!/\bFILE:\s*`?([^\s|\]`]+)`?/i.test(body) || !fM) return;
  const opM = body.match(/\bOP:\s*(EDIT|WRITE|CREATE|DELETE)/i);
  const ancM = body.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
  const ancToken = ancM ? decodePipeAnchorToken(ancM[1] ? ancM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : ancM[2]) : null;
  const rawAsmVerb = opM ? opM[1].toUpperCase() : 'EDIT';
  const relFile = fM[1].trim();
  const verb = rawAsmVerb === 'CREATE' ? 'WRITE' : rawAsmVerb;
  const fullPath = ctx.workspaceRoot ? path.resolve(ctx.workspaceRoot, relFile) : path.resolve(relFile);
  if (verb === 'WRITE') {
    const rk = relFile.replace(/\\/g, '/').toLowerCase();
    if (!state.createdByStep.has(rk) || state.currentStepNum < state.createdByStep.get(rk)) {
      state.createdByStep.set(rk, state.currentStepNum);
    }
  }
  let lRange = '';
  if (ancToken) {
    const fc = ctx.getFileContentAtStep(fullPath, state.currentStepNum);
    if (fc !== null) {
      const resolved = resolveSymbolOrTextAnchor(fc, ancToken);
      if (!resolved.found && verb === 'EDIT' && !ctx.executedSteps.has(state.currentStepNum)) {
        state.anchorErrors.push(`ANCHOR "${ancToken}" not found in ${relFile}`);
      } else if (resolved.found) {
        const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length;
        lRange = `:#L${ln}-${ln + 15}`;
      }
    }
  }
  const fOp = `[OP_${state.currentStepNum}.1:${verb}:${relFile}${lRange}]`;
  state.ops.push(fOp);
  pushStepArrayEntry(state.stepOps, state.currentStepNum, fOp);
  if (ancToken) state.stepOps[state.currentStepNum].push(`[ANCHOR: ${relFile} | "${ancToken}"]`);
}

function extractCompiledOpFields(line) {
  const opMatch = line.match(OP_RX);
  const opPipeMatch = !opMatch ? line.match(OP_PIPE_RX) : null;
  const isaOpMatch = (!opMatch && !opPipeMatch) ? parseIsaOpLine(line) : null;
  if (!opMatch && !opPipeMatch && !isaOpMatch) return null;
  if (opMatch) {
    const [, opId, verb, relFile, lStart, lEnd, trailingMeta] = opMatch;
    const beforeSpec = trailingMeta ? trailingMeta.split(/\|\s*SPEC\s*:/i)[0] : '';
    const inlineAncM = beforeSpec.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
    return {
      opId, verb, relFile, lStart, lEnd, trailingMeta,
      inlineAnchor: inlineAncM ? decodePipeAnchorToken(inlineAncM[1] ? inlineAncM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inlineAncM[2]) : null,
      pipeSha: null, explicitStepNum: null
    };
  }
  if (opPipeMatch) {
    const [, opId, verb, relFile, rawAnc, lStart, lEnd, rawSha, trailingMeta] = opPipeMatch;
    return {
      opId, verb, relFile: relFile.trim(), lStart, lEnd, trailingMeta,
      inlineAnchor: rawAnc && rawAnc.trim() ? decodePipeAnchorToken(rawAnc.trim()) : null,
      pipeSha: rawSha ? rawSha.trim().toLowerCase() : null, explicitStepNum: null
    };
  }
  return {
    opId: isaOpMatch.opId, verb: isaOpMatch.verb, relFile: isaOpMatch.relFile,
    lStart: isaOpMatch.startLine !== null ? String(isaOpMatch.startLine) : null,
    lEnd: isaOpMatch.endLine !== null ? String(isaOpMatch.endLine) : null,
    trailingMeta: isaOpMatch.specText, inlineAnchor: isaOpMatch.anchorText,
    pipeSha: isaOpMatch.expectedSha256, explicitStepNum: isaOpMatch.stepNum
  };
}

function validateCompiledEditOpAnchorAndSha(fields, fc, stepIdx, state, ctx) {
  let startNum = fields.lStart ? parseInt(fields.lStart, 10) : null;
  let endNum = fields.lEnd ? parseInt(fields.lEnd, 10) : startNum;
  const fcLines = fc.split(/\r?\n/);
  if (startNum && (startNum > fcLines.length || (endNum && endNum > fcLines.length + 50))) {
    state.anchorErrors.push(`OP_${fields.opId} #L${startNum}-${endNum} exceeds ${fields.relFile} (${fcLines.length} lines)`);
  }
  if (fields.inlineAnchor) {
    const resolved = resolveSymbolOrTextAnchor(fc, fields.inlineAnchor);
    if (!resolved.found) {
      if (!ctx.executedSteps.has(state.currentStepNum) && !ctx.isFileInFlightMutated(fields.relFile)) {
        state.anchorErrors.push(`ANCHOR "${fields.inlineAnchor}" not found in ${fields.relFile}`);
      }
    } else if (!startNum) {
      startNum = fc.slice(0, resolved.pos).split(/\r?\n/).length;
      endNum = startNum + 15;
    }
  }
  if (fields.pipeSha && startNum && endNum && endNum >= startNum && !ctx.isFileInFlightMutated(fields.relFile)) {
    const sliceStr = fcLines.slice(startNum - 1, endNum).join('\n');
    const actualSha = crypto.createHash('sha256').update(sliceStr, 'utf8').digest('hex');
    if (!actualSha.startsWith(fields.pipeSha)) {
      state.anchorErrors.push(`OP_${fields.opId} SHA mismatch in ${fields.relFile} #L${startNum}-${endNum} (expected ${fields.pipeSha}, got ${actualSha.slice(0, fields.pipeSha.length)})`);
    }
  }
  return { startNum, endNum };
}

function resolveCompiledOpAnchorsAndTargets(fields, state, ctx) {
  const stepIdx = fields.explicitStepNum || parseInt(fields.opId.split('.')[0], 10) || state.currentStepNum;
  const rawOpVerb = fields.verb.toUpperCase();
  const verb = rawOpVerb === 'CREATE' ? 'WRITE' : rawOpVerb;
  state.explicitOpSteps.add(stepIdx);
  if (verb === 'WRITE') {
    const rk = fields.relFile.replace(/\\/g, '/').toLowerCase();
    if (!state.createdByStep.has(rk) || stepIdx < state.createdByStep.get(rk)) state.createdByStep.set(rk, stepIdx);
  }
  const fullPath = ctx.workspaceRoot ? path.resolve(ctx.workspaceRoot, fields.relFile) : path.resolve(fields.relFile);
  let startNum = fields.lStart ? parseInt(fields.lStart, 10) : null;
  let endNum = fields.lEnd ? parseInt(fields.lEnd, 10) : startNum;
  const fc = ctx.getFileContentAtStep(fullPath, stepIdx);
  if (!ctx.executedSteps.has(stepIdx) && verb === 'EDIT' && fc !== null) {
    const checked = validateCompiledEditOpAnchorAndSha(fields, fc, stepIdx, state, ctx);
    startNum = checked.startNum;
    endNum = checked.endNum;
  }
  const formattedOp = `[OP_${fields.opId}:${verb}:${fields.relFile}${startNum ? `:#L${startNum}-${endNum}` : ''}]`;
  state.ops.push(formattedOp);
  pushStepArrayEntry(state.stepOps, stepIdx, formattedOp);
  if (fields.inlineAnchor) state.stepOps[stepIdx].push(`[ANCHOR: ${fields.relFile} | "${fields.inlineAnchor}"]`);
  const relNorm = fields.relFile.replace(/\\/g, '/').toLowerCase();
  const opKey = `OP_${String(fields.opId).toUpperCase()}`;
  const hasReplace = (ctx.patches || []).some(p => {
    if (p.stepNum !== stepIdx) return false;
    if (p.opId) return String(p.opId).toUpperCase().replace(/^(?!OP_)/, 'OP_') === opKey;
    return String(p.relFile || '').replace(/\\/g, '/').toLowerCase() === relNorm;
  });
  const rawTrail = String(fields.trailingMeta || '');
  const specMatch = rawTrail.match(/(?:^|\|)\s*SPEC\s*:\s*([^|]+)/i);
  const specText = specMatch ? specMatch[1].trim() : rawTrail.trim();
  state.opMetaList.push({
    opId: `OP_${fields.opId}`,
    stepNum: stepIdx,
    verb,
    relFile: fields.relFile,
    startNum,
    endNum,
    lineSpan: (startNum && endNum && endNum >= startNum) ? (endNum - startNum + 1) : 0,
    hasAnchor: Boolean(fields.inlineAnchor),
    hasReplace,
    specText,
    allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(rawTrail),
    executed: ctx.executedSteps.has(stepIdx)
  });
}

function parseTargetAnchorLine(ancMatch, state, ctx) {
  const [, rawAnchorStr, relFile] = ancMatch;
  const anchorStr = decodePipeAnchorToken(rawAnchorStr);
  const fullPath = ctx.workspaceRoot ? path.resolve(ctx.workspaceRoot, relFile) : path.resolve(relFile);
  let resolvedRange = '';
  const fc = ctx.getFileContentAtStep(fullPath, state.currentStepNum);
  if (fc !== null) {
    const resolved = resolveSymbolOrTextAnchor(fc, anchorStr);
    if (!resolved.found && !ctx.executedSteps.has(state.currentStepNum)) {
      state.anchorErrors.push(`TARGET_ANCHOR "${anchorStr}" not found in ${relFile}`);
    } else if (resolved.found) {
      const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length;
      resolvedRange = `:#L${ln}-${ln + 15}`;
    }
  }
  if (!state.stepOps[state.currentStepNum]) state.stepOps[state.currentStepNum] = [];
  if (resolvedRange) {
    const barePrefix = `:${relFile}]`;
    for (let k = 0; k < state.stepOps[state.currentStepNum].length; k++) {
      if (state.stepOps[state.currentStepNum][k].endsWith(barePrefix)) {
        state.stepOps[state.currentStepNum][k] = state.stepOps[state.currentStepNum][k].slice(0, -1) + resolvedRange + ']';
      }
    }
    for (let k = 0; k < state.ops.length; k++) {
      if (state.ops[k].endsWith(barePrefix)) state.ops[k] = state.ops[k].slice(0, -1) + resolvedRange + ']';
    }
  }
  state.stepOps[state.currentStepNum].push(`[ANCHOR: ${relFile} | "${anchorStr}"]`);
  const relNorm = relFile.replace(/\\/g, '/').toLowerCase();
  for (const om of state.opMetaList) {
    if (om.stepNum === state.currentStepNum && om.relFile.replace(/\\/g, '/').toLowerCase() === relNorm) om.hasAnchor = true;
  }
}

function finaliseCompiledStepDirectives(state) {
  for (const [sNumStr, swArr] of Object.entries(state.stepSweeps)) {
    if (!Array.isArray(swArr) || swArr.length === 0) continue;
    const sNumInt = parseInt(sNumStr, 10);
    const stepOpFiles = state.opMetaList
      .filter(o => o && o.stepNum === sNumInt && o.verb !== 'DELETE' && o.relFile)
      .map(o => ({ verb: o.verb, file: o.relFile }));
    const inferredDir = inferSweepDirFromStepOps(stepOpFiles);
    if (!inferredDir) continue;
    for (const swRule of swArr) {
      if (swRule && !swRule.hasExplicitDir) swRule.dir = inferredDir;
    }
  }
  const editableUnexecOps = state.opMetaList.filter(o => o.verb === 'EDIT' && !o.executed);
  return {
    compiledOps: editableUnexecOps.filter(o => o.hasReplace).length,
    totalEditableOps: editableUnexecOps.length
  };
}

module.exports = {
  initCompiledStepBucket,
  parseCompiledMetaLine,
  parseCompiledStepDirectiveLine,
  parseAnirStepHeader,
  extractCompiledOpFields,
  resolveCompiledOpAnchorsAndTargets,
  parseTargetAnchorLine,
  finaliseCompiledStepDirectives
};
