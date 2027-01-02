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
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

let plansDbContract = null;
try {
  plansDbContract = require('./plans_db_contract');
} catch (err) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

let codeHygiene = null;
try {
  codeHygiene = require('./code_hygiene');
} catch (err) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

let xplanAffected = null;
try {
  xplanAffected = require('./wg_xplan_affected');
} catch (err) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'await', 'yield', 'new', 'else', 'do'
]);

const REGEX_PRECEDING_CHARS = new Set([
  '', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>'
]);

function defaultMaskJsNonCodeLiterals(code, options = {}) {
  const src = String(code || '');
  const len = src.length;
  const maskStrings = options.maskStrings !== false;
  const maskComments = options.maskComments !== false;
  const maskRegex = options.maskRegex !== false;
  const out = [];
  let inBlock = false;
  let inLine = false;
  let inStr = null;
  let inRx = false;
  let inRxClass = false;
  let prevNonWs = '';
  let currentWord = '';
  let lastWord = '';
  let wordAfterDot = false;
  const templateBraces = [];

  for (let i = 0; i < len; i++) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    if (ch === '\n' || ch === '\r') {
      if (inLine) inLine = false;
      if (inRx) { inRx = false; inRxClass = false; }
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      out.push(ch);
      continue;
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
        out.push(maskComments ? '  ' : '*/');
      } else {
        out.push(maskComments ? ' ' : ch);
      }
      continue;
    }

    if (inLine) {
      out.push(maskComments ? ' ' : ch);
      continue;
    }

    if (inStr) {
      if (ch === '\\' && next) {
        if (next === '\n' || next === '\r') {
          out.push(maskStrings ? ' ' : ch);
        } else {
          i++;
          out.push(maskStrings ? '  ' : (ch + next));
        }
      } else if (inStr === '`' && ch === '$' && next === '{') {
        templateBraces.push(0);
        inStr = null;
        prevNonWs = '{';
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
        i++;
        out.push(maskStrings ? '  ' : '${');
      } else if (ch === inStr) {
        inStr = null;
        out.push(ch);
        prevNonWs = ch;
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
      } else {
        out.push(maskStrings ? ' ' : ch);
      }
      continue;
    }

    if (inRx) {
      if (ch === '\\' && next) {
        if (next === '\n' || next === '\r') {
          out.push(maskRegex ? ' ' : ch);
        } else {
          i++;
          out.push(maskRegex ? '  ' : (ch + next));
        }
      } else if (ch === '[') {
        inRxClass = true;
        out.push(maskRegex ? ' ' : ch);
      } else if (ch === ']') {
        inRxClass = false;
        out.push(maskRegex ? ' ' : ch);
      } else if (ch === '/' && !inRxClass) {
        inRx = false;
        out.push('/');
        prevNonWs = '/';
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
      } else {
        out.push(maskRegex ? ' ' : ch);
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inBlock = true;
      i++;
      out.push(maskComments ? '  ' : '/*');
      continue;
    }

    if (ch === '/' && next === '/') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inLine = true;
      i++;
      out.push(maskComments ? '  ' : '//');
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inStr = ch;
      out.push(ch);
      continue;
    }

    if (ch === '/') {
      const prevWord = currentWord ? (wordAfterDot ? '' : currentWord) : lastWord;
      if (REGEX_PRECEDING_CHARS.has(prevNonWs) || REGEX_PRECEDING_KEYWORDS.has(prevWord)) {
        inRx = true;
        inRxClass = false;
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
        out.push('/');
        continue;
      }
    }

    if (ch === '{') {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1]++;
      currentWord = '';
      lastWord = '';
      wordAfterDot = false;
      prevNonWs = '{';
      out.push('{');
      continue;
    }

    if (ch === '}') {
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] > 0) {
          templateBraces[templateBraces.length - 1]--;
          currentWord = '';
          lastWord = '';
          wordAfterDot = false;
          prevNonWs = '}';
          out.push('}');
        } else {
          templateBraces.pop();
          inStr = '`';
          currentWord = '';
          lastWord = '';
          wordAfterDot = false;
          prevNonWs = '}';
          out.push(maskStrings ? ' ' : '}');
        }
        continue;
      }
      currentWord = '';
      lastWord = '';
      wordAfterDot = false;
      prevNonWs = '}';
      out.push('}');
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\uFEFF') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      out.push(ch);
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!currentWord) wordAfterDot = (prevNonWs === '.');
      currentWord += ch;
      prevNonWs = ch;
      out.push(ch);
      continue;
    }

    currentWord = '';
    lastWord = '';
    wordAfterDot = false;
    prevNonWs = ch;
    out.push(ch);
  }

  return out.join('');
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
  const receiptHmac = (safeDeps.receiptHmac && typeof safeDeps.receiptHmac === 'object')
    ? safeDeps.receiptHmac
    : null;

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
    : defaultMaskJsNonCodeLiterals;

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
          addedLineNumbers: parsed.addedLineNumbers,
          deletedLineCount: Number.isFinite(Number(parsed.deletedLineCount)) ? Math.max(0, Math.trunc(Number(parsed.deletedLineCount))) : 0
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
      const wmCols = new Set(
        roDb.prepare('PRAGMA table_info(wave_manifests)').all().map(c => String((c && c.name) || '').toLowerCase())
      );
      const verdictColSql = wmCols.has('xplan_verdict') ? ', xplan_verdict' : '';
      let rows = roDb.prepare(`
        SELECT wave_num, manifest_json, archived_at${verdictColSql} FROM wave_manifests
        WHERE workspace_hash = ?
        ORDER BY wave_num ASC
      `).all(ctx.partitionKey);
      if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
        rows = roDb.prepare(`
          SELECT wave_num, manifest_json, archived_at${verdictColSql} FROM wave_manifests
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
            const rowVerdict = r.xplan_verdict !== undefined && r.xplan_verdict !== null
              ? String(r.xplan_verdict).trim()
              : (parsed.xplan_verdict !== undefined && parsed.xplan_verdict !== null ? String(parsed.xplan_verdict).trim() : '');
            out.push({
              ...parsed,
              wave_num: wNum,
              ...(archivedAt ? { archived_at: archivedAt } : {}),
              ...(rowVerdict ? { xplan_verdict: rowVerdict } : {})
            });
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
      const passedOnly = Boolean(opts && opts.passedOnly === true);
      const beforeWaveNum = (opts && Number.isFinite(Number(opts.beforeWaveNum)) && Number(opts.beforeWaveNum) > 0)
        ? Math.trunc(Number(opts.beforeWaveNum))
        : 0;
      const hasWaveNumCol = arcCols.has('wave_num');
      const statusFilterSql = passedOnly
        ? "status = 'XPLAN_PASSED'"
        : "status IN ('XPLAN_PASSED', 'SUPERSEDED')";
      const waveFilterSql = (beforeWaveNum > 0 && hasWaveNumCol)
        ? (passedOnly
          ? ` AND wave_num IS NOT NULL AND wave_num < ${beforeWaveNum}`
          : ` AND (wave_num IS NULL OR wave_num < ${beforeWaveNum})`)
        : ((passedOnly && beforeWaveNum > 0) ? ' AND 0 = 1' : '');
      const ctx = resolveLanePartitionContext(workspaceRoot, opts);
      let rows = roDb.prepare(`
        SELECT coverage_json FROM plan_archives
        WHERE workspace_hash = ? AND ${statusFilterSql}${waveFilterSql}
      `).all(ctx.partitionKey);
      if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
        rows = roDb.prepare(`
          SELECT coverage_json FROM plan_archives
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            AND workspace_hash NOT LIKE '%--%'
            AND ${statusFilterSql}${waveFilterSql}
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

      const opsCols = new Set(roDb.prepare('PRAGMA table_info(ops)').all().map(c => String(c.name || '').toLowerCase()));
      const specColSql = opsCols.has('spec_text') ? ', o.spec_text' : '';
      const opRows = roDb.prepare(`
        SELECT o.op_code, o.verb, o.target_file, s.step_num${specColSql}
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
          step_num: Number(r.step_num) || 1,
          spec_text: opsCols.has('spec_text') ? String((r && r.spec_text) || '') : ''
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

  const PATH_LEAK_PLACEHOLDER_USERS = new Set([
    'user', 'username', 'alice', 'bob', 'example', 'sample', 'test', 'runner',
    'vscode', 'public', 'default', 'admin', 'root', 'ubuntu', 'dev',
    'operator', 'anonymous', 'guest'
  ]);
  const PATH_LEAK_WEB_SEGMENTS = new Set([
    'dashboard', 'about', 'index', 'home', 'login', 'logout', 'signin', 'signup',
    'register', 'profile', 'settings', 'account', 'overview', 'feed', 'explore',
    'search', 'help', 'support', 'contact', 'pricing', 'docs', 'blog', 'news',
    'welcome', 'landing', 'portal', 'page', 'pages', 'api', 'assets', 'static',
    'auth', 'callback', 'health', 'status', 'terms', 'privacy', 'faq'
  ]);
  const PATH_LEAK_WEB_ATTR_RX = /\b(?:href|to|action|route|pathname|redirect|routerLink|navLink|permalink)\s*[:=]\s*["'`]?$/i;

  function scanPersonalPathLeaks(content, rawPath, options = {}) {
    const text = typeof content === 'string' ? content : String(content || '');
    if (!text) return [];
    const opts = options && typeof options === 'object' ? options : {};
    const includeAlice = Boolean(opts.includeAlice);
    const skipComments = opts.skipComments !== false;
    const rawStr = String(rawPath || '').trim();
    const normPath = rawStr.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (normPath) {
      if (/(?:^|\/)scratch\//.test(normPath)) {
        return [];
      }
      if (/(?:^|\/)\.gemini\/(?:config|antigravity)\//.test(normPath)) {
        return [];
      }
    }
    const baseName = rawStr ? (rawStr.split(/[\\/]/).pop() || '') : '';
    const baseLower = baseName.toLowerCase();
    if (baseLower) {
      if (/^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i.test(baseLower) || /\.lock$/i.test(baseLower)) {
        return [];
      }
      if (/(?:\.min|-mini)\.(?:js|mjs|cjs|css)$/i.test(baseLower) || /\.map$/i.test(baseLower)) {
        return [];
      }
      if (baseLower.startsWith('test_') || /^verify(?:\.[^.]+)?$/i.test(baseLower)) {
        return [];
      }
    }

    const ext = path.extname(baseLower);
    const isJsExt = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(baseLower);
    const isDocLike = ext === '.md' || ext === '.txt';
    const workText = (skipComments && isJsExt)
      ? maskJsNonCodeLiterals(text, { maskStrings: false, maskComments: true, maskRegex: true })
      : text;
    const rawLines = text.split(/\r?\n/);
    const workLines = workText.split(/\r?\n/);
    const hits = [];

    const isWinDrivePrefix = (prefix) => /(?:^|[^A-Za-z0-9_])[A-Za-z]:$/.test(prefix);

    const checkRules = [
      {
        label: 'WIN_USER_PATH',
        rx: /(?:^|[^A-Za-z0-9_])([A-Za-z]:(?:\\\\|[\\/])+[Uu]sers(?:\\\\|[\\/])+([A-Za-z0-9_.-]+)(?:(?:\\\\|[\\/])[^\s"'`)<>\]};,]*)?)/g,
        filter: (_prefix, seg) => {
          const low = seg.toLowerCase();
          if (includeAlice && low === 'alice') return false;
          return PATH_LEAK_PLACEHOLDER_USERS.has(low);
        }
      },
      {
        label: 'WIN_DEV_PATH',
        rx: /(?:^|[^A-Za-z0-9_])([D-Z]:(?:\\\\|[\\/])+(?:Backup|Repositories|WORKS)(?:\\\\|[\\/])+([A-Za-z0-9_.-]+)(?:(?:\\\\|[\\/])[^\s"'`)<>\]};,]*)?)/gi,
        filter: () => false
      },
      {
        label: 'WSL_USER_PATH',
        rx: /(?:^|file:\/\/|[\s"'`(=:,;\[{>])(\/mnt\/[a-z]\/[Uu]sers\/([A-Za-z0-9_.-]+)(?:\/[^\s"'`)<>\]};,]*)?)/g,
        filter: (prefix, seg) => isWinDrivePrefix(prefix) || PATH_LEAK_PLACEHOLDER_USERS.has(seg.toLowerCase())
      },
      {
        label: 'MACOS_USER_PATH',
        rx: /(?:^|file:\/\/|[\s"'`(=:,;\[{>])(\/Users\/([A-Za-z0-9_.-]+)(?:\/[^\s"'`)<>\]};,]*)?)/g,
        filter: (prefix, seg) => isWinDrivePrefix(prefix) || PATH_LEAK_PLACEHOLDER_USERS.has(seg.toLowerCase()) || PATH_LEAK_WEB_ATTR_RX.test(prefix)
      },
      {
        label: 'LINUX_USER_PATH',
        rx: /(?:^|file:\/\/|[\s"'`(=:,;\[{>])(\/home\/([A-Za-z0-9_.-]+)(?:\/[^\s"'`)<>\]};,]*)?)/g,
        filter: (prefix, seg) => {
          if (isWinDrivePrefix(prefix)) return true;
          const low = seg.toLowerCase();
          const segNoExt = low.replace(/\.(?:html?|php|aspx?)$/i, '');
          return PATH_LEAK_PLACEHOLDER_USERS.has(low) || PATH_LEAK_WEB_SEGMENTS.has(segNoExt) || PATH_LEAK_WEB_ATTR_RX.test(prefix);
        }
      }
    ];

    for (let i = 0; i < rawLines.length && hits.length < 8; i++) {
      const rawLine = rawLines[i];
      if (!rawLine || !rawLine.trim()) continue;
      if (skipComments) {
        if (/^\s*(?:\/\/|\/\*|\*\/|\*(?:\s|$)|<!--)/.test(rawLine)) continue;
        if (!isDocLike && /^\s*(?:#|--|;)/.test(rawLine)) continue;
      }

      let line = workLines[i] !== undefined ? workLines[i] : rawLine;
      if (skipComments && !isJsExt && !baseLower && /\b(?:const|let|var|return|throw|new|match|test|exec|replace|search|split)\b/.test(line)) {
        line = maskJsNonCodeLiterals(line, { maskStrings: false, maskComments: true, maskRegex: true });
      }
      if (!line.trim()) continue;
      const noUrl = line.replace(/\bhttps?:\/\/[^\s"'`)<>\]}]+/gi, ' ');

      for (const rule of checkRules) {
        rule.rx.lastIndex = 0;
        let m;
        while ((m = rule.rx.exec(noUrl)) !== null) {
          const matchedPath = m[1];
          const seg = m[2] || '';
          const leadLen = m[0].length - matchedPath.length;
          const prefix = noUrl.slice(0, m.index + leadLen);
          if (rule.filter(prefix, seg)) continue;
          hits.push({ label: rule.label, match: matchedPath, line: i + 1 });
          if (hits.length >= 8) break;
        }
        if (hits.length >= 8) break;
      }
    }
    return hits;
  }

  function splitTopLevelCsv(chunk) {
    const items = [];
    let braceDepth = 0;
    let bracketDepth = 0;
    let parenDepth = 0;
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        items.push(chunk.slice(start, i));
        start = i + 1;
      }
    }
    items.push(chunk.slice(start));
    return items;
  }

  function findBalancedDelimiterEnd(text, openIdx, openCh, closeCh) {
    let depth = 0;
    for (let i = openIdx; i < text.length; i++) {
      if (text[i] === openCh) depth++;
      else if (text[i] === closeCh) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function findBalancedBlockEnd(text, openBraceIdx) {
    return findBalancedDelimiterEnd(text, openBraceIdx, '{', '}');
  }

  function parseDestructuredBindingNames(innerText) {
    const syms = [];
    for (const rawItem of splitTopLevelCsv(innerText)) {
      const item = rawItem.trim();
      if (!item || item.startsWith('...')) continue;
      const lhs = item.split('=')[0].trim();
      const colonIdx = lhs.indexOf(':');
      const propName = (colonIdx !== -1 ? lhs.slice(0, colonIdx) : lhs).trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(propName)) {
        syms.push(propName);
      }
    }
    return syms;
  }

  function parseTargetVarExportNames(declText, isDestructured) {
    const names = [];
    let isDynamic = false;
    for (const rawItem of splitTopLevelCsv(declText)) {
      const item = rawItem.trim();
      if (!item) continue;
      if (!isDestructured && item.startsWith('...')) continue;
      const lhsRaw = item.split('=')[0].trim();
      const lhs = isDestructured ? lhsRaw.replace(/^\.\.\.\s*/, '') : lhsRaw;
      if (!lhs) continue;
      const colonIdx = lhs.indexOf(':');
      const exported = isDestructured
        ? (colonIdx !== -1 ? lhs.slice(colonIdx + 1) : lhs).trim()
        : (colonIdx !== -1 ? lhs.slice(0, colonIdx) : lhs).trim();
      if (isDestructured && (exported.startsWith('{') || exported.startsWith('['))) {
        isDynamic = true;
        continue;
      }
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported)) {
        names.push(exported);
      }
    }
    return { names, isDynamic };
  }

  function parseEsmNamedSpecifiers(clause) {
    const syms = [];
    let checkDefault = false;
    const trimmed = clause.trim();
    if (!trimmed) return { syms, checkDefault };

    let rest = trimmed;
    const braceStart = rest.indexOf('{');
    if (braceStart !== -1) {
      const beforeBrace = rest.slice(0, braceStart).replace(/,\s*$/, '').trim();
      if (beforeBrace && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
        checkDefault = true;
      }
      const braceEnd = rest.lastIndexOf('}');
      if (braceEnd > braceStart) {
        const inside = rest.slice(braceStart + 1, braceEnd);
        for (const rawSpec of splitTopLevelCsv(inside)) {
          const spec = rawSpec.trim();
          if (!spec || /^type\s+/.test(spec)) continue;
          const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*$/.exec(spec);
          if (asMatch) {
            syms.push(asMatch[1]);
          } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
            syms.push(spec);
          }
        }
      }
      return { syms, checkDefault };
    }

    if (!rest.startsWith('*') && /^[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(rest)) {
      checkDefault = true;
    }
    return { syms, checkDefault };
  }

  function resolveLocalJsModuleTarget(fromDir, rawSpecifier) {
    const cleanSpec = String(rawSpecifier || '').split(/[?#]/)[0].trim();
    if (!cleanSpec || (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../') && cleanSpec !== '.' && cleanSpec !== '..')) {
      return null;
    }
    const base = path.resolve(fromDir, cleanSpec);
    const tryFile = (cand) => {
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch (err) {
        void err;
      }
      return '';
    };

    const direct = tryFile(base);
    if (direct) return { resolved: direct, isJson: /\.json$/i.test(direct), spec: cleanSpec };

    const exts = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];
    for (const ext of exts) {
      const hit = tryFile(base + ext);
      if (hit) return { resolved: hit, isJson: ext === '.json', spec: cleanSpec };
    }

    const remapPairs = [
      [/\.js$/i, ['.ts', '.tsx', '.jsx']],
      [/\.mjs$/i, ['.mts']],
      [/\.cjs$/i, ['.cts']]
    ];
    for (const [extRx, replacements] of remapPairs) {
      if (!extRx.test(base)) continue;
      for (const rep of replacements) {
        const hit = tryFile(base.replace(extRx, rep));
        if (hit) return { resolved: hit, isJson: false, spec: cleanSpec };
      }
    }

    try {
      if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        for (const ext of exts) {
          const hit = tryFile(path.join(base, 'index' + ext));
          if (hit) return { resolved: hit, isJson: ext === '.json', spec: cleanSpec };
        }
      }
    } catch (err) {
      void err;
    }

    return { resolved: '', isJson: false, spec: cleanSpec };
  }

  function collectTryCatchRanges(maskedCode) {
    const ranges = [];
    const tryRx = /(?:^|[^\w$.])try\s*\{/g;
    let m;
    while ((m = tryRx.exec(maskedCode)) !== null) {
      const openIdx = m.index + m[0].length - 1;
      const closeIdx = findBalancedBlockEnd(maskedCode, openIdx);
      if (closeIdx !== -1) ranges.push([openIdx, closeIdx]);
    }
    const catchRx = /(?:^|[^\w$.])catch\b/g;
    while ((m = catchRx.exec(maskedCode)) !== null) {
      let pos = m.index + m[0].length;
      while (pos < maskedCode.length && /\s/.test(maskedCode[pos])) pos++;
      if (maskedCode[pos] === '(') {
        const parenEnd = findBalancedDelimiterEnd(maskedCode, pos, '(', ')');
        if (parenEnd === -1) continue;
        pos = parenEnd + 1;
        while (pos < maskedCode.length && /\s/.test(maskedCode[pos])) pos++;
      }
      if (maskedCode[pos] === '{') {
        const closeIdx = findBalancedBlockEnd(maskedCode, pos);
        if (closeIdx !== -1) ranges.push([pos, closeIdx]);
      }
    }
    return ranges;
  }

  function isOffsetInRanges(offset, ranges) {
    for (let i = 0; i < ranges.length; i++) {
      if (offset >= ranges[i][0] && offset <= ranges[i][1]) return true;
    }
    return false;
  }

  function extractLocalJsImports(rawCode, maskedBoth) {
    const refs = [];
    const consumedRequirePositions = new Set();
    const tryCatchRanges = collectTryCatchRanges(maskedBoth);

    const destructReqRx = /(?:^|[;\n{}])\s*(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(['"`])(\s*)\2\s*\)/g;
    let m;
    while ((m = destructReqRx.exec(maskedBoth)) !== null) {
      const closeQuoteIdx = maskedBoth.lastIndexOf(m[2], m.index + m[0].length - 1);
      const specStart = closeQuoteIdx - m[3].length;
      const openQuoteIdx = specStart - 1;
      const reqOffset = maskedBoth.lastIndexOf('require', openQuoteIdx);
      if (openQuoteIdx < 0 || reqOffset < m.index) continue;
      consumedRequirePositions.add(reqOffset);
      const spec = rawCode.slice(specStart, closeQuoteIdx);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      refs.push({
        spec,
        symbols: parseDestructuredBindingNames(m[1]),
        checkDefault: false,
        inTryCatch: isOffsetInRanges(reqOffset, tryCatchRanges)
      });
    }

    const memberReqRx = /(?:^|[^\w$.])require\s*\(\s*(['"`])(\s*)\1\s*\)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
    while ((m = memberReqRx.exec(maskedBoth)) !== null) {
      const reqOffset = maskedBoth.indexOf('require', m.index);
      consumedRequirePositions.add(reqOffset);
      const closeParenIdx = maskedBoth.indexOf(')', reqOffset);
      const quoteStart = maskedBoth.indexOf(m[1], reqOffset);
      if (quoteStart === -1 || closeParenIdx === -1) continue;
      const spec = rawCode.slice(quoteStart + 1, quoteStart + 1 + m[2].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      refs.push({
        spec,
        symbols: [m[3]],
        checkDefault: false,
        inTryCatch: isOffsetInRanges(reqOffset, tryCatchRanges)
      });
    }

    const bareReqRx = /(?:^|[^\w$.])require\s*\(\s*(['"`])(\s*)\1\s*\)/g;
    while ((m = bareReqRx.exec(maskedBoth)) !== null) {
      const reqOffset = maskedBoth.indexOf('require', m.index);
      if (consumedRequirePositions.has(reqOffset)) continue;
      const quoteStart = maskedBoth.indexOf(m[1], reqOffset);
      if (quoteStart === -1) continue;
      const spec = rawCode.slice(quoteStart + 1, quoteStart + 1 + m[2].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      refs.push({
        spec,
        symbols: [],
        checkDefault: false,
        inTryCatch: isOffsetInRanges(reqOffset, tryCatchRanges)
      });
    }

    const esmClauseRx = /(?:^|[;\n}])\s*import\s+(?:(type)\s+)?([A-Za-z_$*{}][A-Za-z0-9_$,*\s{}]*?)\s+from\s*(['"`])(\s*)\3/g;
    while ((m = esmClauseRx.exec(maskedBoth)) !== null) {
      if (m[1]) continue;
      const quoteStart = maskedBoth.lastIndexOf(m[3], m.index + m[0].length - 1);
      const specStart = quoteStart - m[4].length;
      const spec = rawCode.slice(specStart, specStart + m[4].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      const parsed = parseEsmNamedSpecifiers(m[2]);
      refs.push({ spec, symbols: parsed.syms, checkDefault: parsed.checkDefault, inTryCatch: false });
    }

    const esmSideEffectRx = /(?:^|[;\n}])\s*import\s*(['"`])(\s*)\1/g;
    while ((m = esmSideEffectRx.exec(maskedBoth)) !== null) {
      const quoteStart = maskedBoth.indexOf(m[1], m.index);
      const spec = rawCode.slice(quoteStart + 1, quoteStart + 1 + m[2].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      refs.push({ spec, symbols: [], checkDefault: false, inTryCatch: false });
    }

    const dynImportRx = /(?:^|[^\w$.])import\s*\(\s*(['"`])(\s*)\1\s*\)/g;
    while ((m = dynImportRx.exec(maskedBoth)) !== null) {
      const impOffset = maskedBoth.indexOf('import', m.index);
      const quoteStart = maskedBoth.indexOf(m[1], impOffset);
      const spec = rawCode.slice(quoteStart + 1, quoteStart + 1 + m[2].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      refs.push({
        spec,
        symbols: [],
        checkDefault: false,
        inTryCatch: isOffsetInRanges(impOffset, tryCatchRanges)
      });
    }

    const reexportRx = /(?:^|[;\n}])\s*export\s+(?:(type)\s+)?(\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^}]*\})\s+from\s*(['"`])(\s*)\3/g;
    while ((m = reexportRx.exec(maskedBoth)) !== null) {
      if (m[1]) continue;
      const quoteStart = maskedBoth.lastIndexOf(m[3], m.index + m[0].length - 1);
      const specStart = quoteStart - m[4].length;
      const spec = rawCode.slice(specStart, specStart + m[4].length);
      if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') continue;
      if (m[2].startsWith('*')) {
        refs.push({ spec, symbols: [], checkDefault: false, inTryCatch: false });
      } else {
        const parsed = parseEsmNamedSpecifiers(m[2]);
        refs.push({ spec, symbols: parsed.syms, checkDefault: false, inTryCatch: false });
      }
    }

    return refs;
  }

  function parseLocalJsExportSurface(targetPath, cache) {
    const cacheKey = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    let raw = '';
    try {
      raw = fs.readFileSync(targetPath, 'utf8');
    } catch (err) {
      void err;
      const fallback = { isDynamic: true, isPureEsm: false, exports: new Set() };
      cache.set(cacheKey, fallback);
      return fallback;
    }

    const masked = maskJsNonCodeLiterals(raw, { maskStrings: true, maskComments: true, maskRegex: true });
    const exportsSet = new Set();
    let isDynamic = false;
    let hasCjsMarker = false;
    let hasEsmMarker = false;

    if (
      /\bObject\s*\.\s*(?:assign|defineProperty|defineProperties)\s*\(\s*(?:module\s*\.\s*)?exports\b/.test(masked) ||
      /\bReflect\s*\.\s*set\s*\(\s*(?:module\s*\.\s*)?exports\b/.test(masked) ||
      /(?:^|[^\w$.])(?:module\s*\.\s*)?exports\s*\[/.test(masked) ||
      /(?:^|[;\n}])\s*export\s*\*\s+from\b/.test(masked)
    ) {
      isDynamic = true;
    }

    const modAssignRx = /(?:^|[^\w$.])module\s*\.\s*exports\s*=(?!=)\s*/g;
    let m;
    while ((m = modAssignRx.exec(masked)) !== null) {
      hasCjsMarker = true;
      const rhsIdx = m.index + m[0].length;
      if (masked[rhsIdx] === '{') {
        const closeIdx = findBalancedBlockEnd(masked, rhsIdx);
        if (closeIdx === -1) {
          isDynamic = true;
        } else {
          const body = masked.slice(rhsIdx + 1, closeIdx);
          for (const rawEntry of splitTopLevelCsv(body)) {
            const entry = rawEntry.trim();
            if (!entry) continue;
            if (entry.startsWith('...') || entry.startsWith('[') || entry.startsWith("'") || entry.startsWith('"')) {
              isDynamic = true;
              continue;
            }
            const keyMatch = /^(?:async\s+)?(?:get\s+|set\s+)?(?:\*\s*)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=[(:,\s}]|$)/.exec(entry);
            if (keyMatch) {
              exportsSet.add(keyMatch[1]);
            }
          }
        }
      } else {
        isDynamic = true;
      }
    }

    const propExportRx = /(?:^|[^\w$.])(?:module\s*\.\s*)?exports\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;
    while ((m = propExportRx.exec(masked)) !== null) {
      hasCjsMarker = true;
      exportsSet.add(m[1]);
    }

    const esmDeclRx = /(?:^|[;\n}])\s*export\s+(?:declare\s+)?(?:async\s+)?(?:function(?:\s*\*\s*|\s+)|(?:abstract\s+class|class|const\s+enum|enum)\s+)([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    while ((m = esmDeclRx.exec(masked)) !== null) {
      hasEsmMarker = true;
      exportsSet.add(m[1]);
    }

    const esmVarRx = /(?:^|[;\n}])\s*export\s+(?:declare\s+)?(?:const|let|var)\s+/g;
    while ((m = esmVarRx.exec(masked)) !== null) {
      hasEsmMarker = true;
      let pos = m.index + m[0].length;
      if (masked[pos] === '{') {
        const endBrace = findBalancedBlockEnd(masked, pos);
        if (endBrace !== -1) {
          const parsed = parseTargetVarExportNames(masked.slice(pos + 1, endBrace), true);
          if (parsed.isDynamic) isDynamic = true;
          for (const nm of parsed.names) {
            exportsSet.add(nm);
          }
        } else {
          isDynamic = true;
        }
      } else if (masked[pos] === '[') {
        const endBracket = findBalancedDelimiterEnd(masked, pos, '[', ']');
        if (endBracket !== -1) {
          for (const rawItem of splitTopLevelCsv(masked.slice(pos + 1, endBracket))) {
            const item = rawItem.trim();
            if (!item) continue;
            const lhs = item.split('=')[0].trim().replace(/^\.\.\.\s*/, '');
            if (!lhs) continue;
            if (lhs.startsWith('[') || lhs.startsWith('{')) {
              isDynamic = true;
              continue;
            }
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(lhs)) {
              exportsSet.add(lhs);
            }
          }
        } else {
          isDynamic = true;
        }
      } else {
        let braceDepth = 0;
        let parenDepth = 0;
        let bracketDepth = 0;
        let endPos = masked.length;
        for (let k = pos; k < masked.length; k++) {
          const ch = masked[k];
          if (ch === '{') braceDepth++;
          else if (ch === '}' && braceDepth > 0) braceDepth--;
          else if (ch === '(') parenDepth++;
          else if (ch === ')' && parenDepth > 0) parenDepth--;
          else if (ch === '[') bracketDepth++;
          else if (ch === ']' && bracketDepth > 0) bracketDepth--;
          else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && (ch === ';' || ch === '\n')) {
            if (ch === ';') {
              endPos = k;
              break;
            }
            const prevTrim = masked.slice(pos, k).trimEnd();
            if (!prevTrim.endsWith(',') && !prevTrim.endsWith('=')) {
              endPos = k;
              break;
            }
          }
        }
        const parsed = parseTargetVarExportNames(masked.slice(pos, endPos), false);
        if (parsed.isDynamic) isDynamic = true;
        for (const nm of parsed.names) {
          exportsSet.add(nm);
        }
      }
    }

    const esmListRx = /(?:^|[;\n}])\s*export\s+(?:(type)\s+)?\{([^}]*)\}/g;
    while ((m = esmListRx.exec(masked)) !== null) {
      if (m[1]) continue;
      hasEsmMarker = true;
      for (const rawSpec of splitTopLevelCsv(m[2])) {
        const spec = rawSpec.trim();
        if (!spec || /^type\s+/.test(spec)) continue;
        const asMatch = /^[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(spec);
        if (asMatch) {
          exportsSet.add(asMatch[1]);
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
          exportsSet.add(spec);
        }
      }
    }

    if (/(?:^|[;\n}])\s*export\s*\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b/.test(masked)) {
      hasEsmMarker = true;
      const nsRe = /(?:^|[;\n}])\s*export\s*\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b/g;
      while ((m = nsRe.exec(masked)) !== null) {
        exportsSet.add(m[1]);
      }
    }

    if (/(?:^|[;\n}])\s*export\s+default\b/.test(masked)) {
      hasEsmMarker = true;
      exportsSet.add('default');
    }

    const info = {
      isDynamic,
      isPureEsm: hasEsmMarker && !hasCjsMarker,
      exports: exportsSet
    };
    cache.set(cacheKey, info);
    return info;
  }

  function auditLanguagePlaneViolations(files, wsRoot) {
    const fileList = Array.isArray(files) ? files : [];
    const rootDir = resolveWorkspacePath(wsRoot || '.');
    let pp = null;
    for (const rel of ['./policy_predicates.js', '../../shared/policy_predicates.js']) {
      try { pp = require(rel); break; } catch (err) { void err; }
    }
    if (!pp || typeof pp.auditPlaneLanguageCompliance !== 'function') return [];
    const testPathRx = /(?:^|\/)(?:tests?|__tests__|scratch|fixtures?)\/|test_[^/]+\.(?:js|md)$/i;
    const planeExtRx = /\.(?:md|markdown|anir|html|htm|txt)$/i;
    const findings = [];
    for (const rawFile of fileList) {
      if (findings.length >= 30) break;
      if (!rawFile || typeof rawFile !== 'string') continue;
      const absFile = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(rootDir, rawFile);
      const relFile = path.relative(rootDir, absFile).replace(/\\/g, '/') || path.basename(absFile);
      if (testPathRx.test(relFile) || !planeExtRx.test(relFile)) continue;
      let content = '';
      try {
        if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) continue;
        content = fs.readFileSync(absFile, 'utf8');
      } catch (err) {
        void err;
        continue;
      }
      const res = pp.auditPlaneLanguageCompliance(absFile, content, { isWrite: false });
      if (res && !res.ok && Array.isArray(res.violations)) {
        for (const v of res.violations) {
          if (findings.length >= 30) break;
          findings.push({
            file: relFile,
            line: v.line || 0,
            severity: v.severity || 'P1',
            code: v.code,
            message: v.message
          });
        }
      }
    }
    return findings;
  }

  function auditLocalModuleContracts(files, wsRoot) {
    const fileList = Array.isArray(files) ? files : [];
    const rootDir = resolveWorkspacePath(wsRoot || '.');
    const jsContractExtRx = /\.(?:js|mjs|cjs|ts|tsx)$/i;
    const minBundleRx = /(?:\.min|-mini)\.(?:js|mjs|cjs|ts|tsx|css)$/i;
    const targetCache = new Map();
    const seen = new Set();
    const findings = [];
    let missingExportCount = 0;

    const pushFinding = (file, target, symbol, reason) => {
      if (reason === 'MISSING_EXPORT' && missingExportCount >= 30) return;
      if (findings.length >= 30) return;
      const key = `${file}\0${target}\0${symbol}\0${reason}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (reason === 'MISSING_EXPORT') missingExportCount++;
      findings.push({ file, target, symbol, reason });
    };

    for (const rawFile of fileList) {
      if (findings.length >= 30) break;
      if (!rawFile || typeof rawFile !== 'string') continue;
      const absFile = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(rootDir, rawFile);
      const baseName = path.basename(absFile);
      if (!jsContractExtRx.test(baseName) || minBundleRx.test(baseName)) continue;
      let st = null;
      try {
        if (!fs.existsSync(absFile)) continue;
        st = fs.statSync(absFile);
      } catch (err) {
        void err;
        continue;
      }
      if (!st || !st.isFile()) continue;

      let rawCode = '';
      try {
        rawCode = fs.readFileSync(absFile, 'utf8');
      } catch (err) {
        void err;
        continue;
      }
      const relFile = path.relative(rootDir, absFile).replace(/\\/g, '/') || baseName;
      const fromDir = path.dirname(absFile);
      const maskedBoth = maskJsNonCodeLiterals(rawCode, { maskStrings: true, maskComments: true, maskRegex: true });
      const refs = extractLocalJsImports(rawCode, maskedBoth);

      for (const ref of refs) {
        if (findings.length >= 30) break;
        const resolvedInfo = resolveLocalJsModuleTarget(fromDir, ref.spec);
        if (!resolvedInfo) continue;
        if (!resolvedInfo.resolved) {
          if (!ref.inTryCatch) {
            pushFinding(relFile, resolvedInfo.spec, '', 'MISSING_TARGET');
          }
          continue;
        }
        if (resolvedInfo.isJson) continue;
        if (/\.(?:ts|tsx|mts|cts)$/i.test(resolvedInfo.resolved)) continue;
        if ((!ref.symbols || ref.symbols.length === 0) && !ref.checkDefault) continue;

        const surface = parseLocalJsExportSurface(resolvedInfo.resolved, targetCache);
        if (surface.isDynamic) continue;

        for (const sym of ref.symbols) {
          if (sym === 'default' && !surface.isPureEsm) continue;
          if (!surface.exports.has(sym)) {
            pushFinding(relFile, resolvedInfo.spec, sym, 'MISSING_EXPORT');
            if (findings.length >= 30) break;
          }
        }
        if (ref.checkDefault && surface.isPureEsm && !surface.exports.has('default')) {
          pushFinding(relFile, resolvedInfo.spec, 'default', 'MISSING_EXPORT');
        }
      }
    }

    return findings;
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
    let preloadedDbWaveManifests = null;
    let allWaves = false;
    if (args && args.all_waves === true) {
      allWaves = true;
    } else if (!args || args.all_waves === undefined) {
      if (!isSqliteWaveUri || waveUriMatch) {
        try {
          preloadedDbWaveManifests = listWaveManifestsFromPlansDb(wsRoot, {
            dbPath: args && args.plans_db_path,
            ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : {}),
            ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
          });
          if (Array.isArray(preloadedDbWaveManifests) && preloadedDbWaveManifests.length > 0) {
            allWaves = true;
          }
        } catch (autoWaveErr) {
          void autoWaveErr;
        }
      }
    }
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
        ? (Array.isArray(preloadedDbWaveManifests)
          ? preloadedDbWaveManifests.slice()
          : listWaveManifestsFromPlansDb(wsRoot, {
            dbPath: args && args.plans_db_path,
            ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : {}),
            ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
          }))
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
    const currentWaveNumForPrior = (args && Number.isFinite(Number(args.wave_num)) && Number(args.wave_num) > 0)
      ? Math.trunc(Number(args.wave_num))
      : ((manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
        ? Math.trunc(Number(manifest.wave_num))
        : 0);
    const archivedFiles = listArchivedFilesFromPlansDb(wsRoot, priorLookupOpts);
    const archivedPriorFiles = (!allWaves && currentWaveNumForPrior > 0)
      ? listArchivedFilesFromPlansDb(wsRoot, { ...priorLookupOpts, beforeWaveNum: currentWaveNumForPrior, passedOnly: true })
      : [];
    const archivedPriorNormSet = new Set(
      archivedPriorFiles.map(p => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(wsRoot, p)).toLowerCase())
    );
    const priorWaveNormSet = new Set();
    const priorWavePassedNormSet = new Set();
    const addPriorWavePath = (rawPath, isPassed = false) => {
      for (const part of String(rawPath || '').split(',')) {
        const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
        if (!cleaned) continue;
        const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsRoot, cleaned);
        const norm = resolved.toLowerCase();
        if (!sprintTargetNormSet.has(norm)) {
          priorWaveNormSet.add(norm);
          if (isPassed) priorWavePassedNormSet.add(norm);
        }
      }
    };
    try {
      const dbPriorWaves = listWaveManifestsFromPlansDb(wsRoot, priorLookupOpts);
      for (const pwm of dbPriorWaves) {
        if (!pwm || typeof pwm !== 'object') continue;
        const pwmNum = Number(pwm.wave_num) || 0;
        if (currentWaveNumForPrior > 0 && pwmNum >= currentWaveNumForPrior) continue;
        const pwmVerdict = String(pwm.xplan_verdict || '').trim().toUpperCase();
        const isPassedWave = pwmVerdict === 'PASS' || pwmVerdict === 'XPLAN_PASSED';
        for (const mf of (Array.isArray(pwm.mutated_files) ? pwm.mutated_files : [])) {
          addPriorWavePath(mf, isPassedWave);
        }
      }
    } catch (pwErr) {
      void pwErr;
    }
    for (const relOrAbs of archivedFiles) {
      const resolvedArc = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(wsRoot, relOrAbs);
      const resolvedNorm = resolvedArc.toLowerCase();
      addPriorWavePath(relOrAbs, archivedPriorNormSet.has(resolvedNorm));
      if (allWaves) {
        auditedScopeNormSet.add(resolvedNorm);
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
    const priorWaveCoveredDirtyFiles = [];
    let priorWavesCoveredCount = 0;
    for (const [absNorm, info] of vcsTrackedDirtyMap.entries()) {
      if (auditedScopeNormSet.has(absNorm)) continue;
      const relFromWs = path.relative(wsRoot, info.full).replace(/\\/g, '/');
      if (!relFromWs || relFromWs.startsWith('..')) continue;
      if (hasIgnoredDirSegment(relFromWs, false)) continue;
      if (recordSiblingLaneFile(absNorm, relFromWs)) continue;
      if (priorWavePassedNormSet.has(absNorm)) {
        priorWaveCoveredDirtyFiles.push(relFromWs);
        priorWavesCoveredCount++;
        continue;
      }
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
    const isJsModuleName = (name) => /\.(?:js|cjs|mjs)$/i.test(String(name || ''));
    const extractQuotedJsEntries = (body) => {
      const entries = new Set();
      const litRx = /'([^']+)'|"([^"]+)"/g;
      let m;
      while ((m = litRx.exec(String(body || ''))) !== null) {
        const val = String(m[1] || m[2] || '').trim().replace(/\\/g, '/');
        if (!val) continue;
        const base = path.posix.basename(val);
        if (isJsModuleName(base)) entries.add(base);
      }
      return entries;
    };
    const extractAllowedLocalImportKeys = (src) => {
      const entries = new Set();
      const declMatch = /(?:^|[\s;])(?:const|let|var)\s+allowedLocalImports\s*=\s*\{/.exec(String(src || ''));
      if (!declMatch) return entries;
      let idx = declMatch.index + declMatch[0].length - 1;
      let depth = 0;
      let inQuote = '';
      let lineBuf = '';
      for (; idx < src.length; idx++) {
        const ch = src[idx];
        if (inQuote) {
          if (ch === '\\') {
            lineBuf += ch + (src[idx + 1] || '');
            idx++;
            continue;
          }
          if (ch === inQuote) inQuote = '';
          lineBuf += ch;
          continue;
        }
        if (ch === '/' && src[idx + 1] === '/') {
          while (idx < src.length && src[idx] !== '\n') idx++;
          lineBuf = '';
          continue;
        }
        if (ch === '/' && src[idx + 1] === '*') {
          idx += 2;
          while (idx < src.length && !(src[idx] === '*' && src[idx + 1] === '/')) idx++;
          idx++;
          continue;
        }
        if (ch === '\'' || ch === '"') {
          inQuote = ch;
          lineBuf += ch;
          continue;
        }
        if (ch === '{') {
          depth++;
          if (depth === 1) lineBuf = '';
          continue;
        }
        if (ch === '}') {
          depth--;
          if (depth === 0) break;
          continue;
        }
        if (depth === 1) {
          if (ch === '\n' || ch === ',') {
            const km = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))\s*:/.exec(lineBuf);
            const rawKey = km ? (km[1] || km[2] || km[3] || '') : '';
            if (isJsModuleName(rawKey)) entries.add(path.posix.basename(rawKey));
            lineBuf = '';
          } else {
            lineBuf += ch;
          }
        }
      }
      if (lineBuf) {
        const km = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))\s*:/.exec(lineBuf);
        const rawKey = km ? (km[1] || km[2] || km[3] || '') : '';
        if (isJsModuleName(rawKey)) entries.add(path.posix.basename(rawKey));
      }
      return entries;
    };
    const extractArrayBlockAfter = (src, startIdx) => {
      const openIdx = src.indexOf('[', startIdx);
      if (openIdx < 0) return '';
      let depth = 0;
      let i = openIdx;
      while (i < src.length) {
        const ch = src[i];
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
          i += 2;
          while (i < src.length && src[i] !== '\n') i++;
          continue;
        }
        if (ch === '/' && next === '*') {
          i += 2;
          while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
          i += 2;
          continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
          const quote = ch;
          i++;
          while (i < src.length) {
            if (src[i] === '\\') {
              i += 2;
              continue;
            }
            if (src[i] === quote) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) return src.slice(openIdx, i + 1);
        }
        i++;
      }
      return '';
    };
    const loadDirCompanionEntries = (dirAbs, cache) => {
      const key = path.resolve(dirAbs).toLowerCase();
      if (cache.has(key)) return cache.get(key);
      const out = { checksums: new Set(), companions: new Set() };
      const checksumsPath = path.join(dirAbs, 'checksums.json');
      if (fs.existsSync(checksumsPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
          if (parsed && parsed.files && typeof parsed.files === 'object') {
            for (const k of Object.keys(parsed.files)) {
              if (isJsModuleName(k)) out.checksums.add(path.posix.basename(k.replace(/\\/g, '/')));
            }
          }
        } catch (chkErr) {
          void chkErr;
        }
      }
      const installPath = path.join(dirAbs, 'install.js');
      if (fs.existsSync(installPath)) {
        try {
          const src = fs.readFileSync(installPath, 'utf8');
          const compRx = /(?:^|[\s;])(?:const|let|var)\s+(?:companionFiles|[A-Z0-9_]*COMPANION_FILES)\s*=\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\]/g;
          let cm;
          while ((cm = compRx.exec(src)) !== null) {
            for (const entry of extractQuotedJsEntries(cm[1])) out.companions.add(entry);
          }
        } catch (compErr) {
          void compErr;
        }
      }
      cache.set(key, out);
      return out;
    };
    const loadSharedContractSources = (rootDir) => {
      const sources = new Set();
      const syncPath = path.join(rootDir, 'scripts', 'sync_shared_contracts.js');
      if (!fs.existsSync(syncPath)) return sources;
      try {
        const src = fs.readFileSync(syncPath, 'utf8');
        const mStart = src.search(/(?:const|let|var)\s+SHARED_CONTRACT_MANIFEST\s*=/);
        if (mStart < 0) return sources;
        const block = extractArrayBlockAfter(src, mStart);
        const srcRx = /\bsource\s*:\s*['"](shared\/[^'"]+\.js)['"]/g;
        let sm;
        while ((sm = srcRx.exec(block)) !== null) {
          sources.add(sm[1].replace(/\\/g, '/'));
        }
      } catch (scErr) {
        void scErr;
      }
      return sources;
    };
    const loadDirPackageRegistries = (dirAbs, cache) => {
      const key = path.resolve(dirAbs).toLowerCase();
      if (cache.has(key)) return cache.get(key);
      const registries = [];
      const checksumsPath = path.join(dirAbs, 'checksums.json');
      if (fs.existsSync(checksumsPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
          if (parsed && parsed.files && typeof parsed.files === 'object') {
            const jsKeys = new Set();
            for (const k of Object.keys(parsed.files)) {
              if (isJsModuleName(k)) jsKeys.add(path.posix.basename(k.replace(/\\/g, '/')));
            }
            if (jsKeys.size > 0) registries.push({ label: 'checksums.json', entries: jsKeys });
          }
        } catch (regErr) {
          void regErr;
        }
      }
      const installPath = path.join(dirAbs, 'install.js');
      if (fs.existsSync(installPath)) {
        try {
          const src = fs.readFileSync(installPath, 'utf8');
          const arrRx = /(?:^|[\s;])(?:const|let|var)\s+([A-Z0-9_]*(?:DEPLOY_FILES|RUNTIME_FILES))\s*=\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\]/g;
          let am;
          while ((am = arrRx.exec(src)) !== null) {
            const entries = extractQuotedJsEntries(am[2]);
            if (entries.size > 0) registries.push({ label: `install.js:${am[1]}`, entries });
          }
        } catch (regErr) {
          void regErr;
        }
      }
      const verifyPath = path.join(dirAbs, 'verify.js');
      if (fs.existsSync(verifyPath)) {
        try {
          const src = fs.readFileSync(verifyPath, 'utf8');
          const arrRx = /(?:^|[\s;])(?:const|let|var)\s+([A-Z0-9_]*RUNTIME_FILES)\s*=\s*(?:Object\.freeze\s*\(\s*)?\[([\s\S]*?)\]/g;
          let am;
          while ((am = arrRx.exec(src)) !== null) {
            const entries = extractQuotedJsEntries(am[2]);
            if (entries.size > 0) registries.push({ label: `verify.js:${am[1]}`, entries });
          }
          const allowKeys = extractAllowedLocalImportKeys(src);
          if (allowKeys.size > 0) registries.push({ label: 'verify.js:allowedLocalImports', entries: allowKeys });
        } catch (regErr) {
          void regErr;
        }
      }
      cache.set(key, registries);
      return registries;
    };
    const unversionedRoot = [];
    const unversionedNested = [];
    const unversionedPriorWave = [];
    const unversionedPlannedDeliverables = [];
    const unversionedRegisteredModules = [];
    const unvRegCache = new Map();
    const unvCompCache = new Map();
    const sharedContractSources = loadSharedContractSources(wsRoot);
    const seenUnv = new Set();
    const considerUnversionedFile = (fullFile) => {
      const absNorm = path.resolve(fullFile).toLowerCase();
      if (seenUnv.has(absNorm)) return;
      const relFromWs = path.relative(wsRoot, fullFile).replace(/\\/g, '/');
      if (!relFromWs || relFromWs.startsWith('..')) return;
      if (hasIgnoredDirSegment(relFromWs, false)) return;
      if (recordSiblingLaneFile(absNorm, relFromWs)) {
        seenUnv.add(absNorm);
        return;
      }
      seenUnv.add(absNorm);
      const baseName = path.basename(fullFile);
      const isDebrisName = BACKUP_EXT_RX.test(baseName) || SHELL_REDIR_DEBRIS_RX.test(baseName);
      if (sprintTargetNormSet.has(absNorm)) {
        if (!isDebrisName) {
          unversionedPlannedDeliverables.push(relFromWs);
          return;
        }
      } else if (priorWaveNormSet.has(absNorm) && !isDebrisName) {
        unversionedPriorWave.push(relFromWs);
        return;
      }
      if (!relFromWs.includes('/')) {
        unversionedRoot.push(relFromWs);
        return;
      }
      const parentNorm = path.dirname(path.resolve(fullFile)).toLowerCase();
      if (sprintTouchedDirs.has(parentNorm) || isDebrisName) {
        if (!isDebrisName && isJsModuleName(baseName)) {
          const regs = loadDirPackageRegistries(path.dirname(fullFile), unvRegCache);
          if (regs.length > 0 && regs.every(r => r.entries.has(baseName))) {
            unversionedRegisteredModules.push(relFromWs);
            return;
          }
          const comp = loadDirCompanionEntries(path.dirname(fullFile), unvCompCache);
          if (comp.checksums.has(baseName) && comp.companions.has(baseName)) {
            unversionedRegisteredModules.push(relFromWs);
            return;
          }
          if (sharedContractSources.has(relFromWs)) {
            unversionedRegisteredModules.push(relFromWs);
            return;
          }
          if (/(?:^|\/)tests\/[^/]+\.(?:test|spec)\.(?:js|cjs|mjs)$/i.test(relFromWs)) {
            const pkgDir = path.dirname(path.dirname(fullFile));
            if (fs.existsSync(path.join(pkgDir, 'package.json')) || fs.existsSync(path.join(pkgDir, 'verify.js'))) {
              unversionedRegisteredModules.push(relFromWs);
              return;
            }
          }
        }
        if (!isDebrisName && /(?:^|\/)tests\/(?:fixtures|helpers)\//i.test(relFromWs)) {
          const testsSegIdx = relFromWs.toLowerCase().lastIndexOf('/tests/');
          const pkgRel = testsSegIdx >= 0 ? relFromWs.slice(0, testsSegIdx) : '';
          const pkgDir = pkgRel ? path.join(wsRoot, pkgRel) : wsRoot;
          if (fs.existsSync(path.join(pkgDir, 'package.json')) || fs.existsSync(path.join(pkgDir, 'verify.js'))) {
            unversionedRegisteredModules.push(relFromWs);
            return;
          }
        }
        unversionedNested.push(relFromWs);
      }
    };
    const auditUnregisteredNewModules = (candidateFiles, rootDir) => {
      const violations = [];
      const regCache = new Map();
      const compCache = new Map();
      const seenCand = new Set();
      for (const rawFile of (candidateFiles || [])) {
        if (!rawFile) continue;
        const absFile = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(rootDir, rawFile);
        const normKey = absFile.toLowerCase();
        if (seenCand.has(normKey)) continue;
        seenCand.add(normKey);
        if (!fs.existsSync(absFile)) continue;
        let st = null;
        try { st = fs.statSync(absFile); } catch (stErr) { void stErr; continue; }
        if (!st || !st.isFile()) continue;
        const rel = path.relative(rootDir, absFile).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..')) continue;
        if (/(?:^|\/)(?:tests?|__tests__|fixtures|scratch|node_modules|\.git|\.svn)\//i.test(rel)) continue;
        const baseName = path.basename(absFile);
        if (!isJsModuleName(baseName)) continue;
        if (/^(?:verify|install|uninstall)\.js$/i.test(baseName)) continue;
        if (/^(?:test_[^/]*|[^/]*\.(?:test|spec)\.(?:js|cjs|mjs))$/i.test(baseName)) continue;
        if (/(?:\.min|-mini)\.(?:js|cjs|mjs)$/i.test(baseName)) continue;
        if (BACKUP_EXT_RX.test(baseName) || SHELL_REDIR_DEBRIS_RX.test(baseName)) continue;
        const comp = loadDirCompanionEntries(path.dirname(absFile), compCache);
        if (comp.checksums.has(baseName) && comp.companions.has(baseName)) continue;
        const registries = loadDirPackageRegistries(path.dirname(absFile), regCache);
        if (registries.length === 0) continue;
        const missingFrom = registries.filter(r => !r.entries.has(baseName)).map(r => r.label);
        if (missingFrom.length > 0) {
          violations.push({ file: rel, missing_from: missingFrom });
        }
      }
      return violations;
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
    const minifiedBundleRx = /(?:\.min|-mini)\.(?:js|css)$/i;
    const encodingPolicy = detectWorkspaceEncodingPolicy(wsRoot);
    const filePolicyCache = new Map();
    const addedLinesByFile = new Map();
    const diffInfoByRel = new Map();
    const batchedSvnDiffs = (vcs && vcs.vcsType === 'svn' && sprintFiles.length > 0)
      ? collectBatchedSvnAddedLines(vcsRoot)
      : null;

    for (const file of sprintFiles) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const rel = path.relative(wsRoot, file).replace(/\\/g, '/') || path.basename(file);
      const ext = path.extname(file).toLowerCase();
      const baseName = path.basename(file);
      const isMinifiedBundle = minifiedBundleRx.test(baseName);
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
      if (dInfo && dInfo.addedText) {
        addedLinesByFile.set(rel, dInfo.addedText.split(/\r?\n/));
      }
      diffInfoByRel.set(rel, {
        isTrackedModified: Boolean(dInfo && dInfo.isTrackedModified),
        isTrackedClean: Boolean(dInfo && dInfo.isTrackedClean),
        addedLineNumbers: (dInfo && Array.isArray(dInfo.addedLineNumbers)) ? dInfo.addedLineNumbers : [],
        deletedLineCount: Number.isFinite(Number(dInfo && dInfo.deletedLineCount)) ? Math.max(0, Math.trunc(Number(dInfo.deletedLineCount))) : 0
      });
      const scanText = dInfo.isTrackedModified ? dInfo.addedText : code;

      if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        const synErr = checkJsSyntax(code, file);
        if (synErr) {
          diffLintFails.push(`${rel}:syntax(${synErr.message.slice(0, 60)})`);
        }
        if (!isMinifiedBundle) {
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

      if (!isMinifiedBundle && (secretScanExtRx.test(ext) || /^\.env/i.test(baseName))) {
        for (const sc of secretChecks) {
          if (sc.label === 'PRIV_KEY' && (baseName.startsWith('test_') || baseName === 'verify.js' || baseName === 'server.js')) continue;
          if (sc.rx.test(scanText)) diffLintFails.push(`${rel}:${sc.label}`);
        }
        const pathLeaks = scanPersonalPathLeaks(scanText, file);
        if (pathLeaks.length > 0) {
          const hit = pathLeaks[0];
          const realLine = (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers) && dInfo.addedLineNumbers[hit.line - 1])
            ? dInfo.addedLineNumbers[hit.line - 1]
            : hit.line;
          diffLintFails.push(`${rel}:PERSONAL_PATH_LEAK(L${realLine})`);
        }
      }

      if (checkHygiene) {
        const fileEncodingPolicy = resolveEncodingPolicyForFile(file, wsRoot, encodingPolicy, filePolicyCache);
        const bomState = (codeHygiene && typeof codeHygiene.detectUtf8BomState === 'function')
          ? codeHygiene.detectUtf8BomState(rawBuf)
          : null;
        const hasDoubleBom = bomState
          ? bomState.hasDoubleBom
          : (rawBuf.length >= 6 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF && rawBuf[3] === 0xEF && rawBuf[4] === 0xBB && rawBuf[5] === 0xBF);
        const hasSingleBom = bomState
          ? (!bomState.hasDoubleBom && bomState.hasSingleBom)
          : (!hasDoubleBom && rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF);
        const isEncryptedSql = ext === '.sql' && /(?:^|[-_])encrypted\.sql$/i.test(baseName);
        if (hasDoubleBom) {
          hygieneFails.push(`${rel}:DOUBLE_BOM`);
        } else if (!fileEncodingPolicy.requireUtf8Bom) {
          if (hasSingleBom && (singleBomExtRx.test(ext) || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
        } else {
          if (hasSingleBom && (ext === '.json' || ext === '.md' || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
          else if (!hasSingleBom && rawBuf.length > 0 && bomRequiredExtRx.test(ext) && !isEncryptedSql) hygieneFails.push(`${rel}:MISSING_BOM`);
        }
        const hasEmDash = (codeHygiene && typeof codeHygiene.scanEmDashPositions === 'function')
          ? codeHygiene.scanEmDashPositions(code, 1).total > 0
          : code.includes('\u2014');
        if (/\.(?:js|mjs|cjs|ts|cs|sql|py|json|md)$/i.test(ext) && !isEncryptedSql && hasEmDash) {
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
        if ((ext === '.js' || ext === '.css') && !isMinifiedBundle) {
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
        'target_cache = {}',
        'def _collect_target_names(node, defs):',
        '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):',
        '        defs.add(node.name)',
        '        return False',
        '    if hasattr(ast, "TypeAlias") and isinstance(node, ast.TypeAlias):',
        '        defs.add(node.name.id)',
        '        return False',
        '    if isinstance(node, ast.Assign):',
        '        for tgt in node.targets:',
        '            if isinstance(tgt, ast.Subscript) and isinstance(tgt.value, ast.Call) and isinstance(tgt.value.func, ast.Name) and tgt.value.func.id in ("globals", "locals"):',
        '                return True',
        '            for sub in ast.walk(tgt):',
        '                if isinstance(sub, ast.Name):',
        '                    defs.add(sub.id)',
        '            if isinstance(tgt, ast.Name) and tgt.id == "__all__":',
        '                if isinstance(node.value, (ast.List, ast.Tuple, ast.Set)) and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in node.value.elts):',
        '                    for e in node.value.elts:',
        '                        defs.add(e.value)',
        '                else:',
        '                    return True',
        '        return False',
        '    if isinstance(node, ast.AugAssign):',
        '        if isinstance(node.target, ast.Name):',
        '            defs.add(node.target.id)',
        '            if node.target.id == "__all__":',
        '                return True',
        '        return False',
        '    if isinstance(node, ast.AnnAssign):',
        '        if isinstance(node.target, ast.Name):',
        '            defs.add(node.target.id)',
        '        return False',
        '    if isinstance(node, ast.Import):',
        '        for a in node.names:',
        '            defs.add(a.asname or a.name.split(".")[0])',
        '        return False',
        '    if isinstance(node, ast.ImportFrom):',
        '        for a in node.names:',
        '            if a.name == "*":',
        '                return True',
        '            defs.add(a.asname or a.name)',
        '        return False',
        '    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):',
        '        fn = node.value.func',
        '        if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "__all__" and fn.attr in ("append", "extend", "insert"):',
        '            return True',
        '        if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Call) and isinstance(fn.value.func, ast.Name) and fn.value.func.id in ("globals", "locals") and fn.attr in ("update", "setdefault"):',
        '            return True',
        '        if isinstance(fn, ast.Name) and fn.id in ("setattr", "globals"):',
        '            return True',
        '    if isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.With, ast.AsyncWith, ast.Try)) or (hasattr(ast, "TryStar") and isinstance(node, ast.TryStar)):',
        '        dyn = False',
        '        for attr in ("body", "orelse", "finalbody"):',
        '            for child in getattr(node, attr, []) or []:',
        '                if _collect_target_names(child, defs):',
        '                    dyn = True',
        '        for h in getattr(node, "handlers", []) or []:',
        '            for child in getattr(h, "body", []) or []:',
        '                if _collect_target_names(child, defs):',
        '                    dyn = True',
        '        return dyn',
        '    return False',
        'def inspect_py_target(tpath):',
        '    key = os.path.normcase(os.path.abspath(tpath))',
        '    if key in target_cache:',
        '        return target_cache[key]',
        '    try:',
        '        with open(tpath, "r", encoding="utf-8-sig") as tfh:',
        '            tsrc = tfh.read()',
        '        ttree = ast.parse(tsrc, filename=tpath)',
        '    except Exception:',
        '        res = (True, set())',
        '        target_cache[key] = res',
        '        return res',
        '    defs = set()',
        '    is_dyn = False',
        '    for stmt in ttree.body:',
        '        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name == "__getattr__":',
        '            is_dyn = True',
        '        if _collect_target_names(stmt, defs):',
        '            is_dyn = True',
        '    res = (is_dyn, defs)',
        '    target_cache[key] = res',
        '    return res',
        'def _is_import_error_handler_type(t):',
        '    if t is None:',
        '        return True',
        '    if isinstance(t, ast.Name):',
        '        return t.id in ("ImportError", "ModuleNotFoundError", "Exception")',
        '    if isinstance(t, ast.Attribute):',
        '        return t.attr in ("ImportError", "ModuleNotFoundError", "Exception")',
        '    if isinstance(t, ast.Tuple):',
        '        return any(_is_import_error_handler_type(e) for e in t.elts)',
        '    return False',
        'def _audit_py_rel_imports(node, fpath, rel, in_import_error_try):',
        '    if isinstance(node, ast.ImportFrom) and (getattr(node, "level", 0) or 0) >= 1:',
        '        level = int(node.level)',
        '        mod_name = node.module or ""',
        '        mod_spec = ("." * level) + mod_name',
        '        base_dir = os.path.dirname(os.path.abspath(fpath))',
        '        for _ in range(level - 1):',
        '            base_dir = os.path.dirname(base_dir)',
        '        if mod_name:',
        '            cand_base = os.path.join(base_dir, *mod_name.split("."))',
        '            cand_py = cand_base + ".py"',
        '            cand_init = os.path.join(cand_base, "__init__.py")',
        '            target_py = None',
        '            pkg_dir = None',
        '            if os.path.isfile(cand_py):',
        '                target_py = cand_py',
        '            elif os.path.isfile(cand_init):',
        '                target_py = cand_init',
        '                pkg_dir = cand_base',
        '            elif os.path.isdir(cand_base):',
        '                pkg_dir = cand_base',
        '            else:',
        '                if not in_import_error_try:',
        '                    fails.append(f"{rel}:CONTRACT_DRIFT(MISSING_TARGET:{mod_spec})")',
        '                return',
        '            if target_py:',
        '                is_dyn, t_defs = inspect_py_target(target_py)',
        '                if not is_dyn:',
        '                    for alias in node.names:',
        '                        if alias.name == "*":',
        '                            continue',
        '                        if pkg_dir and (os.path.isfile(os.path.join(pkg_dir, alias.name + ".py")) or os.path.isdir(os.path.join(pkg_dir, alias.name))):',
        '                            continue',
        '                        if alias.name not in t_defs and not in_import_error_try:',
        '                            fails.append(f"{rel}:CONTRACT_DRIFT(MISSING_EXPORT:{alias.name}@{mod_spec})")',
        '            elif pkg_dir and not in_import_error_try:',
        '                for alias in node.names:',
        '                    if alias.name == "*":',
        '                        continue',
        '                    if not (os.path.isfile(os.path.join(pkg_dir, alias.name + ".py")) or os.path.isdir(os.path.join(pkg_dir, alias.name))):',
        '                        fails.append(f"{rel}:CONTRACT_DRIFT(MISSING_TARGET:{mod_spec}.{alias.name})")',
        '        else:',
        '            init_py = os.path.join(base_dir, "__init__.py")',
        '            has_init = os.path.isfile(init_py)',
        '            is_dyn, t_defs = inspect_py_target(init_py) if has_init else (False, set())',
        '            for alias in node.names:',
        '                if alias.name == "*":',
        '                    continue',
        '                if os.path.isfile(os.path.join(base_dir, alias.name + ".py")) or os.path.isdir(os.path.join(base_dir, alias.name)):',
        '                    continue',
        '                if not has_init:',
        '                    if not in_import_error_try:',
        '                        fails.append(f"{rel}:CONTRACT_DRIFT(MISSING_TARGET:{mod_spec}{alias.name})")',
        '                elif not is_dyn and not in_import_error_try and alias.name not in t_defs:',
        '                    fails.append(f"{rel}:CONTRACT_DRIFT(MISSING_EXPORT:{alias.name}@{mod_spec})")',
        '        return',
        '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):',
        '        for child in getattr(node, "body", []) or []:',
        '            _audit_py_rel_imports(child, fpath, rel, False)',
        '        return',
        '    if isinstance(node, ast.Try) or (hasattr(ast, "TryStar") and isinstance(node, ast.TryStar)):',
        '        catches_imp = any(_is_import_error_handler_type(h.type) for h in (getattr(node, "handlers", []) or []))',
        '        for child in getattr(node, "body", []) or []:',
        '            _audit_py_rel_imports(child, fpath, rel, in_import_error_try or catches_imp)',
        '        for attr in ("orelse", "finalbody"):',
        '            for child in getattr(node, attr, []) or []:',
        '                _audit_py_rel_imports(child, fpath, rel, in_import_error_try)',
        '        for h in getattr(node, "handlers", []) or []:',
        '            for child in getattr(h, "body", []) or []:',
        '                _audit_py_rel_imports(child, fpath, rel, in_import_error_try)',
        '        return',
        '    for child in ast.iter_child_nodes(node):',
        '        _audit_py_rel_imports(child, fpath, rel, in_import_error_try)',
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
        '    _audit_py_rel_imports(tree, fpath, rel, False)',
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

    for (const c of auditLocalModuleContracts(sprintFiles, wsRoot)) {
      diffLintFails.push(`${c.file}:CONTRACT_DRIFT(${c.reason}:${c.symbol ? c.symbol + '@' : ''}${c.target})`);
    }
    for (const pv of auditLanguagePlaneViolations(sprintFiles, wsRoot)) {
      diffLintFails.push(`${pv.file}@L${pv.line}:${pv.code}(${pv.severity})`);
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

    // 4a. Diff integrity and test oracle audit (silent deletions, happy-path-only, mock-only)
    let diffIntegrityFindings = [];
    let refParityFindings = [];
    try {
      const diDeclaredFiles = new Set(declaredDeleteSet);
      const diNewFiles = new Set([...vcsUntrackedNormSet, ...vcsAddedNormSet]);
      const diPlan = readPlannedOpsFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(explicitSprintHash ? { workspaceHash: explicitSprintHash } : {}),
        ...(laneCtx && laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
      });
      if (diPlan && Array.isArray(diPlan.ops)) {
        for (const op of diPlan.ops) {
          if (!op || !op.target_file) continue;
          const v = String(op.verb || '').trim().toUpperCase();
          const sp = String(op.spec_text || '');
          const rawTf = String(op.target_file).trim();
          const resolvedTf = (wsRoot && !path.isAbsolute(rawTf)) ? path.resolve(wsRoot, rawTf) : rawTf;
          const normTf = resolvedTf.replace(/\\/g, '/');
          if (v === 'WRITE' || v === 'CREATE') {
            diNewFiles.add(normTf);
          }
          if (v === 'WRITE' || v === 'CREATE' || v === 'DELETE' || /\b(?:FULL_REWRITE|REFACTOR|EXTRACT(?:ION|ED|S)?|SPLIT(?:TING)?|DECOMPOS(?:E|ITION)|MODULARI[SZ](?:E|ATION)|MIGRAT(?:E|ION)|DEDUP(?:LICAT(?:E|ED|ION))?)\b/i.test(sp)) {
            diDeclaredFiles.add(normTf);
          }
        }
      }
      const diRes = auditDiffIntegrityAndTestOracles(vcsRoot, {
        vcsType: (vcs && vcs.vcsType) || undefined,
        targetFiles: sprintFiles,
        declaredFiles: Array.from(diDeclaredFiles),
        newFiles: Array.from(diNewFiles)
      });
      if (diRes && Array.isArray(diRes.findings) && diRes.findings.length > 0) {
        diffIntegrityFindings = diRes.findings;
      }
      const normDirCheck = (p) => path.resolve(String(p || '')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
      const tmpNorm = normDirCheck(os.tmpdir());
      const wsNormCheck = normDirCheck(wsRoot || vcsRoot);
      const isTempWs = Boolean(tmpNorm && (wsNormCheck === tmpNorm || wsNormCheck.startsWith(`${tmpNorm}/`)));
      const checkLive = !(args && args.check_live_parity === false) && !isTempWs;
      const userHomeDir = process.env.USERPROFILE || process.env.HOME || os.homedir() || '';
      const baseRuntimeCheck = path.resolve(String(vcsRoot || wsRoot || '.'));
      const hasWorkspaceRuntimeAssets = (
        fs.existsSync(path.join(baseRuntimeCheck, 'mcps')) ||
        fs.existsSync(path.join(baseRuntimeCheck, 'scripts', 'context_radar_hook.js')) ||
        fs.existsSync(path.join(baseRuntimeCheck, 'scripts', 'subagent_guard_hook.js')) ||
        fs.existsSync(path.join(baseRuntimeCheck, 'scripts', 'read_ledger_hook.js')) ||
        fs.existsSync(path.join(baseRuntimeCheck, 'scripts', 'windows_shell_guard_hook.js'))
      );
      const defMcpServersDir = userHomeDir ? path.join(userHomeDir, '.gemini', 'mcp-servers') : '';
      const defHooksDir = userHomeDir ? path.join(userHomeDir, '.gemini', 'config', 'hooks') : '';
      const defHooksJsonPath = userHomeDir ? path.join(userHomeDir, '.gemini', 'config', 'hooks.json') : '';
      const mcpServersDir = (args && args.mcp_servers_dir !== undefined)
        ? args.mcp_servers_dir
        : (checkLive && hasWorkspaceRuntimeAssets && defMcpServersDir && fs.existsSync(defMcpServersDir) ? defMcpServersDir : undefined);
      const hooksDir = (args && args.hooks_dir !== undefined)
        ? args.hooks_dir
        : (checkLive && hasWorkspaceRuntimeAssets && defHooksDir && fs.existsSync(defHooksDir) ? defHooksDir : undefined);
      const hooksJsonPath = (args && args.hooks_json_path !== undefined)
        ? args.hooks_json_path
        : (checkLive && hasWorkspaceRuntimeAssets && defHooksJsonPath && fs.existsSync(defHooksJsonPath) ? defHooksJsonPath : undefined);
      const rpRes = auditReferencedPathsAndRuntimeParity(vcsRoot, {
        targetFiles: sprintFiles,
        wsRoot,
        mcpServersDir,
        hooksDir,
        hooksJsonPath
      });
      if (rpRes && Array.isArray(rpRes.findings) && rpRes.findings.length > 0) {
        refParityFindings = rpRes.findings;
      }
    } catch (diErr) {
      void diErr;
    }

    // 4b. GATE_REGRESSION check comparing current test gate counts against prior wave manifests
    const toComponentRoot = (rawPath) => {
      if (!rawPath || typeof rawPath !== 'string') return '';
      const norm = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (/^[a-z]:\//.test(norm) || norm.startsWith('/')) return '';
      const parts = norm.split('/').filter(Boolean);
      if (parts.length >= 2 && (parts[0] === 'mcps' || parts[0] === 'packages')) {
        return `${parts[0]}/${parts[1]}`;
      }
      return parts.length >= 1 ? parts[0] : '';
    };
    const extractSuitePathsFromText = (txt, outSet) => {
      if (!txt || typeof txt !== 'string') return;
      for (const match of txt.matchAll(/([A-Za-z0-9_.\-\/\\]+\.(?:js|mjs|cjs|ts|py|ps1))\b/gi)) {
        const norm = String(match[1] || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (/(?:^|\/)(?:verify|test|spec)[^/]*\.(?:js|mjs|cjs|ts|py|ps1)$|(?:verify|test|spec)\.(?:js|mjs|cjs|ts|py|ps1)$/i.test(norm)) {
          outSet.add(norm);
        }
      }
    };
    const extractManifestComponentSet = (m) => {
      const comps = new Set();
      if (!m || typeof m !== 'object') return comps;
      if (Array.isArray(m.mutated_files)) {
        for (const f of m.mutated_files) {
          const root = toComponentRoot(f);
          if (root) comps.add(root);
        }
      }
      return comps;
    };
    const extractVerifySuiteKeysFromManifest = (m) => {
      const explicit = new Set();
      const components = extractManifestComponentSet(m);
      if (!m || typeof m !== 'object') return { explicit, components };
      extractSuitePathsFromText(m.verify_cmd, explicit);
      extractSuitePathsFromText(m.verify_command, explicit);
      extractSuitePathsFromText(m.suite, explicit);
      extractSuitePathsFromText(m.test_suite, explicit);
      if (Array.isArray(m.steps)) {
        for (const st of m.steps) {
          if (!st || typeof st !== 'object') continue;
          extractSuitePathsFromText(st.verify_cmd, explicit);
          extractSuitePathsFromText(st.verify_command, explicit);
          extractSuitePathsFromText(st.verification_proof, explicit);
          extractSuitePathsFromText(st.summary, explicit);
        }
      }
      for (const ep of explicit) {
        const root = toComponentRoot(ep);
        if (root) components.add(root);
      }
      return { explicit, components };
    };
    const hasSuiteKeyOverlap = (scopeA, scopeB) => {
      if (!scopeA || !scopeB) return true;
      const aExp = scopeA.explicit || new Set();
      const bExp = scopeB.explicit || new Set();
      const aComp = scopeA.components || new Set();
      const bComp = scopeB.components || new Set();
      if (aExp.size > 0 && bExp.size > 0) {
        for (const k of aExp) {
          if (bExp.has(k)) return true;
        }
        return false;
      }
      const aNormComp = aExp.size > 0 ? new Set([...aExp].map(toComponentRoot).filter(Boolean)) : aComp;
      const bNormComp = bExp.size > 0 ? new Set([...bExp].map(toComponentRoot).filter(Boolean)) : bComp;
      if (aNormComp.size === 0 || bNormComp.size === 0) return true;
      for (const k of aNormComp) {
        if (bNormComp.has(k)) return true;
      }
      return false;
    };
    const extractStepGateCount = (st) => {
      if (!st || typeof st !== 'object') return 0;
      let best = 0;
      const consider = (val) => {
        const n = Number(val);
        if (Number.isFinite(n) && n > best) best = Math.trunc(n);
      };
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
      return best;
    };
    const extractGateCountFromManifest = (m, targetScope) => {
      if (!m || typeof m !== 'object') return 0;
      const manifestScope = extractVerifySuiteKeysFromManifest(m);
      const hasTargetScope = Boolean(
        targetScope &&
        ((targetScope.explicit && targetScope.explicit.size > 0) ||
          (targetScope.components && targetScope.components.size > 0))
      );
      let best = 0;
      const consider = (val) => {
        const n = Number(val);
        if (Number.isFinite(n) && n > best) best = Math.trunc(n);
      };
      const manifestTopMatches = !hasTargetScope || hasSuiteKeyOverlap(targetScope, manifestScope);
      let matchedStepWithExplicitScope = false;
      if (Array.isArray(m.steps) && m.steps.length > 0) {
        let anyStepHasExplicit = false;
        for (const st of m.steps) {
          if (!st || typeof st !== 'object') continue;
          const stepExplicit = new Set();
          extractSuitePathsFromText(st.verify_cmd, stepExplicit);
          extractSuitePathsFromText(st.verify_command, stepExplicit);
          extractSuitePathsFromText(st.verification_proof, stepExplicit);
          extractSuitePathsFromText(st.summary, stepExplicit);
          if (stepExplicit.size > 0) anyStepHasExplicit = true;
          const stepScope = stepExplicit.size > 0
            ? { explicit: stepExplicit, components: new Set([...stepExplicit].map(toComponentRoot).filter(Boolean)) }
            : manifestScope;
          if (!hasTargetScope || hasSuiteKeyOverlap(targetScope, stepScope)) {
            if (stepExplicit.size > 0) matchedStepWithExplicitScope = true;
            consider(extractStepGateCount(st));
          }
        }
        if (hasTargetScope && anyStepHasExplicit) {
          return matchedStepWithExplicitScope ? best : 0;
        }
      }
      if (manifestTopMatches) {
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
      let currentSuiteScope = extractVerifySuiteKeysFromManifest(manifest);
      if (currentSuiteScope.explicit.size === 0 && currentSuiteScope.components.size === 0) {
        const mergedExp = new Set();
        const mergedComp = new Set();
        for (const cw of priorWaveSource.filter(w => Number(w && w.wave_num) === currentWaveNum)) {
          const sc = extractVerifySuiteKeysFromManifest(cw);
          for (const k of sc.explicit) mergedExp.add(k);
          for (const k of sc.components) mergedComp.add(k);
        }
        currentSuiteScope = { explicit: mergedExp, components: mergedComp };
      }
      const currentGateCount = (args && Number.isFinite(Number(args.current_gate_count)) && Number(args.current_gate_count) > 0)
        ? Math.trunc(Number(args.current_gate_count))
        : Math.max(
          extractGateCountFromManifest(manifest, currentSuiteScope),
          ...priorWaveSource
            .filter(w => Number(w && w.wave_num) === currentWaveNum)
            .map(w => extractGateCountFromManifest(w, currentSuiteScope)),
          0
        );
      let priorMaxGateCount = 0;
      for (const pw of priorWaveSource) {
        const pwNum = Number(pw && pw.wave_num) || 0;
        if (currentWaveNum > 0 && pwNum > 0 && pwNum >= currentWaveNum) continue;
        const gCnt = extractGateCountFromManifest(pw, currentSuiteScope);
        if (gCnt > priorMaxGateCount) priorMaxGateCount = gCnt;
      }
      if (priorMaxGateCount > 0 && currentGateCount > 0 && currentGateCount < priorMaxGateCount) {
        gateRegressionStatus = `GATE_REGRESSION(${currentGateCount}<${priorMaxGateCount})`;
        findings.push(`GATE_REGRESSION: current gate count (${currentGateCount}) regressed below prior wave baseline (${priorMaxGateCount})`);
      }
    }

    // 4b2. Reverse-import VERIFY_ALL_AFFECTED and all-waves receipt gate
    const allWavesReceiptFails = [];
    if (xplanAffected && typeof xplanAffected.resolveAffectedTestSuites === 'function') {
      const affectedRes = xplanAffected.resolveAffectedTestSuites(sprintFiles, wsRoot, priorWaveSource);
      if (allWaves && args && args.enforce_all_waves_receipts !== false) {
        const receiptGate = xplanAffected.enforceAllWavesTestReceipts({
          allWaves,
          declaredWaveSuites: affectedRes.declaredWaveSuites,
          affectedSuites: affectedRes.affectedSuites,
          includeReverseImports: Boolean(args.include_reverse_import_receipts),
          workspaceRoot: wsRoot,
          workspaceHash: laneCtx && laneCtx.baseWsHash,
          expectedTreeHash: args.expected_tree_hash || '',
          receipts: args.wave_receipts,
          receiptsPath: args.receipts_path,
          userHome: safeDeps && safeDeps.USER_HOME
        });
        if (!receiptGate.ok) {
          const rFindings = Array.isArray(receiptGate.findings) && receiptGate.findings.length > 0
            ? receiptGate.findings
            : ['ALL_WAVES_RECEIPT_MISSING: all-waves receipt verification failed'];
          for (const rf of rFindings) {
            allWavesReceiptFails.push(rf);
            findings.push(rf);
          }
        }
      }
    }

    // 4c. Optional compact changed-file/symbol diff summary (include_summary: true)
    const includeSummary = Boolean(args && args.include_summary === true);
    const includeCallerMap = !(args && args.include_caller_map === false);
    const diffCallerMap = includeCallerMap ? buildDiffCallerMap(sprintFiles, addedLinesByFile, wsRoot) : [];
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

    const BLOAT_CODE_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.cs']);
    const BLOAT_SKIP_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'try', 'finally', 'do', 'return', 'new', 'typeof', 'with']);

    function isProductionCodeForBloatAudit(relPath) {
      const norm = String(relPath || '').replace(/\\/g, '/');
      if (!norm) return false;
      const lower = norm.toLowerCase();
      const base = path.posix.basename(lower);
      if (base === 'verify.js') return false;
      if (/^test_[^/]+\.[^.]+$/.test(base)) return false;
      if (/\.(?:test|spec|min)\.[^.]+$/.test(base) || /-mini\.[^.]+$/.test(base)) return false;
      if (/(^|\/)(tests|scratch)\//.test(lower)) return false;
      return BLOAT_CODE_EXTS.has(path.posix.extname(base));
    }

    function scanSignaturePendingLine(line, startCol, state) {
      let parenDepth = state.parenDepth;
      let sawParen = state.sawParen;
      let typeBraceDepth = state.typeBraceDepth || 0;
      let prevNonWs = state.prevNonWs || '';
      let bodyDelta = 0;
      let sawBodyBlock = false;
      let aborted = false;
      for (let c = startCol; c < line.length; c++) {
        const ch = line[c];
        if (ch === '(') {
          parenDepth++;
          sawParen = true;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
        } else if (parenDepth === 0) {
          if (typeBraceDepth > 0) {
            if (ch === '{') typeBraceDepth++;
            else if (ch === '}') typeBraceDepth--;
          } else if (ch === '{') {
            if (bodyDelta === 0 && !sawBodyBlock && (prevNonWs === ':' || prevNonWs === '|' || prevNonWs === '&' || prevNonWs === '<')) {
              typeBraceDepth = 1;
            } else {
              bodyDelta++;
              sawBodyBlock = true;
            }
          } else if (ch === '}') {
            if (bodyDelta > 0) bodyDelta--;
          } else if (ch === ';' && bodyDelta === 0) {
            aborted = true;
            break;
          }
        }
        if (ch !== ' ' && ch !== '\t') prevNonWs = ch;
      }
      return { parenDepth, sawParen, typeBraceDepth, prevNonWs, bodyDelta, sawBodyBlock, aborted };
    }

    function findOversizedJsFunctions(rawContent, maxFnLoc, ext) {
      const maskedLines = maskJsNonCodeLiterals(rawContent).split(/\r?\n/);
      const isCs = ext === '.cs';
      const hits = [];
      const fnDeclRx = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
      const fnAssignRx = /^\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function\*?\s*\(|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/;
      const methodRx = /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+|override\s+|abstract\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;]*\)\s*(?::\s*[^{;]+)?\{/;
      const modMethodRx = /^\s*(?:(?:public|private|protected|static|async|override|abstract)\s+)+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
      const csMethodRx = /^\s*(?:(?:public|private|protected|internal|static|async|override|virtual|sealed|abstract|new|partial)\s+)+(?:[A-Za-z_][A-Za-z0-9_.<>?,\[\]\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};]+>)?\s*\(/;
      const stack = [];
      let pending = null;
      let braceDepth = 0;

      for (let i = 0; i < maskedLines.length; i++) {
        const line = maskedLines[i];
        const opens = (line.match(/\{/g) || []).length;
        const closes = (line.match(/\}/g) || []).length;
        const nextDepth = braceDepth + opens - closes;
        const m = (!pending || pending.parenDepth === 0)
          ? (fnDeclRx.exec(line)
            || fnAssignRx.exec(line)
            || (isCs ? csMethodRx.exec(line) : null)
            || methodRx.exec(line)
            || modMethodRx.exec(line))
          : null;
        const fnName = m ? m[1] : '';

        if (fnName && !BLOAT_SKIP_KW.has(fnName)) {
          pending = null;
          const parenPos = m[0].indexOf('(');
          const startCol = parenPos >= 0 ? (m.index + parenPos) : (m.index + m[0].length);
          const scanned = scanSignaturePendingLine(line, startCol, { parenDepth: 0, sawParen: false, typeBraceDepth: 0, prevNonWs: '' });
          if (!scanned.aborted) {
            if (scanned.parenDepth === 0 && scanned.bodyDelta > 0) {
              stack.push({ name: fnName, startLine: i + 1, baseDepth: nextDepth - scanned.bodyDelta, enteredBody: true });
            } else if (!(scanned.parenDepth === 0 && scanned.sawBodyBlock && scanned.bodyDelta === 0)) {
              pending = { name: fnName, startLine: i + 1, parenDepth: scanned.parenDepth, sawParen: scanned.sawParen, typeBraceDepth: scanned.typeBraceDepth, prevNonWs: scanned.prevNonWs };
            }
          }
        } else if (pending) {
          const scanned = scanSignaturePendingLine(line, 0, pending);
          if (scanned.aborted || ((i + 1) - pending.startLine > 20)) {
            pending = null;
          } else if (scanned.parenDepth === 0 && scanned.bodyDelta > 0) {
            stack.push({ name: pending.name, startLine: pending.startLine, baseDepth: nextDepth - scanned.bodyDelta, enteredBody: true });
            pending = null;
          } else if (scanned.parenDepth === 0 && scanned.sawBodyBlock && scanned.bodyDelta === 0) {
            pending = null;
          } else {
            pending = { name: pending.name, startLine: pending.startLine, parenDepth: scanned.parenDepth, sawParen: scanned.sawParen, typeBraceDepth: scanned.typeBraceDepth, prevNonWs: scanned.prevNonWs };
          }
        }

        braceDepth = nextDepth;
        while (stack.length > 0 && stack[stack.length - 1].enteredBody && braceDepth <= stack[stack.length - 1].baseDepth) {
          const done = stack.pop();
          const fnLoc = (i + 1) - done.startLine + 1;
          if (fnLoc > maxFnLoc) {
            hits.push({ name: done.name, loc: fnLoc, start_line: done.startLine, end_line: i + 1 });
          }
        }
      }
      return hits;
    }

    function maskPyNonCodeLiterals(rawContent) {
      const src = String(rawContent || '');
      const out = [];
      let i = 0;
      let mode = 'code';
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\r' || ch === '\n') {
          out.push(ch);
          if (mode === 'comment' || mode === 'sq' || mode === 'dq') mode = 'code';
          i++;
          continue;
        }
        if (mode === 'code') {
          if (ch === '#') {
            mode = 'comment';
            out.push(' ');
            i++;
          } else if ((ch === '"' || ch === "'") && src[i + 1] === ch && src[i + 2] === ch) {
            mode = ch === '"' ? 'tdq' : 'tsq';
            out.push('_', ' ', ' ');
            i += 3;
          } else if (ch === '"' || ch === "'") {
            mode = ch === '"' ? 'dq' : 'sq';
            out.push('_');
            i++;
          } else {
            out.push(ch);
            i++;
          }
        } else if (mode === 'comment') {
          out.push(' ');
          i++;
        } else if (ch === '\\' && i + 1 < src.length) {
          if (src[i + 1] === '\r' && src[i + 2] === '\n') {
            out.push(' ', '\r', '\n');
            i += 3;
          } else if (src[i + 1] === '\r' || src[i + 1] === '\n') {
            out.push(' ', src[i + 1]);
            i += 2;
          } else {
            out.push(' ', ' ');
            i += 2;
          }
        } else if (mode === 'sq' || mode === 'dq') {
          if (ch === (mode === 'dq' ? '"' : "'")) mode = 'code';
          out.push(' ');
          i++;
        } else {
          const q = mode === 'tdq' ? '"' : "'";
          if (ch === q && src[i + 1] === q && src[i + 2] === q) {
            mode = 'code';
            out.push(' ', ' ', ' ');
            i += 3;
          } else {
            out.push(' ');
            i++;
          }
        }
      }
      return out.join('');
    }

    function findOversizedPyFunctions(rawContent, maxFnLoc) {
      const lines = maskPyNonCodeLiterals(rawContent).split(/\r?\n/);
      const hits = [];
      const defRx = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
      const stack = [];
      const flushTop = () => {
        const done = stack.pop();
        const span = done.lastCodeLine - done.startLine + 1;
        if (span > maxFnLoc) hits.push({ name: done.name, loc: span, start_line: done.startLine, end_line: done.lastCodeLine });
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        const indent = line.search(/\S/);
        if (trimmed && !trimmed.startsWith('#')) {
          while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
            flushTop();
          }
        }
        const m = defRx.exec(line);
        if (m) {
          for (const frame of stack) frame.lastCodeLine = i + 1;
          stack.push({ name: m[2], indent: m[1].length, startLine: i + 1, lastCodeLine: i + 1 });
        } else if (trimmed && !trimmed.startsWith('#')) {
          for (const frame of stack) frame.lastCodeLine = i + 1;
        }
      }
      while (stack.length > 0) flushTop();
      return hits;
    }

    function auditScopedAntiBloatWarnings(filesList, rootDir, opts = {}, diffInfoMap = null) {
      const maxFileLoc = Number.isFinite(Number(opts.max_file_loc)) && Number(opts.max_file_loc) > 0 ? Math.trunc(Number(opts.max_file_loc)) : 400;
      const maxFnLoc = Number.isFinite(Number(opts.max_fn_loc)) && Number(opts.max_fn_loc) > 0 ? Math.trunc(Number(opts.max_fn_loc)) : 80;
      const diffOnlyBloat = opts.diff_only_bloat !== false;
      const warnings = [];
      const seen = new Set();
      let suppressedLegacyCount = 0;
      for (const f of (filesList || [])) {
        const rawEntry = String(f || '').trim();
        if (!rawEntry) continue;
        const abs = path.isAbsolute(rawEntry) ? path.resolve(rawEntry) : path.resolve(rootDir, rawEntry);
        const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || seen.has(rel) || !isProductionCodeForBloatAudit(rel)) continue;
        seen.add(rel);
        if (!fs.existsSync(abs)) continue;
        let st;
        try { st = fs.statSync(abs); } catch (stErr) { void stErr; continue; }
        if (!st || !st.isFile()) continue;
        const diffInfo = (diffInfoMap instanceof Map) ? diffInfoMap.get(rel) : null;
        const isTracked = Boolean(diffInfo && diffInfo.isTrackedModified);
        const addedNums = (diffInfo && Array.isArray(diffInfo.addedLineNumbers)) ? diffInfo.addedLineNumbers : [];
        const raw = fs.readFileSync(abs, 'utf8');
        const loc = raw.length === 0 ? 0 : raw.replace(/\r?\n$/, '').split(/\r?\n/).length;
        const ext = path.extname(rel).toLowerCase();
        const allOversizedFns = ext === '.py'
          ? findOversizedPyFunctions(raw, maxFnLoc)
          : findOversizedJsFunctions(raw, maxFnLoc, ext);
        if (diffOnlyBloat && isTracked) {
          const hasAdded = !diffInfo.isTrackedClean && addedNums.length > 0;
          const deletedCount = Number.isFinite(Number(diffInfo.deletedLineCount)) ? Math.max(0, Math.trunc(Number(diffInfo.deletedLineCount))) : 0;
          const touchedFns = hasAdded
            ? allOversizedFns.filter(fn => {
              const endLn = Number.isFinite(fn.end_line) ? fn.end_line : (fn.start_line + fn.loc - 1);
              return addedNums.some(ln => ln >= fn.start_line && ln <= endLn);
            })
            : [];
          const crossedFileLimit = hasAdded && loc > maxFileLoc && (loc - addedNums.length + deletedCount) <= maxFileLoc;
          if (crossedFileLimit || touchedFns.length > 0) {
            warnings.push({
              file: rel,
              loc,
              max_file_loc: maxFileLoc,
              max_fn_loc: maxFnLoc,
              oversized_fns: touchedFns
            });
          } else if (loc > maxFileLoc || allOversizedFns.length > 0) {
            suppressedLegacyCount++;
          }
          continue;
        }
        if (loc > maxFileLoc || allOversizedFns.length > 0) {
          warnings.push({
            file: rel,
            loc,
            max_file_loc: maxFileLoc,
            max_fn_loc: maxFnLoc,
            oversized_fns: allOversizedFns
          });
        }
      }
      return { warnings, maxFileLoc, maxFnLoc, diffOnlyBloat, suppressedLegacyCount };
    }

    const bloatAudit = auditScopedAntiBloatWarnings(sprintFiles, wsRoot, args || {}, diffInfoByRel);
    const bloatWarnings = bloatAudit.warnings;

    const newModuleCandidateMap = new Map();
    const addNewModCandidate = (absPath) => {
      const resolved = path.resolve(absPath);
      const norm = resolved.toLowerCase();
      if (!newModuleCandidateMap.has(norm)) newModuleCandidateMap.set(norm, resolved);
    };
    for (const f of sprintFiles) {
      const absF = path.isAbsolute(f) ? path.resolve(f) : path.resolve(wsRoot, f);
      const absNorm = absF.toLowerCase();
      let isNew = vcsUntrackedNormSet.has(absNorm) || vcsAddedNormSet.has(absNorm);
      if (!isNew && vcsUntrackedNormSet.size > 0) {
        for (const unv of vcsUntrackedNormSet) {
          if (absNorm.startsWith(unv + path.sep) || absNorm.startsWith(unv + '/')) {
            isNew = true;
            break;
          }
        }
      }
      if (isNew) addNewModCandidate(absF);
    }
    for (const relP of unversionedPlannedDeliverables) {
      addNewModCandidate(path.resolve(wsRoot, relP));
    }
    const unregisteredNewModules = auditUnregisteredNewModules(Array.from(newModuleCandidateMap.values()), wsRoot);
    const moduleRegistryStatus = unregisteredNewModules.length === 0
      ? 'OK'
      : `UNREGISTERED_NEW_MODULE(${unregisteredNewModules.length})`;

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
    for (const dif of diffIntegrityFindings) {
      findings.push(typeof dif === 'string' ? dif : `${dif.code}(${dif.severity}): ${dif.file} ${dif.detail}`);
    }
    for (const rpf of refParityFindings) {
      findings.push(typeof rpf === 'string' ? rpf : `${rpf.code}(${rpf.severity}): ${rpf.file} ${rpf.detail}`);
    }
    const hasP1RefParity = refParityFindings.some((f) => f && f.severity === 'P1');
    if (unversionedRoot.length > 0) findings.push(`UNVERSIONED_ROOT: ${unversionedRoot.join(', ')}`);
    if (unversionedNested.length > 0) findings.push(`UNVERSIONED_NESTED: ${unversionedNested.join(', ')}`);
    for (const unreg of unregisteredNewModules) {
      findings.push(`UNREGISTERED_NEW_MODULE(P1): ${unreg.file} missing from ${unreg.missing_from.join(',')}`);
    }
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
      diffIntegrityFindings.length > 0 ||
      hasP1RefParity ||
      testDiffStatus !== 'OK' ||
      gateRegressionStatus !== 'OK' ||
      allWavesReceiptFails.length > 0 ||
      unversionedRoot.length > 0 ||
      unversionedNested.length > 0 ||
      unregisteredNewModules.length > 0 ||
      (hasActiveLaneScope && uncoveredDirtyFiles.length > 0)
    );
    const verdict = hasFailure ? 'FAIL' : (planParity === 'SKIP_MANIFEST_PARITY' ? 'SKIP_MANIFEST_PARITY' : 'PASS');
    const filesOverride = Boolean(Array.isArray(args && args.files) && args.files.length > 0);
    const debrisCount = unversionedRoot.length + unversionedNested.length;
    const receiptTimestamp = new Date().toISOString();
    const treeHashObj = crypto.createHash('sha256');
    treeHashObj.update(`${laneCtx.baseWsHash}|${laneCtx.laneId}|${unversionedStatus}\n`);
    const sortedAuditFiles = [...new Set(sprintFiles.map(f => String(f || '').replace(/\\/g, '/')))].sort();
    const hunkEntries = [];
    for (const relF of sortedAuditFiles) {
      try {
        const absF = path.isAbsolute(relF) ? path.resolve(relF) : path.resolve(wsRoot, relF);
        const relNorm = path.relative(wsRoot, absF).replace(/\\/g, '/') || path.basename(absF);
        let fileLineCount = 0;
        let contentDigest = 'EMPTY';
        if (fs.existsSync(absF) && fs.statSync(absF).isFile()) {
          const fBuf = fs.readFileSync(absF);
          const fh = crypto.createHash('sha256').update(fBuf).digest('hex').slice(0, 16);
          treeHashObj.update(`${relF}:${fh}\n`);
          const addedArr = addedLinesByFile.get(relNorm);
          if (Array.isArray(addedArr) && addedArr.length > 0) {
            fileLineCount = addedArr.length;
            contentDigest = crypto.createHash('sha256').update(`${fh}|${addedArr.join('\n')}`).digest('hex').slice(0, 16);
          } else {
            const absNormF = absF.toLowerCase();
            let isUntrackedOrAdded = vcsUntrackedNormSet.has(absNormF) || vcsAddedNormSet.has(absNormF);
            if (!isUntrackedOrAdded && vcsUntrackedNormSet.size > 0) {
              for (const unv of vcsUntrackedNormSet) {
                if (absNormF.startsWith(unv + path.sep) || absNormF.startsWith(unv + '/')) {
                  isUntrackedOrAdded = true;
                  break;
                }
              }
            }
            if (isUntrackedOrAdded) {
              const fTxt = fBuf.toString('utf8');
              fileLineCount = fTxt.length === 0 ? 0 : fTxt.replace(/\r?\n$/, '').split(/\r?\n/).length;
            }
            contentDigest = fh;
          }
        } else {
          treeHashObj.update(`${relF}:MISSING\n`);
          contentDigest = 'MISSING';
        }
        hunkEntries.push({ relNorm, lineCount: fileLineCount, contentDigest });
      } catch (thErr) {
        void thErr;
        treeHashObj.update(`${relF}:ERR\n`);
        hunkEntries.push({ relNorm: relF, lineCount: 0, contentDigest: 'ERR' });
      }
    }
    hunkEntries.sort((a, b) => (a.relNorm < b.relNorm ? -1 : (a.relNorm > b.relNorm ? 1 : 0)));
    const hunkHashObj = crypto.createHash('sha256');
    let totalAddedLines = 0;
    for (const he of hunkEntries) {
      totalAddedLines += he.lineCount;
      hunkHashObj.update(`${he.relNorm}|${he.lineCount}|${he.contentDigest}\n`);
    }
    const diffHunkDigest = hunkHashObj.digest('hex').slice(0, 16);
    const workingTreeHash = treeHashObj.digest('hex').slice(0, 16);
    const receiptWsKey = `${laneCtx.baseWsHash}--${laneCtx.laneId}`;
    const receiptCmdKey = `xplan_audit|parity=${planParity}|all_waves=${allWaves ? 1 : 0}|waves=${wavesAudited}|debris=${debrisCount}|hunk=${diffHunkDigest}`;
    const receiptOverrides = filesOverride ? ['files_override'] : [];
    const receiptLiveHome = (typeof safeDeps.USER_HOME === 'string' && safeDeps.USER_HOME)
      ? safeDeps.USER_HOME
      : (process.env.USERPROFILE || process.env.HOME || '');
    const receiptSig = (receiptHmac && typeof receiptHmac.computeReceiptSignature === 'function')
      ? receiptHmac.computeReceiptSignature(
          receiptWsKey,
          workingTreeHash,
          verdict,
          verdict === 'PASS' ? 0 : 1,
          sprintFiles.length,
          debrisCount,
          receiptCmdKey,
          receiptOverrides,
          receiptTimestamp,
          { homeDir: receiptLiveHome }
        )
      : '';
    const xplanReceipt = {
      protocol_version: (receiptHmac && receiptHmac.RECEIPT_PROTOCOL_VERSION) || 'AGY_RECEIPT_V2',
      workspace_hash: laneCtx.baseWsHash,
      lane_id: laneCtx.laneId,
      verdict,
      plan_parity: planParity,
      all_waves: Boolean(allWaves),
      files_override: filesOverride,
      debris_count: debrisCount,
      waves_audited: wavesAudited,
      files_audited: sprintFiles.length,
      working_tree_hash: workingTreeHash,
      diff_hunk_digest: diffHunkDigest,
      status: verdict,
      exit_code: verdict === 'PASS' ? 0 : 1,
      passed_count: sprintFiles.length,
      failed_count: debrisCount,
      command: receiptCmdKey,
      overrides_used: receiptOverrides,
      timestamp: receiptTimestamp,
      receipt_sig: receiptSig
    };
    if (receiptSig) {
      const envPgHome = process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim();
      const pgHomeDir = envPgHome
        ? path.resolve(envPgHome)
        : (receiptLiveHome ? path.join(receiptLiveHome, '.gemini', 'antigravity', 'planning-guard') : '');
      if (pgHomeDir) {
        try {
          const recDir = path.join(pgHomeDir, 'xplan_receipts');
          fs.mkdirSync(recDir, { recursive: true });
          const recPath = path.join(recDir, `${laneCtx.baseWsHash}--${laneCtx.laneId}.json`);
          let preserveExistingAllWaves = false;
          if (!allWaves && fs.existsSync(recPath)) {
            try {
              const existing = JSON.parse(fs.readFileSync(recPath, 'utf8'));
              if (existing && existing.all_waves === true && existing.working_tree_hash === xplanReceipt.working_tree_hash && existing.receipt_sig) {
                preserveExistingAllWaves = true;
              }
            } catch (readRecErr) {
              void readRecErr;
            }
          }
          if (!preserveExistingAllWaves) {
            const tmpRec = `${recPath}.${process.pid}.tmp`;
            fs.writeFileSync(tmpRec, JSON.stringify(xplanReceipt, null, 2) + '\n', 'utf8');
            fs.renameSync(tmpRec, recPath);
          }
        } catch (recErr) {
          void recErr;
        }
      }
    }
    const elapsed = Date.now() - startTime;

    if (fmt === 'json') {
      const jsonPayload = {
        plan_parity: planParity,
        diff_lint: diffLintStatus,
        hygiene: hygieneStatus,
        freshness: freshnessStatus,
        test_diff: testDiffStatus,
        gate_regression: gateRegressionStatus,
        module_registry: moduleRegistryStatus,
        ...(unregisteredNewModules.length > 0 ? { unregistered_new_modules: unregisteredNewModules } : {}),
        unversioned: unversionedStatus,
        ...(unversionedPlannedDeliverables.length > 0 ? {
          unversioned_planned_deliverables: unversionedPlannedDeliverables.length,
          unversioned_planned_paths: unversionedPlannedDeliverables
        } : {}),
        ...(unversionedRegisteredModules.length > 0 ? {
          unversioned_registered_modules: unversionedRegisteredModules.length,
          unversioned_registered_paths: unversionedRegisteredModules
        } : {}),
        prior_wave_unversioned_files: unversionedPriorWave.length,
        ...(unversionedPriorWave.length > 0 ? { prior_wave_unversioned_paths: unversionedPriorWave } : {}),
        ...(priorWavesCoveredCount > 0 ? { prior_waves_covered: priorWavesCoveredCount, prior_waves_covered_paths: priorWaveCoveredDirtyFiles } : {}),
        uncovered_dirty_files: uncoveredDirtyFiles.length,
        ...(uncoveredDirtyFiles.length > 0 ? { uncovered_dirty_paths: uncoveredDirtyFiles } : {}),
        sibling_lane_leased_files: siblingLaneLeasedFiles.length,
        ...(siblingLaneLeasedFiles.length > 0 ? { sibling_lane_leased_paths: siblingLaneLeasedFiles, sibling_lane_leases: siblingLaneLeasedEntries } : {}),
        diff_hunk_digest: diffHunkDigest,
        verdict,
        waves_audited: wavesAudited,
        files_audited: sprintFiles.length,
        dirty_files: vcsTrackedDirtyMap.size,
        findings,
        xplan_receipt: xplanReceipt,
        elapsed_ms: elapsed
      };
      if (includeSummary) jsonPayload.summary = diffSummaryEntries;
      if (diffCallerMap.length > 0) jsonPayload.diff_caller_map = diffCallerMap;
      if (bloatWarnings.length > 0) {
        jsonPayload.bloat_warnings = bloatWarnings;
        jsonPayload.bloat_warning_count = bloatWarnings.length;
      }
      if (bloatAudit.suppressedLegacyCount > 0) {
        jsonPayload.bloat_suppressed_legacy_count = bloatAudit.suppressedLegacyCount;
      }
      if (bloatWarnings.length > 0 || bloatAudit.suppressedLegacyCount > 0) {
        jsonPayload.diff_only_bloat = bloatAudit.diffOnlyBloat;
      }
      return callback({
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify(jsonPayload, null, 2)
        }]
      });
    }

    const trimUtf8ToBytes = (str, maxB) => {
      if (maxB <= 0) return '';
      const buf = Buffer.from(String(str || ''), 'utf8');
      if (buf.length <= maxB) return String(str || '');
      let end = maxB;
      while (end > 0 && (buf[end] & 0xC0) === 0x80) end--;
      return buf.subarray(0, end).toString('utf8');
    };
    const boundHeaderUnversionedPaths = (hdr, maxListChars) => {
      return hdr.replace(/UNVERSIONED=(UNVERSIONED(?:_ROOT|_NESTED)?)\(([^)]+)\)/, (fullM, tag, listStr) => {
        if (listStr.length <= maxListChars) return fullM;
        const items = listStr.split(',').filter(Boolean);
        const kept = [];
        let used = 0;
        for (let i = 0; i < items.length; i++) {
          const next = items[i];
          const addLen = next.length + (kept.length > 0 ? 1 : 0);
          if (kept.length > 0 && used + addLen > Math.max(24, maxListChars - 16)) {
            return `UNVERSIONED=${tag}(${kept.join(',')},...+${items.length - i})`;
          }
          kept.push(next);
          used += addLen;
        }
        return `UNVERSIONED=${tag}(${trimUtf8ToBytes(listStr, maxListChars)}...)`;
      });
    };
    const capXplanInlineOutput = (header, detailBlocks, tailBlocks, maxBytes) => {
      const numMax = (maxBytes === null || maxBytes === undefined || maxBytes === '') ? NaN : Number(maxBytes);
      const cap = (Number.isFinite(numMax) && numMax > 0)
        ? Math.max(512, Math.min(65536, Math.trunc(numMax)))
        : 4096;
      const limit = cap - 1;
      const tailText = tailBlocks.join('\n');
      const fullText = [header, ...detailBlocks.map(b => b.text), ...tailBlocks].join('\n');
      const origBytes = Buffer.byteLength(fullText, 'utf8');
      if (origBytes < cap) return fullText;
      let safeHeader = boundHeaderUnversionedPaths(header, 160);
      const tailBytes = Buffer.byteLength(tailText, 'utf8');
      if (Buffer.byteLength(safeHeader, 'utf8') + tailBytes + 128 > limit) {
        safeHeader = boundHeaderUnversionedPaths(safeHeader, 48);
      }
      if (Buffer.byteLength(safeHeader, 'utf8') + tailBytes + 96 > limit) {
        const hdrBudget = Math.max(64, limit - tailBytes - 96);
        safeHeader = `${trimUtf8ToBytes(safeHeader, Math.max(1, hdrBudget - 4))}...]`;
      }
      const makeNotice = (droppedList) => `[OUTPUT_TRUNCATED: original=${origBytes}B | cap=${cap}B | dropped=${droppedList.length ? droppedList.join(',') : 'header'}]`;
      const headerBytes = Buffer.byteLength(safeHeader, 'utf8');
      const tailSepBytes = tailBlocks.length > 0 ? 2 : 1;
      const kept = [];
      const keptKeys = [];
      const dropped = [];
      let usedKeptBytes = 0;
      let budgetExhausted = false;
      for (let i = 0; i < detailBlocks.length; i++) {
        const blk = detailBlocks[i];
        if (budgetExhausted) {
          dropped.push(blk.key);
          continue;
        }
        const restKeys = detailBlocks.slice(i + 1).map(b => b.key);
        const fullAvail = limit - headerBytes - tailBytes - Buffer.byteLength(makeNotice([...dropped, ...restKeys]), 'utf8') - tailSepBytes - usedKeptBytes - 1;
        const blkBytes = Buffer.byteLength(blk.text, 'utf8');
        if (blkBytes <= fullAvail) {
          kept.push(blk.text);
          keptKeys.push(blk.key);
          usedKeptBytes += blkBytes + 1;
          continue;
        }
        const futureDropped = [...dropped, `${blk.key}(truncated)`, ...restKeys];
        const truncBudget = limit - headerBytes - tailBytes - Buffer.byteLength(makeNotice(futureDropped), 'utf8') - tailSepBytes - usedKeptBytes - 1;
        if (truncBudget >= 64) {
          const prefix = trimUtf8ToBytes(blk.text, truncBudget - 4);
          const truncText = `${prefix}...]`.replace(/\]\.\.\.\]$/, '...]');
          kept.push(truncText);
          keptKeys.push(blk.key);
          usedKeptBytes += Buffer.byteLength(truncText, 'utf8') + 1;
          dropped.push(`${blk.key}(truncated)`);
          budgetExhausted = true;
        } else {
          dropped.push(blk.key);
          budgetExhausted = true;
        }
      }
      let notice = makeNotice(dropped);
      let out = [safeHeader, ...kept, notice, ...tailBlocks].join('\n');
      while (Buffer.byteLength(out, 'utf8') >= cap && kept.length > 0) {
        kept.pop();
        const poppedKey = keptKeys.pop();
        const truncTag = `${poppedKey}(truncated)`;
        const truncIdx = dropped.indexOf(truncTag);
        if (truncIdx !== -1) dropped[truncIdx] = poppedKey;
        else if (!dropped.includes(poppedKey)) dropped.push(poppedKey);
        notice = makeNotice(dropped);
        out = [safeHeader, ...kept, notice, ...tailBlocks].join('\n');
      }
      if (Buffer.byteLength(out, 'utf8') >= cap) {
        const hdrBudget = Math.max(32, limit - Buffer.byteLength(notice, 'utf8') - tailBytes - 6);
        safeHeader = `${trimUtf8ToBytes(safeHeader, Math.max(1, hdrBudget - 4))}...]`;
        out = [safeHeader, notice, ...tailBlocks].join('\n');
      }
      return out;
    };

    const waveSegment = (allWaves || wavesAudited > 0) ? ` | WAVES=${wavesAudited}` : '';
    const gateRegSegment = gateRegressionStatus !== 'OK' ? ` | GATE_REGRESSION=${gateRegressionStatus}` : '';
    const modRegSegment = moduleRegistryStatus !== 'OK' ? ` | MODULE_REGISTRY=${moduleRegistryStatus}` : '';
    const plannedDelivSegment = unversionedPlannedDeliverables.length > 0 ? ` | UNVERSIONED_PLANNED_DELIVERABLE=${unversionedPlannedDeliverables.length}` : '';
    const regModSegment = unversionedRegisteredModules.length > 0 ? ` | UNVERSIONED_REGISTERED_MODULE=${unversionedRegisteredModules.length}` : '';
    const priorWaveUnvSegment = unversionedPriorWave.length > 0 ? ` | PRIOR_WAVE_UNVERSIONED=${unversionedPriorWave.length}` : '';
    const priorWavesCoveredSegment = priorWavesCoveredCount > 0 ? ` | PRIOR_WAVES_COVERED=${priorWavesCoveredCount}` : '';
    const uncoveredSegment = uncoveredDirtyFiles.length > 0 ? ` | UNCOVERED_DIRTY_FILES=${uncoveredDirtyFiles.length}` : '';
    const siblingLeaseSegment = siblingLaneLeasedFiles.length > 0 ? ` | SIBLING_LANE_LEASED=${siblingLaneLeasedFiles.length}` : '';
    const bloatSegment = bloatWarnings.length > 0 ? ` | BLOAT_WARN=${bloatWarnings.length}` : '';
    const headerLine = `[XPLAN_AUDIT | PLAN_PARITY=${planParity} | DIFF_LINT=${diffLintStatus} | HYGIENE=${hygieneStatus} | FRESHNESS=${freshnessStatus} | TEST_DIFF=${testDiffStatus}${gateRegSegment}${modRegSegment} | UNVERSIONED=${unversionedStatus}${plannedDelivSegment}${regModSegment}${priorWaveUnvSegment}${priorWavesCoveredSegment}${uncoveredSegment}${siblingLeaseSegment}${bloatSegment} | VERDICT=${verdict}${waveSegment} | FILES=${sprintFiles.length} | DIRTY=${vcsTrackedDirtyMap.size} | ${elapsed}ms]`;
    const detailBlocks = [];
    if (findings.length > 0) {
      detailBlocks.push({ key: 'FINDINGS', text: `[XPLAN_FINDINGS: ${findings.join(' || ')}]` });
    }
    if (unversionedPlannedDeliverables.length > 0) {
      detailBlocks.push({ key: 'UNVERSIONED_PLANNED', text: `[UNVERSIONED_PLANNED: ${unversionedPlannedDeliverables.join(', ')}]` });
    }
    if (bloatWarnings.length > 0) {
      const bloatStr = bloatWarnings.map(w => {
        const parts = [];
        if (w.loc > w.max_file_loc) parts.push(`${w.loc}>${w.max_file_loc}`);
        for (const fn of (w.oversized_fns || [])) parts.push(`${fn.name}:${fn.loc}>${w.max_fn_loc}`);
        return `${w.file}(${parts.join(', ')})`;
      }).join(' ; ');
      detailBlocks.push({ key: 'BLOAT_WARN', text: `[XPLAN_BLOAT_WARN: ${bloatStr}]` });
    }
    if (includeSummary) {
      const sumStr = (diffSummaryEntries && diffSummaryEntries.length > 0)
        ? diffSummaryEntries.map(s => `${s.file}(${s.lines}L${s.symbols.length ? ':' + s.symbols.join(',') : ''})`).join(' ; ')
        : 'NONE';
      detailBlocks.push({ key: 'SUMMARY', text: `[XPLAN_SUMMARY: ${sumStr}]` });
    }
    if (diffCallerMap.length > 0) {
      const mapStr = diffCallerMap.map(m => `${m.symbol}->${m.callers.join(',')}`).join(' | ');
      detailBlocks.push({ key: 'DIFF_CALLER_MAP', text: `[DIFF_CALLER_MAP: ${mapStr}]` });
    }
    const tailBlocks = [
      `[DIFF_HUNK_DIGEST: ${diffHunkDigest} | FILES=${sprintFiles.length} | CHANGED_LINES=${totalAddedLines}]`,
      `[XPLAN_RECEIPT: sig=${receiptSig ? receiptSig.slice(0, 12) : 'NONE'} | hunk=${diffHunkDigest} | all_waves=${Boolean(allWaves)} | files_override=${filesOverride}]`
    ];
    const rawMaxOutputBytes = args ? args.max_output_bytes : undefined;
    const parsedMaxOutputBytes = (rawMaxOutputBytes === null || rawMaxOutputBytes === undefined || rawMaxOutputBytes === '') ? NaN : Number(rawMaxOutputBytes);
    const requestedMaxOutputBytes = (Number.isFinite(parsedMaxOutputBytes) && parsedMaxOutputBytes > 0) ? parsedMaxOutputBytes : 4096;
    const text = capXplanInlineOutput(headerLine, detailBlocks, tailBlocks, requestedMaxOutputBytes);
    callback({ isError: false, content: [{ type: 'text', text }] });
  }

  const GENERIC_CALLER_MAP_SYMS = new Set([
    'main', 'init', 'run', 'get', 'set', 'add', 'del', 'put', 'pop', 'push',
    'test', 'load', 'save', 'open', 'close', 'read', 'write', 'start', 'stop',
    'reset', 'clear', 'parse', 'format', 'render', 'update', 'create', 'delete',
    'handle', 'helper', 'handler', 'setup', 'cleanup', 'default', 'constructor',
    'tostring', 'valueof', 'index', 'export', 'exports', 'module', 'require',
    'config', 'build', 'check', 'verify', 'assert', 'execute', 'callback',
    'resolve', 'reject', 'result', 'error', 'data', 'info', 'log', 'warn', 'debug',
    'flush'
  ]);

  function resolveCallerMapLangFamily(relPath) {
    const norm = String(relPath || '').toLowerCase();
    if (/\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(norm)) {
      return {
        globs: ['*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.jsx'],
        extRx: /\.(?:js|cjs|mjs|ts|tsx|jsx)$/i
      };
    }
    if (/\.py$/.test(norm)) {
      return {
        globs: ['*.py'],
        extRx: /\.py$/i
      };
    }
    if (/\.cs$/.test(norm)) {
      return {
        globs: ['*.cs'],
        extRx: /\.cs$/i
      };
    }
    return {
      globs: ['*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.jsx', '*.py', '*.cs'],
      extRx: /\.(?:js|cjs|mjs|ts|tsx|jsx|py|cs)$/i
    };
  }

  function isExcludedCallerMapPath(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!norm) return true;
    if (norm === 'scratch' || norm.startsWith('scratch/') || norm.includes('/scratch/')) return true;
    if (norm.includes('node_modules/') || norm.includes('/.svn/') || norm.startsWith('.svn/') || norm.includes('/.git/') || norm.startsWith('.git/')) return true;
    if (/(?:\.min|-mini)\.(?:js|cjs|mjs|ts|css)$/i.test(norm)) return true;
    return false;
  }

  function walkCallerCodeFiles(dirAbs, rootAbs, outFiles, limit = 1500) {
    if (outFiles.length >= limit) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (dirErr) {
      void dirErr;
      return;
    }
    for (const ent of entries) {
      if (outFiles.length >= limit) break;
      const full = path.join(dirAbs, ent.name);
      const rel = path.relative(rootAbs, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (low === 'node_modules' || low === '.svn' || low === '.git' || low === 'scratch') continue;
        walkCallerCodeFiles(full, rootAbs, outFiles, limit);
      } else if (ent.isFile()) {
        if (isExcludedCallerMapPath(rel)) continue;
        if (/\.(?:js|cjs|mjs|ts|tsx|jsx|py|cs)$/i.test(ent.name)) {
          outFiles.push({ full, rel });
        }
      }
    }
  }

  function buildDiffCallerMap(filesList, addedMapOrObj, rootDir) {
    const safeRoot = rootDir ? path.resolve(rootDir) : process.cwd();
    const safeFiles = Array.isArray(filesList) ? filesList : [];
    const symDefExtractRx = /^(?:\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)|\s*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=|\s*export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=|\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\()/;
    const candidates = [];
    const seenSyms = new Set();
    const addCandidate = (rawSym, relFile) => {
      const sym = String(rawSym || '').trim();
      if (!sym || sym.length < 4) return;
      if (GENERIC_CALLER_MAP_SYMS.has(sym.toLowerCase())) return;
      if (seenSyms.has(sym)) return;
      seenSyms.add(sym);
      candidates.push({ symbol: sym, file: String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '') });
    };

    const addedEntries = addedMapOrObj instanceof Map
      ? Array.from(addedMapOrObj.entries())
      : (addedMapOrObj && typeof addedMapOrObj === 'object' ? Object.entries(addedMapOrObj) : []);
    for (const [rawRel, rawLines] of addedEntries) {
      if (candidates.length >= 12) break;
      const relNorm = path.isAbsolute(rawRel)
        ? path.relative(safeRoot, rawRel).replace(/\\/g, '/')
        : String(rawRel || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (isExcludedCallerMapPath(relNorm)) continue;
      const lineArr = Array.isArray(rawLines) ? rawLines : String(rawLines || '').split(/\r?\n/);
      for (const item of lineArr) {
        if (candidates.length >= 12) break;
        const lineTxt = (item && typeof item === 'object') ? String(item.text || '') : String(item || '');
        const m = symDefExtractRx.exec(lineTxt);
        const sym = m ? (m[1] || m[2] || m[3] || m[4] || m[5]) : '';
        if (sym) addCandidate(sym, relNorm);
      }
    }

    if (candidates.length === 0) {
      for (const f of safeFiles.slice(0, 25)) {
        if (candidates.length >= 12) break;
        const absF = path.isAbsolute(f) ? f : path.resolve(safeRoot, f);
        if (!fs.existsSync(absF)) continue;
        let st;
        try { st = fs.statSync(absF); } catch (stErr) { void stErr; continue; }
        if (!st.isFile()) continue;
        const relNorm = path.relative(safeRoot, absF).replace(/\\/g, '/') || path.basename(absF);
        if (isExcludedCallerMapPath(relNorm)) continue;
        let txt = '';
        try { txt = fs.readFileSync(absF, 'utf8'); } catch (rdErr) { void rdErr; continue; }
        const lines = txt.split(/\r?\n/);
        for (const ln of lines) {
          if (candidates.length >= 12) break;
          const m = symDefExtractRx.exec(ln);
          const sym = m ? (m[1] || m[2] || m[3] || m[4] || m[5]) : '';
          if (sym) addCandidate(sym, relNorm);
        }
      }
    }

    if (candidates.length === 0) return [];

    let nodeWalkCache = null;
    const getNodeWalkFiles = () => {
      if (nodeWalkCache) return nodeWalkCache;
      nodeWalkCache = [];
      walkCallerCodeFiles(safeRoot, safeRoot, nodeWalkCache, 1500);
      return nodeWalkCache;
    };

    const callerMap = [];
    let rgAvailable = true;
    for (const cand of candidates.slice(0, 12)) {
      const sym = cand.symbol;
      const defRelLower = cand.file.toLowerCase();
      const langFamily = resolveCallerMapLangFamily(cand.file);
      const rgLangArgs = [];
      for (const g of langFamily.globs) {
        rgLangArgs.push('-g', g);
      }
      const callers = [];
      const seenCallSites = new Set();
      const defLineRx = new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\*?|class|const|let|var|def)\\s+${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);

      const localDefFiles = new Set();
      const rawHits = [];

      const recordRawMatch = (relPath, lineNum, lineTxt) => {
        const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!cleanRel || isExcludedCallerMapPath(cleanRel)) return;
        if (!langFamily.extRx.test(cleanRel)) return;
        const trimmed = String(lineTxt || '').trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#')) return;
        const cleanLower = cleanRel.toLowerCase();
        if (cleanLower === defRelLower) return;
        if (defLineRx.test(lineTxt)) {
          localDefFiles.add(cleanLower);
          return;
        }
        rawHits.push({ cleanRel, cleanLower, lineNum });
      };

      const flushRawHits = () => {
        for (const h of rawHits) {
          if (callers.length >= 5) break;
          if (localDefFiles.has(h.cleanLower)) continue;
          const site = `${h.cleanRel}:L${h.lineNum}`;
          if (seenCallSites.has(site)) continue;
          seenCallSites.add(site);
          callers.push(site);
        }
      };

      let usedFallback = !rgAvailable;
      if (rgAvailable) {
        try {
          const rgOut = execFileSync('rg', [
            '-n', '--no-heading', '--color', 'never', '-w',
            '-g', '!node_modules/**',
            '-g', '!.svn/**',
            '-g', '!.git/**',
            '-g', '!scratch/**',
            '-g', '!*.min.*',
            '-g', '!*-mini.*',
            ...rgLangArgs,
            sym,
            safeRoot
          ], {
            timeout: 3000,
            encoding: 'utf8',
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true
          });
          const outLines = String(rgOut || '').split(/\r?\n/);
          for (const row of outLines) {
            if (!row) continue;
            const match = row.match(/^(.*?):(\d+):(.*)$/);
            if (!match) continue;
            const relHit = path.isAbsolute(match[1])
              ? path.relative(safeRoot, match[1]).replace(/\\/g, '/')
              : match[1].replace(/\\/g, '/');
            recordRawMatch(relHit, match[2], match[3]);
          }
          flushRawHits();
        } catch (rgErr) {
          if (rgErr && rgErr.status === 1) {
            // Zero matches from rg; no fallback needed
          } else if (rgErr && rgErr.code === 'ENOENT') {
            rgAvailable = false;
            usedFallback = true;
          } else {
            usedFallback = true;
          }
        }
      }

      if (usedFallback) {
        const wordRx = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        const codeFiles = getNodeWalkFiles();
        for (const cf of codeFiles) {
          if (callers.length >= 5) break;
          if (!langFamily.extRx.test(cf.rel)) continue;
          if (cf.rel.toLowerCase() === defRelLower) continue;
          let content = '';
          try { content = fs.readFileSync(cf.full, 'utf8'); } catch (rdErr) { void rdErr; continue; }
          if (!content.includes(sym)) continue;
          const lines = content.split(/\r?\n/);
          let hasLocalDef = false;
          for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#')) continue;
            if (defLineRx.test(lines[i])) { hasLocalDef = true; break; }
          }
          if (hasLocalDef) continue;
          for (let i = 0; i < lines.length; i++) {
            if (callers.length >= 5) break;
            if (wordRx.test(lines[i])) {
              recordRawMatch(cf.rel, i + 1, lines[i]);
            }
          }
        }
        flushRawHits();
      }

      if (callers.length > 0) {
        callerMap.push({ symbol: sym, file: cand.file, callers });
      }
    }
    return callerMap;
  }

  function isAuditTestFile(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/');
    return /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:test_[^/]+|verify(?:_[^/]+)?|[^/]+\.(?:test|spec))\.(?:js|mjs|cjs|ts|tsx|jsx|py)$/i.test(norm);
  }

  function extractExportedSymbolsFromLines(lines) {
    const syms = new Set();
    for (const raw of lines) {
      const line = String(raw || '').trim();
      if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) continue;
      const mExportDecl = line.match(/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/);
      if (mExportDecl) syms.add(mExportDecl[1]);
      const mExportsProp = line.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/);
      if (mExportsProp) syms.add(mExportsProp[1]);
      const mPyDef = line.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\s*[:(]/);
      if (mPyDef && !mPyDef[1].startsWith('_')) syms.add(mPyDef[1]);
      const mBraceExport = line.match(/^(?:module\.exports\s*=\s*|export\s*)\{([^}]+)\}/);
      if (mBraceExport) {
        for (const tok of mBraceExport[1].split(',')) {
          const clean = tok.trim().split(/\s+as\s+/i)[0].split(':')[0].trim();
          if (/^[A-Za-z_$][\w$]*$/.test(clean)) syms.add(clean);
        }
      }
    }
    return syms;
  }

  function countAssertionsInDiffLines(lines) {
    let count = 0;
    const rx = /\b(?:assert(?:\.\w+)?|self\.assert\w+|expect)\s*\(/g;
    for (const raw of lines) {
      const line = String(raw || '').trim();
      if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) continue;
      const m = line.match(rx);
      if (m) count += m.length;
    }
    return count;
  }

  function parseUnifiedDiffEntriesForIntegrity(diffText, vcsRoot) {
    const text = String(diffText || '');
    if (!text.trim()) return [];
    const entries = [];
    const splitRx = /^diff --git /m.test(text) ? /^diff --git /m : /^Index: /m;
    const isGit = /^diff --git /m.test(text);
    const sections = text.split(splitRx);
    for (const rawSection of sections) {
      if (!rawSection || !rawSection.trim()) continue;
      const lines = rawSection.split(/\r?\n/);
      const hdr = lines[0] || '';
      let relFile = '';
      if (isGit) {
        const gm = hdr.match(/b\/(.+?)\s*$/);
        if (gm) relFile = gm[1].trim();
      } else {
        relFile = hdr.trim();
      }
      if (!relFile) continue;
      const addedLines = [];
      const removedLines = [];
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i];
        if (ln.startsWith('+++ ') || ln.startsWith('--- ') || ln.startsWith('@@ ')) continue;
        if (ln.startsWith('+')) addedLines.push(ln.slice(1));
        else if (ln.startsWith('-')) removedLines.push(ln.slice(1));
      }
      let totalLines = removedLines.length;
      if (vcsRoot) {
        try {
          const absP = path.resolve(vcsRoot, relFile);
          if (fs.existsSync(absP) && fs.statSync(absP).isFile()) {
            const curLines = fs.readFileSync(absP, 'utf8').split(/\r?\n/).length;
            totalLines = Math.max(removedLines.length, curLines + removedLines.length - addedLines.length);
          }
        } catch (statErr) { void statErr; }
      }
      entries.push({ file: relFile.replace(/\\/g, '/'), addedLines, removedLines, totalLines });
    }
    return entries;
  }

  function collectDiffIntegrityEntries(vcsRoot, safeOpts) {
    if (Array.isArray(safeOpts.diffs)) {
      return safeOpts.diffs.map((d) => ({
        file: String((d && d.file) || '').replace(/\\/g, '/'),
        addedLines: Array.isArray(d && d.addedLines) ? d.addedLines : [],
        removedLines: Array.isArray(d && d.removedLines) ? d.removedLines : [],
        totalLines: Number.isFinite(Number(d && d.totalLines)) ? Math.max(0, Math.trunc(Number(d.totalLines))) : 0,
        isDeclaredRefactor: Boolean(d && d.isDeclaredRefactor),
        isTestFile: (d && typeof d.isTestFile === 'boolean') ? d.isTestFile : isAuditTestFile(d && d.file)
      })).filter((d) => d.file);
    }
    let rawDiff = (typeof safeOpts.diffText === 'string') ? safeOpts.diffText : '';
    if (!rawDiff && vcsRoot) {
      const vType = safeOpts.vcsType || ((findVcsRoot(vcsRoot) || {}).vcsType || '');
      if (vType === 'svn' || vType === 'git') {
        try {
          const bin = vType === 'svn' ? 'svn' : 'git';
          rawDiff = execFileSync(bin, ['diff'], {
            cwd: vcsRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: 16 * 1024 * 1024,
            timeout: 8000,
            windowsHide: true
          });
        } catch (diffErr) { void diffErr; rawDiff = ''; }
      }
    }
    return parseUnifiedDiffEntriesForIntegrity(rawDiff, vcsRoot).map((e) => ({
      ...e,
      isDeclaredRefactor: false,
      isTestFile: isAuditTestFile(e.file)
    }));
  }

  function isVerifiedModifiedSiblingLift(candKey, spec, addedSrc, removedFns, entriesByKey, escapeRx, candDirPrefix = '', candPath = '') {
    if (!removedFns || removedFns.size === 0) return false;
    const candEntry = entriesByKey.has(candKey) ? entriesByKey.get(candKey) : null;
    const hasCandEntry = Boolean(candEntry && Array.isArray(candEntry.addedLines));
    const hasCandDiskFile = Boolean(candPath && fs.existsSync(candPath) && fs.statSync(candPath).isFile());
    if (!hasCandEntry && !hasCandDiskFile) return false;
    const candAddedLines = hasCandEntry ? candEntry.addedLines : [];
    const candNonEmptyAdded = candAddedLines.filter((ln) => String(ln || '').trim().length > 0).length;
    const candAddedSrc = candAddedLines.join('\n');
    const dirPrefix = candDirPrefix || (candKey.includes('/') ? candKey.slice(0, candKey.lastIndexOf('/') + 1) : '');
    let candDiskSrc = null;
    const getCandDiskSrc = () => {
      if (candDiskSrc !== null) return candDiskSrc;
      try {
        candDiskSrc = hasCandDiskFile ? fs.readFileSync(candPath, 'utf8') : '';
      } catch (err) {
        void err;
        candDiskSrc = '';
      }
      return candDiskSrc;
    };
    const specEsc = escapeRx(spec);
    const specCall = `(?:['"]${specEsc}['"]|path\\.(?:join|resolve)\\s*\\(\\s*__dirname\\s*,\\s*['"]${specEsc}['"]\\s*\\))`;
    for (const sym of removedFns) {
      const symEsc = escapeRx(sym);
      const localImportRx = new RegExp(
        `(?:\\{[^{}]*\\b${symEsc}\\b[^{}]*\\}\\s*=\\s*require\\s*\\(\\s*${specCall}\\s*\\)` +
        `|\\b(?:import|export)\\s*\\{[^{}]*\\b${symEsc}\\b[^{}]*\\}\\s*from\\s*['"]${specEsc}['"]` +
        `|\\b(?:const|let|var)\\s+${symEsc}\\s*=\\s*require\\s*\\(\\s*${specCall}\\s*\\)\\s*(?:\\.${symEsc}\\b|\\[\\s*['"]${symEsc}['"]\\s*\\]))`
      );
      if (!localImportRx.test(addedSrc)) continue;
      const sibFnRx = new RegExp(`(?:^|\\n)\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s+${symEsc}\\s*\\(`);
      if (candNonEmptyAdded >= 20 && sibFnRx.test(candAddedSrc)) return true;
      const symWordRx = new RegExp(`\\b${symEsc}\\b`);
      const barrelMentionsSym = symWordRx.test(candAddedSrc) || symWordRx.test(getCandDiskSrc());
      if (!barrelMentionsSym) continue;
      for (const [sibKey, sibEntry] of entriesByKey.entries()) {
        if (sibKey === candKey) continue;
        if (dirPrefix && !sibKey.startsWith(dirPrefix)) continue;
        if (!sibEntry || !Array.isArray(sibEntry.addedLines)) continue;
        const sibNonEmptyAdded = sibEntry.addedLines.filter((ln) => String(ln || '').trim().length > 0).length;
        if (sibNonEmptyAdded < 20) continue;
        if (sibFnRx.test(sibEntry.addedLines.join('\n'))) return true;
      }
    }
    return false;
  }

  function isVerifiedSiblingExtraction(entry, vcsRoot, newFilesSet, normDiffEntryKey, allEntries = null) {
    if (!entry || !vcsRoot) return false;
    const hasNewFiles = Boolean(newFilesSet && newFilesSet.size > 0);
    const hasAllEntries = Array.isArray(allEntries) && allEntries.length > 0;
    if (!hasNewFiles && !hasAllEntries) return false;
    if (!Array.isArray(entry.addedLines) || entry.addedLines.length === 0) return false;
    const rootAbs = path.resolve(vcsRoot);
    const entryAbs = path.isAbsolute(entry.file) ? path.resolve(entry.file) : path.resolve(rootAbs, entry.file);
    const entryKey = normDiffEntryKey(entryAbs);
    const entryDir = path.dirname(entryAbs);
    const addedSrc = entry.addedLines.join('\n');
    const localSpecs = new Set();
    const specPatterns = [
      /require\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
      /require\s*\(\s*path\.(?:join|resolve)\s*\(\s*__dirname\s*,\s*['"]([^'"]+)['"]\s*\)\s*\)/g,
      /\bfrom\s+['"](\.\.?\/[^'"]+)['"]/g,
      /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g
    ];
    for (const rx of specPatterns) {
      let m;
      while ((m = rx.exec(addedSrc)) !== null) {
        if (m[1]) localSpecs.add(m[1].trim());
      }
    }
    if (localSpecs.size === 0) return false;
    const removedFns = new Set();
    const fnDeclRx = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
    for (const ln of (Array.isArray(entry.removedLines) ? entry.removedLines : [])) {
      const m = fnDeclRx.exec(String(ln || ''));
      if (m && m[1]) removedFns.add(m[1]);
    }
    const entriesByKey = new Map();
    if (hasAllEntries) {
      for (const other of allEntries) {
        const k = other && other.file ? normDiffEntryKey(other.file) : '';
        if (k && k !== entryKey) entriesByKey.set(k, other);
      }
    }
    const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exts = ['', '.js', '.cjs', '.mjs', '.ts', '.py'];
    for (const spec of localSpecs) {
      const base = path.resolve(entryDir, spec);
      const candidates = [...exts.map((ext) => `${base}${ext}`), path.join(base, 'index.js')];
      for (const cand of candidates) {
        try {
          const relToRoot = path.relative(rootAbs, cand);
          if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) continue;
          const candKey = normDiffEntryKey(cand);
          if (!candKey || candKey === entryKey) continue;
          if (hasNewFiles && newFilesSet.has(candKey) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            const nonEmptyCount = fs.readFileSync(cand, 'utf8').split(/\r?\n/).filter((ln) => ln.trim().length > 0).length;
            if (nonEmptyCount >= 20) return true;
          }
          const candDirPrefix = candKey.includes('/') ? candKey.slice(0, candKey.lastIndexOf('/') + 1) : '';
          if (isVerifiedModifiedSiblingLift(candKey, spec, addedSrc, removedFns, entriesByKey, escapeRx, candDirPrefix, cand)) return true;
        } catch (err) {
          void err;
        }
      }
    }
    return false;
  }

  function evaluateSingleDiffIntegrityEntry(entry, isDeclared, findings, isVerifiedExtraction = false) {
    const negativeOracleRx = /(?:!==|!=|!\s*[A-Za-z_]\w*\.(?:ok|valid|success|allowed|includes|match|test)\b|\b(?:deny|denied|block(?:ed|s)?|reject(?:s|ed)?|throws?|assertRaises|assertFalse|assertIsNone|assertNotIn|assertNotEqual|doesNotThrow|isError|invalid|fail(?:s|ed|ure)?|error|forbid(?:den)?|unauthori[sz]ed|missing|empty|malformed|forged|stale|mismatch(?:ed)?|corrupt(?:ed)?|tamper(?:ed)?|untrusted|timeout|exceed(?:s|ed)?|overflow|boundary|pytest\.raises|toThrow|toBeFalsy|toBeNull|toBeUndefined|notEqual|notStrictEqual)\b|strictEqual\([^,]+,\s*(?:false|null|undefined|0|''|"")\))/i;
    const mockRx = /\b(?:jest\.mock|sinon\.stub|sinon\.mock|unittest\.mock|mock\.patch|@patch|MagicMock|createMock|stubFn|fakeImpl|mockReturnValue|mockImplementation)\b/;
    const realInvokeRx = /(?:require\s*\(\s*['"]\.\.?\/|from\s+(?!unittest\b|pytest\b|mock\b)[A-Za-z_][\w.]*\s+import\b|import\s+(?!unittest\b|pytest\b|mock\b|assert\b|node:assert\b|sinon\b|jest\b|type\b)[A-Za-z_][\w.]*|\bimport\s+(?!type\b)(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*))\s+from\s+['"]\.\.?\/|\bimport\s*\(\s*['"]\.\.?\/|\b(?:execFileSync|spawnSync|handleToolCall|evaluateToolCall|evaluateCommand|runXplanAudit)\s*\()/;
    const removedCount = entry.removedLines.length;
    const addedCount = entry.addedLines.length;

    if (!isDeclared && !isVerifiedExtraction && removedCount >= 20 && entry.totalLines > 0 && (removedCount / entry.totalLines) > 0.20) {
      const pct = Math.round((removedCount / entry.totalLines) * 100);
      findings.push({
        code: 'UNDECLARED_BULK_DELETION',
        severity: 'P1',
        file: entry.file,
        detail: `deleted ${removedCount}/${entry.totalLines} lines (${pct}%) without declared refactor`
      });
    }
    if (!isDeclared && removedCount > 0) {
      const remExports = extractExportedSymbolsFromLines(entry.removedLines);
      const addExports = extractExportedSymbolsFromLines(entry.addedLines);
      const dropped = Array.from(remExports).filter((sym) => !addExports.has(sym));
      if (dropped.length > 0) {
        findings.push({
          code: 'SILENT_EXPORT_DELETION',
          severity: 'P1',
          file: entry.file,
          detail: `dropped export(s) [${dropped.join(', ')}]`
        });
      }
    }
    if (entry.isTestFile) {
      const remAsserts = countAssertionsInDiffLines(entry.removedLines);
      const addAsserts = countAssertionsInDiffLines(entry.addedLines);
      if (!isDeclared && remAsserts > addAsserts) {
        findings.push({
          code: 'SILENT_ASSERTION_DELETION',
          severity: 'P1',
          file: entry.file,
          detail: `net assertion drop (-${remAsserts - addAsserts}: removed ${remAsserts}, added ${addAsserts})`
        });
      }
      if (addedCount > 0) {
        const addedJoined = entry.addedLines.join('\n');
        if (addAsserts >= 3 && !negativeOracleRx.test(addedJoined)) {
          findings.push({
            code: 'TEST_ORACLE_HAPPY_PATH_ONLY',
            severity: 'P2',
            file: entry.file,
            detail: `added ${addAsserts} assertion(s) with 0 negative/failure-path oracles`
          });
        }
        if (mockRx.test(addedJoined) && !realInvokeRx.test(addedJoined)) {
          findings.push({
            code: 'TEST_ORACLE_MOCK_ONLY',
            severity: 'P2',
            file: entry.file,
            detail: 'mocks/stubs target with 0 real module invocations'
          });
        }
      }
    }
  }

  function auditDiffIntegrityAndTestOracles(vcsRoot, opts = {}) {
    const safeOpts = (opts && typeof opts === 'object') ? opts : {};
    const entries = collectDiffIntegrityEntries(vcsRoot, safeOpts);
    const normDiffEntryKey = (rawPath) => {
      if (!rawPath) return '';
      let s = String(rawPath).trim().replace(/^['"`]+|['"`]+$/g, '');
      if (!s) return '';
      if (vcsRoot && path.isAbsolute(s)) {
        const rel = path.relative(path.resolve(vcsRoot), path.resolve(s));
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) s = rel;
      }
      return s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    };
    const declaredSet = new Set();
    if (safeOpts.declaredFiles) {
      for (const df of safeOpts.declaredFiles) {
        const k = normDiffEntryKey(df);
        if (k) declaredSet.add(k);
      }
    }
    const newFilesSet = new Set();
    if (safeOpts.newFiles) {
      for (const nf of safeOpts.newFiles) {
        const k = normDiffEntryKey(nf);
        if (k) newFilesSet.add(k);
      }
    }
    const targetSet = (safeOpts.targetFiles && (Array.isArray(safeOpts.targetFiles) || safeOpts.targetFiles instanceof Set))
      ? new Set(Array.from(safeOpts.targetFiles).map((tf) => normDiffEntryKey(tf)).filter(Boolean))
      : null;
    const findings = [];
    for (const entry of entries) {
      const normLower = normDiffEntryKey(entry.file);
      if (targetSet && targetSet.size > 0 && !targetSet.has(normLower)) continue;
      const isDeclared = entry.isDeclaredRefactor || declaredSet.has(normLower);
      const isVerifiedExtraction = !isDeclared && isVerifiedSiblingExtraction(entry, vcsRoot, newFilesSet, normDiffEntryKey, entries);
      evaluateSingleDiffIntegrityEntry(entry, isDeclared, findings, isVerifiedExtraction);
    }
    return { ok: findings.length === 0, findings };
  }

  function lfSha256File(filePath) {
    const txt = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    return crypto.createHash('sha256').update(txt, 'utf8').digest('hex').toLowerCase();
  }

  function checkLiveArtifactParity(rootDir, opts, findings) {
    const hookPairs = [
      ['scripts/windows_shell_guard_hook.js', 'windows_shell_guard_hook.js'],
      ['mcps/planning-guard/planning_guard_stage1_hook.js', 'planning_guard_stage1_hook.js'],
      ['scripts/subagent_guard_hook.js', 'subagent_guard_hook.js'],
      ['scripts/context_radar_hook.js', 'context_radar_hook.js'],
      ['scripts/read_ledger_hook.js', 'read_ledger_hook.js']
    ];
    if (opts.hooksDir && fs.existsSync(opts.hooksDir)) {
      for (const [srcRel, dstBase] of hookPairs) {
        const srcPath = path.join(rootDir, srcRel);
        const dstPath = path.join(opts.hooksDir, dstBase);
        if (!fs.existsSync(srcPath)) continue;
        if (!fs.existsSync(dstPath) || lfSha256File(srcPath) !== lfSha256File(dstPath)) {
          findings.push({ code: 'LIVE_RUNTIME_PARITY_DRIFT', severity: 'P1', file: srcRel, detail: `live hook drift or missing: ${dstPath}` });
        }
      }
    }
    if (opts.mcpServersDir && fs.existsSync(opts.mcpServersDir)) {
      const mcpsRoot = path.join(rootDir, 'mcps');
      if (fs.existsSync(mcpsRoot)) {
        for (const ent of fs.readdirSync(mcpsRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const livePkgDir = path.join(opts.mcpServersDir, ent.name);
          if (!fs.existsSync(livePkgDir)) continue;
          const srcPkgDir = path.join(mcpsRoot, ent.name);
          for (const f of fs.readdirSync(srcPkgDir)) {
            if (!f.endsWith('.js') || f.endsWith('.min.js') || f.endsWith('-mini.js')) continue;
            const srcPath = path.join(srcPkgDir, f);
            const dstPath = path.join(livePkgDir, f);
            if (!fs.existsSync(dstPath) || lfSha256File(srcPath) !== lfSha256File(dstPath)) {
              findings.push({ code: 'LIVE_RUNTIME_PARITY_DRIFT', severity: 'P1', file: `mcps/${ent.name}/${f}`, detail: `live MCP drift or missing: ${dstPath}` });
            }
          }
        }
      }
    }
  }

  function extractNodeHookTarget(commandStr, baseDir) {
    if (typeof commandStr !== 'string' || !commandStr.trim()) return '';
    const m = commandStr.trim().match(/^(?:node(?:\.exe)?|["'][^"']*node(?:\.exe)?["'])\s+(.+)$/i);
    if (!m) return '';
    const tokens = [];
    const tokRx = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let tm;
    while ((tm = tokRx.exec(m[1])) !== null) tokens.push(tm[1] !== undefined ? tm[1] : (tm[2] !== undefined ? tm[2] : tm[3]));
    const flagsWithArg = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C']);
    let rawTarget = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (tok === '--') { rawTarget = tokens[i + 1] || ''; break; }
      if (tok.startsWith('-')) {
        if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print' || tok === '-c' || tok === '--check') return '';
        if (flagsWithArg.has(tok)) i++;
        continue;
      }
      rawTarget = tok;
      break;
    }
    if (!rawTarget) return '';
    return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseDir, rawTarget);
  }

  function hasNonEmptyHookCommand(handlers) {
    return Array.isArray(handlers) && handlers.some((h) => h && typeof h === 'object' && ((typeof h.command === 'string' && h.command.trim().length > 0) || hasNonEmptyHookCommand(h.hooks)));
  }

  function checkHooksJsonParity(hooksJsonPath, findings) {
    if (!hooksJsonPath) return;
    if (!fs.existsSync(hooksJsonPath)) {
      findings.push({ code: 'HOOKS_CONFIG_AUDIT_FAIL', severity: 'P1', file: hooksJsonPath, detail: 'hooks.json not found' });
      return;
    }
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')); }
    catch (err) { findings.push({ code: 'HOOKS_CONFIG_AUDIT_FAIL', severity: 'P1', file: hooksJsonPath, detail: `parse error: ${String((err && err.message) || err)}` }); return; }
    const baseDir = path.dirname(path.resolve(String(hooksJsonPath)));
    const req = ['run_command', 'edit_file', 'write_file', 'invoke_subagent', 'swarm'];
    const found = new Set();
    const wildcards = [];
    const missingTargets = [];
    const scanHandlers = (k, ph, handlers) => {
      if (!Array.isArray(handlers)) return;
      for (const h of handlers) {
        if (!h || typeof h !== 'object') continue;
        if (typeof h.matcher === 'string' && h.matcher.includes('*')) wildcards.push(`${k}:${ph}:${h.matcher.trim()}`);
        if (typeof h.command === 'string' && h.command.trim()) {
          const target = extractNodeHookTarget(h.command, baseDir);
          if (target && !fs.existsSync(target)) missingTargets.push(`${k}:${ph}:${target}`);
        }
        if (Array.isArray(h.hooks)) scanHandlers(k, ph, h.hooks);
      }
    };
    for (const [k, entry] of Object.entries(parsed || {})) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.enabled === false) continue;
      if (Array.isArray(entry.PreToolUse)) {
        for (const grp of entry.PreToolUse) {
          if (!grp || typeof grp !== 'object') continue;
          const m = typeof grp.matcher === 'string' ? grp.matcher.trim() : '';
          const handlers = Array.isArray(grp.hooks) ? grp.hooks : [grp];
          if (m.includes('*')) wildcards.push(`${k}:PreToolUse:${m}`);
          else if (m && hasNonEmptyHookCommand(handlers)) for (const p of m.split('|')) if (p.trim()) found.add(p.trim());
          scanHandlers(k, 'PreToolUse', Array.isArray(grp.hooks) ? grp.hooks : [{ ...grp, matcher: undefined }]);
        }
      }
      for (const ph of ['PostToolUse', 'PreInvocation', 'PostInvocation']) {
        if (Array.isArray(entry[ph])) scanHandlers(k, ph, entry[ph]);
      }
    }
    const missing = req.filter((m) => !found.has(m));
    if (missing.length > 0 || wildcards.length > 0 || missingTargets.length > 0) {
      findings.push({ code: 'HOOKS_CONFIG_AUDIT_FAIL', severity: 'P1', file: hooksJsonPath, detail: `missing=[${missing.join(',')}] wildcards=[${wildcards.join(',')}] missingTargets=[${missingTargets.join(',')}]` });
    }
  }

  function auditReferencedPathsAndRuntimeParity(vcsRoot, opts = {}) {
    const safeOpts = (opts && typeof opts === 'object') ? opts : {};
    const rootDir = path.resolve(String(vcsRoot || safeOpts.wsRoot || '.'));
    const findings = [];
    const targetFiles = Array.isArray(safeOpts.targetFiles) ? safeOpts.targetFiles : [];
    const refRx = /`((?:mcps|scripts|shared|tests|docs|\.agents)\/[A-Za-z0-9._\/-]+\.(?:js|cjs|mjs|json|md|ts|ps1|sh))`/g;
    const placeholderPathRx = /(?:^|\/)(?:my[-_](?:server|mcp|app|plugin|skill|hook|tool|module)|your[-_][a-z0-9_-]+)\//i;
    const isTestFile = (rel) => /(?:^|\/)(?:tests?|__tests__|spec|fixtures?)\//i.test(rel) || /(?:^|\/)(?:test_[^/]+|[^/]+\.(?:test|spec)\.[^/]+|verify\.js)$/i.test(rel);
    for (const rawTf of targetFiles) {
      if (!rawTf || typeof rawTf !== 'string') continue;
      const absTf = path.isAbsolute(rawTf) ? path.resolve(rawTf) : path.resolve(rootDir, rawTf);
      const relTf = path.relative(rootDir, absTf).replace(/\\/g, '/');
      if (isTestFile(relTf) || !/\.(?:js|cjs|mjs|json|md|ts)$/i.test(relTf) || !fs.existsSync(absTf)) continue;
      let st; try { st = fs.statSync(absTf); } catch (err) { void err; continue; }
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const text = fs.readFileSync(absTf, 'utf8');
      const seen = new Set();
      let m;
      refRx.lastIndex = 0;
      while ((m = refRx.exec(text)) !== null) {
        const refPath = m[1];
        if (seen.has(refPath) || /[*{}<>$]/.test(refPath) || placeholderPathRx.test(refPath)) continue;
        seen.add(refPath);
        if (!fs.existsSync(path.resolve(rootDir, refPath))) {
          findings.push({ code: 'DANGLING_REFERENCED_PATH', severity: 'P2', file: relTf, ref: refPath, detail: `referenced path does not exist: ${refPath}` });
        }
      }
    }
    checkLiveArtifactParity(rootDir, safeOpts, findings);
    if (safeOpts.hooksJsonPath) checkHooksJsonParity(safeOpts.hooksJsonPath, findings);
    return { ok: findings.length === 0, hasP1: findings.some((f) => f.severity === 'P1'), findings };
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
    scanPersonalPathLeaks,
    auditLanguagePlaneViolations,
    auditLocalModuleContracts,
    auditDiffIntegrityAndTestOracles,
    auditReferencedPathsAndRuntimeParity,
    buildDiffCallerMap,
    runXplanAudit
  };
}

module.exports = {
  createXplanAuditEngine
};
