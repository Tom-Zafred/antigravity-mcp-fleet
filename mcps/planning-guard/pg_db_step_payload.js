/**
 * planning-guard v7.0.1 - Step Micro-Payload Hydration (pg_db_step_payload.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:zlib, ./pg_db_core, ./pg_db_conn, ./pg_db_plan_parse, ./pg_db_plan_norm, ./pg_db_plan_view)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const zlib = require('node:zlib');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPlanParse = require('./pg_db_plan_parse');
const pgDbPlanNorm = require('./pg_db_plan_norm');
const pgDbPlanView = require('./pg_db_plan_view');

const {
  closePlansDb,
  resolveLaneOpt,
  computeProgramId,
  computeWorkspaceHash
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { parseOpMeta } = pgDbPlanParse;
const { collectCompanionsForStep } = pgDbPlanNorm;
const { formatMicroPayload } = pgDbPlanView;

function decompressOpPatchBlob(db, blobHash) {
  try {
    const blobRow = db.prepare('SELECT encoding, payload FROM ir_blobs WHERE blob_hash = ?').get(blobHash);
    if (!blobRow || blobRow.payload == null) return null;
    const buf = Buffer.from(blobRow.payload);
    const rawBuf = blobRow.encoding === 'zlib' ? zlib.inflateSync(buf) : buf;
    const parsedBlob = JSON.parse(rawBuf.toString('utf8'));
    if (!parsedBlob || typeof parsedBlob !== 'object') return null;
    const patchPayload = {};
    if (typeof parsedBlob.targetSlice === 'string') patchPayload.targetSlice = parsedBlob.targetSlice;
    if (typeof parsedBlob.replacement === 'string') patchPayload.replacement = parsedBlob.replacement;
    if (typeof parsedBlob.content === 'string') patchPayload.content = parsedBlob.content;
    return Object.keys(patchPayload).length > 0 ? patchPayload : null;
  } catch (err) {
    void err;
    return null;
  }
}

function parsePostChecksJson(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { postChecks: [], postCheckText: null };
  }
  try {
    const parsedPc = JSON.parse(rawJson);
    if (!Array.isArray(parsedPc) || parsedPc.length === 0) {
      return { postChecks: Array.isArray(parsedPc) ? parsedPc : [], postCheckText: null };
    }
    const postCheckText = parsedPc
      .map(pc => (pc && pc.raw) || (pc && pc.kind) || String(pc || ''))
      .filter(Boolean)
      .join(' | ') || null;
    return { postChecks: parsedPc, postCheckText };
  } catch (err) {
    void err;
    return { postChecks: [], postCheckText: null };
  }
}

function queryStepRiskRows(db, workspaceRoot, stepId) {
  try {
    const frsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_risk_stats'").get();
    if (!frsTbl) return [];
    const wsHashForRisk = computeWorkspaceHash(workspaceRoot);
    return db.prepare(`
      SELECT DISTINCT
        frs.target_file,
        frs.rollback_count,
        frs.defect_count,
        frs.retry_count,
        frs.last_defect_severity
      FROM ops o
      JOIN file_risk_stats frs
        ON frs.workspace_hash = ?
       AND LOWER(frs.target_file) = LOWER(
         CASE WHEN SUBSTR(REPLACE(o.target_file, '\\', '/'), 1, 2) = './'
           THEN SUBSTR(REPLACE(o.target_file, '\\', '/'), 3)
           ELSE REPLACE(o.target_file, '\\', '/')
         END
       )
      WHERE o.step_id = ?
        AND (
          frs.rollback_count > 0
          OR (frs.defect_count > 0 AND COALESCE(UPPER(frs.last_defect_severity), 'P1') IN ('P0', 'P1'))
        )
      ORDER BY frs.defect_count DESC, frs.rollback_count DESC, frs.retry_count DESC
      LIMIT 4
    `).all(wsHashForRisk, stepId);
  } catch (err) {
    void err;
    return [];
  }
}

function hydrateSqliteOps(db, opsRows, stepStatus, includePatches) {
  const isDone = String(stepStatus || '').toUpperCase() === 'COMPLETED';
  return opsRows.map(o => {
    const patchPayload = (includePatches && o.patch_blob_hash && !isDone)
      ? decompressOpPatchBlob(db, o.patch_blob_hash)
      : null;
    return {
      opId: o.op_code,
      verb: o.verb,
      targetFile: o.target_file,
      startLine: o.start_line,
      endLine: o.end_line,
      anchor: o.anchor_text,
      spec: o.spec_text,
      expectedSha256: o.expected_sha256 || null,
      patchBlobHash: o.patch_blob_hash || null,
      ...(patchPayload ? { patchPayload } : {})
    };
  });
}

function resolveTargetWaveStepRow(db, programId, sNum, opts) {
  const prog = db.prepare('SELECT active_wave, plan_nonce FROM programs WHERE program_id = ?').get(programId);
  const activeWave = prog ? Number(prog.active_wave || 1) : 1;
  const stateWaveRaw = opts.state && opts.state.plan && opts.state.plan.wave_num;
  const hasOptWave = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
  const hasStateWave = stateWaveRaw !== null && stateWaveRaw !== undefined && String(stateWaveRaw).trim() !== '' && Number.isFinite(Number(stateWaveRaw));
  const targetWave = hasOptWave
    ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
    : (hasStateWave ? Math.max(1, parseInt(stateWaveRaw, 10) || 1) : activeWave);
  const stepRow = db.prepare(`
    SELECT s.*, w.plan_nonce AS wave_plan_nonce FROM steps s
    JOIN waves w ON w.wave_id = s.wave_id
    WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
    LIMIT 1
  `).get(programId, targetWave, sNum);
  return { prog, stepRow };
}

function queryStepMicroFromSqlite(db, workspaceRoot, sNum, opts, expectedPlanNonce) {
  const laneId = resolveLaneOpt(opts, opts.state);
  const programId = computeProgramId(workspaceRoot, laneId);
  const { prog, stepRow } = resolveTargetWaveStepRow(db, programId, sNum, opts);

  const dbPlanNonce = (stepRow && stepRow.wave_plan_nonce) || (prog && prog.plan_nonce) || null;
  if (expectedPlanNonce && dbPlanNonce && String(dbPlanNonce) !== String(expectedPlanNonce)) {
    return { payload: null, sqliteNonceMismatch: true, sqlitePlanNonce: String(dbPlanNonce) };
  }
  if (!stepRow) {
    return { payload: null, sqliteNonceMismatch: false, sqlitePlanNonce: null };
  }
  const opsRows = db.prepare('SELECT * FROM ops WHERE step_id = ? ORDER BY op_code ASC').all(stepRow.step_id);
  const compRows = db.prepare('SELECT companion_file, companion_kind FROM step_companions WHERE step_id = ? ORDER BY companion_file ASC').all(stepRow.step_id);
  let depRows = [];
  try {
    depRows = db.prepare(`
      SELECT s2.step_num FROM step_deps d
      JOIN steps s2 ON s2.step_id = d.depends_on_step_id
      WHERE d.step_id = ?
      ORDER BY s2.step_num ASC
    `).all(stepRow.step_id);
  } catch (depErr) {
    void depErr;
    depRows = [];
  }
  const defectRows = db.prepare(`
    SELECT defect_id, severity, summary, remediation_op_id
    FROM defects
    WHERE program_id = ? AND status = 'OPEN'
    ORDER BY severity ASC, defect_id ASC
    LIMIT 5
  `).all(programId);
  const stepRiskRows = queryStepRiskRows(db, workspaceRoot, stepRow.step_id);
  const { postChecks, postCheckText } = parsePostChecksJson(stepRow.post_checks_json);

  const payload = {
    ok: true,
    source: 'sqlite',
    stepNum: sNum,
    title: stepRow.title,
    modelTier: stepRow.model_tier,
    status: stepRow.status,
    isStale: Number(stepRow.is_stale || 0) === 1,
    staleReason: stepRow.stale_reason || null,
    deps: depRows.map(r => `S${r.step_num}`),
    ops: hydrateSqliteOps(db, opsRows, stepRow.status, opts.includePatches === true),
    companions: compRows.map(c => c.companion_file),
    contractText: stepRow.contract_text || null,
    assertText: stepRow.assert_text || null,
    hygieneText: stepRow.hygiene_text || null,
    postChecks,
    postCheckText,
    verifyCmd: stepRow.verify_cmd || stepRow.fast_verify_cmd || null,
    openDefects: defectRows.map(d => ({
      id: d.defect_id, severity: d.severity, summary: d.summary, remediationOpId: d.remediation_op_id
    })),
    stepRisks: stepRiskRows.map(r => ({
      target_file: r.target_file,
      rollback_count: Number(r.rollback_count || 0),
      defect_count: Number(r.defect_count || 0),
      retry_count: Number(r.retry_count || 0),
      last_defect_severity: r.last_defect_severity || null
    }))
  };
  return { payload, sqliteNonceMismatch: false, sqlitePlanNonce: null };
}

function buildFallbackStepMicroPayload(sNum, opts, nonceInfo) {
  const st = opts.state || null;
  const plan = st && st.plan ? st.plan : null;
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length < sNum) {
    return { ok: false, source: 'none', stepNum: sNum, ops: [], companions: [], verifyCmd: null, openDefects: [], anirText: `[STEP_MICRO S${sNum} | STATUS:NOT_FOUND]` };
  }
  const rawStep = String(plan.steps[sNum - 1] || '');
  const rawOps = (plan.anir_ops_by_step && plan.anir_ops_by_step[sNum]) || [];
  const parsedOps = rawOps.map(parseOpMeta).filter(Boolean).map((o, idx) => ({
    opId: o.opCode || `OP_${sNum}.${idx + 1}`,
    verb: o.verb,
    targetFile: o.targetFile,
    startLine: o.startLine,
    endLine: o.endLine,
    anchor: o.anchorText,
    spec: o.specText,
    expectedSha256: o.expectedSha256 || null
  }));
  const rawCmds = (plan.step_cmds && plan.step_cmds[sNum]) || [];
  const comps = collectCompanionsForStep(parsedOps, rawCmds).map(c => c.companionFile);
  const doneEntry = Array.isArray(st.completed_steps) ? st.completed_steps.find(c => c && Number(c.step) === sNum) : null;
  const hygRaw = (plan.step_hygiene && plan.step_hygiene[sNum]) || null;
  const hygieneText = Array.isArray(hygRaw)
    ? hygRaw.map(h => (h && h.raw) || String(h || '')).filter(Boolean).join(' | ')
    : (hygRaw || null);
  const postCheckRaw = (plan.step_post_checks && plan.step_post_checks[sNum]) || [];
  const postChecks = Array.isArray(postCheckRaw) ? postCheckRaw : [];
  const postCheckText = postChecks.length > 0
    ? postChecks.map(pc => (pc && pc.raw) || (pc && pc.kind) || String(pc || '')).filter(Boolean).join(' | ') || null
    : null;
  const fallbackDeps = (plan.step_deps && Array.isArray(plan.step_deps[sNum]))
    ? plan.step_deps[sNum].map(d => `S${String(d).replace(/^S/i, '')}`)
    : [];
  const rawFallbackAssert = (plan.step_asserts && plan.step_asserts[sNum]) || null;
  const fallbackAssertText = Array.isArray(rawFallbackAssert)
    ? rawFallbackAssert.map(v => String(v || '').trim()).filter(Boolean).join(' | ') || null
    : rawFallbackAssert;
  const payload = {
    ok: true,
    source: 'state_fallback',
    sqliteNonceMismatch: nonceInfo.sqliteNonceMismatch,
    sqlitePlanNonce: nonceInfo.sqlitePlanNonce,
    expectedPlanNonce: nonceInfo.expectedPlanNonce ? String(nonceInfo.expectedPlanNonce) : null,
    stepNum: sNum,
    title: rawStep,
    modelTier: st.next_step === sNum && st.next_step_model ? st.next_step_model : (plan.executor_profile === 'neon_high' ? 'NEON_HIGH' : 'HELIUM_HIGH'),
    status: doneEntry ? String(doneEntry.status || 'COMPLETED').toUpperCase() : 'PENDING',
    isStale: false,
    staleReason: null,
    deps: fallbackDeps,
    ops: parsedOps,
    companions: comps,
    contractText: (plan.step_contracts && plan.step_contracts[sNum]) || null,
    assertText: fallbackAssertText,
    hygieneText,
    postChecks,
    postCheckText,
    verifyCmd: (plan.verify_cmd_by_step && plan.verify_cmd_by_step[sNum]) || plan.verify_cmd || null,
    openDefects: Array.isArray(opts.openDefects) ? opts.openDefects.map(d => ({ id: d.id || d.defect_id, severity: d.severity || 'P1', summary: d.summary || '' })) : []
  };
  payload.anirText = formatMicroPayload(sNum, payload, opts);
  return payload;
}

function getStepMicroPayload(workspaceRoot, stepNum, opts = {}) {
  const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  const expectedPlanNonce = opts.planNonce ||
    (opts.state && (opts.state.plan_nonce || (opts.state.plan && opts.state.plan.plan_nonce))) ||
    null;
  let sqliteNonceMismatch = false;
  let sqlitePlanNonce = null;

  try {
    if (db) {
      const res = queryStepMicroFromSqlite(db, workspaceRoot, sNum, opts, expectedPlanNonce);
      sqliteNonceMismatch = res.sqliteNonceMismatch;
      sqlitePlanNonce = res.sqlitePlanNonce;
      if (res.payload && !sqliteNonceMismatch) {
        res.payload.anirText = formatMicroPayload(sNum, res.payload, opts);
        return res.payload;
      }
    }
  } catch (err) {
    void err;
  } finally {
    if (localDb && db) closePlansDb(db);
  }
  return buildFallbackStepMicroPayload(sNum, opts, {
    sqliteNonceMismatch,
    sqlitePlanNonce,
    expectedPlanNonce
  });
}

module.exports = { getStepMicroPayload };
