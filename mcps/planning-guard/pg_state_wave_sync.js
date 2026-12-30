/**
 * planning-guard v7.0.1 - L0 Wave Program State Synchroniser (pg_state_wave_sync.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node path + pg_state_programs)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { slugifyProgramName, formatWaveFileName } = require('./pg_state_programs');

function normaliseWaveStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toUpperCase();
  if (s === 'QUEUED' || s === 'TODO' || s === 'PLANNED') return 'PENDING';
  return s;
}

function upsertWaveProgramEntry(byWave, waveNum, patch = {}) {
  const n = Math.max(1, parseInt(waveNum, 10) || 1);
  const prev = byWave.get(n) || {
    wave_num: n,
    label: `Wave ${n}`,
    status: 'PENDING',
    remediation_pass_count: 0,
    phase_label: null,
    summary: null,
    wave_md_path: null,
    plan_path: null,
    plan_nonce: null,
    conversation_id: null,
    mutated_files: []
  };
  const next = { ...prev };
  if (patch.label && String(patch.label).trim()) next.label = String(patch.label).trim();
  if (patch.status && String(patch.status).trim()) next.status = normaliseWaveStatus(patch.status);
  else next.status = normaliseWaveStatus(next.status) || 'PENDING';
  const rawPhase = patch.phase_label !== undefined ? patch.phase_label : patch.phase;
  if (rawPhase !== undefined && rawPhase !== null && String(rawPhase).trim()) {
    next.phase_label = String(rawPhase).trim();
  }
  if (patch.summary !== undefined && patch.summary !== null && String(patch.summary).trim()) {
    next.summary = String(patch.summary).trim();
  }
  const rawWaveMd = patch.wave_md_path !== undefined ? patch.wave_md_path : patch.waveMdPath;
  if (rawWaveMd && String(rawWaveMd).trim()) {
    next.wave_md_path = String(rawWaveMd).trim();
  }
  if (patch.plan_path) next.plan_path = patch.plan_path;
  if (patch.plan_nonce) next.plan_nonce = patch.plan_nonce;
  if (patch.conversation_id) next.conversation_id = patch.conversation_id;
  if (Array.isArray(patch.mutated_files)) {
    const seenF = new Set((next.mutated_files || []).map(f => String(f).toLowerCase()));
    const mergedF = [...(next.mutated_files || [])];
    for (const f of patch.mutated_files) {
      const s = String(f || '').trim().replace(/\\/g, '/');
      if (s && !seenF.has(s.toLowerCase())) {
        seenF.add(s.toLowerCase());
        mergedF.push(s);
      }
    }
    next.mutated_files = mergedF;
  }
  if (patch.incrementRemediation) {
    next.remediation_pass_count = (Number(prev.remediation_pass_count) || 0) + 1;
  } else if (Number.isFinite(Number(patch.remediation_pass_count))) {
    next.remediation_pass_count = Number(patch.remediation_pass_count);
  }
  next.updated_at = new Date().toISOString();
  byWave.set(n, next);
  return next;
}

function parseWaveQueueSpecEntries(byWave, rawSpec) {
  if (!rawSpec) return;
  const spec = (!Array.isArray(rawSpec) && typeof rawSpec === 'object' && Array.isArray(rawSpec.waves))
    ? rawSpec.waves
    : rawSpec;
  if (typeof spec === 'string') {
    const headerMatch = spec.match(/\[WAVE_PROGRAM\s*:\s*([^\]]+)\]/i);
    const body = headerMatch ? headerMatch[1] : spec;
    const parts = body.split(/\s*\|\s*(?=W\d+\s*[=:])/i);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqMatch = trimmed.match(/^W(\d+)\s*=\s*([A-Z_]+)\s*(?:\((.*)\))?$/i);
      if (eqMatch) {
        upsertWaveProgramEntry(byWave, eqMatch[1], {
          status: eqMatch[2],
          label: (eqMatch[3] || '').trim() || undefined
        });
        continue;
      }
      const colonMatch = trimmed.match(/^(?:W|Wave\s*)(\d+)\s*[:\-]\s*(.+)$/i);
      if (colonMatch) {
        upsertWaveProgramEntry(byWave, colonMatch[1], { label: colonMatch[2].trim() });
      }
    }
    return;
  }
  if (!Array.isArray(spec)) return;
  for (let i = 0; i < spec.length; i++) {
    const item = spec[i];
    if (typeof item === 'string') {
      const mEq = item.trim().match(/^W(\d+)\s*=\s*([A-Z_]+)\s*(?:\((.*)\))?$/i);
      if (mEq) {
        upsertWaveProgramEntry(byWave, mEq[1], { status: mEq[2], label: (mEq[3] || '').trim() || undefined });
      } else {
        const mCol = item.trim().match(/^(?:W|Wave\s*)(\d+)\s*[:\-]\s*(.+)$/i);
        if (mCol) upsertWaveProgramEntry(byWave, mCol[1], { label: mCol[2].trim() });
        else if (item.trim()) upsertWaveProgramEntry(byWave, i + 1, { label: item.trim() });
      }
    } else if (item && typeof item === 'object') {
      upsertWaveProgramEntry(byWave, item.wave_num ?? item.waveNum ?? (i + 1), {
        label: item.label || item.feature || item.title,
        status: item.status,
        phase_label: item.phase_label || item.phase,
        summary: item.summary,
        wave_md_path: item.wave_md_path || item.waveMdPath,
        remediation_pass_count: item.remediation_pass_count
      });
    }
  }
}

function applyPlanContentWaveMeta(wp, byWave, opts) {
  if (opts.planContent) {
    const pText = String(opts.planContent);
    const wpMatch = pText.match(/\[WAVE_PROGRAM\s*:\s*([^\]]+)\]/i);
    if (wpMatch) parseWaveQueueSpecEntries(byWave, wpMatch[0]);
    const metaMatch = pText.match(/\[META\s*:\s*([^\]]+)\]/i);
    if (metaMatch) {
      const mSlug = metaMatch[1].match(/PROGRAM_SLUG\s*:=\s*([^|\]]+)/i);
      if (mSlug && mSlug[1].trim() && !opts.programSlug && !opts.program_slug) {
        wp.program_slug = slugifyProgramName(mSlug[1].trim());
      }
      const mMd = metaMatch[1].match(/PROGRAM_MD\s*:=\s*([^|\]]+)/i);
      if (mMd && mMd[1].trim() && !opts.programMdPath && !opts.program_md_path) {
        wp.program_md_path = String(mMd[1].trim());
      }
    }
  }
  const optSlug = opts.programSlug !== undefined ? opts.programSlug : opts.program_slug;
  if (optSlug && String(optSlug).trim()) wp.program_slug = slugifyProgramName(optSlug);
  const optMd = opts.programMdPath !== undefined ? opts.programMdPath : opts.program_md_path;
  if (optMd && String(optMd).trim()) wp.program_md_path = String(optMd).trim();
  const optDir = opts.programDir !== undefined ? opts.programDir : opts.program_dir;
  if (optDir && String(optDir).trim()) wp.program_dir = String(optDir).trim();
}

function resolveNextActiveWave(waves, explicitWaveNum, targetWave, status, currentActive) {
  let activeWave = explicitWaveNum !== null ? targetWave : (currentActive || 1);
  if (String(status || '').toUpperCase() === 'XPLAN_PASSED') {
    const nextPending = waves.find(w => w.wave_num > targetWave && w.status === 'PENDING');
    if (nextPending) return nextPending.wave_num;
    return activeWave;
  }
  if (!explicitWaveNum && waves.length > 0) {
    const inFlight = waves.find(w => w.status === 'ACTIVE' || w.status === 'REMEDIATING' || w.status === 'EXECUTED_UNAUDITED');
    const firstPending = waves.find(w => w.status === 'PENDING');
    if (inFlight) activeWave = inFlight.wave_num;
    else if (firstPending) activeWave = firstPending.wave_num;
  }
  return activeWave;
}

function syncWaveProgramState(state, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  if (!state.wave_program || typeof state.wave_program !== 'object') {
    state.wave_program = { active_wave: 1, waves: [], updated_at: new Date().toISOString() };
  }
  const wp = state.wave_program;
  if (!Array.isArray(wp.waves)) wp.waves = [];
  const byWave = new Map();
  for (const w of wp.waves) {
    if (!w || !Number.isFinite(Number(w.wave_num))) continue;
    const n = Math.max(1, parseInt(w.wave_num, 10));
    byWave.set(n, { ...w, wave_num: n, status: normaliseWaveStatus(w.status) || 'PENDING' });
  }

  applyPlanContentWaveMeta(wp, byWave, opts);

  const qSpec = opts.waveQueue !== undefined ? opts.waveQueue : opts.wave_queue;
  if (qSpec !== undefined && qSpec !== null) parseWaveQueueSpecEntries(byWave, qSpec);

  const explicitWaveNum = (opts.waveNum !== undefined && opts.waveNum !== null)
    ? opts.waveNum
    : (opts.wave_num !== undefined && opts.wave_num !== null ? opts.wave_num : null);
  const targetWave = explicitWaveNum !== null
    ? Math.max(1, parseInt(explicitWaveNum, 10) || 1)
    : (wp.active_wave || 1);

  if (
    explicitWaveNum !== null ||
    opts.status ||
    opts.incrementRemediation ||
    opts.feature ||
    opts.planPath ||
    opts.planNonce ||
    opts.conversationId ||
    opts.mutatedFiles ||
    opts.waveMdPath ||
    opts.wave_md_path ||
    opts.phaseLabel ||
    opts.phase_label ||
    opts.phase ||
    opts.summary
  ) {
    upsertWaveProgramEntry(byWave, targetWave, {
      label: opts.feature,
      status: opts.status,
      phase_label: opts.phaseLabel || opts.phase_label || opts.phase,
      summary: opts.summary,
      wave_md_path: opts.waveMdPath || opts.wave_md_path,
      plan_path: opts.planPath,
      plan_nonce: opts.planNonce,
      conversation_id: opts.conversationId,
      mutated_files: opts.mutatedFiles,
      incrementRemediation: Boolean(opts.incrementRemediation)
    });
  }

  const waves = Array.from(byWave.values()).sort((a, b) => a.wave_num - b.wave_num);
  if (wp.program_dir && opts.assignWaveMdPaths !== false) {
    for (const w of waves) {
      if (!w.wave_md_path) {
        w.wave_md_path = path.join(wp.program_dir, formatWaveFileName(w.wave_num));
      }
    }
  }
  wp.active_wave = resolveNextActiveWave(waves, explicitWaveNum, targetWave, opts.status, wp.active_wave);
  wp.waves = waves;
  wp.total_waves = waves.length;
  wp.updated_at = new Date().toISOString();
  return wp;
}

module.exports = {
  syncWaveProgramState
};
