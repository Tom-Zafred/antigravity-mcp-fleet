/**
 * planning-guard v7.0.1 - L0 Program Roadmap Paths & Markdown Renderer (pg_state_programs.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + constants + bridges)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { PROGRAMS_DIR, assertPlanArtifactPathAllowed } = require('./pg_state_constants');
const {
  normalizeLaneId,
  computeLanePartitionKey,
  toPureAsciiText
} = require('./pg_state_bridges');

function resolveProgramsBaseDir(opts = {}) {
  if (opts && opts.programsDir && String(opts.programsDir).trim()) {
    return path.resolve(String(opts.programsDir).trim());
  }
  if (process.env.PLANNING_GUARD_PROGRAMS_DIR && String(process.env.PLANNING_GUARD_PROGRAMS_DIR).trim()) {
    return path.resolve(String(process.env.PLANNING_GUARD_PROGRAMS_DIR).trim());
  }
  if (process.env.PLANNING_GUARD_PLANS_DB && String(process.env.PLANNING_GUARD_PLANS_DB).trim()) {
    return path.join(path.dirname(path.resolve(String(process.env.PLANNING_GUARD_PLANS_DB).trim())), 'programs');
  }
  if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
    return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), 'programs');
  }
  return PROGRAMS_DIR;
}

function slugifyProgramName(raw) {
  const cleaned = toPureAsciiText(raw)
    .toLowerCase()
    .replace(/[.\/\\]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return cleaned || 'default-program';
}

function formatWaveFileName(waveNum) {
  const n = Math.max(1, parseInt(waveNum, 10) || 1);
  const padded = n < 10 ? `0${n}` : String(n);
  return `wave_${padded}.md`;
}

function resolveProgramPaths(workspaceRoot, opts = {}) {
  const laneId = normalizeLaneId(opts.laneId || opts.lane || 'default');
  const laneKey = computeLanePartitionKey(workspaceRoot, laneId);
  const wsHash = laneKey;
  const baseDir = resolveProgramsBaseDir(opts);
  const slug = slugifyProgramName(
    opts.programSlug || opts.program_slug || opts.slug || opts.feature || 'default-program'
  );
  const programDir = baseDir ? path.join(baseDir, wsHash, slug) : '';
  const explicitMd = opts.programMdPath || opts.program_md_path;
  const hasExplicitMd = Boolean(explicitMd && String(explicitMd).trim());
  let programMdPath = programDir ? path.join(programDir, 'program.md') : '';
  if (hasExplicitMd) {
    const chk = assertPlanArtifactPathAllowed(String(explicitMd).trim(), workspaceRoot, baseDir ? { extraRoots: [baseDir] } : {});
    if (!chk.ok) throw new Error(chk.error);
    programMdPath = chk.canonicalPath;
  }
  const effectiveProgramDir = hasExplicitMd
    ? path.dirname(programMdPath)
    : programDir;
  const waveMdPath = (waveNum) => (effectiveProgramDir ? path.join(effectiveProgramDir, formatWaveFileName(waveNum)) : '');
  return { wsHash, laneKey, slug, programDir: effectiveProgramDir, programMdPath, waveMdPath };
}

function selectActiveWaveWindow(waves, activeWave, maxItems = 8) {
  if (!Array.isArray(waves) || waves.length === 0) return [];
  const sorted = [...waves]
    .filter(w => w && Number.isFinite(Number(w.wave_num)))
    .sort((a, b) => Number(a.wave_num) - Number(b.wave_num));
  const limit = Math.max(3, parseInt(maxItems, 10) || 8);
  if (sorted.length <= limit) return sorted;

  const targetNum = Math.max(1, parseInt(activeWave, 10) || Number(sorted[0].wave_num) || 1);
  let activeIdx = sorted.findIndex(w => Number(w.wave_num) === targetNum);
  if (activeIdx < 0) {
    activeIdx = sorted.findIndex(w => Number(w.wave_num) > targetNum);
    if (activeIdx < 0) activeIdx = sorted.length - 1;
  }

  const chosen = new Set([0, sorted.length - 1, activeIdx]);
  let offset = 1;
  while (chosen.size < limit && offset < sorted.length) {
    const left = activeIdx - offset;
    if (left > 0 && chosen.size < limit) chosen.add(left);
    const right = activeIdx + offset;
    if (right < sorted.length - 1 && chosen.size < limit) chosen.add(right);
    offset++;
  }
  return Array.from(chosen)
    .sort((a, b) => a - b)
    .map(idx => sorted[idx]);
}

function renderProgramMasterMarkdown(programMeta = {}) {
  const meta = (programMeta && typeof programMeta === 'object') ? programMeta : {};
  const waves = Array.isArray(meta.waves)
    ? [...meta.waves]
      .filter(w => w && Number.isFinite(Number(w.wave_num)))
      .sort((a, b) => Number(a.wave_num) - Number(b.wave_num))
    : [];
  const totalWaves = waves.length || Number(meta.total_waves) || 0;
  const activeWave = Math.max(1, parseInt(meta.active_wave || meta.activeWave, 10) || 1);
  const doneCount = waves.filter(w => {
    const st = String(w.status || '').toUpperCase();
    return st === 'XPLAN_PASSED' || st === 'SKIPPED';
  }).length;
  const pendingCount = waves.filter(w => String(w.status || 'PENDING').toUpperCase() === 'PENDING').length;
  const title = toPureAsciiText(meta.title || meta.feature || meta.program_slug || 'Program Roadmap').trim();
  const slug = slugifyProgramName(meta.program_slug || meta.slug || title);
  const wsRoot = toPureAsciiText(meta.workspace_root || meta.workspaceRoot || '').trim();
  const updatedAt = toPureAsciiText(meta.updated_at || new Date().toISOString()).trim();

  const lines = [
    `# Program Roadmap: ${title}`,
    '',
    `- **Program Slug**: \`${slug}\``,
    wsRoot ? `- **Workspace**: \`${wsRoot.replace(/\\/g, '/')}\`` : null,
    `- **Active Wave**: \`W${activeWave}/${totalWaves || 1}\``,
    `- **Progress**: ${doneCount} completed, ${pendingCount} pending, ${totalWaves} total`,
    `- **Updated**: ${updatedAt}`,
    ''
  ].filter(v => v !== null);

  const phaseOrder = [];
  const phaseGroups = new Map();
  for (const w of waves) {
    const phaseRaw = w.phase_label || w.phase || 'General';
    const phase = toPureAsciiText(phaseRaw).replace(/[\r\n]+/g, ' ').trim() || 'General';
    if (!phaseGroups.has(phase)) {
      phaseGroups.set(phase, []);
      phaseOrder.push(phase);
    }
    phaseGroups.get(phase).push(w);
  }

  for (const phase of phaseOrder) {
    lines.push(`## ${phase}`);
    lines.push('');
    const group = phaseGroups.get(phase) || [];
    for (const w of group) {
      const wn = Math.max(1, parseInt(w.wave_num, 10) || 1);
      const st = String(w.status || 'PENDING').toUpperCase();
      const marker = (st === 'XPLAN_PASSED' || st === 'SKIPPED') ? 'x' : ((st === 'ACTIVE' || st === 'REMEDIATING' || st === 'EXECUTED_UNAUDITED') ? '~' : ' ');
      const label = toPureAsciiText(w.label || `Wave ${wn}`).replace(/[\r\n]+/g, ' ').trim();
      const passNote = (Number(w.remediation_pass_count) || 0) > 0 ? ` (pass=${Number(w.remediation_pass_count)})` : '';
      const waveFile = w.wave_md_path ? ` - \`${toPureAsciiText(path.basename(String(w.wave_md_path)))}\`` : ` - \`${formatWaveFileName(wn)}\``;
      lines.push(`- [${marker}] **W${wn}** \`${st}\`${passNote}: ${label}${waveFile}`);
      if (w.summary && String(w.summary).trim()) {
        const sumText = toPureAsciiText(w.summary).replace(/[\r\n]+/g, ' ').trim();
        lines.push(`  - ${sumText}`);
      }
    }
    lines.push('');
  }

  return toPureAsciiText(lines.join('\n')).replace(/\r\n/g, '\n');
}

function writeProgramMasterMarkdown(programMdPath, programMeta = {}) {
  const rawTarget = programMdPath ? String(programMdPath).trim() : '';
  if (!rawTarget) return { ok: false, error: 'Missing programMdPath' };
  const baseDir = resolveProgramsBaseDir(programMeta);
  const chk = assertPlanArtifactPathAllowed(rawTarget, programMeta.workspace_root || programMeta.workspaceRoot || '', baseDir ? { extraRoots: [baseDir] } : {});
  if (!chk.ok) return { ok: false, code: 'PATH_TRAVERSAL_BLOCKED', path: rawTarget, error: chk.error };
  const target = chk.canonicalPath;
  const dir = path.dirname(target);
  const content = renderProgramMasterMarkdown(programMeta);
  const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, target);
    return { ok: true, path: target, bytes: Buffer.byteLength(content, 'utf8') };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      void unlinkErr;
    }
    return { ok: false, path: target, error: err && err.message ? String(err.message) : String(err) };
  }
}

function formatWaveQueueAnir(waveProgram) {
  if (!waveProgram || !Array.isArray(waveProgram.waves) || waveProgram.waves.length === 0) return '';
  const sorted = [...waveProgram.waves]
    .filter(w => w && Number.isFinite(Number(w.wave_num)))
    .sort((a, b) => Number(a.wave_num) - Number(b.wave_num));
  if (sorted.length === 0) return '';
  const formatItem = (w, maxLen = 48) => {
    const label = String(w.label || `Wave ${w.wave_num}`).replace(/[\[\]|]/g, ' ').trim();
    const shortLabel = label.length > maxLen ? `${label.slice(0, maxLen - 3)}...` : label;
    const passTag = (Number(w.remediation_pass_count) || 0) > 0 ? `,pass=${w.remediation_pass_count}` : '';
    return `W${w.wave_num}=${w.status || 'PENDING'}(${shortLabel}${passTag})`;
  };
  const activeWave = Number(waveProgram.active_wave) || 1;
  if (sorted.length <= 8) {
    const items = sorted.map(w => formatItem(w, 48));
    return `[WAVE_QUEUE: active=W${activeWave} | ${items.join(' | ')}]`;
  }
  const doneCount = sorted.filter(w => {
    const st = String(w.status || '').toUpperCase();
    return st === 'XPLAN_PASSED' || st === 'SKIPPED';
  }).length;
  const pendingCount = sorted.filter(w => String(w.status || 'PENDING').toUpperCase() === 'PENDING').length;
  const windowed = selectActiveWaveWindow(sorted, activeWave, 6);
  const fullIndex = new Map(sorted.map((w, i) => [Number(w.wave_num), i]));
  const parts = [];
  for (let i = 0; i < windowed.length; i++) {
    if (i > 0) {
      const prevIdx = fullIndex.get(Number(windowed[i - 1].wave_num));
      const curIdx = fullIndex.get(Number(windowed[i].wave_num));
      if ((curIdx - prevIdx > 1) || (Number(windowed[i].wave_num) - Number(windowed[i - 1].wave_num) > 1)) {
        parts.push('...');
      }
    }
    parts.push(formatItem(windowed[i], 32));
  }
  return `[WAVE_QUEUE: active=W${activeWave}/${sorted.length} (done=${doneCount},pending=${pendingCount}) | ${parts.join(' | ')}]`;
}

module.exports = {
  resolveProgramsBaseDir,
  slugifyProgramName,
  formatWaveFileName,
  resolveProgramPaths,
  selectActiveWaveWindow,
  renderProgramMasterMarkdown,
  writeProgramMasterMarkdown,
  formatWaveQueueAnir
};
