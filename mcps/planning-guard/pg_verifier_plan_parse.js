/**
 * planning-guard v7.0.1 - Verifier Plan Structure Parser (pg_verifier_plan_parse.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_verifier_tokens only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { parseStepDepsTokensVerifier, decodePipeAnchorToken } = require('./pg_verifier_tokens');

function createStepBucket(stepNum, header) {
  return {
    stepNum,
    header,
    deps: [],
    invalidDeps: [],
    ops: [],
    cmds: [],
    hygiene: [],
    sweeps: [],
    postChecks: [],
    verifyCmds: [],
    probes: []
  };
}

function parseIsaOpLine(line, bucket, steps, planLine) {
  const isaWrapM = line.match(/^(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?$/i);
  if (!isaWrapM) return false;
  const body = isaWrapM[1];
  const specIdx = body.search(/\|SPEC\s*:/i);
  const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
  let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : '';
  const parts = headStr.split('|').map(p => p.trim());
  if (parts.length < 4) return false;
  const stepMatch = parts[1].match(/^S?(\d+)$/i);
  const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
  const relFile = parts[3].replace(/\\/g, '/').trim();
  if (!stepMatch || !verbMatch || !relFile) return false;
  const targetStepNum = Number(stepMatch[1]);
  const targetBucket = steps.get(targetStepNum) || bucket;
  const normSeq = parts[0].replace(/^OP_/i, '').trim();
  const opId = normSeq.includes('.') ? `OP_${normSeq}` : `OP_${targetStepNum}.${normSeq || '1'}`;
  let anchor = null;
  let startLine = null;
  let endLine = null;
  let shaPrefix = null;
  for (let j = 4; j < parts.length; j++) {
    const tok = parts[j];
    if (!tok) continue;
    const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (lineM && startLine === null) {
      startLine = Number(lineM[1]);
      endLine = lineM[2] ? Number(lineM[2]) : startLine;
      continue;
    }
    const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
    if (shaM && shaPrefix === null) {
      shaPrefix = shaM[1].toLowerCase();
      continue;
    }
    if (/^OCCURRENCE\s*[:=]\s*ALL$/i.test(tok)) continue;
    if (j === 4 && anchor === null) {
      const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
      anchor = unquoted ? decodePipeAnchorToken(unquoted) : null;
      continue;
    }
    specText = specText ? `${specText} | ${tok}` : tok;
  }
  const rawVerb = verbMatch[1].toUpperCase();
  targetBucket.ops.push({
    opId,
    verb: rawVerb === 'CREATE' ? 'WRITE' : rawVerb,
    file: relFile,
    anchor,
    startLine,
    endLine,
    shaPrefix,
    spec: specText,
    occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
    allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
    planLine
  });
  return true;
}

function parseClassicOrPipeOpLine(line, bucket, planLine) {
  const opV41 = line.match(/^\[(OP_\d+\.\d+):\s+(EDIT|WRITE|CREATE|DELETE)\s+([^\s\]|]+)(?:\s+#L(\d+)-L(\d+))?(.*)$/i);
  if (opV41) {
    const rest = opV41[6] || '';
    const anchorM = rest.match(/\|\s*ANCHOR:\s*"((?:\\.|[^"])*)"/i);
    const specM = rest.match(/\|\s*SPEC:\s*(.+?)\]$/i);
    const rawVerb = opV41[2].toUpperCase();
    bucket.ops.push({
      opId: opV41[1],
      verb: rawVerb === 'CREATE' ? 'WRITE' : rawVerb,
      file: opV41[3].replace(/\\/g, '/'),
      startLine: opV41[4] ? Number(opV41[4]) : null,
      endLine: opV41[5] ? Number(opV41[5]) : null,
      anchor: anchorM ? decodePipeAnchorToken(anchorM[1].replace(/\\"/g, '"')) : null,
      spec: specM ? specM[1] : rest,
      occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
      allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
      planLine
    });
    return true;
  }
  const opV42 = line.match(/^\[(OP_\d+\.\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)-(\d+))?(?:\|SHA:([a-f0-9]{6,64}))?.*\]$/i);
  if (opV42) {
    const rawVerb = opV42[2].toUpperCase();
    bucket.ops.push({
      opId: opV42[1],
      verb: rawVerb === 'CREATE' ? 'WRITE' : rawVerb,
      file: opV42[3].trim().replace(/\\/g, '/'),
      anchor: opV42[4] ? decodePipeAnchorToken(opV42[4].trim()) : null,
      startLine: opV42[5] ? Number(opV42[5]) : null,
      endLine: opV42[6] ? Number(opV42[6]) : null,
      shaPrefix: opV42[7] ? opV42[7].toLowerCase() : null,
      spec: '',
      occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
      allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
      planLine
    });
    return true;
  }
  return false;
}

function parsePlanStepMetaLine(line, curStep, bucket, steps, planLine) {
  const depsTagM = line.match(/^\[(?:DEPS|DEPENDS_ON|DEPENDS)_(\d+)\s*:\s*(.+)\]$/i);
  if (depsTagM) {
    parseStepDepsTokensVerifier(depsTagM[2], steps.get(Number(depsTagM[1])) || bucket);
    return true;
  }
  const cmdM = line.match(/^\[CMD_(\d+(?:\.\d+)?)\s*[:|]\s*(.+)\]$/i);
  if (cmdM) {
    bucket.cmds.push({ cmdId: `CMD_${cmdM[1]}`, cmd: cmdM[2].trim(), planLine });
    return true;
  }
  const hygM = line.match(/^\[HYGIENE_(\d+)\s*:\s*(.+)\]$/i);
  if (hygM) {
    bucket.hygiene.push({ stepNum: Number(hygM[1]), raw: hygM[2].trim(), planLine });
    return true;
  }
  const swpM = line.match(/^\[SWEEP_(\d+)\s*:\s*(.+)\]$/i);
  if (swpM) {
    bucket.sweeps.push({ stepNum: Number(swpM[1]), raw: swpM[2].trim(), planLine });
    return true;
  }
  const pcM = line.match(/^\[POST_CHECK_(\d+)(?:\.\d+)?\s*:\s*(.+)\]$/i);
  if (pcM) {
    bucket.postChecks.push({ stepNum: Number(pcM[1]), raw: pcM[2].trim(), planLine });
    return true;
  }
  const verM = line.match(/^(?:[-*+]\s*)?`?\[VERIFY(?:_(\d+))?\s*:\s*(.+)\]`?$/i);
  if (verM) {
    const cleaned = verM[2].trim().replace(/^VERIFY_CMD:\s*/i, '').replace(/\s*\|\s*EXPECT:.*$/i, '').trim();
    bucket.verifyCmds.push({ stepNum: verM[1] ? Number(verM[1]) : curStep, cmd: cleaned, planLine });
    return true;
  }
  const prbM = line.match(/^\[PROBE_(\d+)\s*:\s*(.+)\]$/i);
  if (prbM) {
    bucket.probes.push({ stepNum: Number(prbM[1]), cmd: prbM[2].trim(), planLine });
    return true;
  }
  return false;
}

function parsePlanStructure(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const steps = new Map();
  let curStep = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const stepM = line.match(/^\[STEP_(\d+)\b([^\]]*)\]/i);
    if (stepM) {
      curStep = Number(stepM[1]);
      if (!steps.has(curStep)) steps.set(curStep, createStepBucket(curStep, line));
      const depsInlineM = stepM[2].match(/\b(?:DEPS|DEPENDS_ON|DEPENDS)\s*:\s*([^|\]]+)/i);
      if (depsInlineM) parseStepDepsTokensVerifier(depsInlineM[1], steps.get(curStep));
      continue;
    }
    if (!curStep) continue;
    const bucket = steps.get(curStep);
    const planLine = i + 1;
    if (parsePlanStepMetaLine(line, curStep, bucket, steps, planLine)) continue;
    if (parseIsaOpLine(line, bucket, steps, planLine)) continue;
    parseClassicOrPipeOpLine(line, bucket, planLine);
  }
  return steps;
}

module.exports = {
  parsePlanStructure
};
