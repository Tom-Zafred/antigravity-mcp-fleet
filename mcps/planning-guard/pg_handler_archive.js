'use strict';

/**
 * planning-guard v7.0.1 - L3 Plan Archive, Metrics & Legacy Cleanup Handler (pg_handler_archive.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_db, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  MANIFESTS_DIR,
  PLANNING_GUARD_HOME_DIR,
  isSyntheticTestWorkspace
} = require('./pg_state');
const pgDb = require('./pg_db');
const { handleArchiveReleaseLane } = require('./pg_handler_lanes');

function archiveTextRes(text, isError = false) {
  return isError ? { isError: true, content: [{ type: 'text', text }] } : { content: [{ type: 'text', text }] };
}

function handleArchiveHelpAndList(action, args, wsRoot) {
  if (action === 'help') {
    const helpLines = [
      '### planning_archive - Archive & Browser QA Reference',
      '- `list`: List archived plans with codec and byte savings (`collection`, `limit`).',
      '- `get`: Decompress and SHA-256 verify an archive (`archive_id`). Fails closed on `CHECKSUM_MISMATCH`.',
      '- `pin`: Permanently assign an archive to a named collection (`archive_id`, `collection`). Removes rolling 30d TTL and auto-upgrades collection to Brotli at >=5 jobs or >=256KB raw.',
      '- `delete`: Two-step fail-closed delete (`archive_id` or `collection`). Omitting `confirm: true` returns a non-destructive dry-run preview; pass `confirm: true` to permanently delete.',
      '- `browser_plan`: Generate a two-part Precision Browser Verification Plan (`archive_id` or `collection`) with `LATEST_WAVE`/`PRIOR_WAVE` coverage matrix and shared Adversarial DOM Audit Rubric & JS probe (`1920x1080` and `1366x768`).',
      '- `export`: Export verified Markdown for an `archive_id` or `collection` to `out_path` (strictly confined to active workspace or Antigravity brain directory).',
      '- `metrics`: Show archive compression savings, pinned vs rolling totals, and completed job velocity metrics.',
      '- `prune_legacy`: Two-step fail-closed cleanup of orphaned legacy `.json` sprint manifests in `MANIFESTS_DIR` and stale `active_status.json`/`defect_ledger.jsonl` flat files in `PLANNING_GUARD_HOME_DIR`. Omitting `confirm: true` returns a dry-run preview; pass `confirm: true` to delete safely.',
      '- `release_lane`: Release a finished or stale multi-chat lane (`lane`) in SQLite and clear only its sidecar/runner files without disturbing sibling lanes.',
      '- **Retention Consequence**: Unassigned archives use a 30-day rolling TTL and auto-purge after expiry; pinned collection archives (`retention_mode: "permanent"`) never expire unless explicitly deleted with `confirm: true`.'
    ];
    return archiveTextRes(helpLines.join('\n'));
  }

  const res = pgDb.listPlanArchivesInSqlite(wsRoot, { collection: args.collection, limit: args.limit });
  if (!res.ok) return archiveTextRes(`[BLOCKED] Unable to list archives: ${res.error || 'UNKNOWN'}`, true);
  const lines = [`### Plan Archives (${res.totals.count})`, `[ARCHIVE_STORAGE: ${res.savingsSummary}]`];
  if (res.totals.collections.length > 0) lines.push(`- **Pinned Collections**: ${res.totals.collections.join(', ')}`);
  if (res.totals.expiringSoonCount > 0) {
    lines.push(`- **Expiring Within 7 Days**: ${res.totals.expiringSoonCount} rolling archive(s) (pin with \`action: "pin"\` to retain permanently)`);
  }
  for (const a of res.archives) {
    const scopeTag = a.retention_mode === 'permanent'
      ? `collection=${a.collection_name || 'unassigned'} (permanent)`
      : `${a.collection_name ? `collection=${a.collection_name} ` : ''}rolling (expires ${a.expires_at || '30d'})`;
    lines.push(`- \`${a.archive_id}\` | W${a.wave_num}/${a.total_waves} | ${a.status} | ${scopeTag} | ${a.savings_line} | ${a.feature}`);
  }
  return archiveTextRes(lines.join('\n'));
}

function handleArchiveGetAndPin(action, args, wsRoot) {
  if (action === 'get') {
    const res = pgDb.getPlanArchiveInSqlite(wsRoot, args.archive_id);
    if (!res.ok) {
      return archiveTextRes(`[BLOCKED] **${res.error || 'ARCHIVE_READ_FAILED'}**: ${res.detail || `Archive '${args.archive_id || ''}' could not be retrieved.`}`, true);
    }
    const a = res.archive;
    const files = (a.coverage && Array.isArray(a.coverage.files_touched)) ? a.coverage.files_touched : [];
    const lines = [
      `### Plan Archive: ${a.feature} (\`${a.archive_id}\`)`,
      `[ARCHIVE_VERIFIED: SHA256=${a.verified_sha256} | CODEC=${a.compression_codec} | BYTES=${a.stored_bytes}/${a.raw_bytes} (${a.savings_pct}% saved) | RETENTION=${a.retention_mode}]`,
      `- **Collection**: ${a.collection_name || 'rolling (unassigned)'}${a.expires_at ? ` | **Expires**: ${a.expires_at}` : ''}`,
      `- **Wave**: W${a.wave_num}/${a.total_waves} | **Status**: ${a.status} | **Steps**: ${a.steps_completed}/${a.steps_total} | **Defects**: ${a.defects_resolved}/${a.defects_caught}`,
      `- **Archived At**: ${a.archived_at}`
    ];
    if (files.length > 0) lines.push(`- **Files Touched (${files.length})**: ${files.slice(0, 12).join(', ')}${files.length > 12 ? ` (+${files.length - 12} more)` : ''}`);
    const mdBody = a.payload && typeof a.payload.plan_markdown === 'string' ? a.payload.plan_markdown.trim() : '';
    if (mdBody) lines.push('', '#### Blueprint Preview', '```markdown', mdBody.slice(0, 2400), '```');
    return archiveTextRes(lines.join('\n'));
  }

  const res = pgDb.pinPlanArchiveInSqlite(wsRoot, args.archive_id, args.collection);
  if (!res.ok) return archiveTextRes(`[BLOCKED] **${res.error || 'PIN_FAILED'}**: ${res.detail || 'Could not pin archive.'}`, true);
  const br = res.brotliUpgrade || {};
  const brotliLine = br.thresholdMet
    ? ` | BROTLI_UPGRADE=ACTIVE (upgraded=${br.upgraded}, jobs=${br.totalJobs}, saved=${br.bytesSaved}B)`
    : ` | BROTLI_UPGRADE=STANDBY (jobs=${br.totalJobs || 1}/5)`;
  return archiveTextRes(`[OK] **ARCHIVE PINNED**: \`${res.archiveId}\` -> collection \`${res.collectionName}\` (retention=permanent, expires_at=null, codec=${res.codec}${brotliLine}).`);
}

function handleArchiveReadAndMutate(action, args, wsRoot) {
  if (action === 'get' || action === 'pin') return handleArchiveGetAndPin(action, args, wsRoot);
  if (action === 'delete') {
    const res = pgDb.deletePlanArchiveInSqlite(wsRoot, { archiveId: args.archive_id, collection: args.collection, confirm: args.confirm === true });
    if (!res.ok) return archiveTextRes(`[BLOCKED] **${res.error || 'DELETE_FAILED'}**: ${res.detail || 'No matching archive found.'}`, true);
    if (res.dryRun) {
      const lines = [
        `[DRY_RUN_PREVIEW: DELETE_BLOCKED_UNTIL_CONFIRMED | MATCHED=${res.matchedCount}]`,
        res.warning,
        ...res.targets.map(t => `- \`${t.archive_id}\` | ${t.collection_name || 'rolling'} | W${t.wave_num} | ${t.feature}`)
      ];
      return archiveTextRes(lines.join('\n'));
    }
    return archiveTextRes(`[OK] **ARCHIVE DELETED**: Permanently removed ${res.deletedCount} archive row(s).`);
  }
  if (action === 'browser_plan') {
    const res = pgDb.buildPrecisionBrowserPlanInSqlite(wsRoot, { archiveId: args.archive_id, collection: args.collection });
    if (!res.ok) return archiveTextRes(`[BLOCKED] **${res.error || 'BROWSER_PLAN_FAILED'}**: ${res.detail || 'No archives available for browser plan generation.'}`, true);
    return archiveTextRes(res.markdown);
  }
  const res = pgDb.exportPlanArchiveMarkdown(wsRoot, { archiveId: args.archive_id, collection: args.collection, outPath: args.out_path });
  if (!res.ok) return archiveTextRes(`[BLOCKED] **${res.error || 'EXPORT_FAILED'}**: ${res.detail || 'Could not export archive Markdown.'}`, true);
  return archiveTextRes(`[OK] **ARCHIVE_EXPORTED**: Wrote ${res.archiveCount} verified archive(s) (${res.bytesWritten} B, SHA-256=${res.fileSha256}) to \`${res.outPath}\`.`);
}

function handleArchiveMetrics(args, wsRoot) {
  const arcRes = pgDb.listPlanArchivesInSqlite(wsRoot, { readonly: true, limit: 200 });
  const jobRes = pgDb.queryJobMetricsInSqlite(wsRoot, { limit: args.limit || 20 });
  const codecCounts = { raw: 0, zlib: 0, brotli: 0 };
  for (const a of (arcRes.archives || [])) {
    const c = String(a.compression_codec || 'raw').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(codecCounts, c)) codecCounts[c]++;
  }
  const lines = [
    '### Planning Guard Archive & Velocity Metrics',
    `[ARCHIVE_METRICS: ${arcRes.savingsSummary} | CODECS: raw=${codecCounts.raw},zlib=${codecCounts.zlib},brotli=${codecCounts.brotli}]`
  ];
  if (jobRes && jobRes.ok && jobRes.summary) {
    const s = jobRes.summary;
    const jobsCnt = s.totalJobs != null ? s.totalJobs : 0;
    const fpRate = s.firstPassRate != null ? s.firstPassRate : 0;
    const retriesCnt = s.totalRetries != null ? s.totalRetries : 0;
    const defResolved = s.totalDefectsResolved != null ? s.totalDefectsResolved : 0;
    const defCaught = s.totalDefectsCaught != null ? s.totalDefectsCaught : 0;
    lines.push(`[JOB_METRICS: JOBS=${jobsCnt} | FIRST_PASS=${fpRate}% | RETRIES=${retriesCnt} | DEFECTS_RESOLVED=${defResolved}/${defCaught}]`);
    const kpiSummary = jobRes.kpiSummary || s.kpi || null;
    const waveKpiLine = (kpiSummary && typeof pgDb.formatWaveKpiAnirSummary === 'function')
      ? pgDb.formatWaveKpiAnirSummary(kpiSummary)
      : '';
    if (waveKpiLine) lines.push(waveKpiLine);
  }
  return archiveTextRes(lines.join('\n'));
}

function scanLegacyManifestOrphans(manifestsRoot, legacyFlatFiles) {
  const entries = (manifestsRoot && fs.existsSync(manifestsRoot))
    ? fs.readdirSync(manifestsRoot, { withFileTypes: true })
    : [];
  const orphans = [...legacyFlatFiles];
  const kept = [];
  let totalOrphanBytes = legacyFlatFiles.reduce((acc, f) => acc + f.bytes, 0);
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
    const fullPath = path.resolve(manifestsRoot, ent.name);
    if (!fullPath.startsWith(manifestsRoot + path.sep)) continue;
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(fullPath).size; } catch (err) { void err; }
    let isOrphan = false;
    let reason = 'corrupt_json';
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const mWs = parsed && typeof parsed.workspace_root === 'string' ? parsed.workspace_root.trim() : '';
      if (!mWs) { isOrphan = true; reason = 'missing_workspace_root'; }
      else if (isSyntheticTestWorkspace(mWs)) { isOrphan = true; reason = 'synthetic_test_workspace'; }
      else if (!fs.existsSync(mWs)) { isOrphan = true; reason = 'workspace_missing_on_disk'; }
    } catch (err) {
      void err;
      isOrphan = true;
      reason = 'invalid_json';
    }
    if (isOrphan) {
      orphans.push({ name: ent.name, fullPath, bytes: sizeBytes, reason });
      totalOrphanBytes += sizeBytes;
    } else {
      kept.push(ent.name);
    }
  }
  return { orphans, kept, totalOrphanBytes };
}

function handleArchivePruneLegacy(args) {
  const manifestsRoot = MANIFESTS_DIR ? path.resolve(MANIFESTS_DIR) : '';
  const homeRoot = PLANNING_GUARD_HOME_DIR ? path.resolve(PLANNING_GUARD_HOME_DIR) : '';
  const legacyFlatNames = ['active_status.json', 'defect_ledger.jsonl'];
  const legacyFlatFiles = [];
  if (homeRoot && fs.existsSync(homeRoot)) {
    for (const fname of legacyFlatNames) {
      const fp = path.join(homeRoot, fname);
      if (fs.existsSync(fp)) {
        let sizeBytes = 0;
        try { sizeBytes = fs.statSync(fp).size; } catch (err) { void err; }
        legacyFlatFiles.push({ name: fname, fullPath: fp, bytes: sizeBytes, reason: 'legacy_flat_duplicate' });
      }
    }
  }
  if ((!manifestsRoot || !fs.existsSync(manifestsRoot)) && legacyFlatFiles.length === 0) {
    return archiveTextRes(`[OK] **LEGACY_MANIFESTS_CLEAN**: No legacy manifests directory found (${manifestsRoot || 'UNSET'}).`);
  }
  const { orphans, kept, totalOrphanBytes } = scanLegacyManifestOrphans(manifestsRoot, legacyFlatFiles);
  if (args.confirm !== true) {
    const sampleLines = orphans.slice(0, 15).map(o => `- \`${o.name}\` (${o.bytes}B, ${o.reason})`);
    if (orphans.length > 15) sampleLines.push(`- *(... +${orphans.length - 15} more orphaned legacy manifest(s))*`);
    const lines = [
      `[DRY_RUN_PREVIEW: PRUNE_LEGACY_BLOCKED_UNTIL_CONFIRMED | ORPHANED=${orphans.length} | KEPT=${kept.length} | BYTES=${totalOrphanBytes}]`,
      orphans.length > 0
        ? `Pass \`confirm: true\` to permanently remove ${orphans.length} orphaned legacy manifest(s) from \`${manifestsRoot}\`.`
        : `No orphaned legacy manifests found in \`${manifestsRoot}\` (kept=${kept.length}).`,
      ...sampleLines
    ];
    return archiveTextRes(lines.join('\n'));
  }
  let removedCount = 0;
  let bytesFreed = 0;
  for (const o of orphans) {
    const inManifests = Boolean(manifestsRoot && o.fullPath.startsWith(manifestsRoot + path.sep) && o.fullPath.toLowerCase().endsWith('.json'));
    const inHomeFlat = Boolean(homeRoot && path.dirname(o.fullPath) === homeRoot && legacyFlatNames.includes(o.name));
    if (!inManifests && !inHomeFlat) continue;
    try {
      fs.rmSync(o.fullPath, { force: true });
      removedCount++;
      bytesFreed += o.bytes;
    } catch (err) { void err; }
  }
  return archiveTextRes(`[OK] **LEGACY_MANIFESTS_PRUNED**: removed=${removedCount} | kept=${kept.length} | bytes_freed=${bytesFreed} | dir=${manifestsRoot}`);
}

function handleArchive(args, entry) {
  try {
    if (pgDb && typeof pgDb.ensurePlansDbMigrated === 'function') {
      const dbPath = pgDb.getPlansDbPath();
      if (dbPath && fs.existsSync(dbPath)) pgDb.ensurePlansDbMigrated(dbPath);
    }
  } catch (err) { void err; }
  const action = String(args.action || 'help').trim().toLowerCase();
  const wsRoot = entry.workspaceRoot;

  if (action === 'help' || action === 'list') return handleArchiveHelpAndList(action, args, wsRoot);
  if (action === 'get' || action === 'pin' || action === 'delete' || action === 'browser_plan' || action === 'export') {
    return handleArchiveReadAndMutate(action, args, wsRoot);
  }
  if (action === 'metrics') return handleArchiveMetrics(args, wsRoot);
  if (action === 'prune_legacy') return handleArchivePruneLegacy(args);
  if (action === 'release_lane') return handleArchiveReleaseLane(args, entry, wsRoot);
  return archiveTextRes(`[BLOCKED] Unsupported planning_archive action "${action}". Valid actions: list, get, pin, delete, browser_plan, export, metrics, prune_legacy, release_lane, help.`, true);
}

module.exports = {
  handleArchive
};
