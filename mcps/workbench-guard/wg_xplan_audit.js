'use strict';

/**
 * wg_xplan_audit.js
 * L1 Module: Deterministic Post-Sprint XPLAN Audit Engine for workbench-guard.
 *
 * Strict invariants:
 *   - Requires strictly ./plans_db_contract and Node.js built-ins (acyclic L1).
 *   - Pure 7-bit ASCII, LF line endings, no BOM, zero empty catch blocks.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

let plansDbContract = null;
try {
  plansDbContract = require('./plans_db_contract');
} catch (err) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

function createXplanAuditEngine(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  const contract = safeDeps.plansDbContract !== undefined ? safeDeps.plansDbContract : plansDbContract;
  let NodeDatabaseSync = safeDeps.NodeDatabaseSync !== undefined ? safeDeps.NodeDatabaseSync : null;
  if (!NodeDatabaseSync && safeDeps.NodeDatabaseSync === undefined) {
    try {
      NodeDatabaseSync = require('node:sqlite').DatabaseSync;
    } catch (err) {
      void err;
      NodeDatabaseSync = null;
    }
  }
  const USER_HOME = typeof safeDeps.USER_HOME === 'string'
    ? safeDeps.USER_HOME
    : (process.env.USERPROFILE || process.env.HOME || '');

  const getPlansDbPathForReadOnly = typeof safeDeps.getPlansDbPathForReadOnly === 'function'
    ? safeDeps.getPlansDbPathForReadOnly
    : (dbPathOverride) => {
        if (contract) {
          if (dbPathOverride && String(dbPathOverride).trim()) {
            return contract.resolvePlansDbPath(String(dbPathOverride).trim());
          }
          return contract.resolvePlansDbPath({ userHome: USER_HOME });
        }
        if (dbPathOverride && String(dbPathOverride).trim()) {
          return path.resolve(String(dbPathOverride).trim());
        }
        const envOverride = process.env.PLANNING_GUARD_PLANS_DB;
        if (envOverride && String(envOverride).trim()) {
          return path.resolve(String(envOverride).trim());
        }
        return USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard', 'plans.db') : '';
      };

  const parseUnifiedDiffAddedLines = typeof safeDeps.parseUnifiedDiffAddedLines === 'function'
    ? safeDeps.parseUnifiedDiffAddedLines
    : () => ({ addedText: '', addedLineNumbers: [] });

  const resolveWorkspacePath = typeof safeDeps.resolveWorkspacePath === 'function'
    ? safeDeps.resolveWorkspacePath
    : (inputPath) => path.resolve(String(inputPath || '.'));

  const findVcsRoot = typeof safeDeps.findVcsRoot === 'function'
    ? safeDeps.findVcsRoot
    : () => null;

  const resolveVcsRelativePath = typeof safeDeps.resolveVcsRelativePath === 'function'
    ? safeDeps.resolveVcsRelativePath
    : (vcsRoot, filePath) => (vcsRoot ? path.relative(vcsRoot, path.resolve(filePath)) : '');

  const extractAddedDiffLinesForFile = typeof safeDeps.extractAddedDiffLinesForFile === 'function'
    ? safeDeps.extractAddedDiffLinesForFile
    : () => ({ isTrackedModified: false, addedText: '', addedLineNumbers: [] });

  const checkJsSyntax = typeof safeDeps.checkJsSyntax === 'function'
    ? safeDeps.checkJsSyntax
    : () => null;

  const maskJsNonCodeLiterals = typeof safeDeps.maskJsNonCodeLiterals === 'function'
    ? safeDeps.maskJsNonCodeLiterals
    : (code) => String(code || '');

  const parseTrailingJsonOutput = typeof safeDeps.parseTrailingJsonOutput === 'function'
    ? safeDeps.parseTrailingJsonOutput
    : (raw) => JSON.parse(String(raw || '[]'));

  const auditTestSuiteMutations = typeof safeDeps.auditTestSuiteMutations === 'function'
    ? safeDeps.auditTestSuiteMutations
    : () => ({ flags: [] });

  function detectWorkspaceEncodingPolicy(wsRoot) {
    let requireUtf8Bom = false;
    let requireCrlf = false;
    if (!wsRoot) return { requireUtf8Bom, requireCrlf };
    const rootDir = path.resolve(wsRoot);
    for (const mdName of ['GEMINI.md', 'AGENTS.md']) {
      const mdPath = path.join(rootDir, mdName);
      if (!fs.existsSync(mdPath)) continue;
      try {
        const mdText = fs.readFileSync(mdPath, 'utf8').replace(/^\uFEFF/, '');
        if (/(?:^|[^!\w])ENCODING_UTF8_WITH_BOM(?![\w])/i.test(mdText)) requireUtf8Bom = true;
        if (/(?:^|[^!\w])ENCODING_CRLF(?![\w])/i.test(mdText)) requireCrlf = true;
      } catch (err) {
        void err;
      }
    }
    const ecPath = path.join(rootDir, '.editorconfig');
    if (fs.existsSync(ecPath)) {
      try {
        const ecText = fs.readFileSync(ecPath, 'utf8').replace(/^\uFEFF/, '');
        let inGlobalSection = false;
        let ecCharset = '';
        let ecEol = '';
        for (const rawLine of ecText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line[0] === '#' || line[0] === ';') continue;
          const secMatch = line.match(/^\[(.*)\]$/);
          if (secMatch) {
            const glob = secMatch[1].trim();
            inGlobalSection = (glob === '*' || glob === '*.*');
            continue;
          }
          if (!inGlobalSection) continue;
          const kvMatch = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
          if (!kvMatch) continue;
          const key = kvMatch[1].toLowerCase();
          const val = kvMatch[2].split(/\s+[#;]/)[0].trim().toLowerCase();
          if (key === 'charset') ecCharset = val;
          else if (key === 'end_of_line') ecEol = val;
        }
        if (ecCharset === 'utf-8-bom') requireUtf8Bom = true;
        if (ecEol === 'crlf') requireCrlf = true;
      } catch (err) {
        void err;
      }
    }
    return { requireUtf8Bom, requireCrlf };
  }

  /**
   * Resolves the encoding policy for a target file, scoping out-of-workspace manifest
   * files to their owning repository or marker root rather than the audited workspace.
   */
  function resolveEncodingPolicyForFile(filePath, wsRoot, wsPolicy, policyCache) {
    const fallbackPolicy = wsPolicy || { requireUtf8Bom: false, requireCrlf: false };
    if (!filePath || !wsRoot) return fallbackPolicy;
    const absFile = path.resolve(filePath);
    const absWs = path.resolve(wsRoot);
    const relFromWs = path.relative(absWs, absFile);
    const isInsideWs = relFromWs === '' || (relFromWs !== '..' && !relFromWs.startsWith('..' + path.sep) && !relFromWs.startsWith('../') && !path.isAbsolute(relFromWs));
    if (isInsideWs) return fallbackPolicy;

    const startDir = path.dirname(absFile);
    const cacheKey = process.platform === 'win32' ? startDir.toLowerCase() : startDir;
    if (policyCache && policyCache.has(cacheKey)) return policyCache.get(cacheKey);

    let curDir = startDir;
    let nearestMarkerDir = null;
    let vcsRootDir = null;
    for (let depth = 0; depth < 16 && curDir; depth++) {
      if (!nearestMarkerDir && (fs.existsSync(path.join(curDir, 'GEMINI.md')) || fs.existsSync(path.join(curDir, 'AGENTS.md')) || fs.existsSync(path.join(curDir, '.editorconfig')))) {
        nearestMarkerDir = curDir;
      }
      if (fs.existsSync(path.join(curDir, '.svn')) || fs.existsSync(path.join(curDir, '.git'))) {
        vcsRootDir = curDir;
        break;
      }
      const parent = path.dirname(curDir);
      if (!parent || parent === curDir) break;
      curDir = parent;
    }

    const ownerRoot = nearestMarkerDir || vcsRootDir;
    const resolved = ownerRoot
      ? detectWorkspaceEncodingPolicy(ownerRoot)
      : { requireUtf8Bom: false, requireCrlf: false };
    if (policyCache) policyCache.set(cacheKey, resolved);
    return resolved;
  }

  function collectBatchedSvnAddedLines(vcsRoot) {
    try {
      const diffOut = execFileSync('svn', ['diff'], {
        cwd: vcsRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024,
        timeout: 8000,
        windowsHide: true
      });
      const byFile = new Map();
      const sections = String(diffOut || '').split(/^Index: /m);
      for (const rawSection of sections) {
        if (!rawSection || !rawSection.trim()) continue;
        const nlIdx = rawSection.search(/\r?\n/);
        if (nlIdx === -1) continue;
        const relPath = rawSection.slice(0, nlIdx).trim();
        if (!relPath) continue;
        const parsed = parseUnifiedDiffAddedLines(`Index: ${relPath}${rawSection.slice(nlIdx)}`);
        const absKey = path.resolve(vcsRoot, relPath).toLowerCase();
        byFile.set(absKey, {
          isTrackedModified: true,
          addedText: parsed.addedText,
          addedLineNumbers: parsed.addedLineNumbers
        });
      }
      return byFile;
    } catch (err) {
      void err;
      return null;
    }
  }

  function normalizeLaneIdForXplan(raw) {
    if (contract) return contract.normalizeLaneId(raw);
    if (raw === null || raw === undefined) return 'default';
    const cleaned = String(raw)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 64)
      .replace(/^[-_]+|[-_]+$/g, '');
    return cleaned || 'default';
  }

  function resolveLanePartitionContext(workspaceRoot, opts = {}) {
    const wsNormLower = contract
      ? contract.normaliseWorkspaceRoot(workspaceRoot).toLowerCase()
      : path.resolve(String(workspaceRoot || '.')).replace(/\\/g, '/').toLowerCase();
    const computedBaseHash = contract
      ? contract.computeWorkspaceHash(workspaceRoot)
      : crypto.createHash('sha256').update(wsNormLower).digest('hex').slice(0, 16);
    const explicitHash = opts && opts.workspaceHash ? String(opts.workspaceHash).trim() : '';
    const sepIdx = explicitHash.indexOf('--');
    const uriBaseHash = sepIdx > 0 ? explicitHash.slice(0, sepIdx) : '';
    const uriLane = sepIdx > 0 ? normalizeLaneIdForXplan(explicitHash.slice(sepIdx + 2)) : '';
    const rawLaneOpt = opts && (opts.laneId || opts.lane_id || opts.lane);
    const optLane = (rawLaneOpt !== undefined && rawLaneOpt !== null && String(rawLaneOpt).trim())
      ? normalizeLaneIdForXplan(rawLaneOpt)
      : '';
    const laneId = optLane || uriLane || 'default';
    const baseWsHash = uriBaseHash || (explicitHash && sepIdx < 0 ? explicitHash : computedBaseHash);
    let partitionKey;
    if (explicitHash && sepIdx > 0) {
      partitionKey = explicitHash;
    } else if (explicitHash) {
      partitionKey = laneId === 'default' ? explicitHash : `${explicitHash}--${laneId}`;
    } else {
      partitionKey = laneId === 'default' ? computedBaseHash : `${computedBaseHash}--${laneId}`;
    }
    const isNamedLane = laneId !== 'default' || partitionKey.includes('--');
    return {
      wsNormLower,
      baseWsHash,
      laneId,
      partitionKey,
      explicitHash,
      isNamedLane
    };
  }

  function openPlansDbReadOnlyForAudit(dbPath) {
    if (contract) {
      return contract.openPlansDbReadOnly(dbPath);
    }
    const db = new NodeDatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;');
    } catch (err) {
      void err;
    }
    return db;
  }

  function readSprintManifestFromPlansDb(workspaceRoot, opts = {}) {
    if (!NodeDatabaseSync) return null;
    const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) return null;
    let roDb = null;
    try {
      roDb = openPlansDbReadOnlyForAudit(dbPath);
      const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sprint_manifests'").get();
      if (!tbl) return null;
      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      let row = roDb.prepare(`
        SELECT manifest_json FROM sprint_manifests
        WHERE workspace_hash = ?
        LIMIT 1
      `).get(ctx.partitionKey);
      if (!row && !ctx.explicitHash && !ctx.isNamedLane) {
        row = roDb.prepare(`
          SELECT manifest_json FROM sprint_manifests
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            AND workspace_hash NOT LIKE '%--%'
          LIMIT 1
        `).get(ctx.wsNormLower);
      }
      if (!row || !row.manifest_json) return null;
      const parsed = JSON.parse(row.manifest_json);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
    } catch (err) {
      void err;
      return null;
    } finally {
      if (roDb) { try { roDb.close(); } catch (closeErr) { void closeErr; } }
    }
  }

  function listWaveManifestsFromPlansDb(workspaceRoot, opts = {}) {
    if (!NodeDatabaseSync) return [];
    const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) return [];
    let roDb = null;
    try {
      roDb = openPlansDbReadOnlyForAudit(dbPath);
      const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wave_manifests'").get();
      if (!tbl) return [];
      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      let rows = roDb.prepare(`
        SELECT wave_num, manifest_json, archived_at FROM wave_manifests
        WHERE workspace_hash = ?
        ORDER BY wave_num ASC
      `).all(ctx.partitionKey);
      if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
        rows = roDb.prepare(`
          SELECT wave_num, manifest_json, archived_at FROM wave_manifests
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            AND workspace_hash NOT LIKE '%--%'
          ORDER BY wave_num ASC
        `).all(ctx.wsNormLower);
      }
      const out = [];
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.manifest_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const wNum = (Number.isFinite(Number(parsed.wave_num)) && Number(parsed.wave_num) > 0)
              ? Number(parsed.wave_num)
              : Number(r.wave_num);
            const archivedAt = String(r.archived_at || parsed.archived_at || '').trim();
            out.push({ ...parsed, wave_num: wNum, ...(archivedAt ? { archived_at: archivedAt } : {}) });
          }
        } catch (parseErr) {
          void parseErr;
        }
      }
      return out;
    } catch (err) {
      void err;
      return [];
    } finally {
      if (roDb) { try { roDb.close(); } catch (closeErr) { void closeErr; } }
    }
  }

  function listArchivedFilesFromPlansDb(workspaceRoot, opts = {}) {
    if (!NodeDatabaseSync) return [];
    const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) return [];
    let roDb = null;
    try {
      roDb = openPlansDbReadOnlyForAudit(dbPath);
      const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_archives'").get();
      if (!tbl) return [];
      const arcCols = new Set(
        roDb.prepare('PRAGMA table_info(plan_archives)').all().map(c => String((c && c.name) || '').toLowerCase())
      );
      if (!arcCols.has('coverage_json') || !arcCols.has('status')) return [];
      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      let rows = roDb.prepare(`
        SELECT coverage_json FROM plan_archives
        WHERE workspace_hash = ? AND status IN ('XPLAN_PASSED', 'SUPERSEDED')
      `).all(ctx.partitionKey);
      if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
        rows = roDb.prepare(`
          SELECT coverage_json FROM plan_archives
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            AND workspace_hash NOT LIKE '%--%'
            AND status IN ('XPLAN_PASSED', 'SUPERSEDED')
        `).all(ctx.wsNormLower);
      }
      const out = [];
      for (const r of rows) {
        if (!r || !r.coverage_json) continue;
        try {
          const cov = JSON.parse(String(r.coverage_json));
          if (cov && Array.isArray(cov.files_touched)) {
            for (const tf of cov.files_touched) {
              const cleaned = String(tf || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
              if (cleaned) out.push(cleaned);
            }
          }
        } catch (parseErr) {
          void parseErr;
        }
      }
      return out;
    } catch (dbErr) {
      void dbErr;
      return [];
    } finally {
      if (roDb) {
        try {
          roDb.close();
        } catch (closeErr) {
          void closeErr;
        }
      }
    }
  }

  function listSiblingLaneLeasedFilesFromPlansDb(workspaceRoot, opts = {}) {
    const leasedMap = new Map();
    if (!NodeDatabaseSync) return leasedMap;
    const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) return leasedMap;
    let roDb = null;
    try {
      roDb = openPlansDbReadOnlyForAudit(dbPath);
      const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
      if (!tbl) return leasedMap;
      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      const wsRootResolved = path.resolve(String(workspaceRoot || '.'));
      const rows = roDb.prepare(`
        SELECT lane_id, partition_key, leased_files_json
        FROM workspace_lanes
        WHERE status = 'ACTIVE'
          AND (workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?)
      `).all(ctx.baseWsHash, ctx.wsNormLower);
      for (const row of rows) {
        if (!row) continue;
        const rowLaneId = normalizeLaneIdForXplan(row.lane_id);
        const rowPartKey = String(row.partition_key || '').trim();
        if (rowLaneId === ctx.laneId || (rowPartKey && rowPartKey === ctx.partitionKey)) {
          continue;
        }
        if (!row.leased_files_json) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(String(row.leased_files_json));
        } catch (parseErr) {
          void parseErr;
          parsed = null;
        }
        if (!Array.isArray(parsed)) continue;
        for (const rawFile of parsed) {
          const cleaned = String(rawFile || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
          if (!cleaned) continue;
          const absNorm = (path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsRootResolved, cleaned)).toLowerCase();
          if (!leasedMap.has(absNorm)) {
            leasedMap.set(absNorm, rowLaneId);
          }
        }
      }
      return leasedMap;
    } catch (err) {
      void err;
      return leasedMap;
    } finally {
      if (roDb) {
        try {
          roDb.close();
        } catch (closeErr) { void closeErr; }
      }
    }
  }

  function compareOpCodeOrder(a, b) {
    const partsA = String((a && a.op_code) || '').replace(/^OP_/i, '').split('.').map(n => parseInt(n, 10));
    const partsB = String((b && b.op_code) || '').replace(/^OP_/i, '').split('.').map(n => parseInt(n, 10));
    const len = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < len; i++) {
      const na = Number.isFinite(partsA[i]) ? partsA[i] : 0;
      const nb = Number.isFinite(partsB[i]) ? partsB[i] : 0;
      if (na !== nb) return na - nb;
    }
    return String((a && a.op_code) || '').localeCompare(String((b && b.op_code) || ''));
  }

  function readPlannedOpsFromPlansDb(workspaceRoot, opts = {}) {
    if (!NodeDatabaseSync) return null;
    const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) return null;
    let roDb = null;
    try {
      roDb = openPlansDbReadOnlyForAudit(dbPath);
      const tblRows = roDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'waves', 'steps', 'ops', 'step_companions', 'sprint_manifests', 'wave_manifests', 'plan_archives')"
      ).all();
      const tables = new Set(tblRows.map(r => r && r.name).filter(Boolean));

      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      const explicitHash = ctx.explicitHash;
      const requestedPlanNonce = opts && opts.planNonce ? String(opts.planNonce).trim() : '';
      const wsNormLower = ctx.wsNormLower;
      const wsHash = ctx.partitionKey;

      const readPostVacuumFallback = () => {
        if (requestedPlanNonce && tables.has('sprint_manifests')) {
          let smRow = roDb.prepare('SELECT workspace_hash, manifest_json FROM sprint_manifests WHERE workspace_hash = ? ORDER BY updated_at DESC LIMIT 1').get(wsHash);
          if (!smRow && !explicitHash && !ctx.isNamedLane) {
            smRow = roDb.prepare("SELECT workspace_hash, manifest_json FROM sprint_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY updated_at DESC LIMIT 1").get(wsNormLower);
          }
          if (smRow && smRow.manifest_json) {
            try {
              const parsedSm = JSON.parse(String(smRow.manifest_json));
              const smNonce = parsedSm && parsedSm.plan_nonce ? String(parsedSm.plan_nonce).trim() : '';
              if (smNonce && smNonce === requestedPlanNonce) {
                const smFileSet = new Set();
                for (const f of (Array.isArray(parsedSm.mutated_files) ? parsedSm.mutated_files : [])) {
                  const tf = String(f || '').trim().replace(/\\/g, '/');
                  if (tf) smFileSet.add(tf);
                }
                if (smFileSet.size > 0) {
                  const smOps = Array.from(smFileSet).map((tf, idx) => ({
                    op_code: `SM_${idx + 1}`,
                    verb: 'EDIT',
                    target_file: tf,
                    step_num: 1
                  }));
                  return {
                    program_id: null,
                    workspace_hash: smRow.workspace_hash || wsHash,
                    wave_id: null,
                    wave_num: Number(parsedSm.wave_num) || 1,
                    step_count: Math.max(1, Array.isArray(parsedSm.steps) ? parsedSm.steps.length : 1),
                    cmd_count: 0,
                    ops: smOps,
                    source: 'sprint_manifests_fallback'
                  };
                }
              }
            } catch (parseErr) {
              void parseErr;
            }
          }
        }
        if (tables.has('wave_manifests')) {
          const reqWave = (opts && Number.isFinite(Number(opts.waveNum)) && Number(opts.waveNum) > 0)
            ? Math.trunc(Number(opts.waveNum))
            : 0;
          let wmRow = null;
          if (reqWave > 0) {
            wmRow = roDb.prepare('SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE workspace_hash = ? AND wave_num = ? ORDER BY archived_at DESC LIMIT 1').get(wsHash, reqWave);
            if (!wmRow && !explicitHash && !ctx.isNamedLane) {
              wmRow = roDb.prepare("SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' AND wave_num = ? ORDER BY archived_at DESC LIMIT 1").get(wsNormLower, reqWave);
            }
          }
          if (!wmRow) {
            wmRow = roDb.prepare('SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE workspace_hash = ? ORDER BY wave_num DESC, archived_at DESC LIMIT 1').get(wsHash);
            if (!wmRow && !explicitHash && !ctx.isNamedLane) {
              wmRow = roDb.prepare("SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY wave_num DESC, archived_at DESC LIMIT 1").get(wsNormLower);
            }
          }
          if (wmRow && wmRow.manifest_json) {
            try {
              const parsedWm = JSON.parse(String(wmRow.manifest_json));
              const fileSet = new Set();
              const addArr = (arr) => {
                for (const f of (Array.isArray(arr) ? arr : [])) {
                  const tf = String(f || '').trim().replace(/\\/g, '/');
                  if (tf) fileSet.add(tf);
                }
              };
              addArr(parsedWm && parsedWm.mutated_files);
              addArr(parsedWm && parsedWm.target_files);
              addArr(parsedWm && parsedWm.declared_files);
              if (fileSet.size > 0) {
                const fbOps = Array.from(fileSet).map((tf, idx) => ({
                  op_code: `FB_${idx + 1}`,
                  verb: 'EDIT',
                  target_file: tf,
                  step_num: 1
                }));
                return {
                  program_id: null,
                  workspace_hash: wmRow.workspace_hash || wsHash,
                  wave_id: null,
                  wave_num: Number(wmRow.wave_num) || 1,
                  step_count: Math.max(1, Array.isArray(parsedWm && parsedWm.steps) ? parsedWm.steps.length : 1),
                  cmd_count: 0,
                  ops: fbOps,
                  source: 'wave_manifests_fallback'
                };
              }
            } catch (parseErr) {
              void parseErr;
            }
          }
        }
        if (tables.has('plan_archives')) {
          const arcCols = new Set(
            roDb.prepare('PRAGMA table_info(plan_archives)').all().map(c => String((c && c.name) || '').toLowerCase())
          );
          if (arcCols.has('coverage_json')) {
            let arcRow = roDb.prepare('SELECT workspace_hash, wave_num, steps_total, coverage_json FROM plan_archives WHERE workspace_hash = ? ORDER BY archived_at DESC LIMIT 1').get(wsHash);
            if (!arcRow && !explicitHash && !ctx.isNamedLane) {
              arcRow = roDb.prepare("SELECT workspace_hash, wave_num, steps_total, coverage_json FROM plan_archives WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY archived_at DESC LIMIT 1").get(wsNormLower);
            }
            if (arcRow && arcRow.coverage_json) {
              try {
                const cov = JSON.parse(String(arcRow.coverage_json));
                const files = Array.isArray(cov && cov.files_touched) ? cov.files_touched : [];
                const fbOps = files
                  .map(f => String(f || '').trim().replace(/\\/g, '/'))
                  .filter(Boolean)
                  .map((tf, idx) => ({ op_code: `ARC_${idx + 1}`, verb: 'EDIT', target_file: tf, step_num: 1 }));
                if (fbOps.length > 0) {
                  return {
                    program_id: null,
                    workspace_hash: arcRow.workspace_hash || wsHash,
                    wave_id: null,
                    wave_num: Number(arcRow.wave_num) || 1,
                    step_count: Math.max(1, Number(arcRow.steps_total) || 1),
                    cmd_count: 0,
                    ops: fbOps,
                    source: 'plan_archives_fallback'
                  };
                }
              } catch (parseErr) {
                void parseErr;
              }
            }
          }
        }
        return null;
      };

      if (!tables.has('programs') || !tables.has('waves') || !tables.has('steps') || !tables.has('ops')) {
        return readPostVacuumFallback();
      }

      const progCols = new Set(
        roDb.prepare('PRAGMA table_info(programs)').all().map(c => String((c && c.name) || '').toLowerCase())
      );
      const waveCols = new Set(
        roDb.prepare('PRAGMA table_info(waves)').all().map(c => String((c && c.name) || '').toLowerCase())
      );
      const progSelect = progCols.has('plan_nonce')
        ? 'SELECT program_id, workspace_hash, active_wave, plan_nonce FROM programs'
        : 'SELECT program_id, workspace_hash, active_wave FROM programs';
      const waveSelect = waveCols.has('plan_nonce')
        ? 'SELECT wave_id, wave_num, status, plan_nonce FROM waves'
        : 'SELECT wave_id, wave_num, status FROM waves';

      let progRow = roDb.prepare(`
        ${progSelect}
        WHERE workspace_hash = ?
        LIMIT 1
      `).get(wsHash);
      if (!progRow && !explicitHash && !ctx.isNamedLane) {
        progRow = roDb.prepare(`
          ${progSelect}
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            AND workspace_hash NOT LIKE '%--%'
          LIMIT 1
        `).get(wsNormLower);
      }
      if (!progRow || !progRow.program_id) return readPostVacuumFallback();

      const requestedWaveNum = (opts && Number.isFinite(Number(opts.waveNum)) && Number(opts.waveNum) > 0)
        ? Math.trunc(Number(opts.waveNum))
        : ((Number.isFinite(Number(progRow.active_wave)) && Number(progRow.active_wave) > 0)
          ? Math.trunc(Number(progRow.active_wave))
          : 0);

      let waveRow = null;
      if (requestedWaveNum > 0) {
        waveRow = roDb.prepare(`
          ${waveSelect}
          WHERE program_id = ? AND wave_num = ?
          LIMIT 1
        `).get(progRow.program_id, requestedWaveNum);
      }
      if (!waveRow) {
        waveRow = roDb.prepare(`
          ${waveSelect}
          WHERE program_id = ?
          ORDER BY CASE WHEN status IN ('ACTIVE', 'REMEDIATING', 'EXECUTED_UNAUDITED') THEN 0 ELSE 1 END, wave_num DESC
          LIMIT 1
        `).get(progRow.program_id);
      }
      if (!waveRow || !waveRow.wave_id) return readPostVacuumFallback();
      const dbWaveNonce = (waveRow.plan_nonce && String(waveRow.plan_nonce).trim()) ||
        (progRow.plan_nonce && String(progRow.plan_nonce).trim()) || '';
      if (requestedPlanNonce && dbWaveNonce && dbWaveNonce !== requestedPlanNonce) {
        return readPostVacuumFallback();
      }

      const stepCols = new Set(
        roDb.prepare('PRAGMA table_info(steps)').all().map(c => String((c && c.name) || '').toLowerCase())
      );
      const cmdSelectCols = ['verify_cmd', 'fast_verify_cmd', 'probe_text'].filter(c => stepCols.has(c));
      const hasCmdsJson = stepCols.has('cmds_json');
      const selectStepCols = hasCmdsJson ? [...cmdSelectCols, 'cmds_json'] : cmdSelectCols;
      const selectStepSql = selectStepCols.length > 0
        ? `SELECT step_id, step_num, ${selectStepCols.join(', ')} FROM steps WHERE wave_id = ? ORDER BY step_num ASC`
        : 'SELECT step_id, step_num FROM steps WHERE wave_id = ? ORDER BY step_num ASC';
      const stepRows = roDb.prepare(selectStepSql).all(waveRow.wave_id);

      let cmdCount = 0;
      for (const s of stepRows) {
        for (const col of cmdSelectCols) {
          if (s && s[col] !== null && s[col] !== undefined && String(s[col]).trim() !== '') {
            cmdCount++;
          }
        }
        if (hasCmdsJson && s && s.cmds_json !== null && s.cmds_json !== undefined && String(s.cmds_json).trim() !== '') {
          try {
            const parsedCmds = JSON.parse(String(s.cmds_json));
            if (Array.isArray(parsedCmds)) {
              for (const c of parsedCmds) {
                const txt = typeof c === 'string' ? c.trim() : String((c && c.cmd) || '').trim();
                if (txt) cmdCount++;
              }
            } else if (typeof parsedCmds === 'string' && parsedCmds.trim()) {
              cmdCount++;
            }
          } catch (parseErr) {
            void parseErr;
            cmdCount++;
          }
        }
      }
      if (tables.has('step_companions') && stepRows.length > 0) {
        const compRow = roDb.prepare(`
          SELECT COUNT(*) AS cnt
          FROM step_companions sc
          JOIN steps s ON s.step_id = sc.step_id
          WHERE s.wave_id = ? AND sc.companion_kind = 'CMD_CHECKSUMS'
        `).get(waveRow.wave_id);
        if (compRow && Number(compRow.cnt) > 0) {
          cmdCount += Number(compRow.cnt);
        }
      }

      const opRows = roDb.prepare(`
        SELECT o.op_code, o.verb, o.target_file, s.step_num
        FROM ops o
        JOIN steps s ON s.step_id = o.step_id
        WHERE s.wave_id = ?
        ORDER BY s.step_num ASC, o.op_id ASC
      `).all(waveRow.wave_id);

      const ops = [];
      for (const r of opRows) {
        const tf = String((r && r.target_file) || '').trim().replace(/\\/g, '/');
        if (!tf) continue;
        ops.push({
          op_code: r.op_code || null,
          verb: String((r && r.verb) || 'EDIT').toUpperCase(),
          target_file: tf,
          step_num: Number(r.step_num) || 1
        });
      }
      ops.sort((a, b) => (a.step_num - b.step_num) || compareOpCodeOrder(a, b));

      return {
        program_id: progRow.program_id,
        workspace_hash: progRow.workspace_hash,
        wave_id: waveRow.wave_id,
        wave_num: Number(waveRow.wave_num) || 1,
        step_count: stepRows.length,
        cmd_count: cmdCount,
        ops
      };
    } catch (err) {
      void err;
      return null;
    } finally {
      if (roDb) { try { roDb.close(); } catch (closeErr) { void closeErr; } }
    }
  }

  function runXplanAudit(args, callback) {
    const startTime = Date.now();
    const wsRoot = resolveWorkspacePath((args && (args.workspace_path || args.target_dir)) || '.');
    const fmt = String((args && args.format) || 'anir').toLowerCase();
    const checkHygiene = !args || args.check_hygiene !== false;

    let manifest = null;
    let manifestError = null;
    const requestedLane = (args && typeof args.lane === 'string' && args.lane.trim()) ? args.lane.trim() : '';
    const rawManifestPath = args && args.sprint_manifest_path ? String(args.sprint_manifest_path).trim() : '';
    const sprintUriMatch = /^sqlite:\/\/sprint_manifests(?:\/([^/?#]+))?\/?$/i.exec(rawManifestPath);
    const explicitSprintHash = (sprintUriMatch && sprintUriMatch[1]) ? String(sprintUriMatch[1]).trim() : '';
    if (sprintUriMatch) {
      manifest = readSprintManifestFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(explicitSprintHash ? { workspaceHash: explicitSprintHash } : {}),
        ...(requestedLane ? { laneId: requestedLane } : {})
      });
      if (!manifest) {
        manifestError = `MANIFEST_NOT_FOUND(${explicitSprintHash || 'sqlite://sprint_manifests'})`;
      }
    } else if (/^sqlite:\/\//i.test(rawManifestPath)) {
      manifestError = `MANIFEST_NOT_FOUND(${rawManifestPath})`;
    } else if (rawManifestPath) {
      const mPath = path.isAbsolute(rawManifestPath) ? path.resolve(rawManifestPath) : path.resolve(wsRoot, rawManifestPath);
      if (!fs.existsSync(mPath)) {
        manifestError = `MANIFEST_NOT_FOUND(${path.basename(mPath)})`;
      } else {
        try {
          const parsedM = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          if (!parsedM || typeof parsedM !== 'object' || Array.isArray(parsedM)) {
            manifestError = `MANIFEST_PARSE_ERROR(${path.basename(mPath)}: not a JSON object)`;
          } else {
            manifest = parsedM;
          }
        } catch (mErr) {
          manifestError = `MANIFEST_PARSE_ERROR(${path.basename(mPath)}: ${String((mErr && mErr.message) || mErr).slice(0, 80)})`;
        }
      }
    } else {
      manifest = readSprintManifestFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(requestedLane ? { laneId: requestedLane } : {})
      });
      if (!manifest) {
        try {
          const waveFallbacks = listWaveManifestsFromPlansDb(wsRoot, {
            dbPath: args && args.plans_db_path,
            ...(requestedLane ? { laneId: requestedLane } : {})
          });
          if (Array.isArray(waveFallbacks) && waveFallbacks.length > 0) {
            const reqWaveNum = (args && Number.isFinite(Number(args.wave_num)) && Number(args.wave_num) > 0)
              ? Math.trunc(Number(args.wave_num))
              : 0;
            let pickedWave = reqWaveNum > 0
              ? waveFallbacks.find(w => w && Number(w.wave_num) === reqWaveNum)
              : null;
            if (!pickedWave) {
              pickedWave = waveFallbacks.reduce((best, cur) => {
                if (!cur || typeof cur !== 'object') return best;
                if (!best) return cur;
                return (Number(cur.wave_num) || 0) >= (Number(best.wave_num) || 0) ? cur : best;
              }, null);
            }
            if (pickedWave && typeof pickedWave === 'object') {
              manifest = pickedWave;
            }
          }
        } catch (wfErr) {
          void wfErr;
        }
      }
    }

    const allWaves = Boolean(args && args.all_waves === true);
    const rawWaveDir = args && args.wave_manifests_dir ? String(args.wave_manifests_dir).trim() : '';
    const waveUriMatch = /^sqlite:\/\/wave_manifests(?:\/([^/?#]+)(?:\/wave-(\d+))?)?\/?$/i.exec(rawWaveDir);
    const isSqliteWaveUri = Boolean(waveUriMatch) || /^sqlite:\/\//i.test(rawWaveDir);
    const explicitWaveHash = (waveUriMatch && waveUriMatch[1]) ? String(waveUriMatch[1]).trim() : '';
    const explicitWaveNum = (waveUriMatch && waveUriMatch[2]) ? parseInt(waveUriMatch[2], 10) : 0;
    const manifestLaneId = (manifest && typeof manifest.lane_id === 'string' && manifest.lane_id.trim()) ? manifest.lane_id.trim() : '';
    const laneCtx = resolveLanePartitionContext(wsRoot, {
      laneId: requestedLane || manifestLaneId,
      workspaceHash: explicitSprintHash || explicitWaveHash
    });
    const wsHash = laneCtx.partitionKey;
    let waveDir = '';
    if (allWaves && !isSqliteWaveUri) {
      if (rawWaveDir) {
        const candDir = path.isAbsolute(rawWaveDir) ? path.resolve(rawWaveDir) : path.resolve(wsRoot, rawWaveDir);
        let hasDirectWaves = false;
        try {
          if (fs.existsSync(candDir)) {
            hasDirectWaves = fs.readdirSync(candDir).some(n => /^wave-\d+\.json$/i.test(n));
          }
        } catch (dirErr) {
          void dirErr;
        }
        const nestedHashDir = path.join(candDir, wsHash);
        waveDir = (!hasDirectWaves && fs.existsSync(nestedHashDir)) ? nestedHashDir : candDir;
      } else if (USER_HOME) {
        waveDir = path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard', 'manifests', 'waves', wsHash);
      }
    } else if (allWaves && isSqliteWaveUri && !waveUriMatch) {
      if (!manifestError) manifestError = `MANIFEST_NOT_FOUND(${rawWaveDir})`;
    }

    const waveManifests = [];
    const waveNumsSeen = new Set();
    const waveEntryByNum = new Map();
    const parseWaveTimestampMs = (obj, fallbackPath) => {
      const raw = obj && (obj.archived_at || obj.updated_at || obj.timestamp || obj.created_at);
      if (raw) {
        const ms = Date.parse(String(raw).trim());
        if (Number.isFinite(ms)) return ms;
      }
      if (fallbackPath) {
        try {
          const st = fs.statSync(fallbackPath);
          if (st && Number.isFinite(st.mtimeMs)) return st.mtimeMs;
        } catch (statErr) {
          void statErr;
        }
      }
      return 0;
    };
    if (allWaves) {
      let dbWaveManifests = (!isSqliteWaveUri || waveUriMatch)
        ? listWaveManifestsFromPlansDb(wsRoot, {
          dbPath: args && args.plans_db_path,
          ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : {}),
          ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
        })
        : [];
      if (explicitWaveNum > 0) {
        dbWaveManifests = dbWaveManifests.filter(w => Number(w && w.wave_num) === explicitWaveNum);
      }
      const explicitDiskWaveDirRequested = Boolean(rawWaveDir && !isSqliteWaveUri);
      const shouldReadDiskWaves = Boolean(
        waveDir &&
        fs.existsSync(waveDir) &&
        (explicitDiskWaveDirRequested || dbWaveManifests.length === 0)
      );
      if (shouldReadDiskWaves) {
        try {
          const waveEntries = fs.readdirSync(waveDir, { withFileTypes: true })
            .filter(ent => ent.isFile() && /^wave-\d+\.json$/i.test(ent.name))
            .sort((a, b) => {
              const na = parseInt((a.name.match(/\d+/) || ['0'])[0], 10);
              const nb = parseInt((b.name.match(/\d+/) || ['0'])[0], 10);
              return na - nb;
            });
          for (const ent of waveEntries) {
            const wfPath = path.join(waveDir, ent.name);
            try {
              const parsedW = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
              if (!parsedW || typeof parsedW !== 'object' || Array.isArray(parsedW)) {
                if (!manifestError) manifestError = `MANIFEST_PARSE_ERROR(${ent.name}: not a JSON object)`;
                continue;
              }
              const fnWave = parseInt((ent.name.match(/\d+/) || ['0'])[0], 10);
              const wNum = (Number.isFinite(Number(parsedW.wave_num)) && Number(parsedW.wave_num) > 0)
                ? Number(parsedW.wave_num)
                : fnWave;
              if (wNum > 0) {
                waveEntryByNum.set(wNum, {
                  manifest: parsedW,
                  tsMs: parseWaveTimestampMs(parsedW, wfPath)
                });
                waveNumsSeen.add(wNum);
              } else {
                waveManifests.push(parsedW);
              }
            } catch (wErr) {
              if (!manifestError) {
                manifestError = `MANIFEST_PARSE_ERROR(${ent.name}: ${String((wErr && wErr.message) || wErr).slice(0, 80)})`;
              }
            }
          }
        } catch (dirErr) {
          if (!manifestError) {
            manifestError = `MANIFEST_PARSE_ERROR(wave_manifests_dir: ${String((dirErr && dirErr.message) || dirErr).slice(0, 80)})`;
          }
        }
      }
      for (const dbWm of dbWaveManifests) {
        const wNum = (Number.isFinite(Number(dbWm.wave_num)) && Number(dbWm.wave_num) > 0)
          ? Number(dbWm.wave_num)
          : 0;
        if (wNum > 0 && waveEntryByNum.has(wNum)) {
          if (explicitDiskWaveDirRequested) continue;
          waveEntryByNum.set(wNum, { manifest: dbWm, tsMs: parseWaveTimestampMs(dbWm, null) });
          continue;
        }
        if (wNum > 0) {
          waveEntryByNum.set(wNum, { manifest: dbWm, tsMs: parseWaveTimestampMs(dbWm, null) });
          waveNumsSeen.add(wNum);
        } else {
          waveManifests.push(dbWm);
        }
      }
      for (const entry of waveEntryByNum.values()) {
        waveManifests.push(entry.manifest);
      }
      waveManifests.sort((a, b) => (Number(a && a.wave_num) || 0) - (Number(b && b.wave_num) || 0));
    }
    if (allWaves && manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0) {
      waveNumsSeen.add(Number(manifest.wave_num));
    }
    const wavesAudited = allWaves ? Math.max(waveManifests.length, waveNumsSeen.size) : 0;

    const vcs = findVcsRoot(wsRoot);
    const vcsRoot = (vcs && vcs.vcsRoot) || wsRoot;
    const execOpts = { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024, timeout: 15000, windowsHide: true };

    // 1. Collect sprint diff targets & raw unversioned VCS candidates
    const targetNormMap = new Map();
    const addResolvedTarget = (fullPath) => {
      if (!fullPath) return;
      const resolved = path.resolve(fullPath);
      const key = resolved.toLowerCase();
      if (!targetNormMap.has(key)) targetNormMap.set(key, resolved);
    };
    const addTargetPaths = (rawList) => {
      for (const item of (Array.isArray(rawList) ? rawList : [])) {
        for (const part of String(item || '').split(',')) {
          const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
          if (!cleaned) continue;
          addResolvedTarget(path.isAbsolute(cleaned) ? cleaned : path.resolve(wsRoot, cleaned));
        }
      }
    };
    addTargetPaths(args && args.files);
    addTargetPaths(manifest && manifest.mutated_files);
    for (const wm of waveManifests) {
      addTargetPaths(wm && wm.mutated_files);
    }
    const hasWaveMutatedFiles = waveManifests.some(wm => wm && Array.isArray(wm.mutated_files) && wm.mutated_files.length > 0);
    const hasScopedTargets = Boolean(
      (Array.isArray(args && args.files) && args.files.length > 0) ||
      (manifest && Array.isArray(manifest.mutated_files) && manifest.mutated_files.length > 0) ||
      hasWaveMutatedFiles
    );
    const allowDirtyScopeAbsorption = !hasScopedTargets && !laneCtx.isNamedLane;
    if (laneCtx.isNamedLane && !manifest && waveManifests.length === 0 && !hasScopedTargets) {
      manifestError = manifestError || ('MANIFEST_NOT_FOUND(lane=' + laneCtx.laneId + ')');
    }

    const rawUnversionedEntries = [];
    const svnModifiedNormSet = new Set();
    const vcsModifiedNormSet = new Set();
    const vcsUntrackedNormSet = new Set();
    const vcsAddedNormSet = new Set();
    const vcsTrackedDirtyMap = new Map();
    let vcsError = null;
    if (vcs && vcs.vcsType === 'svn') {
      try {
        const stOut = execFileSync('svn', ['status'], execOpts).toString('utf8');
        for (const ln of stOut.split(/\r?\n/)) {
          if (!ln || !ln.trim()) continue;
          if (ln.startsWith('---') || ln.startsWith('>') || /^Summary of conflicts:/i.test(ln) || ln.length < 9) continue;
          const code = ln[0];
          const rel = ln.slice(8).trim().replace(/\\/g, '/');
          if (!rel) continue;
          const absNorm = path.resolve(vcsRoot, rel).toLowerCase();
          if (code === '?') {
            rawUnversionedEntries.push(rel);
            vcsUntrackedNormSet.add(absNorm);
            continue;
          }
          if (code === 'A') {
            vcsAddedNormSet.add(absNorm);
          }
          if (code === 'M') {
            svnModifiedNormSet.add(absNorm);
            vcsModifiedNormSet.add(absNorm);
          }
          if (code === 'M' || code === 'A' || code === 'R' || code === 'D') {
            const full = path.resolve(vcsRoot, rel);
            const isDir = code !== 'D' && fs.existsSync(full) && fs.statSync(full).isDirectory();
            if (!isDir) {
              vcsTrackedDirtyMap.set(absNorm, { full, rel });
            }
            if ((code === 'M' || code === 'A') && allowDirtyScopeAbsorption) {
              if (fs.existsSync(full) && fs.statSync(full).isFile()) addResolvedTarget(full);
            }
          }
        }
      } catch (vErr) {
        vcsError = `VCS_ERROR(svn status failed: ${String((vErr && vErr.message) || vErr).slice(0, 80)})`;
      }
    } else if (vcs && vcs.vcsType === 'git') {
      try {
        const stOut = execFileSync('git', ['status', '--porcelain', '-uall'], execOpts).toString('utf8');
        for (const ln of stOut.split(/\r?\n/)) {
          if (!ln || ln.length < 4) continue;
          const xy = ln.slice(0, 2);
          const rel = ln.slice(3).trim().replace(/^.*->\s*/, '').replace(/^"|"$/g, '').replace(/\\/g, '/');
          if (!rel) continue;
          const absNorm = path.resolve(vcsRoot, rel).toLowerCase();
          if (xy === '??') {
            rawUnversionedEntries.push(rel);
            vcsUntrackedNormSet.add(absNorm);
            continue;
          }
          if (xy.includes('A')) {
            vcsAddedNormSet.add(absNorm);
          }
          if (xy.includes('M') || xy.includes('R')) {
            vcsModifiedNormSet.add(absNorm);
          }
          if (/[MARD]/.test(xy)) {
            const full = path.resolve(vcsRoot, rel);
            const isDir = !xy.includes('D') && fs.existsSync(full) && fs.statSync(full).isDirectory();
            if (!isDir) {
              vcsTrackedDirtyMap.set(absNorm, { full, rel });
            }
          }
          if (/[MA]/.test(xy) && allowDirtyScopeAbsorption) {
            const full = path.resolve(vcsRoot, rel);
            if (fs.existsSync(full) && fs.statSync(full).isFile()) addResolvedTarget(full);
          }
        }
      } catch (vErr) {
        vcsError = `VCS_ERROR(git status failed: ${String((vErr && vErr.message) || vErr).slice(0, 80)})`;
      }
    }
    const sprintFiles = Array.from(targetNormMap.values());

    // 2. PLAN_PARITY (v4.1 + v4.2 pipe OPs, DELETE checks, ZERO_DECLARED_OPS, Gate 18 SKIP_MANIFEST_PARITY compatibility)
    const findings = [];
    let planParity = 'OK';
    const declaredWriteEditSet = new Set();
    const declaredDeleteSet = new Set();
    const manifestAllVerified = Boolean(
      manifest &&
      !manifestError &&
      Array.isArray(manifest.steps) &&
      manifest.steps.length > 0 &&
      (manifest.total_steps === 0 || manifest.steps.length >= manifest.total_steps) &&
      (manifest.failures || 0) === 0 &&
      (manifest.rollbacks || 0) === 0 &&
      manifest.steps.every(s => s && (s.receipt_sig || s.auto_verify === true))
    );
    const applyDeclaredPlanParity = (declaredOpVerbs, totalDeclaredCmds, parityOpts = {}) => {
      const hasExplicitFiles = Array.isArray(args && args.files) && args.files.length > 0;
      const missingDeclared = [];
      const undeletedDeclared = [];
      for (const [rel, verb] of declaredOpVerbs.entries()) {
        const fFull = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(wsRoot, rel);
        if (verb === 'DELETE') {
          declaredDeleteSet.add(fFull.toLowerCase());
          if (fs.existsSync(fFull)) undeletedDeclared.push(rel);
        } else {
          declaredWriteEditSet.add(fFull.toLowerCase());
          if (!fs.existsSync(fFull)) {
            missingDeclared.push(rel);
          } else if (!hasExplicitFiles) {
            try {
              if (fs.statSync(fFull).isFile()) {
                const normKey = fFull.toLowerCase();
                if (!targetNormMap.has(normKey)) {
                  targetNormMap.set(normKey, fFull);
                  sprintFiles.push(fFull);
                }
              }
            } catch (statErr) {
              void statErr;
            }
          }
        }
      }
      if (declaredOpVerbs.size === 0 && totalDeclaredCmds === 0) {
        planParity = 'ZERO_DECLARED_OPS';
        findings.push('PLAN_PARITY: plan declares zero [OP] or [CMD] directives');
      } else if (missingDeclared.length > 0 && undeletedDeclared.length > 0) {
        planParity = `MISSING(${missingDeclared.length})+UNDELETED(${undeletedDeclared.length})`;
        findings.push(`PLAN_PARITY: missing declared target(s): ${missingDeclared.join(', ')}`);
        findings.push(`PLAN_PARITY: undeleted DELETE target(s): ${undeletedDeclared.join(', ')}`);
      } else if (missingDeclared.length > 0) {
        planParity = `MISSING(${missingDeclared.length})`;
        findings.push(`PLAN_PARITY: missing declared target(s): ${missingDeclared.join(', ')}`);
      } else if (undeletedDeclared.length > 0) {
        planParity = `UNDELETED(${undeletedDeclared.length})`;
        findings.push(`PLAN_PARITY: undeleted DELETE target(s): ${undeletedDeclared.join(', ')}`);
      } else if (manifestAllVerified && !parityOpts.postVacuumFallback) {
        planParity = 'SKIP_MANIFEST_PARITY';
      }
    };
    const explicitPlanPath = args && args.plan_path ? String(args.plan_path).trim() : '';
    const rawPlanPath = explicitPlanPath || (manifest && manifest.plan_path) || '';
    const sqlitePlanMatch = /^sqlite:\/\/plans\.db(?:\/([^/?#]+))?(?:\?.*)?$/i.exec(rawPlanPath);
    const sqlitePlanHash = (sqlitePlanMatch && sqlitePlanMatch[1]) ? String(sqlitePlanMatch[1]).trim() : '';
    const isOtherSqlitePlanUri = Boolean(!sqlitePlanMatch && /^sqlite:\/\//i.test(rawPlanPath));
    if (manifestError) {
      planParity = manifestError.startsWith('MANIFEST_NOT_FOUND') ? 'MANIFEST_NOT_FOUND' : 'MANIFEST_PARSE_ERROR';
      findings.push(manifestError);
    } else if (isOtherSqlitePlanUri) {
      planParity = 'PLAN_NOT_FOUND';
      findings.push(`PLAN_NOT_FOUND(${rawPlanPath})`);
    } else if (sqlitePlanMatch || !rawPlanPath) {
      const requestedWaveNum = (args && Number.isFinite(Number(args.wave_num)) && Number(args.wave_num) > 0)
        ? Math.trunc(Number(args.wave_num))
        : ((manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
          ? Math.trunc(Number(manifest.wave_num))
          : null);
      const manifestPlanNonce = (manifest && manifest.plan_nonce) ? String(manifest.plan_nonce).trim() : '';
      const sqlitePlan = readPlannedOpsFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(sqlitePlanHash ? { workspaceHash: sqlitePlanHash } : (explicitSprintHash ? { workspaceHash: explicitSprintHash } : {})),
        ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {}),
        ...(requestedWaveNum ? { waveNum: requestedWaveNum } : {}),
        ...(manifestPlanNonce ? { planNonce: manifestPlanNonce } : {})
      });
      if (sqlitePlan && (sqlitePlanMatch || sqlitePlan.ops.length > 0 || sqlitePlan.cmd_count > 0 || sqlitePlan.step_count > 0)) {
        const declaredOpVerbs = new Map();
        for (const op of (Array.isArray(sqlitePlan.ops) ? sqlitePlan.ops : [])) {
          const rawVerb = String((op && op.verb) || 'EDIT').toUpperCase();
          const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
          const rel = String((op && op.target_file) || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
          if (!rel) continue;
          declaredOpVerbs.set(rel, verb);
        }
        const isPostVacuumFallback = Boolean(
          sqlitePlan.source === 'wave_manifests_fallback' ||
          sqlitePlan.source === 'plan_archives_fallback' ||
          sqlitePlan.source === 'sprint_manifests_fallback'
        );
        applyDeclaredPlanParity(declaredOpVerbs, Number(sqlitePlan.cmd_count) || 0, {
          postVacuumFallback: isPostVacuumFallback
        });
      } else if (explicitPlanPath) {
        planParity = 'PLAN_NOT_FOUND';
        findings.push(`PLAN_NOT_FOUND(${rawPlanPath})`);
      } else if (manifestAllVerified) {
        planParity = 'SKIP_MANIFEST_PARITY';
      }
    } else {
      const pFull = path.isAbsolute(rawPlanPath) ? path.resolve(rawPlanPath) : path.resolve(wsRoot, rawPlanPath);
      if (fs.existsSync(pFull)) {
        const pTxt = fs.readFileSync(pFull, 'utf8');
        const replaceBlockRx = new RegExp('<<<' + 'REPLACE\\r?\\n(?:[\\s\\S]*?\\r?\\n)?REPLACE' + '>>>', 'g');
        const pHeaderTxt = pTxt.replace(replaceBlockRx, '');
        const declaredOpVerbs = new Map();
        const recordDeclaredOp = (verbRaw, rawPathChunk) => {
          const rawVerb = String(verbRaw || '').toUpperCase();
          const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
          for (const part of String(rawPathChunk || '').split(',')) {
            const rel = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
            if (!rel) continue;
            declaredOpVerbs.set(rel, verb);
          }
        };
        for (const m of pHeaderTxt.matchAll(/\[OP_[0-9.]+\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?/gi)) {
          recordDeclaredOp(m[1], m[2]);
        }
        for (const m of pHeaderTxt.matchAll(/\[OP_[0-9.]+\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/gi)) {
          recordDeclaredOp(m[1], m[2]);
        }
        const totalDeclaredCmds = (pHeaderTxt.match(/^\s*\[CMD_\d+(?:\.\d+)?\s*[:|]/gim) || []).length;
        applyDeclaredPlanParity(declaredOpVerbs, totalDeclaredCmds);
      } else if (explicitPlanPath) {
        planParity = 'PLAN_NOT_FOUND';
        findings.push(`PLAN_NOT_FOUND(${path.basename(pFull)})`);
      } else if (manifestAllVerified) {
        planParity = 'SKIP_MANIFEST_PARITY';
      }
    }

    // 2b. Classify unversioned root + nested stray files (excluding scratch/, ignored dirs, and declared sprint targets)
    const IGNORED_UNVERSIONED_DIRS = new Set(['scratch', 'node_modules', '__pycache__', '.venv', 'venv', '.git', '.svn', 'dist', 'build']);
    const BACKUP_EXT_RX = /(?:\.(?:bak|orig|tmp|swp|swo|rej|old|backup|dmp)|~)$/i;
    const SHELL_REDIR_DEBRIS_RX = /^(?:[0-9]+|nul|null|undefined|true|false|stdout|stderr|out|err|con|prn|aux|&\d*)$|['"`<>|;]/i;
    const sprintTargetNormSet = new Set(sprintFiles.map(f => path.resolve(f).toLowerCase()));
    for (const dNorm of declaredWriteEditSet) sprintTargetNormSet.add(dNorm);
    const auditedScopeNormSet = new Set(sprintTargetNormSet);
    for (const dNorm of declaredDeleteSet) auditedScopeNormSet.add(dNorm);
    for (const tNorm of targetNormMap.keys()) auditedScopeNormSet.add(tNorm);
    const priorLookupOpts = {
      dbPath: args && args.plans_db_path,
      ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : (explicitSprintHash ? { workspaceHash: explicitSprintHash } : {})),
      ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
    };
    const archivedFiles = listArchivedFilesFromPlansDb(wsRoot, priorLookupOpts);
    const priorWaveNormSet = new Set();
    const addPriorWavePath = (rawPath) => {
      for (const part of String(rawPath || '').split(',')) {
        const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
        if (!cleaned) continue;
        const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsRoot, cleaned);
        const norm = resolved.toLowerCase();
        if (!sprintTargetNormSet.has(norm)) priorWaveNormSet.add(norm);
      }
    };
    const currentWaveNumForPrior = (args && Number.isFinite(Number(args.wave_num)) && Number(args.wave_num) > 0)
      ? Math.trunc(Number(args.wave_num))
      : ((manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
        ? Math.trunc(Number(manifest.wave_num))
        : 0);
    try {
      const dbPriorWaves = listWaveManifestsFromPlansDb(wsRoot, priorLookupOpts);
      for (const pwm of dbPriorWaves) {
        if (!pwm || typeof pwm !== 'object') continue;
        const pwmNum = Number(pwm.wave_num) || 0;
        if (currentWaveNumForPrior > 0 && pwmNum >= currentWaveNumForPrior) continue;
        for (const mf of (Array.isArray(pwm.mutated_files) ? pwm.mutated_files : [])) {
          addPriorWavePath(mf);
        }
      }
    } catch (pwErr) {
      void pwErr;
    }
    for (const relOrAbs of archivedFiles) {
      addPriorWavePath(relOrAbs);
      if (allWaves) {
        const resolvedArc = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(wsRoot, relOrAbs);
        auditedScopeNormSet.add(resolvedArc.toLowerCase());
      }
    }
    const siblingLaneLeasedMap = listSiblingLaneLeasedFilesFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      laneId: laneCtx.laneId,
      workspaceHash: laneCtx.partitionKey
    });
    const hasActiveLaneScope = Boolean(
      (requestedLane && normalizeLaneIdForXplan(requestedLane) !== 'default') ||
      (manifestLaneId && normalizeLaneIdForXplan(manifestLaneId) !== 'default') ||
      (explicitSprintHash && explicitSprintHash.includes('--')) ||
      (explicitWaveHash && explicitWaveHash.includes('--')) ||
      (sqlitePlanHash && sqlitePlanHash.includes('--')) ||
      siblingLaneLeasedMap.size > 0
    );
    const siblingLaneLeasedFiles = [];
    const siblingLaneLeasedEntries = [];
    const siblingLaneLeasedSeen = new Set();
    const recordSiblingLaneFile = (absNorm, relFromWs) => {
      if (!siblingLaneLeasedMap.has(absNorm)) return false;
      if (!siblingLaneLeasedSeen.has(absNorm)) {
        siblingLaneLeasedSeen.add(absNorm);
        siblingLaneLeasedFiles.push(relFromWs);
        siblingLaneLeasedEntries.push({
          path: relFromWs,
          lane_id: siblingLaneLeasedMap.get(absNorm)
        });
      }
      return true;
    };
    const wsRootNorm = path.resolve(wsRoot).toLowerCase();
    const vcsRootNorm = path.resolve(vcsRoot).toLowerCase();
    const sprintTouchedDirs = new Set();
    for (const f of sprintFiles) {
      const dirNorm = path.dirname(path.resolve(f)).toLowerCase();
      if (dirNorm !== wsRootNorm && dirNorm !== vcsRootNorm) sprintTouchedDirs.add(dirNorm);
    }
    const hasIgnoredDirSegment = (relSlash, isDir = false) => {
      const segs = relSlash.split('/').filter(Boolean);
      const checkSegs = isDir ? segs : segs.slice(0, -1);
      return checkSegs.some(seg => IGNORED_UNVERSIONED_DIRS.has(seg.toLowerCase()));
    };
    const uncoveredDirtyFiles = [];
    for (const [absNorm, info] of vcsTrackedDirtyMap.entries()) {
      if (auditedScopeNormSet.has(absNorm)) continue;
      const relFromWs = path.relative(wsRoot, info.full).replace(/\\/g, '/');
      if (!relFromWs || relFromWs.startsWith('..')) continue;
      if (hasIgnoredDirSegment(relFromWs, false)) continue;
      if (recordSiblingLaneFile(absNorm, relFromWs)) continue;
      uncoveredDirtyFiles.push(relFromWs);
    }
    const collectNestedFiles = (dirPath, depth = 0, out = []) => {
      if (depth > 3 || out.length >= 50) return out;
      let entries = [];
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch (err) { void err; return out; }
      for (const ent of entries) {
        if (out.length >= 50) break;
        if (ent.isDirectory()) {
          if (IGNORED_UNVERSIONED_DIRS.has(ent.name.toLowerCase())) continue;
          collectNestedFiles(path.join(dirPath, ent.name), depth + 1, out);
        } else if (ent.isFile()) {
          out.push(path.join(dirPath, ent.name));
        }
      }
      return out;
    };
    const unversionedRoot = [];
    const unversionedNested = [];
    const unversionedPriorWave = [];
    const seenUnv = new Set();
    const considerUnversionedFile = (fullFile) => {
      const absNorm = path.resolve(fullFile).toLowerCase();
      if (seenUnv.has(absNorm) || sprintTargetNormSet.has(absNorm)) return;
      const relFromWs = path.relative(wsRoot, fullFile).replace(/\\/g, '/');
      if (!relFromWs || relFromWs.startsWith('..')) return;
      if (hasIgnoredDirSegment(relFromWs, false)) return;
      if (recordSiblingLaneFile(absNorm, relFromWs)) {
        seenUnv.add(absNorm);
        return;
      }
      seenUnv.add(absNorm);
      const baseName = path.basename(fullFile);
      if (priorWaveNormSet.has(absNorm) && !BACKUP_EXT_RX.test(baseName) && !SHELL_REDIR_DEBRIS_RX.test(baseName)) {
        unversionedPriorWave.push(relFromWs);
        return;
      }
      if (!relFromWs.includes('/')) {
        unversionedRoot.push(relFromWs);
        return;
      }
      const parentNorm = path.dirname(path.resolve(fullFile)).toLowerCase();
      if (sprintTouchedDirs.has(parentNorm) || BACKUP_EXT_RX.test(baseName)) {
        unversionedNested.push(relFromWs);
      }
    };
    for (const rel of rawUnversionedEntries) {
      const full = path.resolve(vcsRoot, rel);
      if (!fs.existsSync(full)) continue;
      let st = null;
      try { st = fs.statSync(full); } catch (err) { void err; continue; }
      if (st.isFile()) {
        considerUnversionedFile(full);
      } else if (st.isDirectory()) {
        const relFromWs = path.relative(wsRoot, full).replace(/\\/g, '/');
        if (!relFromWs || relFromWs.startsWith('..') || hasIgnoredDirSegment(relFromWs, true)) continue;
        for (const nestedFile of collectNestedFiles(full)) {
          considerUnversionedFile(nestedFile);
        }
      }
    }
    const hasVcs = Boolean(vcs && (vcs.vcsType === 'svn' || vcs.vcsType === 'git'));
    if (!hasVcs && fs.existsSync(wsRoot)) {
      try {
        for (const ent of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const full = path.join(wsRoot, ent.name);
          const absNorm = path.resolve(full).toLowerCase();
          if (seenUnv.has(absNorm) || sprintTargetNormSet.has(absNorm)) continue;
          let st = null;
          try { st = fs.statSync(full); } catch (err) { void err; continue; }
          if (st.size === 0 || (!/\.jsonl?$/i.test(ent.name) && SHELL_REDIR_DEBRIS_RX.test(ent.name))) {
            seenUnv.add(absNorm);
            unversionedRoot.push(ent.name);
          }
        }
      } catch (dirErr) {
        void dirErr;
      }
    }

    // 3. DIFF_LINT, HYGIENE & FRESHNESS across sprintFiles
    const diffLintFails = [];
    const hygieneFails = [];
    const freshnessFails = [];
    const pyLintTargets = [];
    const jqRx = new RegExp('(?:^|[^\\w$])(?:\\$|j' + 'Query)\\s*\\(|\\$\\.[a-zA-Z]+');
    const secretChecks = [
      { rx: /ghp_[a-zA-Z0-9]{36}/, label: 'GH_TOKEN' },
      { rx: /AKIA[0-9A-Z]{16}/, label: 'AWS_KEY' },
      { rx: new RegExp('-----BEGIN ' + 'PRIVATE KEY-----'), label: 'PRIV_KEY' }
    ];
    const secretScanExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|json|yml|yaml|env|ini|cfg|conf|config|xml|cs|ps1|sh|sql|md|txt)$/i;
    const singleBomExtRx = /\.(?:js|mjs|cjs|py|json|ts|md)$/i;
    const bomRequiredExtRx = /\.(?:js|css|cs|aspx|ashx|sql)$/i;
    const textCrlfExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|css|cs|aspx|ashx|ascx|master|sql|py|json|xml|config|yml|yaml|md|txt)$/i;
    const textNonAsciiExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|cs|sql|py|json|md|yml|yaml|ps1|sh|css|txt)$/i;
    const encodingPolicy = detectWorkspaceEncodingPolicy(wsRoot);
    const filePolicyCache = new Map();
    const batchedSvnDiffs = (vcs && vcs.vcsType === 'svn' && sprintFiles.length > 0)
      ? collectBatchedSvnAddedLines(vcsRoot)
      : null;

    for (const file of sprintFiles) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const rel = path.relative(wsRoot, file).replace(/\\/g, '/') || path.basename(file);
      const ext = path.extname(file).toLowerCase();
      const baseName = path.basename(file);
      const rawBuf = fs.readFileSync(file);
      const code = rawBuf.toString('utf8');
      const needsDiffInfo = ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.py' || secretScanExtRx.test(ext) || textNonAsciiExtRx.test(ext) || /^\.env/i.test(baseName);
      let dInfo = { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
      if (needsDiffInfo) {
        const absPath = path.resolve(file);
        const absKey = absPath.toLowerCase();
        const relFromVcs = vcs ? resolveVcsRelativePath(vcsRoot, absPath) : '';
        const insideVcs = Boolean(vcs && relFromVcs && !relFromVcs.startsWith('..') && !path.isAbsolute(relFromVcs));
        let underUntracked = vcsUntrackedNormSet.has(absKey);
        if (!underUntracked && vcsUntrackedNormSet.size > 0) {
          for (const unv of vcsUntrackedNormSet) {
            if (absKey.startsWith(unv + path.sep) || absKey.startsWith(unv + '/')) {
              underUntracked = true;
              break;
            }
          }
        }
        const isCleanTrackedInVcs = Boolean(
          hasVcs && !vcsError && insideVcs &&
          !vcsModifiedNormSet.has(absKey) &&
          !vcsAddedNormSet.has(absKey) &&
          !underUntracked
        );
        if (isCleanTrackedInVcs) {
          dInfo = { isTrackedModified: true, isTrackedClean: true, addedText: '', addedLineNumbers: [] };
        } else if (vcs && vcs.vcsType === 'svn' && batchedSvnDiffs instanceof Map) {
          if (batchedSvnDiffs.has(absKey) && !vcsAddedNormSet.has(absKey)) {
            dInfo = batchedSvnDiffs.get(absKey);
          } else if (!insideVcs || svnModifiedNormSet.has(absKey)) {
            dInfo = extractAddedDiffLinesForFile(file);
          }
        } else {
          dInfo = extractAddedDiffLinesForFile(file);
        }
      }
      const scanText = dInfo.isTrackedModified ? dInfo.addedText : code;

      if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        const synErr = checkJsSyntax(code, file);
        if (synErr) {
          diffLintFails.push(`${rel}:syntax(${synErr.message.slice(0, 60)})`);
        }
        const maskedFull = maskJsNonCodeLiterals(code);
        let jqScanText = maskedFull;
        if (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers)) {
          const maskedLines = maskedFull.split(/\r?\n/);
          jqScanText = dInfo.addedLineNumbers.map(n => maskedLines[n - 1] || '').join('\n');
        }
        const isGuard = (baseName === 'server.js' || baseName === 'verify.js' || baseName === 'install.js') && /(?:workbench|session|planning|governance)-guard/i.test(file);
        if (!isGuard && jqRx.test(jqScanText.replace(/\$\(\$_\.[a-zA-Z0-9_]+\)/g, ''))) {
          diffLintFails.push(`${rel}:jQuery`);
        }
        const addedLineSet = (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers))
          ? new Set(dInfo.addedLineNumbers)
          : null;
        const emptyCatchRx = /(?:^|[^\w$.])catch\s*(?:\([^)]+\))?\s*\{\s*\}/g;
        let hasEmptyCatch = false;
        let scanPos = 0;
        let scanLine = 1;
        let ecMatch;
        while ((ecMatch = emptyCatchRx.exec(maskedFull)) !== null) {
          if (!addedLineSet) {
            hasEmptyCatch = true;
            break;
          }
          const matchLead = ecMatch[0].startsWith('catch') ? 0 : 1;
          const matchOffset = ecMatch.index + matchLead;
          for (let k = scanPos; k < matchOffset; k++) {
            if (maskedFull.charCodeAt(k) === 10) scanLine++;
          }
          scanPos = matchOffset;
          let endLine = scanLine;
          const matchEnd = ecMatch.index + ecMatch[0].length;
          for (let k = matchOffset; k < matchEnd; k++) {
            if (maskedFull.charCodeAt(k) === 10) endLine++;
          }
          for (let ln = scanLine; ln <= endLine; ln++) {
            if (addedLineSet.has(ln)) {
              hasEmptyCatch = true;
              break;
            }
          }
          if (hasEmptyCatch) break;
        }
        if (hasEmptyCatch) {
          diffLintFails.push(`${rel}:empty_catch`);
        }
      } else if (ext === '.json') {
        try {
          JSON.parse(code.replace(/^\uFEFF/, ''));
        } catch (jErr) {
          diffLintFails.push(`${rel}:json_syntax(${String((jErr && jErr.message) || jErr).slice(0, 60)})`);
        }
      } else if (ext === '.py') {
        pyLintTargets.push({
          file,
          rel,
          is_tracked_modified: Boolean(dInfo.isTrackedModified),
          added_line_numbers: dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers)
            ? dInfo.addedLineNumbers
            : []
        });
      }

      if (secretScanExtRx.test(ext) || /^\.env/i.test(baseName)) {
        for (const sc of secretChecks) {
          if (sc.label === 'PRIV_KEY' && (baseName.startsWith('test_') || baseName === 'verify.js' || baseName === 'server.js')) continue;
          if (sc.rx.test(scanText)) diffLintFails.push(`${rel}:${sc.label}`);
        }
      }

      if (checkHygiene) {
        const fileEncodingPolicy = resolveEncodingPolicyForFile(file, wsRoot, encodingPolicy, filePolicyCache);
        const hasDoubleBom = rawBuf.length >= 6 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF && rawBuf[3] === 0xEF && rawBuf[4] === 0xBB && rawBuf[5] === 0xBF;
        const hasSingleBom = !hasDoubleBom && rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF;
        const isEncryptedSql = ext === '.sql' && /(?:^|[-_])encrypted\.sql$/i.test(baseName);
        if (hasDoubleBom) {
          hygieneFails.push(`${rel}:DOUBLE_BOM`);
        } else if (!fileEncodingPolicy.requireUtf8Bom) {
          if (hasSingleBom && (singleBomExtRx.test(ext) || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
        } else {
          if (hasSingleBom && (ext === '.json' || ext === '.md' || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
          else if (!hasSingleBom && rawBuf.length > 0 && bomRequiredExtRx.test(ext) && !isEncryptedSql) hygieneFails.push(`${rel}:MISSING_BOM`);
        }
        if (/\.(?:js|mjs|cjs|ts|cs|sql|py|json|md)$/i.test(ext) && !isEncryptedSql && code.includes('\u2014')) {
          hygieneFails.push(`${rel}:EMDASH`);
        }
        if (!fileEncodingPolicy.requireUtf8Bom && textNonAsciiExtRx.test(ext) && !isEncryptedSql) {
          const codeLines = code.split(/\r?\n/);
          const scanLineNums = (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers))
            ? dInfo.addedLineNumbers
            : null;
          const lineCount = scanLineNums ? scanLineNums.length : codeLines.length;
          let nonAsciiFinding = '';
          for (let idx = 0; idx < lineCount && !nonAsciiFinding; idx++) {
            const lnNum = scanLineNums ? scanLineNums[idx] : (idx + 1);
            if (lnNum < 1 || lnNum > codeLines.length) continue;
            let lineStr = codeLines[lnNum - 1];
            if (lnNum === 1) lineStr = lineStr.replace(/^\uFEFF+/, '');
            for (let ci = 0; ci < lineStr.length;) {
              const cp = lineStr.codePointAt(ci);
              if (cp > 0x7F && cp !== 0x2014) {
                const hex = cp.toString(16).toUpperCase().padStart(4, '0');
                nonAsciiFinding = `${rel}:NON_ASCII(L${lnNum}:U+${hex})`;
                break;
              }
              ci += cp > 0xFFFF ? 2 : 1;
            }
          }
          if (nonAsciiFinding) {
            hygieneFails.push(nonAsciiFinding);
          }
        }
        if (fileEncodingPolicy.requireCrlf && textCrlfExtRx.test(ext) && !isEncryptedSql && /(?:^|[^\r])\n/.test(code)) {
          hygieneFails.push(`${rel}:BARE_LF`);
        }
        if ((ext === '.js' || ext === '.css') && !/(?:\.min|-mini)\.(?:js|css)$/i.test(baseName)) {
          const stem = path.basename(file, ext);
          const dir = path.dirname(file);
          const siblingCandidates = [`${stem}.min${ext}`, `${stem}-mini${ext}`];
          if (stem.length > 6 && /Origin$/i.test(stem)) {
            const originBase = stem.slice(0, -6);
            siblingCandidates.push(`${originBase}-mini${ext}`, `${originBase}.min${ext}`);
          }
          const srcSt = fs.statSync(file);
          for (const sibName of siblingCandidates) {
            const minSibling = path.join(dir, sibName);
            if (fs.existsSync(minSibling)) {
              const minSt = fs.statSync(minSibling);
              if (minSt.mtimeMs + 5 < srcSt.mtimeMs) {
                freshnessFails.push(`${sibName}<${baseName}`);
              }
            }
          }
        }
      }
    }

    if (pyLintTargets.length > 0) {
      const pyBatchScript = [
        'import ast, json, os, re, sys',
        'items = json.loads(sys.stdin.read() or "[]")',
        'fails = []',
        'ident_rx = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")',
        'for it in items:',
        '    fpath = it["file"]',
        '    rel = it["rel"]',
        '    is_mod = bool(it.get("is_tracked_modified"))',
        '    added_line_nums = set(int(x) for x in (it.get("added_line_numbers") or []) if isinstance(x, int))',
        '    try:',
        '        with open(fpath, "r", encoding="utf-8-sig") as fh:',
        '            src = fh.read()',
        '    except Exception as e:',
        '        fails.append(f"{rel}:py_read_error({str(e)[:50]})")',
        '        continue',
        '    try:',
        '        tree = ast.parse(src, filename=fpath)',
        '    except SyntaxError as se:',
        '        fails.append(f"{rel}:py_syntax(L{se.lineno}:{str(se.msg)[:50]})")',
        '        continue',
        '    if os.path.basename(fpath) == "__init__.py":',
        '        continue',
        '    used = set()',
        '    for n in ast.walk(tree):',
        '        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Load, ast.Del)):',
        '            used.add(n.id)',
        '        elif isinstance(n, ast.Assign):',
        '            for t in n.targets:',
        '                if isinstance(t, ast.Name) and t.id == "__all__" and isinstance(n.value, (ast.List, ast.Tuple, ast.Set)):',
        '                    for elt in n.value.elts:',
        '                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):',
        '                            used.add(elt.value)',
        '        elif isinstance(n, (ast.AnnAssign, ast.arg)) and n.annotation is not None:',
        '            for sub in ast.walk(n.annotation):',
        '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str):',
        '                    used.update(ident_rx.findall(sub.value))',
        '        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.returns is not None:',
        '            for sub in ast.walk(n.returns):',
        '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str):',
        '                    used.update(ident_rx.findall(sub.value))',
        '    src_lines = src.splitlines()',
        '    for n in ast.walk(tree):',
        '        if not isinstance(n, (ast.Import, ast.ImportFrom)):',
        '            continue',
        '        if isinstance(n, ast.ImportFrom) and n.module == "__future__":',
        '            continue',
        '        start_l = max(1, getattr(n, "lineno", 1))',
        '        end_l = max(start_l, getattr(n, "end_lineno", start_l))',
        '        span_lines = src_lines[start_l - 1:end_l]',
        '        if any(("# noqa" in ln.lower() or "# type: ignore" in ln.lower()) for ln in span_lines):',
        '            continue',
        '        if is_mod and not any(ln in added_line_nums for ln in range(start_l, end_l + 1)):',
        '            continue',
        '        for alias in n.names:',
        '            if alias.name == "*":',
        '                continue',
        '            a_start = getattr(alias, "lineno", None)',
        '            a_end = getattr(alias, "end_lineno", None)',
        '            if a_start is None:',
        '                a_start, a_end = start_l, end_l',
        '            else:',
        '                a_end = max(a_start, a_end or a_start)',
        '            if is_mod and not any(ln in added_line_nums for ln in range(a_start, a_end + 1)):',
        '                continue',
        '            bound = alias.asname or (alias.name.split(".")[0] if isinstance(n, ast.Import) else alias.name)',
        '            if bound and bound not in used:',
        '                fails.append(f"{rel}:py_unused_import({bound}@L{a_start})")',
        'print(json.dumps(fails))'
      ].join('\n');
      try {
        const pyExecOpts = { input: JSON.stringify(pyLintTargets), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000, windowsHide: true };
        const pyCandidates = [
          ['python', ['-S', '-c', pyBatchScript]],
          ['python3', ['-S', '-c', pyBatchScript]],
          ['py', ['-3', '-S', '-c', pyBatchScript]]
        ];
        let pyOut = '';
        let lastPyErr = null;
        for (const [pyBin, pyArgs] of pyCandidates) {
          try {
            pyOut = execFileSync(pyBin, pyArgs, pyExecOpts);
            lastPyErr = null;
            break;
          } catch (candErr) {
            lastPyErr = candErr;
            if (!candErr || candErr.code !== 'ENOENT') throw candErr;
          }
        }
        if (lastPyErr) throw lastPyErr;
        const parsedPyFails = parseTrailingJsonOutput(pyOut);
        if (Array.isArray(parsedPyFails)) {
          for (const pf of parsedPyFails) diffLintFails.push(pf);
        }
      } catch (pyErr) {
        diffLintFails.push(`py_lint_error(${String((pyErr && pyErr.message) || pyErr).slice(0, 80)})`);
      }
    }

    // 4. TEST_DIFF anti-falsification check (fail closed on audit errors)
    let testDiffStatus = 'OK';
    try {
      const mutAudit = auditTestSuiteMutations(vcsRoot);
      if (mutAudit && Array.isArray(mutAudit.flags) && mutAudit.flags.length > 0) {
        testDiffStatus = `TEST_DIFF_FAIL(${mutAudit.flags.join(',')})`;
        findings.push(`TEST_DIFF: ${mutAudit.flags.join(', ')}`);
      }
    } catch (tdErr) {
      testDiffStatus = 'TEST_DIFF_ERROR';
      findings.push(`TEST_DIFF_ERROR: ${String((tdErr && tdErr.message) || tdErr).slice(0, 100)}`);
    }

    // 4b. GATE_REGRESSION check comparing current test gate counts against prior wave manifests
    const extractGateCountFromManifest = (m) => {
      if (!m || typeof m !== 'object') return 0;
      let best = 0;
      const consider = (val) => {
        const n = Number(val);
        if (Number.isFinite(n) && n > best) best = Math.trunc(n);
      };
      consider(m.gate_count);
      consider(m.gates_passed);
      consider(m.passed_gates);
      consider(m.total_gates);
      consider(m.tests_passed);
      if (m.metrics && typeof m.metrics === 'object') {
        consider(m.metrics.gate_count);
        consider(m.metrics.gates_passed);
        consider(m.metrics.passed_gates);
        consider(m.metrics.tests_passed);
      }
      if (Array.isArray(m.steps)) {
        for (const st of m.steps) {
          if (!st || typeof st !== 'object') continue;
          consider(st.gates_passed);
          consider(st.gate_count);
          consider(st.passed_gates);
          consider(st.verify_passed);
          consider(st.pass_count);
          const textHint = `${st.verification_proof || ''} ${st.summary || ''}`;
          for (const mKv of textHint.matchAll(/\b(?:passed|gates_passed|pass_count|total\s+gates)\s*[=:]\s*(\d{1,5})\b/gi)) {
            consider(mKv[1]);
          }
          for (const mRatio of textHint.matchAll(/\b(\d{1,5})\/\1\s*(?:gates?|tests?)?\s*pass(?:ed)?\b/gi)) {
            consider(mRatio[1]);
          }
          for (const mCount of textHint.matchAll(/\b(\d{1,5})\s+(?:gates?|tests?)\s+pass(?:ed)?\b/gi)) {
            consider(mCount[1]);
          }
        }
      }
      return best;
    };
    let gateRegressionStatus = 'OK';
    const priorWaveSource = waveManifests.length > 0
      ? waveManifests
      : listWaveManifestsFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
      });
    if (Array.isArray(priorWaveSource) && priorWaveSource.length > 0) {
      const currentWaveNum = (manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
        ? Math.trunc(Number(manifest.wave_num))
        : Math.max(...priorWaveSource.map(w => Number(w && w.wave_num) || 0), 0);
      const currentGateCount = (args && Number.isFinite(Number(args.current_gate_count)) && Number(args.current_gate_count) > 0)
        ? Math.trunc(Number(args.current_gate_count))
        : Math.max(
          extractGateCountFromManifest(manifest),
          ...priorWaveSource
            .filter(w => Number(w && w.wave_num) === currentWaveNum)
            .map(w => extractGateCountFromManifest(w)),
          0
        );
      let priorMaxGateCount = 0;
      for (const pw of priorWaveSource) {
        const pwNum = Number(pw && pw.wave_num) || 0;
        if (currentWaveNum > 0 && pwNum > 0 && pwNum >= currentWaveNum) continue;
        const gCnt = extractGateCountFromManifest(pw);
        if (gCnt > priorMaxGateCount) priorMaxGateCount = gCnt;
      }
      if (priorMaxGateCount > 0 && currentGateCount > 0 && currentGateCount < priorMaxGateCount) {
        gateRegressionStatus = `GATE_REGRESSION(${currentGateCount}<${priorMaxGateCount})`;
        findings.push(`GATE_REGRESSION: current gate count (${currentGateCount}) regressed below prior wave baseline (${priorMaxGateCount})`);
      }
    }

    // 4c. Optional compact changed-file/symbol diff summary (include_summary: true)
    const includeSummary = Boolean(args && args.include_summary === true);
    let diffSummaryEntries = null;
    if (includeSummary) {
      diffSummaryEntries = [];
      const symDefRx = /^(?:\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|\s*(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*[\(:])/;
      for (const file of sprintFiles.slice(0, 25)) {
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
        const rel = path.relative(wsRoot, file).replace(/\\/g, '/') || path.basename(file);
        let fileTxt = '';
        try { fileTxt = fs.readFileSync(file, 'utf8'); } catch (err) { void err; continue; }
        const fileLines = fileTxt.split(/\r?\n/);
        const syms = [];
        const seenSyms = new Set();
        for (const ln of fileLines) {
          const m = symDefRx.exec(ln);
          const sName = m ? (m[1] || m[2] || m[3]) : '';
          if (sName && !seenSyms.has(sName)) {
            seenSyms.add(sName);
            syms.push(sName);
            if (syms.length >= 6) break;
          }
        }
        diffSummaryEntries.push({
          file: rel,
          lines: fileLines.length,
          symbols: syms
        });
      }
    }

    const diffLintStatus = diffLintFails.length === 0 ? 'OK' : `DIFF_LINT_FAIL(${diffLintFails.length})`;
    const hygieneStatus = hygieneFails.length === 0 ? 'OK' : `HYGIENE_FAIL(${hygieneFails.length})`;
    const freshnessStatus = freshnessFails.length === 0 ? 'OK' : `FRESHNESS_FAIL(${freshnessFails.length})`;
    let unversionedStatus = 'OK';
    if (vcsError) {
      unversionedStatus = 'VCS_ERROR';
      findings.push(vcsError);
    } else if (unversionedRoot.length > 0 && unversionedNested.length > 0) {
      unversionedStatus = `UNVERSIONED(${[...unversionedRoot, ...unversionedNested].join(',')})`;
    } else if (unversionedRoot.length > 0) {
      unversionedStatus = `UNVERSIONED_ROOT(${unversionedRoot.join(',')})`;
    } else if (unversionedNested.length > 0) {
      unversionedStatus = `UNVERSIONED_NESTED(${unversionedNested.join(',')})`;
    }

    if (diffLintFails.length > 0) findings.push(`DIFF_LINT: ${diffLintFails.join('; ')}`);
    if (hygieneFails.length > 0) findings.push(`HYGIENE: ${hygieneFails.join('; ')}`);
    if (freshnessFails.length > 0) findings.push(`FRESHNESS: ${freshnessFails.join('; ')}`);
    if (unversionedRoot.length > 0) findings.push(`UNVERSIONED_ROOT: ${unversionedRoot.join(', ')}`);
    if (unversionedNested.length > 0) findings.push(`UNVERSIONED_NESTED: ${unversionedNested.join(', ')}`);
    if (uncoveredDirtyFiles.length > 0) findings.push(`UNCOVERED_DIRTY_FILES=${uncoveredDirtyFiles.length} (${uncoveredDirtyFiles.slice(0, 10).join(', ')})`);
    if (siblingLaneLeasedFiles.length > 0) findings.push(`SIBLING_LANE_LEASED=${siblingLaneLeasedFiles.length} (${siblingLaneLeasedEntries.slice(0, 10).map(e => `${e.path}@${e.lane_id}`).join(', ')})`);

    const hasFailure = Boolean(
      manifestError ||
      vcsError ||
      planParity.startsWith('MISSING') ||
      planParity.startsWith('UNDELETED') ||
      planParity === 'ZERO_DECLARED_OPS' ||
      planParity === 'MANIFEST_PARSE_ERROR' ||
      planParity === 'MANIFEST_NOT_FOUND' ||
      planParity === 'PLAN_NOT_FOUND' ||
      diffLintFails.length > 0 ||
      hygieneFails.length > 0 ||
      freshnessFails.length > 0 ||
      testDiffStatus !== 'OK' ||
      gateRegressionStatus !== 'OK' ||
      unversionedRoot.length > 0 ||
      unversionedNested.length > 0 ||
      (hasActiveLaneScope && uncoveredDirtyFiles.length > 0)
    );
    const verdict = hasFailure ? 'FAIL' : (planParity === 'SKIP_MANIFEST_PARITY' ? 'SKIP_MANIFEST_PARITY' : 'PASS');
    const elapsed = Date.now() - startTime;

    if (fmt === 'json') {
      const jsonPayload = {
        plan_parity: planParity,
        diff_lint: diffLintStatus,
        hygiene: hygieneStatus,
        freshness: freshnessStatus,
        test_diff: testDiffStatus,
        gate_regression: gateRegressionStatus,
        unversioned: unversionedStatus,
        prior_wave_unversioned_files: unversionedPriorWave.length,
        ...(unversionedPriorWave.length > 0 ? { prior_wave_unversioned_paths: unversionedPriorWave } : {}),
        uncovered_dirty_files: uncoveredDirtyFiles.length,
        ...(uncoveredDirtyFiles.length > 0 ? { uncovered_dirty_paths: uncoveredDirtyFiles } : {}),
        sibling_lane_leased_files: siblingLaneLeasedFiles.length,
        ...(siblingLaneLeasedFiles.length > 0 ? { sibling_lane_leased_paths: siblingLaneLeasedFiles, sibling_lane_leases: siblingLaneLeasedEntries } : {}),
        verdict,
        waves_audited: wavesAudited,
        files_audited: sprintFiles.length,
        findings,
        elapsed_ms: elapsed
      };
      if (includeSummary) jsonPayload.summary = diffSummaryEntries;
      return callback({
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify(jsonPayload, null, 2)
        }]
      });
    }

    const waveSegment = (allWaves || wavesAudited > 0) ? ` | WAVES=${wavesAudited}` : '';
    const gateRegSegment = gateRegressionStatus !== 'OK' ? ` | GATE_REGRESSION=${gateRegressionStatus}` : '';
    const priorWaveUnvSegment = unversionedPriorWave.length > 0 ? ` | PRIOR_WAVE_UNVERSIONED=${unversionedPriorWave.length}` : '';
    const uncoveredSegment = uncoveredDirtyFiles.length > 0 ? ` | UNCOVERED_DIRTY_FILES=${uncoveredDirtyFiles.length}` : '';
    const siblingLeaseSegment = siblingLaneLeasedFiles.length > 0 ? ` | SIBLING_LANE_LEASED=${siblingLaneLeasedFiles.length}` : '';
    let text = `[XPLAN_AUDIT | PLAN_PARITY=${planParity} | DIFF_LINT=${diffLintStatus} | HYGIENE=${hygieneStatus} | FRESHNESS=${freshnessStatus} | TEST_DIFF=${testDiffStatus}${gateRegSegment} | UNVERSIONED=${unversionedStatus}${priorWaveUnvSegment}${uncoveredSegment}${siblingLeaseSegment} | VERDICT=${verdict}${waveSegment} | FILES=${sprintFiles.length} | ${elapsed}ms]`;
    if (findings.length > 0) {
      text += `\n[XPLAN_FINDINGS: ${findings.join(' || ')}]`;
    }
    if (includeSummary) {
      const sumStr = (diffSummaryEntries && diffSummaryEntries.length > 0)
        ? diffSummaryEntries.map(s => `${s.file}(${s.lines}L${s.symbols.length ? ':' + s.symbols.join(',') : ''})`).join(' ; ')
        : 'NONE';
      text += `\n[XPLAN_SUMMARY: ${sumStr}]`;
    }
    callback({ isError: false, content: [{ type: 'text', text }] });
  }

  return {
    detectWorkspaceEncodingPolicy,
    resolveEncodingPolicyForFile,
    collectBatchedSvnAddedLines,
    normalizeLaneIdForXplan,
    resolveLanePartitionContext,
    openPlansDbReadOnlyForAudit,
    readSprintManifestFromPlansDb,
    listWaveManifestsFromPlansDb,
    listArchivedFilesFromPlansDb,
    listSiblingLaneLeasedFilesFromPlansDb,
    readPlannedOpsFromPlansDb,
    runXplanAudit
  };
}

module.exports = {
  createXplanAuditEngine
};
