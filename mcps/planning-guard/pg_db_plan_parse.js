/**
 * planning-guard v7.0.1 - Plan Markdown & Op Parser (pg_db_plan_parse.js)
 * Architecture: Flat 185-File Acyclic DAG (L1 leaf: zero local imports)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

function parseStepDepsTokens(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s || /^(?:none|nil|null|-)$/i.test(s)) return [];
  const out = [];
  const seen = new Set();
  const rx = /(?:^|[\s,;|\[\]])(?:STEP_?|S)?(\d+)\b/gi;
  let m;
  while ((m = rx.exec(s)) !== null) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function parseIsaOpMeta(s) {
  const isaWrapM = s.match(/^\s*(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?\s*$/i);
  if (!isaWrapM) return null;
  const body = isaWrapM[1];
  const specIdx = body.search(/\|SPEC\s*:/i);
  const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
  let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : null;
  const parts = headStr.split('|').map(p => p.trim());
  if (parts.length < 4) return null;
  const rawSeq = parts[0];
  const stepMatch = parts[1].match(/^S?(\d+)$/i);
  const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
  const targetFile = parts[3].replace(/\\/g, '/').trim();
  if (!stepMatch || !verbMatch || !targetFile) return null;

  const stepNum = parseInt(stepMatch[1], 10);
  const normSeq = rawSeq.replace(/^OP_/i, '').trim();
  const opCode = normSeq.includes('.') ? `OP_${normSeq}` : `OP_${stepNum}.${normSeq || '1'}`;
  let anchorText = null;
  let startLine = null;
  let endLine = null;
  let expectedSha256 = null;
  for (let i = 4; i < parts.length; i++) {
    const tok = parts[i];
    if (!tok) continue;
    const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (lineM && startLine === null) {
      startLine = parseInt(lineM[1], 10);
      endLine = lineM[2] ? parseInt(lineM[2], 10) : startLine;
      continue;
    }
    const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
    if (shaM && expectedSha256 === null) {
      expectedSha256 = shaM[1].toLowerCase();
      continue;
    }
    if (i === 4 && anchorText === null) {
      const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
      anchorText = unquoted ? unquoted.replace(/\{\{PIPE\}\}/g, '|') : null;
      continue;
    }
    specText = specText === null ? tok : `${specText} | ${tok}`;
  }
  return {
    opCode,
    stepNum,
    verb: verbMatch[1].toUpperCase(),
    targetFile,
    startLine,
    endLine,
    anchorText,
    expectedSha256,
    specText: specText || null
  };
}

function parseColonOpMeta(s) {
  const colonM = s.match(/^\s*(?:[-*+]\s*)?`?\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?(?:\s+#L(\d+)(?:-L?(\d+))?)?(?:\s*\|(.*))?\]`?\s*$/i);
  if (!colonM) return null;
  const tail = colonM[6] || '';
  const ancM = tail.match(/\bANCHOR\s*:\s*"([^"]*)"/i) || tail.match(/\bANCHOR\s*:\s*([^|\]]+)/i);
  const shaM = tail.match(/\bSHA\s*:\s*([a-f0-9]{6,64})\b/i);
  const specM = tail.match(/\bSPEC\s*:\s*(.+)$/i);
  const rawSpec = specM ? specM[1].trim() : (tail ? tail.trim() : null);
  const cleanSpec = rawSpec
    ? rawSpec
      .replace(/\s*\|\s*SHA\s*:\s*[a-f0-9]{6,64}(?=\s*(?:\||$))/gi, '')
      .replace(/^\s*SHA\s*:\s*[a-f0-9]{6,64}\s*$/i, '')
      .trim()
    : '';
  return {
    opCode: `OP_${colonM[1]}`,
    verb: colonM[2].toUpperCase(),
    targetFile: colonM[3].trim().replace(/\\/g, '/'),
    startLine: colonM[4] ? parseInt(colonM[4], 10) : null,
    endLine: colonM[5] ? parseInt(colonM[5], 10) : (colonM[4] ? parseInt(colonM[4], 10) : null),
    anchorText: ancM ? ancM[1].trim() : null,
    expectedSha256: shaM ? shaM[1].toLowerCase() : null,
    specText: cleanSpec || null
  };
}

function parsePipeOpMeta(s) {
  const pipeM = s.match(/^\s*(?:[-*+]\s*)?`?\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)(?:-L?(\d+))?)?(?:\|SHA:([a-f0-9]{6,64}))?(?:\|([^\]]*))?\]`?\s*$/i);
  if (!pipeM) return null;
  return {
    opCode: `OP_${pipeM[1]}`,
    verb: pipeM[2].toUpperCase(),
    targetFile: pipeM[3].trim().replace(/\\/g, '/'),
    startLine: pipeM[5] ? parseInt(pipeM[5], 10) : null,
    endLine: pipeM[6] ? parseInt(pipeM[6], 10) : (pipeM[5] ? parseInt(pipeM[5], 10) : null),
    anchorText: pipeM[4] ? pipeM[4].trim().replace(/\{\{PIPE\}\}/g, '|') : null,
    expectedSha256: pipeM[7] ? pipeM[7].toLowerCase() : null,
    specText: pipeM[8] ? pipeM[8].trim() : null
  };
}

function parseSummaryOpMeta(s) {
  const summaryM = s.match(/^\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s*:\s*([^\]#]+)(?:#L(\d+)(?:-(\d+))?)?\]$/i);
  if (!summaryM) return null;
  return {
    opCode: `OP_${summaryM[1]}`,
    verb: summaryM[2].toUpperCase(),
    targetFile: summaryM[3].trim().replace(/\\/g, '/'),
    startLine: summaryM[4] ? parseInt(summaryM[4], 10) : null,
    endLine: summaryM[5] ? parseInt(summaryM[5], 10) : (summaryM[4] ? parseInt(summaryM[4], 10) : null),
    anchorText: null,
    expectedSha256: null,
    specText: null
  };
}

function parseOpMeta(rawOpLine) {
  const s = String(rawOpLine || '').trim();
  if (!s) return null;
  return parseIsaOpMeta(s) || parseColonOpMeta(s) || parsePipeOpMeta(s) || parseSummaryOpMeta(s) || null;
}

function createEmptyParsedPlan() {
  return {
    stepsMeta: new Map(),
    opsByStep: new Map(),
    depsByStep: new Map(),
    cmdsByStep: new Map(),
    verifyByStep: new Map(),
    fastVerifyByStep: new Map(),
    contractByStep: new Map(),
    assertByStep: new Map(),
    probeByStep: new Map(),
    hygieneByStep: new Map(),
    sweepByStep: new Map(),
    postCheckByStep: new Map(),
    completeByStep: new Map(),
    waveProgramLine: null,
    planVersion: null
  };
}

function appendParsedDepsForStep(result, stepNum, rawDeps) {
  const nums = parseStepDepsTokens(rawDeps);
  if (nums.length === 0) return;
  if (!result.depsByStep.has(stepNum)) result.depsByStep.set(stepNum, []);
  const existing = result.depsByStep.get(stepNum);
  for (const n of nums) {
    if (!existing.includes(n)) existing.push(n);
  }
}

function parseStepTagLine(line, result) {
  const tagM = line.match(/^\s*\[(VERIFY|CONTRACT|ASSERT|COMPLETE|CMD|PROBE|HYGIENE|SWEEP|POST_CHECK|FAST_VERIFY|DEPS|DEPENDS_ON|DEPENDS)_(\d+)(?:\.(\d+))?\s*:\s*(.+)\]\s*$/i);
  if (!tagM) return false;
  const kind = tagM[1].toUpperCase();
  const sNum = parseInt(tagM[2], 10);
  const body = tagM[4].trim();
  const append = (mapRef) => {
    const prev = mapRef.get(sNum);
    mapRef.set(sNum, prev ? `${prev} | ${body}` : body);
  };
  if (kind === 'VERIFY') result.verifyByStep.set(sNum, body);
  else if (kind === 'FAST_VERIFY') result.fastVerifyByStep.set(sNum, body);
  else if (kind === 'CONTRACT') append(result.contractByStep);
  else if (kind === 'ASSERT') append(result.assertByStep);
  else if (kind === 'PROBE') append(result.probeByStep);
  else if (kind === 'HYGIENE') append(result.hygieneByStep);
  else if (kind === 'SWEEP') append(result.sweepByStep);
  else if (kind === 'POST_CHECK') {
    if (!result.postCheckByStep.has(sNum)) result.postCheckByStep.set(sNum, []);
    result.postCheckByStep.get(sNum).push(body);
  } else if (kind === 'COMPLETE') result.completeByStep.set(sNum, body);
  else if (kind === 'DEPS' || kind === 'DEPENDS_ON' || kind === 'DEPENDS') appendParsedDepsForStep(result, sNum, body);
  else if (kind === 'CMD') {
    if (!result.cmdsByStep.has(sNum)) result.cmdsByStep.set(sNum, []);
    result.cmdsByStep.get(sNum).push(body);
  }
  return true;
}

function parsePlanMarkdownLightweight(mdText, defaultProfile = 'helium') {
  const result = createEmptyParsedPlan();
  if (!mdText || typeof mdText !== 'string') return result;
  const verM = mdText.match(/\[ANIR_PLAN(?:\s+v(4\.[012]|5\.0)|[^\]]*\bVER:\s*(4\.[012]|5\.0))\b/i);
  if (verM) result.planVersion = verM[1] || verM[2];
  const wpM = mdText.match(/\[WAVE_PROGRAM\s*:\s*[^\]]+\]/i);
  if (wpM) result.waveProgramLine = wpM[0];

  const lines = mdText.split(/\r?\n/);
  let inReplace = false;
  let curStep = 1;
  for (const line of lines) {
    if (/^\s*<<<REPLACE\s*$/.test(line)) { inReplace = true; continue; }
    if (/^\s*REPLACE>>>\s*$/.test(line)) { inReplace = false; continue; }
    if (inReplace) continue;

    const stM = line.match(/^\s*\[STEP_(\d+)\s*([|:])\s*([^\]]+)\]/i);
    if (stM) {
      curStep = parseInt(stM[1], 10);
      const delim = stM[2];
      const body = stM[3];
      const modelM = body.match(/\bMODEL:\s*([A-Z_]+)/i);
      const titleM = body.match(/\bTITLE:\s*(.+?)(?=\s*\||$)/i);
      const depsM = body.match(/\b(?:DEPS|DEPENDS_ON|DEPENDS)\s*:\s*([^|\]]+)/i);
      if (depsM) appendParsedDepsForStep(result, curStep, depsM[1]);
      let title = titleM ? titleM[1].trim() : '';
      if (!title && delim === ':') {
        const rawColonTitle = body.split('|')[0].trim();
        if (rawColonTitle && !/^(?:MODEL|DEPS|DEPENDS_ON|DEPENDS|TITLE)\s*:/i.test(rawColonTitle)) {
          title = rawColonTitle;
        }
      }
      result.stepsMeta.set(curStep, {
        stepNum: curStep,
        modelTier: modelM ? modelM[1].toUpperCase() : (defaultProfile === 'neon_high' ? 'NEON_HIGH' : 'HELIUM_HIGH'),
        title: title || `Step ${curStep}`
      });
      continue;
    }

    const opParsed = parseOpMeta(line);
    if (opParsed) {
      const sNumMatch = opParsed.opCode.match(/^OP_(\d+)/);
      const sNum = Number.isFinite(opParsed.stepNum)
        ? opParsed.stepNum
        : (sNumMatch ? parseInt(sNumMatch[1], 10) : curStep);
      if (!result.opsByStep.has(sNum)) result.opsByStep.set(sNum, []);
      result.opsByStep.get(sNum).push(opParsed);
      continue;
    }
    parseStepTagLine(line, result);
  }
  return result;
}

module.exports = {
  parseStepDepsTokens,
  parseOpMeta,
  parsePlanMarkdownLightweight
};
