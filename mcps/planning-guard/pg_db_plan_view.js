/**
 * planning-guard v7.0.1 - Plan View Markdown & ANIR Micro Formatter (pg_db_plan_view.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_db_core, ./pg_db_conn, ./pg_db_plan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPlanNorm = require('./pg_db_plan_norm');

const {
  getPlansDbPath,
  closePlansDb,
  resolveLaneOpt,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { resolveSiblingPlanViewPath, assertPlanArtifactPathAllowed } = pgDbPlanNorm;

function groupRowsByStepId(rows, mapper) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.step_id)) map.set(row.step_id, []);
    map.get(row.step_id).push(mapper ? mapper(row) : row);
  }
  return map;
}

function loadPlanViewRows(db, programId) {
  const waves = db.prepare('SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
  const steps = db.prepare('SELECT * FROM steps WHERE program_id = ? ORDER BY step_num ASC').all(programId);
  const ops = db.prepare('SELECT * FROM ops WHERE program_id = ? ORDER BY op_code ASC').all(programId);
  const comps = db.prepare('SELECT * FROM step_companions WHERE program_id = ?').all(programId);
  let stepDepsRows = [];
  try {
    stepDepsRows = db.prepare(`
      SELECT d.step_id, s_dep.step_num AS dep_step_num
      FROM step_deps d
      JOIN steps s ON s.step_id = d.step_id
      JOIN steps s_dep ON s_dep.step_id = d.depends_on_step_id
      WHERE s.program_id = ?
      ORDER BY s_dep.step_num ASC
    `).all(programId);
  } catch (depErr) {
    void depErr;
    stepDepsRows = [];
  }
  const openDefs = db.prepare("SELECT * FROM defects WHERE program_id = ? AND status = 'OPEN' ORDER BY severity ASC, defect_id ASC").all(programId);
  const receipts = db.prepare('SELECT * FROM receipts WHERE program_id = ? ORDER BY step_num ASC, created_at ASC').all(programId);
  return { waves, steps, ops, comps, stepDepsRows, openDefs, receipts };
}

function formatPlanViewLines(prog, rows) {
  const { waves, steps, ops, comps, stepDepsRows, openDefs, receipts } = rows;
  const opsByStepId = groupRowsByStepId(ops);
  const compByStepId = groupRowsByStepId(comps);
  const depsByStepId = groupRowsByStepId(stepDepsRows, dep => `S${dep.dep_step_num}`);

  const lines = [
    '<!-- READ-ONLY GENERATED VIEW FROM SQLITE plans.db (DO NOT EDIT DIRECTLY) -->',
    `# Plan View: ${prog.feature}`,
    '',
    `- **Program ID**: \`${prog.program_id}\``,
    `- **Profile**: \`${prog.executor_profile}\` | **Version**: \`${prog.plan_version}\` | **Phase**: \`${prog.workflow_phase}\``,
    `- **Active Wave**: W${prog.active_wave} | **Nonce**: \`${prog.plan_nonce || 'none'}\` | **Tree**: \`${prog.working_tree_hash || 'untracked'}\``,
    ''
  ];
  if (waves.length > 0) {
    lines.push('## Waves', '', '| Wave | Status | Remediations | Label |', '| :--- | :--- | :---: | :--- |');
    for (const w of waves) {
      lines.push(`| W${w.wave_num} | ${w.status} | ${w.remediation_pass_count} | ${String(w.label).replace(/\|/g, '/')} |`);
    }
    lines.push('');
  }
  lines.push('## Steps & Operations', '', '| Step | Model | Status | Deps | Targets | Companions | Verify |', '| :---: | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const s of steps) {
    const sOps = opsByStepId.get(s.step_id) || [];
    const sComps = compByStepId.get(s.step_id) || [];
    const sDeps = depsByStepId.get(s.step_id) || [];
    const isStale = Number(s.is_stale || 0) === 1;
    const statusLabel = isStale
      ? `${s.status} [STALE${s.stale_reason ? `: ${sanitiseAscii(s.stale_reason).replace(/\|/g, '/')}` : ''}]`
      : s.status;
    const depsLabel = sDeps.length > 0 ? sDeps.join(', ') : '-';
    const targets = sOps.map(o => `${o.op_code}:${o.verb}:${o.target_file}`).join(', ') || '-';
    const compNames = sComps.map(c => c.companion_file).join(', ') || '-';
    const vCmd = s.verify_cmd ? `\`${String(s.verify_cmd).replace(/\|/g, '\\|').slice(0, 80)}\`` : '-';
    lines.push(`| S${s.step_num} | ${s.model_tier} | ${statusLabel} | ${depsLabel} | ${targets} | ${compNames} | ${vCmd} |`);
  }
  lines.push('', `## Open Defects (${openDefs.length})`, '');
  if (openDefs.length === 0) {
    lines.push('None.', '');
  } else {
    for (const d of openDefs) {
      lines.push(`- \`${d.defect_id}\` [${d.severity}] ${d.summary}${d.remediation_op_id ? ` (remediation: \`${d.remediation_op_id}\`)` : ''}`);
    }
    lines.push('');
  }
  if (receipts.length > 0) {
    lines.push(`## Verification Receipts (${receipts.length})`, '');
    for (const r of receipts) {
      lines.push(`- Step ${r.step_num}: \`${r.status}\` | passed=${r.passed_count} | tree=\`${r.working_tree_hash || 'none'}\` | sig=\`${r.receipt_sig || 'none'}\``);
    }
    lines.push('');
  }
  return lines;
}

function renderPlanViewMarkdown(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, viewPath: '' };
  try {
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
    if (!prog) return { ok: false, available: true, viewPath: '', reason: 'PROGRAM_NOT_FOUND' };
    const rows = loadPlanViewRows(db, programId);
    const asciiContent = sanitiseAscii(formatPlanViewLines(prog, rows).join('\n'));
    const plansDbPath = getPlansDbPath(opts.dbPath);
    const viewPath = opts.viewPath || prog.plan_view_path || resolveSiblingPlanViewPath(prog.plan_path, workspaceRoot, plansDbPath, laneId);
    if (viewPath && opts.writeFile !== false) {
      const extraRoots = plansDbPath ? [path.dirname(path.resolve(plansDbPath))] : [];
      const viewChk = assertPlanArtifactPathAllowed(String(viewPath), workspaceRoot, { extraRoots });
      if (!viewChk.ok) {
        return { ok: false, available: true, viewPath: String(viewPath), error: 'PATH_TRAVERSAL_BLOCKED', detail: viewChk.error };
      }
      fs.mkdirSync(path.dirname(viewChk.canonicalPath), { recursive: true });
      fs.writeFileSync(viewChk.canonicalPath, asciiContent, { encoding: 'utf8' });
      return { ok: true, available: true, viewPath: viewChk.canonicalPath, bytes: Buffer.byteLength(asciiContent, 'utf8'), content: asciiContent };
    }
    return { ok: true, available: true, viewPath, bytes: Buffer.byteLength(asciiContent, 'utf8'), content: asciiContent };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function buildMicroOpSummaries(payload, includePatches) {
  const opsSummary = payload.ops.length > 0
    ? payload.ops.map(o => `${o.opId}:${o.verb}:${o.targetFile}${o.startLine ? `#L${o.startLine}${o.endLine ? `-${o.endLine}` : ''}` : ''}`).join('; ')
    : 'NONE';
  const buildSpecs = (withPatches) => {
    if (payload.ops.length === 0) return 'NONE';
    return payload.ops.map(o => {
      const lineTag = o.startLine ? `#L${o.startLine}${o.endLine ? `-${o.endLine}` : ''}` : '';
      const ancTag = o.anchor ? ` | ANCHOR:${JSON.stringify(sanitiseAscii(o.anchor))}` : '';
      const specTag = o.spec ? ` | SPEC:${sanitiseAscii(o.spec)}` : '';
      const patchTag = (withPatches && o.patchPayload && payload.status !== 'COMPLETED')
        ? ` | PATCH:${sanitiseAscii(JSON.stringify(o.patchPayload))}`
        : '';
      return `${o.opId}:${o.verb}:${o.targetFile}${lineTag}${ancTag}${specTag}${patchTag}`;
    }).join(' ;; ');
  };
  const shaGuardsList = payload.ops
    .filter(o => o && o.expectedSha256)
    .map(o => `${o.opId}:${o.targetFile}=${o.expectedSha256}`);
  return {
    opsSummary,
    opSpecsNoPatch: buildSpecs(false),
    opSpecsSummary: buildSpecs(includePatches),
    shaGuardsSummary: shaGuardsList.length > 0 ? shaGuardsList.join('; ') : 'NONE'
  };
}

function buildMicroLines(sNum, payload, fields, postCheckVal) {
  const lines = [
    `[STEP_MICRO S${sNum} | MODEL:${payload.modelTier} | STATUS:${payload.status} | SRC:${payload.source}]`,
    `[TITLE: ${fields.t}]`,
    `[DEPS: ${fields.dp}]`,
    `[STALE: ${fields.st}]`,
    `[OPS: ${fields.o}]`,
    `[OP_SPECS: ${fields.os}]`,
    `[SHA_GUARDS: ${fields.sg}]`,
    `[CONTRACT: ${fields.c}]`,
    `[ASSERT: ${fields.a}]`,
    `[HYGIENE: ${fields.h}]`,
    ...(postCheckVal ? [`[POST_CHECK: ${postCheckVal}]`] : []),
    `[COMPANIONS: ${fields.cp}]`,
    `[VERIFY: ${fields.v}]`,
    `[OPEN_DEFECTS: ${fields.df}]`
  ];
  if (fields.sr) lines.push(`[STEP_RISK: ${fields.sr}]`);
  return lines.join('\n');
}

function formatMicroPayload(sNum, payload, opts = {}) {
  const maxBytes = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
    ? Math.floor(Number(opts.maxBytes))
    : 12000;
  const includePatches = opts.includePatches === true;
  const opSums = buildMicroOpSummaries(payload, includePatches);
  const postCheckVal = payload.postCheckText ? sanitiseAscii(payload.postCheckText) : '';
  const fields = {
    t: sanitiseAscii(payload.title || `Step ${sNum}`),
    dp: Array.isArray(payload.deps) && payload.deps.length > 0 ? payload.deps.join(', ') : 'NONE',
    st: payload.isStale ? `YES${payload.staleReason ? ` (${sanitiseAscii(payload.staleReason)})` : ''}` : 'NO',
    o: opSums.opsSummary,
    os: opSums.opSpecsSummary,
    sg: opSums.shaGuardsSummary,
    c: payload.contractText ? sanitiseAscii(payload.contractText) : 'NONE',
    a: payload.assertText ? sanitiseAscii(payload.assertText) : 'NONE',
    h: payload.hygieneText ? sanitiseAscii(payload.hygieneText) : 'NONE',
    cp: payload.companions.length > 0 ? payload.companions.join('; ') : 'NONE',
    v: payload.verifyCmd ? sanitiseAscii(payload.verifyCmd) : 'NONE',
    df: payload.openDefects.length > 0 ? payload.openDefects.map(d => `${d.id}(${d.severity})`).join(', ') : 'NONE',
    sr: Array.isArray(payload.stepRisks) && payload.stepRisks.length > 0
      ? payload.stepRisks.map(r => `${r.target_file}(rollbacks:${r.rollback_count},defects:${r.defect_count}${r.last_defect_severity ? `,last:${r.last_defect_severity}` : ''})`).join('; ')
      : ''
  };
  let text = buildMicroLines(sNum, payload, fields, postCheckVal);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (fields.os !== opSums.opSpecsNoPatch) {
    fields.os = opSums.opSpecsNoPatch;
    text = buildMicroLines(sNum, payload, fields, postCheckVal);
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  }
  const trimOrder = ['os', 't', 'st', 'dp', 'sr', 'h', 'cp', 'c', 'a', 'o', 'sg', 'v', 'df'];
  for (const k of trimOrder) {
    const over = Buffer.byteLength(text, 'utf8') - maxBytes;
    if (over <= 0) break;
    if (fields[k].length > 64) {
      const targetLen = Math.max(48, fields[k].length - over - 3);
      fields[k] = `${fields[k].slice(0, targetLen)}...`;
      text = buildMicroLines(sNum, payload, fields, postCheckVal);
    }
  }
  return Buffer.byteLength(text, 'utf8') > maxBytes ? text.slice(0, Math.max(0, maxBytes)) : text;
}

module.exports = {
  renderPlanViewMarkdown,
  formatMicroPayload
};
