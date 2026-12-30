/**
 * planning-guard v7.0.1 - L0/L1a ANIR Session Handoff Codec (pg_sg_anir.js)
 * Architecture: L1a codec (imports ./context_telemetry; MAX_LOC <= 320, MAX_FN_LOC <= 80)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { redactBeforeTruncate } = require('./context_telemetry');

const STOP_WORDS = new Set([
  'THE', 'A', 'AN', 'IN', 'ON', 'AT', 'TO', 'FOR', 'OF', 'WITH', 'BY', 'FROM',
  'AND', 'OR', 'IS', 'ARE', 'WAS', 'WERE', 'HAS', 'HAVE', 'HAD', 'BEEN', 'SUCCESSFULLY'
]);
const DEFAULT_CONSTRAINTS = ['!EM_DASH', '!GIT_COMMANDS', '!PROPRIETARY_TOKENS'];
const MAX_HANDOFF_BYTES_DEFAULT = 6144;
const SERVER_VERSION = '2.10.1';

function sanitizeAnirToken(str, maxWords = 5) {
  if (!str || typeof str !== 'string') return 'EMPTY';
  const raw = str.replace(/[^\w\s-]/g, ' ').trim().toUpperCase().split(/[\s-]+/).filter(Boolean);
  const filtered = raw.length > 2 ? raw.filter((w) => !STOP_WORDS.has(w)).slice(0, maxWords) : raw.slice(0, maxWords);
  return (filtered.length > 0 ? filtered : raw).join('_').slice(0, 48) || 'EMPTY';
}

function mapStepModelTierToDropdown(tier) {
  switch (String(tier || '').trim().toUpperCase()) {
    case 'NEON_HIGH': return 'Gemini 4 Neon (High)';
    case 'NEON_XHIGH': return 'Gemini 4 Neon (XHigh)';
    case 'CARBON_HIGH': return 'Gemini Carbon (High)';
    case 'CARBON_MEDIUM': return 'Gemini Carbon (Medium)';
    case 'HELIUM_XHIGH':
    case 'HYDROGEN_XHIGH': return 'Gemini Helium (Extra)';
    case 'HELIUM_HIGH':
    case 'HYDROGEN_HIGH': return 'Gemini Helium (High)';
    default: return '';
  }
}

function extractExecutorLabel(modelVal) {
  if (!modelVal) return '';
  if (typeof modelVal === 'string') return modelVal.trim();
  return (typeof modelVal === 'object' && modelVal.rawLabel) ? String(modelVal.rawLabel).trim() : '';
}

function resolveStagePhaseDropdown(pgState) {
  if (!pgState || !pgState.plan || !Array.isArray(pgState.plan.steps) || pgState.plan.steps.length === 0) return '';
  const doneCount = Array.isArray(pgState.completed_steps) ? pgState.completed_steps.filter((s) => s && s.status !== 'FAILED').length : 0;
  const totalSteps = pgState.plan.steps.length;
  if (doneCount >= totalSteps) return '';
  const liveTier = mapStepModelTierToDropdown(pgState.next_step_model);
  if (liveTier) return liveTier;
  const nextStep = Math.min(totalSteps, doneCount + 1);
  const phases = Array.isArray(pgState.plan.model_phases) ? pgState.plan.model_phases : [];
  const matched = phases.find((p) => p && nextStep >= Number(p.startStep || 1) && nextStep <= Number(p.endStep || totalSteps)) || phases[0];
  return (matched && matched.primaryDropdown) ? String(matched.primaryDropdown).trim() : (extractExecutorLabel(pgState.approved_executor_model) || 'Gemini 4 Neon (High)');
}

function resolveNextDropdown(pendingTasks, options = {}) {
  const pgState = options && options.pgState ? options.pgState : null;
  const packet = options && options.packet ? options.packet : null;
  const fallback = options && options.fallbackDropdown ? String(options.fallbackDropdown).trim() : '';
  if (pgState && typeof pgState === 'object') {
    const wfPhase = String(pgState.workflow_phase || '').toUpperCase();
    const stage = String(pgState.stage || '').toUpperCase();
    const total = (pgState.plan && Array.isArray(pgState.plan.steps)) ? pgState.plan.steps.length : Math.max(0, Number(pgState.total_steps) || 0);
    const done = Array.isArray(pgState.completed_steps) ? pgState.completed_steps.filter((s) => s && s.status !== 'FAILED').length : Math.max(0, Number(pgState.completed_steps_count) || 0);
    const isMidSprintExecuting = (stage === 'STAGE_1_DISCUSSION' && wfPhase === 'EXECUTING' && total > 0 && done < total);
    if (wfPhase === 'AWAITING_XPLAN' || wfPhase === 'XPLAN_PASSED' || (stage === 'STAGE_1_DISCUSSION' && !isMidSprintExecuting)) return 'Gemini 4 Neon (High)';
    if (stage === 'STAGE_2_EXECUTION' || stage === 'AWAITING_APPROVAL' || isMidSprintExecuting) {
      if (total > 0 && done >= total) return 'Gemini 4 Neon (High)';
      return resolveStagePhaseDropdown(pgState) || mapStepModelTierToDropdown(pgState.next_step_model) || extractExecutorLabel(pgState.approved_executor_model) || fallback || 'Gemini 4 Neon (High)';
    }
  }
  if (packet && typeof packet === 'object') {
    if (packet.sprint_ready && packet.sprint_ready.recommended_dropdown) return String(packet.sprint_ready.recommended_dropdown).trim();
    if (packet.model_routing && packet.model_routing.next_dropdown) return String(packet.model_routing.next_dropdown).trim();
  }
  return fallback || 'Gemini 4 Neon (High)';
}

function selectActiveWaveWindow(waves, activeWave, maxItems = 8) {
  if (!Array.isArray(waves) || waves.length === 0) return [];
  const sorted = waves.filter((w) => w && Number.isFinite(Number(w.wave_num))).slice().sort((a, b) => Number(a.wave_num) - Number(b.wave_num));
  const limit = Math.max(3, parseInt(maxItems, 10) || 8);
  if (sorted.length <= limit) return sorted;
  const targetNum = Math.max(1, parseInt(activeWave, 10) || Number(sorted[0].wave_num) || 1);
  let activeIdx = sorted.findIndex((w) => Number(w.wave_num) === targetNum);
  if (activeIdx < 0) activeIdx = sorted.findIndex((w) => Number(w.wave_num) > targetNum);
  if (activeIdx < 0) activeIdx = sorted.length - 1;
  const chosen = new Set([0, sorted.length - 1, activeIdx]);
  for (let offset = 1; chosen.size < limit && offset < sorted.length; offset++) {
    if (activeIdx - offset > 0) chosen.add(activeIdx - offset);
    if (chosen.size < limit && activeIdx + offset < sorted.length - 1) chosen.add(activeIdx + offset);
  }
  return Array.from(chosen).sort((a, b) => a - b).map((idx) => sorted[idx]);
}

function formatWaveQueueSummary(pgStateOrWp) {
  const wp = (pgStateOrWp && pgStateOrWp.wave_program && typeof pgStateOrWp.wave_program === 'object') ? pgStateOrWp.wave_program : pgStateOrWp;
  if (!wp || !Array.isArray(wp.waves) || wp.waves.length === 0) return '';
  const sorted = wp.waves.filter((w) => w && Number.isFinite(Number(w.wave_num))).slice().sort((a, b) => Number(a.wave_num) - Number(b.wave_num));
  if (sorted.length === 0) return '';
  const fmt = (w, maxLen) => {
    const wNum = Number(w.wave_num) || 1;
    const raw = String(w.label || `Wave ${wNum}`).replace(/[\[\]|]/g, ' ').trim();
    const short = raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw;
    const passCount = Number(w.remediation_pass_count) || 0;
    return `W${wNum}=${w.status || 'PENDING'}(${short}${passCount > 0 ? `,pass=${passCount}` : ''})`;
  };
  const activeWave = Number(wp.active_wave) || 1;
  const total = Number(wp.total_waves) > sorted.length ? Number(wp.total_waves) : sorted.length;
  if (sorted.length <= 8 && total <= 8) return `[WAVE_QUEUE: active=W${activeWave} | ${sorted.map((w) => fmt(w, 36)).join(' | ')}]`;
  const doneCount = (total > sorted.length && Number.isFinite(wp.done_waves)) ? Number(wp.done_waves) : sorted.filter((w) => ['XPLAN_PASSED', 'SKIPPED'].includes(String(w.status || '').toUpperCase())).length;
  const pendingCount = (total > sorted.length && Number.isFinite(wp.pending_waves)) ? Number(wp.pending_waves) : sorted.filter((w) => String(w.status || 'PENDING').toUpperCase() === 'PENDING').length;
  const windowed = selectActiveWaveWindow(sorted, activeWave, 6);
  const fullIndex = new Map(sorted.map((w, i) => [Number(w.wave_num), i]));
  const parts = [];
  for (let i = 0; i < windowed.length; i++) {
    if (i > 0 && ((fullIndex.get(Number(windowed[i].wave_num)) - fullIndex.get(Number(windowed[i - 1].wave_num)) > 1) || (Number(windowed[i].wave_num) - Number(windowed[i - 1].wave_num) > 1))) parts.push('...');
    parts.push(fmt(windowed[i], 28));
  }
  return `[WAVE_QUEUE: active=W${activeWave}/${total} (done=${doneCount},pending=${pendingCount}) | ${parts.join(' | ')}]`;
}

function formatProgramRehydrateTag(pgStateOrWp) {
  const wp = (pgStateOrWp && pgStateOrWp.wave_program && typeof pgStateOrWp.wave_program === 'object') ? pgStateOrWp.wave_program : pgStateOrWp;
  if (!wp || typeof wp !== 'object' || !wp.program_md_path) return '';
  const activeWave = Math.max(1, Number(wp.active_wave) || 1);
  const waves = Array.isArray(wp.waves) ? wp.waves : [];
  const totalWaves = Math.max(waves.length, Number(wp.total_waves) || 0, activeWave);
  const activeRow = waves.find((w) => Number(w && w.wave_num) === activeWave) || null;
  const status = String((activeRow && activeRow.status) || 'PENDING').toUpperCase();
  const slug = String(wp.program_slug || 'default-program').replace(/[\[\]|]/g, '').trim() || 'default-program';
  const waveMd = (activeRow && activeRow.wave_md_path) ? String(activeRow.wave_md_path).trim() : (wp.active_wave_md_path ? String(wp.active_wave_md_path).trim() : '');
  return `[PROGRAM_REHYDRATE: slug=${slug} | active=W${activeWave}/${totalWaves} | status=${status} | program_md=${String(wp.program_md_path).trim()}${waveMd ? ` | wave_md=${waveMd}` : ''}]`;
}

function buildSprintReadyTag(sr) {
  if (!sr || typeof sr !== 'object') return '';
  const feat = sanitizeAnirToken(sr.active_feature || 'SPRINT', 6);
  const step = `${sr.next_step || 1}/${sr.total_steps || 1}`;
  return `[SPRINT_READY: FEATURE := ${feat} | STAGE := ${sr.stage || 'STAGE_2_EXECUTION'} | STEP := ${step} | MODEL := ${sr.recommended_dropdown || 'Gemini Helium (High)'} | LANE := ${sr.lane_id || 'default'} | PRE_CACHE_ON_APPROVE=true | PLAN := ${sr.plan_path || 'NONE'} | TREE := ${sr.working_tree_hash || 'untracked'} | NONCE := ${sr.plan_nonce || 'none'} | READY_CMD := sprint]`;
}

function compileToAnirTuples(packet) {
  const pkt = packet && typeof packet === 'object' ? packet : {};
  const mod = sanitizeAnirToken(pkt.module_name || 'GENERAL', 4);
  const parentId = pkt.parent_conversation_id ? String(pkt.parent_conversation_id).slice(0, 8) : 'NONE';
  const vcs = pkt.vcs_status && typeof pkt.vcs_status === 'object' ? pkt.vcs_status : {};
  const modFiles = Number.isFinite(Number(vcs.modified_count)) ? Number(vcs.modified_count) : ((vcs.files_under_test && vcs.files_under_test.length) || 0);
  const unvFiles = Number.isFinite(Number(vcs.unversioned_count)) ? Number(vcs.unversioned_count) : ((vcs.unversioned_files && vcs.unversioned_files.length) || 0);
  const hasConflicts = Boolean(vcs.has_conflicts || Number(vcs.conflicted_count || 0) > 0 || (vcs.conflicted_files && vcs.conflicted_files.length > 0));
  const vcsState = hasConflicts ? 'CONFLICTS_DETECTED' : (vcs.vcs_error ? 'VCS_ERROR' : (modFiles > 0 ? 'DIRTY' : (unvFiles > 0 ? `DIRTY(UNVERSIONED:${unvFiles})` : 'CLEAN')));
  const milestones = (pkt.completed_milestones || []).map((m) => {
    const str = String(m || '');
    const tag = str.match(/^(\[UNVERIFIED_CLAIM:\s*RECEIPT_IS_[A-Z_]+\])\s*(.*)$/i);
    return tag ? `${tag[1]} ${sanitizeAnirToken(tag[2], 4)}` : sanitizeAnirToken(str, 4);
  });
  const pending = (pkt.pending_tasks || []).map((t, idx) => `${idx + 1}.${sanitizeAnirToken(String(t || ''), 4)}`);
  const constraints = (pkt.active_constraints && pkt.active_constraints.length > 0)
    ? pkt.active_constraints.map((c) => (String(c).startsWith('!') ? String(c) : `!${sanitizeAnirToken(String(c), 3)}`)).join(' + ')
    : DEFAULT_CONSTRAINTS.join(' + ');
  const rec = pkt.execution_receipt_attestation;
  const recState = rec ? `${rec.status}|tree:${rec.working_tree_hash || 'none'}|sig:${rec.receipt_sig || 'v1'}` : 'NO_RECEIPT';
  const lines = [
    `# --- ANIR SESSION STATE (v${pkt.version || SERVER_VERSION}) ---`,
    `[STATE: MODULE := ${mod} | STATUS := ${pkt.status || 'PENDING_RESUMPTION'} | PARENT := ${parentId}]`,
    `[VCS: SYSTEM := ${String(vcs.system || 'NONE').toUpperCase()} | FILES_UNDER_TEST := ${modFiles} | ${vcsState}]`,
    `[RECEIPT_STATE: ${recState}]`,
    `[MILESTONES: ${milestones.length > 0 ? milestones.join(' + ') : 'NONE'}]`,
    `[CONSTRAINTS: ${constraints}]`,
    `[PENDING_QUEUE: ${pending.length > 0 ? pending.join(' -> ') : 'QUEUE_EMPTY'}]`
  ];
  const routing = pkt.model_routing || (pkt.active_tier ? { active_tier: pkt.active_tier, next_dropdown: resolveNextDropdown(pkt.pending_tasks) } : null);
  if (routing) lines.push(`[MODEL_ROUTING: ACTIVE := ${String(routing.active_tier || 'UNK').toUpperCase()} | NEXT_DROPDOWN := ${String(routing.next_dropdown || resolveNextDropdown(pkt.pending_tasks))}]`);
  if (pkt.sprint_ready) lines.push(buildSprintReadyTag(pkt.sprint_ready));
  const waveTag = formatWaveQueueSummary(pkt.wave_program);
  if (waveTag) lines.push(waveTag);
  const progTag = formatProgramRehydrateTag(pkt.wave_program);
  if (progTag) lines.push(progTag);
  if (pkt.unclosed_step_warning) lines.push(`[UNCLOSED_STEP_WARNING: ${String(pkt.unclosed_step_warning)}]`);
  if (pkt.eof_escape && Number(pkt.eof_escape.count || 0) >= 2) lines.push(`[EOF_ESCAPE: COUNT=${Number(pkt.eof_escape.count)} | Prefer Helium (High) or <=2 edit_file/turn on resume]`);
  lines.push('# ---');
  return lines.join('\n');
}

function parseAnirTuples(anirText) {
  if (!anirText || typeof anirText !== 'string') return null;
  const result = {
    module_name: '', status: '', parent_conversation_id: '', vcs_system: '',
    files_under_test: 0, vcs_state: 'CLEAN', is_dirty: false, has_conflicts: false,
    completed_milestones: [], active_constraints: [], pending_tasks: [],
    model_routing: null, sprint_ready: null
  };
  const sm = anirText.match(/\[STATE:\s*MODULE\s*:=\s*([^|]+)\|\s*STATUS\s*:=\s*([^|]+)\|\s*PARENT\s*:=\s*([^\]]+)\]/i);
  if (sm) { result.module_name = sm[1].trim(); result.status = sm[2].trim(); result.parent_conversation_id = sm[3].trim(); }
  const vm = anirText.match(/\[VCS:\s*SYSTEM\s*:=\s*([^|]+)\|\s*FILES_UNDER_TEST\s*:=\s*(\d+)\s*\|\s*([^\]]+)\]/i);
  if (vm) {
    result.vcs_system = vm[1].trim();
    result.files_under_test = parseInt(vm[2].trim(), 10) || 0;
    result.vcs_state = vm[3].trim();
    result.has_conflicts = result.vcs_state.includes('CONFLICTS_DETECTED');
    result.is_dirty = result.vcs_state.startsWith('DIRTY') || result.has_conflicts || result.files_under_test > 0;
  }
  const mm = anirText.match(/\[MILESTONES:\s*([^\]]+)\]/i);
  if (mm && mm[1].trim() !== 'NONE') result.completed_milestones = mm[1].trim().split(/\s*\+\s*/).map((m) => m.trim()).filter(Boolean);
  const cm = anirText.match(/\[CONSTRAINTS:\s*([^\]]+)\]/i);
  if (cm) result.active_constraints = cm[1].trim().split(/\s*\+\s*/).map((c) => c.trim()).filter(Boolean);
  const qm = anirText.match(/\[PENDING_QUEUE:\s*([^\]]+)\]/i);
  if (qm && qm[1].trim() !== 'QUEUE_EMPTY') result.pending_tasks = qm[1].trim().split(/\s*->\s*/).map((t) => t.replace(/^\d+\./, '').trim()).filter(Boolean);
  const rm = anirText.match(/\[MODEL_ROUTING:\s*ACTIVE\s*:=\s*([^|]+)\|\s*NEXT_DROPDOWN\s*:=\s*([^\]]+)\]/i);
  if (rm) result.model_routing = { active_tier: rm[1].trim(), next_dropdown: rm[2].trim() };
  const spm = anirText.match(/\[SPRINT_READY:\s*([^\]]+)\]/i);
  if (spm) {
    const f = {};
    for (const part of spm[1].split(/\s*\|\s*/)) {
      const kv = part.match(/^([A-Z_]+)\s*:=\s*(.+)$/i);
      if (kv) f[kv[1].toUpperCase()] = kv[2].trim();
    }
    const sp = (f.STEP || '1/1').split('/');
    result.sprint_ready = {
      active_feature: f.FEATURE || '', stage: f.STAGE || '',
      next_step: parseInt(sp[0], 10) || 1, total_steps: parseInt(sp[1], 10) || 1,
      recommended_dropdown: f.MODEL || '', lane_id: f.LANE || 'default',
      plan_path: f.PLAN === 'NONE' ? '' : (f.PLAN || ''),
      working_tree_hash: f.TREE || 'untracked',
      plan_nonce: f.NONCE === 'none' ? null : (f.NONCE || null)
    };
  }
  return result;
}

