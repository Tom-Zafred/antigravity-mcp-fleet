#!/usr/bin/env node
/**
 * Antigravity Stage-1 Host PreToolUse Guard Hook (planning_guard_stage1_hook.js)
 * Enforces STAGE_1_DISCUSSION lock natively on edit_file and write_file tool calls.
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | Zero Dependencies
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK_KEY = 'planning-guard-stage1-lock';
const HOOK_FILENAME = 'planning_guard_stage1_hook.js';
const MATCHER_TOOLS = ['edit_file', 'write_file'];

function normalisePath(p, baseDir) {
  if (!p) return '';
  const raw = String(p);
  const resolved = (baseDir && !path.isAbsolute(raw))
    ? path.resolve(String(baseDir), raw)
    : path.resolve(raw);
  return resolved.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, (m) => m.toLowerCase()).replace(/\/+$/, '');
}

function resolveUserHome(opts) {
  if (opts && opts.userHome !== undefined) return String(opts.userHome || '');
  return process.env.USERPROFILE || process.env.HOME || os.homedir() || '';
}

function isProtectedHookConfigPath(normTargetLower, userHome) {
  if (!userHome || !normTargetLower) return false;
  const h = normalisePath(userHome).toLowerCase();
  const hooksDir = `${h}/.gemini/config/hooks`;
  return (
    normTargetLower === `${h}/.gemini/config/hooks.json` ||
    normTargetLower === hooksDir ||
    normTargetLower.startsWith(`${hooksDir}/`)
  );
}

function isProtectedGlobalGeminiMd(normTargetLower, userHome) {
  if (!userHome || !normTargetLower) return false;
  const h = normalisePath(userHome).toLowerCase();
  return normTargetLower === `${h}/.gemini/gemini.md`;
}

function isAlwaysAllowedPath(normTargetLower, userHome, opts) {
  const prefixes = [];
  if (userHome) {
    const h = normalisePath(userHome).toLowerCase();
    prefixes.push(`${h}/.gemini/antigravity/brain`);
    prefixes.push(`${h}/.gemini/config/skills`);
  }
  const tmpRaw = (opts && opts.tmpDir !== undefined) ? opts.tmpDir : os.tmpdir();
  const tmp = tmpRaw ? normalisePath(tmpRaw).toLowerCase() : '';
  if (tmp) prefixes.push(tmp);
  for (const pfx of prefixes) {
    if (normTargetLower === pfx || normTargetLower.startsWith(`${pfx}/`)) {
      return true;
    }
  }
  return false;
}

function resolvePlansDbPath(opts, userHome) {
  if (opts && opts.plansDbPath) return path.resolve(String(opts.plansDbPath));
  if (process.env.PLANNING_GUARD_PLANS_DB && String(process.env.PLANNING_GUARD_PLANS_DB).trim()) {
    return path.resolve(String(process.env.PLANNING_GUARD_PLANS_DB).trim());
  }
  if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
    return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), 'plans.db');
  }
  return userHome ? path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'plans.db') : '';
}

function findMatchedWorkspaceStages(dbPath, normTargetLower) {
  let DatabaseSync = null;
  try {
    const mod = require('node:sqlite');
    DatabaseSync = (mod && typeof mod.DatabaseSync === 'function') ? mod.DatabaseSync : null;
  } catch (modErr) { void modErr; DatabaseSync = null; }
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 500; PRAGMA query_only = ON;'); } catch (pragErr) { void pragErr; }
    let rows;
    try {
      rows = db.prepare('SELECT workspace_hash, workspace_root, stage FROM workspace_state').all();
    } catch (colErr) {
      void colErr;
      rows = db.prepare('SELECT workspace_root, stage FROM workspace_state').all();
    }
    let bestLen = -1;
    let matchedRows = [];
    for (const r of rows) {
      if (!r || !r.workspace_root) continue;
      const wsNorm = normalisePath(r.workspace_root).toLowerCase();
      if (!wsNorm) continue;
      if (normTargetLower === wsNorm || normTargetLower.startsWith(`${wsNorm}/`)) {
        if (wsNorm.length > bestLen) {
          bestLen = wsNorm.length;
          matchedRows = [r];
        } else if (wsNorm.length === bestLen) {
          matchedRows.push(r);
        }
      }
    }
    return matchedRows;
  } catch (dbErr) {
    void dbErr;
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch (closeErr) { void closeErr; }
    }
  }
}

function isSyntheticTempWorkspace(wsRoot) {
  if (!wsRoot) return false;
  const norm = normalisePath(wsRoot).toLowerCase();
  return /(?:^|\/)(?:appdata\/local\/temp|temp|tmp)\/(?:rfc003-|test_compaction_|agy-audit|wave[a-z0-9_-]*audit|pg_gate|pg_w\d|pg_e2e_|pg_chaos_|pg_happy_|pg_lane_|pg_pf_|pg_hk_|pg_v\d|pg_test_|planning_guard_test)/i.test(norm);
}

function hasLockedWorkspaceWithoutUnlockedLane(dbPath, baseDir) {
  if (baseDir) {
    const matchedRows = findMatchedWorkspaceStages(dbPath, normalisePath(baseDir).toLowerCase());
    if (matchedRows && matchedRows.length > 0) {
      return !matchedRows.some(r => String((r && r.stage) || '').trim() === 'STAGE_2_EXECUTION');
    }
  }
  let DatabaseSync = null;
  try {
    const mod = require('node:sqlite');
    DatabaseSync = (mod && typeof mod.DatabaseSync === 'function') ? mod.DatabaseSync : null;
  } catch (modErr) { void modErr; DatabaseSync = null; }
  if (!DatabaseSync) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 500; PRAGMA query_only = ON;'); } catch (pragErr) { void pragErr; }
    const rows = db.prepare('SELECT workspace_root, stage FROM workspace_state').all()
      .filter(r => r && !isSyntheticTempWorkspace(r.workspace_root));
    const hasLocked = rows.some(r => String(r.stage || '').trim() === 'STAGE_1_DISCUSSION');
    const hasUnlocked = rows.some(r => String(r.stage || '').trim() === 'STAGE_2_EXECUTION');
    return hasLocked && !hasUnlocked;
  } catch (dbErr) {
    void dbErr;
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch (closeErr) { void closeErr; }
    }
  }
}

function isTruthyFlag(v) {
  return v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
}

function hasExplicitFullRewriteOp(dbPath, matchedRows, normTargetLower) {
  if (!dbPath || !normTargetLower || !Array.isArray(matchedRows) || matchedRows.length === 0) return false;
  const unlocked = matchedRows.filter(r => r && String(r.stage || '').trim() === 'STAGE_2_EXECUTION');
  if (unlocked.length === 0) return false;
  const wsHashes = new Set(unlocked.map(r => String(r.workspace_hash || '').trim()).filter(Boolean));
  const wsRoots = new Set(unlocked.map(r => normalisePath(r.workspace_root).toLowerCase()).filter(Boolean));
  let DatabaseSync = null;
  try {
    const mod = require('node:sqlite');
    DatabaseSync = (mod && typeof mod.DatabaseSync === 'function') ? mod.DatabaseSync : null;
  } catch (modErr) { void modErr; DatabaseSync = null; }
  if (!DatabaseSync) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 500; PRAGMA query_only = ON;'); } catch (pragErr) { void pragErr; }
    const opsCols = new Set(db.prepare('PRAGMA table_info(ops)').all().map(c => String(c.name || '').toLowerCase()));
    const progCols = new Set(db.prepare('PRAGMA table_info(programs)').all().map(c => String(c.name || '').toLowerCase()));
    const whereClauses = [
      opsCols.has('status') && "UPPER(TRIM(COALESCE(o.status, ''))) NOT IN ('DONE','COMPLETED','SKIPPED','ARCHIVED')",
      progCols.has('workflow_phase') && "UPPER(TRIM(COALESCE(p.workflow_phase, ''))) NOT IN ('COMPLETED','ARCHIVED','XPLAN_PASSED')",
      progCols.has('status') && "UPPER(TRIM(COALESCE(p.status, ''))) NOT IN ('COMPLETED','ARCHIVED','DONE','XPLAN_PASSED')"
    ].filter(Boolean);
    const sql = 'SELECT o.verb, o.target_file, o.spec_text, p.workspace_root, p.workspace_hash FROM ops o JOIN programs p ON p.program_id = o.program_id' + (whereClauses.length ? ` WHERE ${whereClauses.join(' AND ')}` : '');
    const rows = db.prepare(sql).all();
    for (const row of rows) {
      if (!row || !row.target_file) continue;
      const rowHash = String(row.workspace_hash || '').trim();
      const rowRoot = normalisePath(row.workspace_root).toLowerCase();
      const matchesLane = (wsHashes.size > 0 && rowHash)
        ? wsHashes.has(rowHash)
        : Boolean(rowRoot && wsRoots.has(rowRoot));
      if (!matchesLane) continue;
      if (normalisePath(row.target_file, row.workspace_root).toLowerCase() !== normTargetLower) continue;
      if (String(row.verb || '').trim().toUpperCase() === 'WRITE' || /\bFULL_REWRITE\b/i.test(String(row.spec_text || ''))) return true;
    }
    return false;
  } catch (dbErr) {
    void dbErr;
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch (closeErr) { void closeErr; }
    }
  }
}

function checkBlindOverwriteGuard(toolName, args, rawTarget, baseDir, dbPath, matchedRows, normTargetLower) {
  if (toolName !== 'write_file') return null;
  if (!isTruthyFlag(args && (args.Overwrite !== undefined ? args.Overwrite : args.overwrite))) return null;
  if (isTruthyFlag(args && (args.Append !== undefined ? args.Append : args.append))) return null;
  if (process.env.PLANNING_GUARD_ALLOW_BLIND_OVERWRITE === '1') return null;
  const resolvedTarget = (baseDir && !path.isAbsolute(rawTarget))
    ? path.resolve(String(baseDir), rawTarget)
    : path.resolve(rawTarget);
  let targetExists = false;
  try { targetExists = fs.existsSync(resolvedTarget); } catch (statErr) { void statErr; }
  if (!targetExists) return null;
  if (hasExplicitFullRewriteOp(dbPath, matchedRows, normTargetLower)) return null;
  return { decision: 'deny', reason: `[DENY|CODE:BLOCKED_BY_BLIND_OVERWRITE_GUARD|FILE:${normTargetLower}|FIX:EDIT_FILE_OR_WRITE_OP_OR_ALLOW_ENV]` };
}

function checkPlaneLanguageFirewall(toolName, args, rawTarget, baseDir, normTargetLower, userHome) {
  if (process.env.PLANNING_GUARD_DISABLE_PLANE_FIREWALL === '1') return null;
  let pp = null; for (const p of ['./policy_predicates.js', path.join(userHome, '.gemini', 'mcp-servers', 'planning-guard', 'policy_predicates.js'), path.join(userHome, '.gemini', 'mcp-servers', 'governance-guard', 'policy_predicates.js'), path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'policy_predicates.js'), path.join(userHome, '.gemini', 'antigravity', 'governance-guard', 'policy_predicates.js')]) { try { pp = require(p); break; } catch (e) { void e; } }
  if (!pp || typeof pp.auditPlaneLanguageCompliance !== 'function') return null;
  const lf = (s) => String(s ?? '').replace(/\r\n?/g, '\n'), abs = (baseDir && !path.isAbsolute(rawTarget)) ? path.resolve(String(baseDir), rawTarget) : path.resolve(rawTarget);
  let disk = ''; try { if (fs.existsSync(abs)) disk = lf(fs.readFileSync(abs, 'utf8')); } catch (e) { void e; }
  let content = lf(args.Content ?? args.content ?? '');
  if (toolName === 'write_file' && isTruthyFlag(args.Append ?? args.append) && disk) content = `${disk}${content}`;
  if (!content && toolName === 'edit_file') {
    const edits = Array.isArray(args.Edits) ? args.Edits : (args.Target !== undefined ? [{ Target: args.Target, Replacement: args.Replacement }] : []);
    const missed = []; content = disk;
    for (const ed of edits) { if (!ed || ed.Target === undefined) continue; const t = lf(ed.Target), r = lf(ed.Replacement); if (t && content && content.includes(t)) content = content.split(t).join(r); else missed.push(r); }
    if (missed.length) content = content ? `${content}\n${missed.join('\n')}` : missed.join('\n');
  }
  const res = pp.auditPlaneLanguageCompliance(normTargetLower, content, { isWrite: true, userHome });
  if (res.ok || !res.violations || !res.violations[0]) return null;
  const vCode = res.violations[0].code, code = vCode === 'BLOCKED_BY_VENDOR_READONLY_PLANE' ? vCode : (vCode === 'ANIR_LEAK_IN_HUMAN_PLANE' ? 'BLOCKED_BY_ANIR_LEAK_IN_HUMAN_PLANE' : 'BLOCKED_BY_PROSE_IN_CONTROL_PLANE');
  return { decision: 'deny', reason: `[DENY|CODE:${code}|FILE:${normTargetLower}|FIX:RESPECT_3PLANE_BOUNDARY]` };
}

function evaluateToolCall(payload, opts = {}) {
  if (process.env.PLANNING_GUARD_STAGE1_HOOK_DISABLED === '1') return { decision: 'allow' };
  const obj = (payload && typeof payload === 'object') ? payload : {};
  const tc = (obj.toolCall && typeof obj.toolCall === 'object') ? obj.toolCall : obj;
  const toolName = String(tc.name || tc.toolName || tc.tool_name || '').trim();
  if (!MATCHER_TOOLS.includes(toolName)) return { decision: 'allow' };
  let args = tc.args || tc.arguments || obj.tool_input || {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch (parseErr) { void parseErr; args = {}; } }
  const rawTarget = (args && (args.Path || args.path || args.file_path || args.filePath)) || '';
  if (!rawTarget || typeof rawTarget !== 'string') return { decision: 'allow' };
  const userHome = resolveUserHome(opts);
  const baseDir = (typeof obj.cwd === 'string' && obj.cwd) || (typeof obj.workspace_path === 'string' && obj.workspace_path) || '';
  const normTargetLower = normalisePath(rawTarget, baseDir).toLowerCase();
  if (!normTargetLower) return { decision: 'allow' };
  if (isProtectedGlobalGeminiMd(normTargetLower, userHome)) {
    if (process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD === '1') return { decision: 'allow' };
    return { decision: 'deny', reason: `[DENY|CODE:BLOCKED_BY_GLOBAL_RULES_PROTECTION|FILE:${normTargetLower}|FIX:USE_GOVERNANCE_GUARD_OR_ALLOW_ENV]` };
  }
  const dbPath = resolvePlansDbPath(opts, userHome);
  if (isProtectedHookConfigPath(normTargetLower, userHome)) {
    if (dbPath && fs.existsSync(dbPath) && hasLockedWorkspaceWithoutUnlockedLane(dbPath, baseDir)) {
      return { decision: 'deny', reason: `[DENY|CODE:BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION|FILE:${normTargetLower}|FIX:UNLOCK_STAGE2_BEFORE_HOOK_EDIT]` };
    }
    return { decision: 'allow' };
  }
  const planeDeny = checkPlaneLanguageFirewall(toolName, args, rawTarget, baseDir, normTargetLower, userHome);
  if (planeDeny) return planeDeny;
  if (isAlwaysAllowedPath(normTargetLower, userHome, opts)) return { decision: 'allow' };
  if (!dbPath || !fs.existsSync(dbPath)) return { decision: 'allow' };
  const matchedRows = findMatchedWorkspaceStages(dbPath, normTargetLower);
  if (!matchedRows || matchedRows.length === 0) return { decision: 'allow' };
  if (matchedRows.some(r => String(r.stage || '').trim() === 'STAGE_2_EXECUTION')) {
    const overwriteDeny = checkBlindOverwriteGuard(toolName, args, rawTarget, baseDir, dbPath, matchedRows, normTargetLower);
    return overwriteDeny || { decision: 'allow' };
  }
  return { decision: 'deny', reason: `[DENY|CODE:BLOCKED_BY_STAGE1_LOCK|FILE:${normTargetLower}|FIX:CPLAN_THEN_APPROVE_STAGE2]` };
}

function installStage1Hook(configDir, opts = {}) {
  const userHome = resolveUserHome(opts);
  const targetConfigDir = configDir ? path.resolve(String(configDir)) : path.join(userHome, '.gemini', 'config');
  const hooksDir = path.join(targetConfigDir, 'hooks');
  const destHookPath = path.join(hooksDir, HOOK_FILENAME);
  const hooksJsonPath = path.join(targetConfigDir, 'hooks.json');
  const srcPath = (opts && opts.sourcePath) ? path.resolve(String(opts.sourcePath)) : __filename;

  fs.mkdirSync(hooksDir, { recursive: true });
  if (path.resolve(srcPath).toLowerCase() !== path.resolve(destHookPath).toLowerCase()) {
    fs.copyFileSync(srcPath, destHookPath);
  }

  let hooksConfig = {};
  if (fs.existsSync(hooksJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) hooksConfig = parsed;
    } catch (jsonErr) { void jsonErr; hooksConfig = {}; }
  }
  const existingEntry = (hooksConfig[HOOK_KEY] && typeof hooksConfig[HOOK_KEY] === 'object') ? hooksConfig[HOOK_KEY] : {};
  hooksConfig[HOOK_KEY] = {
    ...existingEntry,
    enabled: true,
    PreToolUse: MATCHER_TOOLS.map(tool => ({
      matcher: tool,
      hooks: [{ type: 'command', command: `node ./hooks/${HOOK_FILENAME}`, timeout: 5 }]
    }))
  };
  const nextJson = JSON.stringify(hooksConfig, null, 2) + '\n';
  const prevJson = fs.existsSync(hooksJsonPath) ? fs.readFileSync(hooksJsonPath, 'utf8') : null;
  if (prevJson !== nextJson) {
    fs.writeFileSync(hooksJsonPath, nextJson, 'utf8');
  }
  return { installed: true, configDir: targetConfigDir, hookPath: destHookPath, hooksJsonPath };
}

function uninstallStage1Hook(configDir, opts = {}) {
  const userHome = resolveUserHome(opts);
  const targetConfigDir = configDir ? path.resolve(String(configDir)) : path.join(userHome, '.gemini', 'config');
  const destHookPath = path.join(targetConfigDir, 'hooks', HOOK_FILENAME);
  const hooksJsonPath = path.join(targetConfigDir, 'hooks.json');
  let removedHookFile = false;
  if (fs.existsSync(destHookPath)) {
    fs.unlinkSync(destHookPath);
    removedHookFile = true;
  }
  let deregistered = false;
  if (fs.existsSync(hooksJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, HOOK_KEY)) {
        delete parsed[HOOK_KEY];
        fs.writeFileSync(hooksJsonPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
        deregistered = true;
      }
    } catch (jsonErr) { void jsonErr; }
  }
  return { uninstalled: true, configDir: targetConfigDir, hookPath: destHookPath, hooksJsonPath, removedHookFile, deregistered };
}

function parseConfigDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config-dir' && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith('--config-dir=')) return argv[i].slice('--config-dir='.length);
  }
  return '';
}

function runHookFromStdin() {
  try {
    const rawStdin = fs.readFileSync(0, 'utf8');
    if (!rawStdin || !rawStdin.trim()) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
      process.exit(0);
    }
    const payload = JSON.parse(rawStdin);
    process.stdout.write(JSON.stringify(evaluateToolCall(payload)) + '\n');
    process.exit(0);
  } catch (err) { void err;
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    process.exit(0);
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const cfgDir = parseConfigDirArg(argv);
  if (argv.includes('--install')) {
    const res = installStage1Hook(cfgDir || undefined);
    console.log(`[OK] Installed ${HOOK_KEY} -> ${res.hookPath} (config: ${res.hooksJsonPath})`);
    process.exit(0);
  }
  if (argv.includes('--uninstall')) {
    const res = uninstallStage1Hook(cfgDir || undefined);
    console.log(`[OK] Uninstalled ${HOOK_KEY} (removed=${res.removedHookFile}, deregistered=${res.deregistered})`);
    process.exit(0);
  }
  runHookFromStdin();
}

module.exports = {
  evaluateToolCall,
  hasExplicitFullRewriteOp,
  installStage1Hook,
  uninstallStage1Hook
};
