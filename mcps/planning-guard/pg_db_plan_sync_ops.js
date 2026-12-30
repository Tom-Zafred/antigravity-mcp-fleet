/**
 * planning-guard v7.0.1 - Plan Sync Step/Op/Dep Persistence (pg_db_plan_sync_ops.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, node:crypto, node:zlib, ./pg_state, ./pg_db_core, ./pg_db_plan_parse, ./pg_db_plan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbPlanParse = require('./pg_db_plan_parse');
const pgDbPlanNorm = require('./pg_db_plan_norm');

const { sanitiseAscii, addColumnIfMissing } = pgDbCore;
const { parseOpMeta } = pgDbPlanParse;
const { collectCompanionsForStep } = pgDbPlanNorm;

function loadPlanTextFromDisk(planPath, workspaceRoot) {
  if (!planPath) return '';
  const diskP = typeof pgState.resolvePlanDiskPath === 'function'
    ? pgState.resolvePlanDiskPath(planPath, workspaceRoot)
    : (path.isAbsolute(planPath) ? planPath : path.resolve(workspaceRoot || '.', planPath));
  if (diskP && fs.existsSync(diskP)) {
    try {
      return fs.readFileSync(diskP, 'utf8');
    } catch (readErr) {
      void readErr;
    }
  }
  return '';
}

function persistCompiledPatchBlobs(db, compiledPatches, nowIso) {
  const insBlob = db.prepare(`
    INSERT OR IGNORE INTO ir_blobs (blob_hash, encoding, raw_bytes, payload, created_at)
    VALUES (?, 'zlib', ?, ?, ?)
  `);
  const patchMetaByStepOp = new Map();
  const patchMetaByStepFile = new Map();
  let blobCount = 0;
  for (const p of compiledPatches) {
    if (!p || typeof p !== 'object') continue;
    const pStepNum = Number(p.stepNum) || 1;
    const pJson = Buffer.from(JSON.stringify(p), 'utf8');
    const blobHash = crypto.createHash('sha256').update(pJson).digest('hex');
    const compressed = zlib.deflateSync(pJson);
    insBlob.run(blobHash, pJson.length, compressed, nowIso);
    blobCount++;
    const sliceSha = p.expectedSha256 || (typeof p.targetSlice === 'string'
      ? crypto.createHash('sha256').update(p.targetSlice, 'utf8').digest('hex').slice(0, 12)
      : null);
    const metaObj = { expectedSha256: sliceSha, patchBlobHash: blobHash };
    if (p.opId) {
      patchMetaByStepOp.set(`${pStepNum}:${String(p.opId).toUpperCase()}`, metaObj);
    }
    if (p.relFile) {
      const normRel = String(p.relFile).replace(/\\/g, '/').toLowerCase();
      if (!patchMetaByStepFile.has(`${pStepNum}:${normRel}`)) {
        patchMetaByStepFile.set(`${pStepNum}:${normRel}`, metaObj);
      }
    }
  }
  return { blobCount, patchMetaByStepOp, patchMetaByStepFile };
}

function buildStepGuardFields(planObj, parsed, sNum) {
  const verifyCmd = (planObj.verify_cmd_by_step && planObj.verify_cmd_by_step[sNum]) || parsed.verifyByStep.get(sNum) || null;
  const fastVerifyCmd = (planObj.step_fast_verify && planObj.step_fast_verify[sNum]) || parsed.fastVerifyByStep.get(sNum) || null;
  const contractText = (planObj.step_contracts && planObj.step_contracts[sNum]) || parsed.contractByStep.get(sNum) || null;
  const rawAssertVal = (planObj.step_asserts && planObj.step_asserts[sNum]) || parsed.assertByStep.get(sNum) || null;
  const assertText = Array.isArray(rawAssertVal)
    ? rawAssertVal.map(v => String(v || '').trim()).filter(Boolean).join(' | ') || null
    : rawAssertVal;
  const probeArr = (planObj.step_probes && planObj.step_probes[sNum]) || null;
  const probeText = Array.isArray(probeArr) ? probeArr.join(' | ') : (parsed.probeByStep.get(sNum) || null);
  const hygieneArr = (planObj.step_hygiene && planObj.step_hygiene[sNum]) || null;
  const hygieneText = Array.isArray(hygieneArr)
    ? hygieneArr.map(h => (h && h.raw) || String(h || '')).filter(Boolean).join(' | ')
    : (parsed.hygieneByStep.get(sNum) || null);
  const sweepArr = (planObj.step_sweeps && planObj.step_sweeps[sNum]) || null;
  const sweepText = Array.isArray(sweepArr)
    ? sweepArr.map(sw => (sw && sw.raw) || String(sw || '')).filter(Boolean).join(' | ')
    : (parsed.sweepByStep.get(sNum) || null);
  const completeFlags = (planObj.step_complete_flags && planObj.step_complete_flags[sNum]) || parsed.completeByStep.get(sNum) || null;
  const rawStepCmds = (planObj.step_cmds && planObj.step_cmds[sNum]) || parsed.cmdsByStep.get(sNum) || [];
  const stepCmds = (Array.isArray(rawStepCmds) ? rawStepCmds : [rawStepCmds])
    .map(c => (typeof c === 'string' ? c : String((c && c.cmd) || '')).trim())
    .filter(Boolean);
  const cmdsJson = stepCmds.length > 0 ? JSON.stringify(stepCmds.map(c => sanitiseAscii(c))) : null;
  const postCheckArr = (planObj.step_post_checks && planObj.step_post_checks[sNum]) || parsed.postCheckByStep.get(sNum) || null;
  const postChecksJson = (Array.isArray(postCheckArr) && postCheckArr.length > 0)
    ? JSON.stringify(postCheckArr.map(pc => (pc && typeof pc === 'object') ? pc : { stepNum: sNum, raw: sanitiseAscii(String(pc || '')) }))
    : null;
  return {
    verifyCmd,
    fastVerifyCmd,
    contractText,
    assertText,
    probeText,
    hygieneText,
    sweepText,
    completeFlags,
    stepCmds,
    cmdsJson,
    postChecksJson
  };
}

function persistStepOpsAndCompanions(params) {
  const {
    programId, sNum, stepId, stepStatus, parsed, irOpsByStep, planObj,
    stepCmds, patchMetaByStepOp, patchMetaByStepFile, insOp, insComp
  } = params;
  let opsList = parsed.opsByStep.get(sNum) || [];
  if (opsList.length === 0 && irOpsByStep.has(sNum)) {
    opsList = irOpsByStep.get(sNum);
  }
  if (opsList.length === 0 && planObj.anir_ops_by_step && Array.isArray(planObj.anir_ops_by_step[sNum])) {
    opsList = planObj.anir_ops_by_step[sNum].map(parseOpMeta).filter(Boolean);
  }
  const seenOpIds = new Set();
  const insertedOps = [];
  let opCount = 0;
  for (let oi = 0; oi < opsList.length; oi++) {
    const op = opsList[oi];
    const opCode = op.opCode || `OP_${sNum}.${oi + 1}`;
    let opId = `${stepId}:${opCode}`;
    if (seenOpIds.has(opId)) opId = `${opId}#${oi + 1}`;
    seenOpIds.add(opId);
    const normOpFile = String(op.targetFile || '').replace(/\\/g, '/').toLowerCase();
    const patchMeta = patchMetaByStepOp.get(`${sNum}:${opCode.toUpperCase()}`) ||
      patchMetaByStepFile.get(`${sNum}:${normOpFile}`) || null;
    const opExpectedSha = op.expectedSha256 || (patchMeta && patchMeta.expectedSha256) || null;
    const patchBlobHash = (patchMeta && patchMeta.patchBlobHash) || null;
    insOp.run(
      opId, stepId, programId, opCode, op.verb || 'EDIT', op.targetFile,
      op.startLine || null, op.endLine || null,
      op.anchorText ? sanitiseAscii(op.anchorText) : null,
      op.specText ? sanitiseAscii(op.specText) : null,
      opExpectedSha, patchBlobHash, stepStatus
    );
    insertedOps.push({ opId, stepNum: sNum, targetFile: op.targetFile, specText: op.specText || '' });
    opCount++;
  }
  const comps = collectCompanionsForStep(opsList, stepCmds);
  let companionCount = 0;
  for (const c of comps) {
    const compId = `${stepId}:${crypto.createHash('sha1').update(c.companionFile.toLowerCase()).digest('hex').slice(0, 10)}`;
    insComp.run(compId, stepId, programId, c.companionFile, c.companionKind, c.sourceFile);
    companionCount++;
  }
  return { insertedOps, opCount, companionCount };
}

function persistStepsAndOps(db, ctx) {
  const {
    programId, activeWaveId, totalSteps, plannedStepsArr, parsed, irOpsByStep,
    planObj, profile, completedMap, patchMetaByStepOp, patchMetaByStepFile
  } = ctx;
  addColumnIfMissing(db, 'steps', 'cmds_json', 'TEXT');
  addColumnIfMissing(db, 'steps', 'post_checks_json', 'TEXT');
  const insStep = db.prepare(`
    INSERT INTO steps (
      step_id, wave_id, program_id, step_num, title, model_tier, status,
      require_receipt, tree_hash_after, verify_cmd, fast_verify_cmd, contract_text,
      assert_text, probe_text, hygiene_text, sweep_text, complete_flags_json,
      cmds_json, post_checks_json, is_stale, stale_reason, summary, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
  `);
  const insOp = db.prepare(`
    INSERT INTO ops (
      op_id, step_id, program_id, op_code, verb, target_file, start_line, end_line,
      anchor_text, spec_text, expected_sha256, patch_blob_hash, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insComp = db.prepare(`
    INSERT OR IGNORE INTO step_companions (companion_id, step_id, program_id, companion_file, companion_kind, source_file)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  let stepCount = 0;
  let opCount = 0;
  let companionCount = 0;
  const insertedOps = [];
  for (let sNum = 1; sNum <= totalSteps; sNum++) {
    const stepId = `${activeWaveId}:S${sNum}`;
    const meta = parsed.stepsMeta.get(sNum) || {};
    const stepLineText = plannedStepsArr[sNum - 1] || '';
    const modelM = String(stepLineText).match(/\bMODEL:\s*([A-Z_]+)/i);
    const titleM = String(stepLineText).match(/\bTITLE:\s*(.+?)(?=\s*\||$)/i);
    const modelTier = meta.modelTier || (modelM ? modelM[1].toUpperCase() : (profile === 'neon_high' ? 'NEON_HIGH' : 'HELIUM_HIGH'));
    const title = sanitiseAscii(meta.title || (titleM ? titleM[1].trim() : (stepLineText || `Step ${sNum}`))).slice(0, 320);
    const doneRec = completedMap.get(sNum);
    const stepStatus = doneRec
      ? (String(doneRec.status || 'COMPLETED').toUpperCase() === 'FAILED' ? 'FAILED' : 'COMPLETED')
      : 'PENDING';
    const g = buildStepGuardFields(planObj, parsed, sNum);
    insStep.run(
      stepId, activeWaveId, programId, sNum, title, modelTier, stepStatus,
      g.verifyCmd ? 1 : 0, (doneRec && doneRec.working_tree_hash) || null,
      g.verifyCmd ? sanitiseAscii(g.verifyCmd) : null,
      g.fastVerifyCmd ? sanitiseAscii(g.fastVerifyCmd) : null,
      g.contractText ? sanitiseAscii(g.contractText) : null,
      g.assertText ? sanitiseAscii(g.assertText) : null,
      g.probeText ? sanitiseAscii(g.probeText) : null,
      g.hygieneText ? sanitiseAscii(g.hygieneText) : null,
      g.sweepText ? sanitiseAscii(g.sweepText) : null,
      g.completeFlags ? JSON.stringify(g.completeFlags) : null,
      g.cmdsJson, g.postChecksJson,
      doneRec && doneRec.summary ? sanitiseAscii(doneRec.summary) : null,
      doneRec && doneRec.completed_at ? doneRec.completed_at : null
    );
    stepCount++;
    const opRes = persistStepOpsAndCompanions({
      programId, sNum, stepId, stepStatus, parsed, irOpsByStep, planObj,
      stepCmds: g.stepCmds, patchMetaByStepOp, patchMetaByStepFile, insOp, insComp
    });
    opCount += opRes.opCount;
    companionCount += opRes.companionCount;
    for (const io of opRes.insertedOps) insertedOps.push(io);
  }
  return { stepCount, opCount, companionCount, insertedOps };
}

function persistStepDependencies(db, activeWaveId, totalSteps, mergedDepsByStep) {
  let depCount = 0;
  const cycleBlockedEdges = [];
  const insDep = db.prepare('INSERT OR IGNORE INTO step_deps (step_id, depends_on_step_id) VALUES (?, ?)');
  for (const [sNum, depNums] of mergedDepsByStep.entries()) {
    if (sNum < 1 || sNum > totalSteps) continue;
    const stepId = `${activeWaveId}:S${sNum}`;
    for (const depNum of depNums) {
      if (depNum < 1 || depNum > totalSteps || depNum === sNum) continue;
      const depStepId = `${activeWaveId}:S${depNum}`;
      try {
        const depRes = insDep.run(stepId, depStepId);
        depCount += Number(depRes && depRes.changes) || 0;
      } catch (depErr) {
        const depMsg = String((depErr && depErr.message) || depErr);
        if (/ERR_KERNEL_DAG_CYCLE/i.test(depMsg)) {
          cycleBlockedEdges.push({
            stepNum: sNum, dependsOnStepNum: depNum, stepId, dependsOnStepId: depStepId, reason: depMsg
          });
        } else {
          throw depErr;
        }
      }
    }
  }
  const cycleBlocked = cycleBlockedEdges.length > 0
    ? { blocked: true, count: cycleBlockedEdges.length, code: 'ERR_KERNEL_DAG_CYCLE', edges: cycleBlockedEdges }
    : null;
  return { depCount, cycleBlocked };
}

module.exports = {
  loadPlanTextFromDisk,
  persistCompiledPatchBlobs,
  buildStepGuardFields,
  persistStepOpsAndCompanions,
  persistStepsAndOps,
  persistStepDependencies
};