function enforceHandoffBudget(packetInput, maxBytes = MAX_HANDOFF_BYTES_DEFAULT) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_HANDOFF_BYTES_DEFAULT;
  const pkt = JSON.parse(JSON.stringify(packetInput && typeof packetInput === 'object' ? packetInput : {}));
  pkt.anir_state = compileToAnirTuples(pkt);
  let serialized = JSON.stringify(pkt, null, 2);
  let compacted = false;
  if (Buffer.byteLength(serialized, 'utf8') > limit) {
    compacted = true;
    if (pkt.vcs_status) {
      const modCount = Number.isFinite(Number(pkt.vcs_status.modified_count)) ? Number(pkt.vcs_status.modified_count) : (pkt.vcs_status.files_under_test || []).length;
      const unvCount = Number.isFinite(Number(pkt.vcs_status.unversioned_count)) ? Number(pkt.vcs_status.unversioned_count) : (pkt.vcs_status.unversioned_files || []).length;
      const confCount = Number.isFinite(Number(pkt.vcs_status.conflicted_count)) ? Number(pkt.vcs_status.conflicted_count) : (pkt.vcs_status.conflicted_files || []).length;
      pkt.vcs_status = {
        system: pkt.vcs_status.system || 'none', has_conflicts: Boolean(pkt.vcs_status.has_conflicts),
        modified_count: modCount, unversioned_count: unvCount, conflicted_count: confCount,
        is_dirty: Boolean(modCount > 0 || unvCount > 0 || confCount > 0 || pkt.vcs_status.has_conflicts),
        ...(pkt.vcs_status.vcs_error ? { vcs_error: redactBeforeTruncate(String(pkt.vcs_status.vcs_error), 240) } : {}),
        conflicted_files: (pkt.vcs_status.conflicted_files || []).slice(0, 5).map((f) => redactBeforeTruncate(String(f), 120)),
        files_under_test: (pkt.vcs_status.files_under_test || []).slice(0, 8), unversioned_files: []
      };
    }
    pkt.completed_milestones = (pkt.completed_milestones || []).slice(-6).map((m) => redactBeforeTruncate(String(m), 140));
    pkt.pending_tasks = (pkt.pending_tasks || []).slice(0, 8).map((t) => redactBeforeTruncate(String(t), 160));
    pkt.active_constraints = (pkt.active_constraints || []).slice(0, 10).map((c) => redactBeforeTruncate(String(c), 120));
    if (pkt.wave_program && Array.isArray(pkt.wave_program.waves)) pkt.wave_program.waves = selectActiveWaveWindow(pkt.wave_program.waves, pkt.wave_program.active_wave, 6).map((w) => ({ ...w, label: redactBeforeTruncate(String(w.label || ''), 18) }));
    if (pkt.unclosed_step_warning) pkt.unclosed_step_warning = redactBeforeTruncate(String(pkt.unclosed_step_warning), 120);
    pkt.anir_state = compileToAnirTuples(pkt);
    serialized = JSON.stringify(pkt, null, 2);
  }
  if (Buffer.byteLength(serialized, 'utf8') > limit) serialized = JSON.stringify(pkt);
  if (Buffer.byteLength(serialized, 'utf8') > limit) {
    pkt.completed_milestones = (pkt.completed_milestones || []).slice(-3).map((m) => redactBeforeTruncate(String(m), 80));
    pkt.pending_tasks = (pkt.pending_tasks || []).slice(0, 4).map((t) => redactBeforeTruncate(String(t), 96));
    pkt.active_constraints = (pkt.active_constraints || []).slice(0, 5).map((c) => redactBeforeTruncate(String(c), 64));
    if (pkt.wave_program && Array.isArray(pkt.wave_program.waves)) pkt.wave_program.waves = selectActiveWaveWindow(pkt.wave_program.waves, pkt.wave_program.active_wave, 4).map((w) => ({ wave_num: w.wave_num, status: w.status, label: String(w.label || '').slice(0, 10) }));
    if (pkt.unclosed_step_warning) pkt.unclosed_step_warning = String(pkt.unclosed_step_warning).slice(0, 88);
    if (pkt.vcs_status) {
      pkt.vcs_status.files_under_test = [];
      if (pkt.vcs_status.vcs_error) pkt.vcs_status.vcs_error = redactBeforeTruncate(String(pkt.vcs_status.vcs_error), 80);
    }
    pkt.anir_state = compileToAnirTuples(pkt);
    serialized = JSON.stringify(pkt);
  }
  if (Buffer.byteLength(serialized, 'utf8') > limit) {
    delete pkt.wave_program;
    if (pkt.vcs_status) delete pkt.vcs_status.vcs_error;
    pkt.anir_state = compileToAnirTuples(pkt);
    serialized = JSON.stringify(pkt);
  }
  return { packet: pkt, serialized, bytes: Buffer.byteLength(serialized, 'utf8'), compacted };
}

module.exports = {
  sanitizeAnirToken, redactBeforeTruncate, enforceHandoffBudget, buildSprintReadyTag,
  compileToAnirTuples, parseAnirTuples, resolveNextDropdown, formatWaveQueueSummary, formatProgramRehydrateTag
};
