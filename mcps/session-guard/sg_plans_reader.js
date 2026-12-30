'use strict';

/**
 * sg_plans_reader.js
 * L1 Read-Only plans.db HUD, Lane, Archive, and State Reader for session-guard.
 *
 * Strict invariants:
 *   - Requires strictly ./plans_db_contract and Node.js built-ins (acyclic L1).
 *   - Pure 7-bit ASCII, LF line endings, no BOM, zero empty catch blocks.
 */

const fs = require("node:fs");
const path = require("node:path");

let plansDbContract = null;
try {
  plansDbContract = require("./plans_db_contract");
} catch (err) {
  if (!err || err.code !== "MODULE_NOT_FOUND") throw err;
}

function createPlansReader(deps = {}) {
  const safeDeps = (deps && typeof deps === "object") ? deps : {};
  const contract = safeDeps.plansDbContract !== undefined ? safeDeps.plansDbContract : plansDbContract;
  const USER_HOME = typeof safeDeps.USER_HOME === "string"
    ? safeDeps.USER_HOME
    : (process.env.USERPROFILE || process.env.HOME || "");
  const STALE_LANE_IDLE_MS = Number.isFinite(Number(safeDeps.STALE_LANE_IDLE_MS))
    ? Number(safeDeps.STALE_LANE_IDLE_MS)
    : (30 * 60 * 1000);

  const getSessionSqliteDatabaseSync = typeof safeDeps.getSessionSqliteDatabaseSync === "function"
    ? safeDeps.getSessionSqliteDatabaseSync
    : () => (contract && typeof contract.getNodeDatabaseSync === "function" ? contract.getNodeDatabaseSync() : null);

  const hashWorkspacePath = typeof safeDeps.hashWorkspacePath === "function"
    ? safeDeps.hashWorkspacePath
    : (wsPath) => (contract && typeof contract.computeWorkspaceHash === "function" ? contract.computeWorkspaceHash(wsPath) : null);

  const normalizeLaneId = typeof safeDeps.normalizeLaneId === "function"
    ? safeDeps.normalizeLaneId
    : (raw) => (contract && typeof contract.normalizeLaneId === "function" ? contract.normalizeLaneId(raw) : "default");

  const stripWorkspaceHashLanePrefix = typeof safeDeps.stripWorkspaceHashLanePrefix === "function"
    ? safeDeps.stripWorkspaceHashLanePrefix
    : (raw, wsHash) => {
        const s = String(raw || "").trim();
        if (!s) return "";
        if (wsHash) {
          const prefix = `${String(wsHash).toLowerCase()}--`;
          if (s.toLowerCase().startsWith(prefix)) return s.slice(prefix.length);
        }
        const m = s.match(/^[0-9a-f]{16}--(.+)$/i);
        return m ? m[1] : s;
      };

  const computeLanePartitionKey = typeof safeDeps.computeLanePartitionKey === "function"
    ? safeDeps.computeLanePartitionKey
    : (wsPath, laneId) => (contract && typeof contract.computeLanePartitionKey === "function" ? contract.computeLanePartitionKey(wsPath, laneId) : "");

  const listPendingWorkspaceHandoffs = typeof safeDeps.listPendingWorkspaceHandoffs === "function"
    ? safeDeps.listPendingWorkspaceHandoffs
    : () => [];

  const sanitizeAnirToken = typeof safeDeps.sanitizeAnirToken === "function"
    ? safeDeps.sanitizeAnirToken
    : (str) => String(str || "EMPTY").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 48) || "EMPTY";

  function normalisePlansDbQueryArg(opts = {}) {
    if (typeof opts === "string") return opts;
    const safeOpts = (opts && typeof opts === "object") ? opts : {};
    const fallbackHome = process.env.USERPROFILE || process.env.HOME || USER_HOME;
    return { userHome: fallbackHome, ...safeOpts };
  }

  function resolvePlansDbPath(opts = {}) {
    const queryArg = normalisePlansDbQueryArg(opts);
    if (contract) return contract.resolvePlansDbPath(queryArg);
    if (typeof queryArg === "string" && queryArg.trim()) {
      return path.resolve(queryArg.trim());
    }
    const safeObj = (queryArg && typeof queryArg === "object") ? queryArg : {};
    const override = safeObj.plansDbPath || safeObj.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
    if (override && String(override).trim()) return path.resolve(String(override).trim());
    if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
      return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), "plans.db");
    }
    const effectiveHome = safeObj.userHome !== undefined
      ? String(safeObj.userHome || "")
      : (process.env.USERPROFILE || process.env.HOME || USER_HOME);
    return effectiveHome ? path.join(effectiveHome, ".gemini", "antigravity", "planning-guard", "plans.db") : "";
  }

  function resolvePlanningGuardActiveStatusFile(opts = {}) {
    if (opts.activeStatusPath && String(opts.activeStatusPath).trim()) {
      return path.resolve(String(opts.activeStatusPath).trim());
    }
    if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
      return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), "active_status.json");
    }
    const explicitDb = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
    if (explicitDb && String(explicitDb).trim()) {
      return path.join(path.dirname(path.resolve(String(explicitDb).trim())), "active_status.json");
    }
    return USER_HOME ? path.join(USER_HOME, ".gemini", "antigravity", "planning-guard", "active_status.json") : "";
  }

  function resolvePlanningGuardWorkspaceJsonCandidates(wsPath, partitionKey, opts = {}) {
    const candidates = [];
    if (!partitionKey) return candidates;
    const seen = new Set();
    const addHome = (homeDir) => {
      if (!homeDir || !String(homeDir).trim()) return;
      const fp = path.join(path.resolve(String(homeDir).trim()), "workspaces", `workspace-${partitionKey}.json`);
      const key = path.resolve(fp).toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(fp);
      }
    };
    if (opts.planningGuardHomeDir) addHome(opts.planningGuardHomeDir);
    if (process.env.PLANNING_GUARD_HOME_DIR) addHome(process.env.PLANNING_GUARD_HOME_DIR);
    const explicitDb = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
    if (explicitDb && String(explicitDb).trim()) {
      addHome(path.dirname(path.resolve(String(explicitDb).trim())));
    }
    if (USER_HOME) {
      addHome(path.join(USER_HOME, ".gemini", "antigravity", "planning-guard"));
    }
    return candidates;
  }

  function resolveConversationLaneFromPlansDb(wsPath, conversationId, opts = {}) {
    const convId = String(conversationId || "").trim();
    if (!convId) return null;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync) return null;
    const wsHash = wsPath ? hashWorkspacePath(wsPath) : null;
    let db = null;
    try {
      db = openPlansDbReadOnly(plansDbPath);
      if (!db) return null;
      const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
      if (!tbl) return null;
      const row = wsHash
        ? db.prepare("SELECT lane_id FROM conversation_lanes WHERE conversation_id = ? AND workspace_hash = ? LIMIT 1").get(convId, wsHash)
        : db.prepare("SELECT lane_id FROM conversation_lanes WHERE conversation_id = ? LIMIT 1").get(convId);
      if (row && row.lane_id) {
        return normalizeLaneId(row.lane_id);
      }
      return null;
    } catch (err) {
      void err;
      return null;
    } finally {
      if (db) {
        try { db.close(); } catch (err) { void err; }
      }
    }
  }

  function resolveEffectiveLaneId(wsPath, opts = {}) {
    const safeOpts = (opts && typeof opts === "object") ? opts : {};
    const wsHash = wsPath ? hashWorkspacePath(wsPath) : null;
    const explicit = safeOpts.laneId || safeOpts.lane_id || safeOpts.lane || safeOpts.channel_name;
    if (explicit && String(explicit).trim()) {
      return normalizeLaneId(stripWorkspaceHashLanePrefix(explicit, wsHash));
    }
    const convId = safeOpts.conversationId || safeOpts.conversation_id;
    if (convId && String(convId).trim()) {
      const bound = resolveConversationLaneFromPlansDb(wsPath, convId, safeOpts);
      if (bound) return bound;
    }
    return "default";
  }

  function bindConversationLaneInPlansDb(conversationId, wsPath, laneId, opts = {}) {
    const convId = String(conversationId || "").trim();
    if (!convId || convId === "active-successor-session" || !wsPath) return false;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return false;
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync) return false;
    const wsHash = hashWorkspacePath(wsPath);
    if (!wsHash) return false;
    const safeLane = normalizeLaneId(laneId);
    const parseNonNegIntOpt = (raw, fallback) => {
      if (typeof raw !== "number" && typeof raw !== "string") return fallback;
      if (typeof raw === "string" && raw.trim() === "") return fallback;
      const num = Number(raw);
      return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
    };
    const busyTimeoutMs = parseNonNegIntOpt(opts && opts.busyTimeoutMs, 5000);
    const busyPragma = busyTimeoutMs === 5000
      ? "PRAGMA busy_timeout = 5000;"
      : `PRAGMA busy_timeout = ${busyTimeoutMs};`;
    const maxAttempts = 3;
    const retryDelayMs = parseNonNegIntOpt(opts && opts.retryDelayMs, 40);
    let sawBusy = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(plansDbPath);
        db.exec(busyPragma);
        const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
        if (!tbl) return false;
        const nowIso = new Date().toISOString();
        db.prepare(`
          INSERT INTO conversation_lanes (conversation_id, workspace_hash, lane_id, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET
            workspace_hash = excluded.workspace_hash,
            lane_id = excluded.lane_id,
            updated_at = excluded.updated_at
        `).run(convId, wsHash, safeLane, nowIso);
        return true;
      } catch (err) {
        const msg = `${err && err.code ? err.code : ""} ${err && err.errstr ? err.errstr : ""} ${err && err.message ? err.message : ""}`;
        const isBusy = (err && typeof err.errcode === "number" && (err.errcode & 0xff) === 5) || /SQLITE_BUSY|database is locked/i.test(msg);
        if (!isBusy) return false;
        sawBusy = true;
        if (attempt < maxAttempts && retryDelayMs > 0) {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs * attempt);
          } catch (sleepErr) { void sleepErr; }
        }
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    }
    if (sawBusy && opts && opts.statusOut && typeof opts.statusOut === "object") {
      opts.statusOut.busyDeferred = true;
    }
    return false;
  }

  function readPlanningGuardWorkspaceLanes(wsPath, opts = {}) {
    if (!wsPath || typeof wsPath !== "string") return [];
    const wsHash = hashWorkspacePath(wsPath);
    if (!wsHash) return [];
    const nowMs = Number.isFinite(Number(opts && opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const pendingHandoffs = listPendingWorkspaceHandoffs(wsPath);
    const pendingLaneSet = new Set(pendingHandoffs.map(h => normalizeLaneId(h.lane_id)));

    let rawLanes = [];
    let hasWorkspaceLanesTable = false;
    const convsByLane = new Map();

    const plansDbPath = resolvePlansDbPath(opts);
    if (plansDbPath && fs.existsSync(plansDbPath)) {
      const DatabaseSync = getSessionSqliteDatabaseSync();
      if (DatabaseSync) {
        let db = null;
        try {
          db = openPlansDbReadOnly(plansDbPath);
          if (db) {
            const tblRows = db.prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_lanes', 'conversation_lanes')"
            ).all();
            const tblSet = new Set(tblRows.map(r => String(r && r.name)));
            if (tblSet.has("conversation_lanes")) {
              const convRows = db.prepare(
                "SELECT conversation_id, lane_id FROM conversation_lanes WHERE workspace_hash = ? ORDER BY updated_at DESC"
              ).all(wsHash);
              for (const cr of convRows) {
                if (!cr || !cr.conversation_id) continue;
                const lid = normalizeLaneId(cr.lane_id);
                const list = convsByLane.get(lid) || [];
                list.push(String(cr.conversation_id));
                convsByLane.set(lid, list);
              }
            }
            if (tblSet.has("workspace_lanes")) {
              hasWorkspaceLanesTable = true;
              const rows = db.prepare(`
                SELECT workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
                       owner_conversation_id, origin_conversation_id, plan_path, leased_files_json, status,
                       last_activity_at, created_at, updated_at
                FROM workspace_lanes
                WHERE workspace_hash = ? AND status = 'ACTIVE'
                ORDER BY CASE WHEN lane_id = 'default' THEN 0 ELSE 1 END, last_activity_at DESC, lane_id ASC
              `).all(wsHash);
              rawLanes = rows.map(r => {
                let leasedFiles = [];
                if (r.leased_files_json) {
                  try {
                    const parsed = JSON.parse(r.leased_files_json);
                    if (Array.isArray(parsed)) leasedFiles = parsed;
                  } catch (err) { void err; }
                }
                return {
                  workspace_hash: r.workspace_hash,
                  lane_id: normalizeLaneId(r.lane_id),
                  partition_key: r.partition_key || computeLanePartitionKey(wsPath, r.lane_id),
                  workspace_root: r.workspace_root || wsPath,
                  feature: r.feature || null,
                  stage: r.stage || "STAGE_1_DISCUSSION",
                  workflow_phase: r.workflow_phase || "DISCUSSION",
                  owner_conversation_id: r.owner_conversation_id || null,
                  origin_conversation_id: r.origin_conversation_id || null,
                  plan_path: r.plan_path || null,
                  leased_files: leasedFiles,
                  status: r.status || "ACTIVE",
                  last_activity_at: r.last_activity_at || r.updated_at || "",
                  created_at: r.created_at || "",
                  updated_at: r.updated_at || ""
                };
              });
            }
          }
        } catch (err) {
          void err;
        } finally {
          if (db) {
            try { db.close(); } catch (err) { void err; }
          }
        }
      }
    }

    if (!hasWorkspaceLanesTable) {
      const activeStatusFile = resolvePlanningGuardActiveStatusFile(opts);
      if (activeStatusFile && fs.existsSync(activeStatusFile)) {
        try {
          const snap = JSON.parse(fs.readFileSync(activeStatusFile, "utf8"));
          if (snap && snap.workspaceHash === wsHash && snap.lanes && typeof snap.lanes === "object") {
            for (const [k, v] of Object.entries(snap.lanes)) {
              if (!v || typeof v !== "object") continue;
              const st = String(v.status || "ACTIVE").toUpperCase();
              if (st !== "ACTIVE") continue;
              const lid = normalizeLaneId(v.lane_id || k);
              rawLanes.push({
                workspace_hash: wsHash,
                lane_id: lid,
                partition_key: v.partition_key || computeLanePartitionKey(wsPath, lid),
                workspace_root: v.workspace_root || snap.workspaceRoot || wsPath,
                feature: v.feature || null,
                stage: v.stage || "STAGE_1_DISCUSSION",
                workflow_phase: v.workflow_phase || "DISCUSSION",
                owner_conversation_id: v.owner_conversation_id || null,
                origin_conversation_id: v.origin_conversation_id || null,
                plan_path: v.plan_path || null,
                leased_files: Array.isArray(v.leased_files) ? v.leased_files : [],
                status: st,
                last_activity_at: v.last_activity_at || v.updated_at || "",
                created_at: v.created_at || "",
                updated_at: v.updated_at || ""
              });
            }
          }
        } catch (err) { void err; }
      }
    }

    return rawLanes.map(lane => {
      const actMs = Date.parse(lane.last_activity_at || lane.updated_at || "");
      const idleMs = Number.isFinite(actMs) ? Math.max(0, nowMs - actMs) : 0;
      const isStale = idleMs > STALE_LANE_IDLE_MS;
      const leasedFiles = Array.isArray(lane.leased_files) ? lane.leased_files : [];
      const boundConvs = convsByLane.get(lane.lane_id) || [];
      return {
        ...lane,
        leased_files: leasedFiles,
        leased_files_count: leasedFiles.length,
        bound_conversations: boundConvs,
        idle_ms: idleMs,
        stale: isStale,
        is_stale: isStale,
        pending_resumption: pendingLaneSet.has(lane.lane_id)
      };
    });
  }

  const plansDbHudSchemaCache = new Map();

  function openPlansDbReadOnly(plansDbPath) {
    if (!plansDbPath || typeof plansDbPath !== "string" || !plansDbPath.trim()) return null;
    if (contract) return contract.openPlansDbReadOnly(plansDbPath);
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync || !fs.existsSync(plansDbPath)) return null;
    const db = new DatabaseSync(plansDbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;"); } catch (err) { void err; }
    return db;
  }

  function getPlansDbHudSchemaMeta(db, plansDbPath) {
    const resolved = path.resolve(plansDbPath);
    const statSig = getPlansDbStatSignature({ plansDbPath: resolved });
    const cached = plansDbHudSchemaCache.get(resolved);
    if (cached && cached.statSig === statSig) {
      return cached.meta;
    }
    const tblRows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_state', 'programs', 'waves', 'conversation_lanes', 'plan_archives')"
    ).all();
    const tblSet = new Set(tblRows.map(r => String(r && r.name)));
    const hasWaveTables = tblSet.has("programs") && tblSet.has("waves");
    const hasConversationLanes = tblSet.has("conversation_lanes");
    const hasPlanArchives = tblSet.has("plan_archives");
    let hasProgramTwoTierCols = false;
    let hasWaveTwoTierCols = false;
    let hasWavePlanPathCol = false;
    if (hasWaveTables) {
      try {
        const progCols = db.prepare("PRAGMA table_xinfo(programs)").all();
        const progNames = new Set(progCols.map(c => String(c && c.name).toLowerCase()));
        hasProgramTwoTierCols = ["program_slug", "program_md_path", "program_dir", "total_waves"]
          .every(c => progNames.has(c));
      } catch (err) {
        void err;
      }
      try {
        const waveCols = db.prepare("PRAGMA table_xinfo(waves)").all();
        const waveNames = new Set(waveCols.map(c => String(c && c.name).toLowerCase()));
        hasWavePlanPathCol = waveNames.has("plan_path");
        hasWaveTwoTierCols = ["wave_md_path", "phase_label", "summary"]
          .every(c => waveNames.has(c));
      } catch (err) {
        void err;
      }
    }
    if (!tblSet.has("workspace_state")) {
      const meta = { hasTable: false, hasHudCols: false, hasStepCountCols: false, hasWaveTables, hasProgramTwoTierCols, hasWaveTwoTierCols, hasWavePlanPathCol, hasConversationLanes, hasPlanArchives };
      plansDbHudSchemaCache.set(resolved, { statSig, meta });
      return meta;
    }
    const cols = db.prepare("PRAGMA table_xinfo(workspace_state)").all();
    const colNames = new Set(cols.map(c => String(c && c.name).toLowerCase()));
    const hasHudCols = ["stage", "workflow_phase", "active_feature", "plan_nonce", "next_step"]
      .every(c => colNames.has(c));
    const hasStepCountCols = colNames.has("total_steps") && colNames.has("completed_steps_count");
    const meta = { hasTable: true, hasHudCols, hasStepCountCols, hasWaveTables, hasProgramTwoTierCols, hasWaveTwoTierCols, hasWavePlanPathCol, hasConversationLanes, hasPlanArchives };
    plansDbHudSchemaCache.set(resolved, { statSig, meta });
    return meta;
  }

  function readPlanningStateFromSqlite(wsPath, opts = {}) {
    try {
      if (!wsPath || typeof wsPath !== "string") return null;
      const plansDbPath = resolvePlansDbPath(opts);
      if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;

      const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
      const laneId = resolveEffectiveLaneId(wsPath, opts);
      const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
      let db = null;
      try {
        db = openPlansDbReadOnly(plansDbPath);
        if (!db) return null;
        const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
        if (!tbl) return null;
        let row = db.prepare(`
          SELECT workspace_hash, workspace_root, state_json, updated_at
          FROM workspace_state
          WHERE workspace_hash = ?
          LIMIT 1
        `).get(partitionKey);
        if (!row && laneId === "default") {
          row = db.prepare(`
            SELECT workspace_hash, workspace_root, state_json, updated_at
            FROM workspace_state
            WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            LIMIT 1
          `).get(normLower);
        }
        if (!row || !row.state_json) return null;
        const parsed = JSON.parse(row.state_json);
        if (!parsed || typeof parsed !== "object") return null;
        if (parsed.allowed_steps === null && parsed.execution_mode === "BATCH_EXECUTION") {
          parsed.allowed_steps = Infinity;
        }
        const updatedAt = row.updated_at || parsed.updated_at || "";
        const updatedAtMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
        return { state: parsed, updatedAt, updatedAtMs };
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    } catch (err) {
      void err;
      return null;
    }
  }

  function readHudStateOnDb(db, schemaMeta, ctx) {
    if (!schemaMeta || !schemaMeta.hasTable || !schemaMeta.hasHudCols) {
      return { missingCols: true };
    }
    const normLower = ctx.normLower;
    const laneId = ctx.laneId;
    const partitionKey = ctx.partitionKey;
    const stepCountSelect = schemaMeta.hasStepCountCols ? ", total_steps, completed_steps_count" : "";
    const selectSql = `
      SELECT workspace_hash, workspace_root, stage, workflow_phase, active_feature,
             plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, updated_at${stepCountSelect}
      FROM workspace_state
    `;
    let row = db.prepare(`${selectSql} WHERE workspace_hash = ? LIMIT 1`).get(partitionKey);
    if (!row && laneId === "default") {
      row = db.prepare(`${selectSql} WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? LIMIT 1`).get(normLower);
    }
    if (!row) return null;

    const updatedAt = row.updated_at || "";
    const updatedAtMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
    const hudState = {
      lane_id: laneId,
      stage: row.stage || "STAGE_1_DISCUSSION",
      workflow_phase: row.workflow_phase || "DISCUSSION",
      active_feature: row.active_feature || null,
      plan_nonce: row.plan_nonce || null,
      next_step: row.next_step != null ? Number(row.next_step) : null,
      next_step_model: row.next_step_model || null,
      execution_mode: row.execution_mode || null,
      working_tree_hash: row.working_tree_hash || null,
      updated_at: updatedAt
    };
    if (schemaMeta.hasStepCountCols) {
      hudState.total_steps = row.total_steps != null ? Number(row.total_steps) : 0;
      hudState.completed_steps_count = row.completed_steps_count != null ? Number(row.completed_steps_count) : 0;
    }
    if (schemaMeta.hasWaveTables) {
      try {
        const progColsSql = schemaMeta.hasProgramTwoTierCols
          ? "program_id, active_wave, program_slug, program_md_path, program_dir, total_waves"
          : "program_id, active_wave";
        let progRow = db.prepare(
          `SELECT ${progColsSql} FROM programs WHERE workspace_hash = ? LIMIT 1`
        ).get(partitionKey);
        if (!progRow && laneId === "default") {
          progRow = db.prepare(
            `SELECT ${progColsSql} FROM programs WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? LIMIT 1`
          ).get(normLower);
        }
        if (progRow && progRow.program_id) {
          const waveColsList = ["wave_num", "label", "status", "remediation_pass_count"];
          if (schemaMeta.hasWavePlanPathCol) waveColsList.push("plan_path");
          if (schemaMeta.hasWaveTwoTierCols) waveColsList.push("wave_md_path", "phase_label");
          const waveRows = db.prepare(
            `SELECT ${waveColsList.join(", ")} FROM waves WHERE program_id = ? ORDER BY wave_num ASC`
          ).all(progRow.program_id);
          if (Array.isArray(waveRows) && waveRows.length > 0) {
            const activeWaveNum = Number(progRow.active_wave) || 1;
            const mappedWaves = waveRows.map(w => {
              const entry = {
                wave_num: Number(w.wave_num) || 1,
                label: w.label || `Wave ${Number(w.wave_num) || 1}`,
                status: w.status || "PENDING",
                remediation_pass_count: Number(w.remediation_pass_count) || 0
              };
              if (schemaMeta.hasWavePlanPathCol && w.plan_path) entry.plan_path = String(w.plan_path);
              if (schemaMeta.hasWaveTwoTierCols) {
                if (w.wave_md_path) entry.wave_md_path = String(w.wave_md_path);
                if (w.phase_label) entry.phase_label = String(w.phase_label);
              }
              return entry;
            });
            const activeWaveEntry = mappedWaves.find(w => w.wave_num === activeWaveNum) || null;
            hudState.wave_program = {
              active_wave: activeWaveNum,
              total_waves: schemaMeta.hasProgramTwoTierCols && Number(progRow.total_waves) > 0
                ? Math.max(Number(progRow.total_waves), mappedWaves.length)
                : mappedWaves.length,
              ...(schemaMeta.hasProgramTwoTierCols && progRow.program_slug ? { program_slug: String(progRow.program_slug) } : {}),
              ...(schemaMeta.hasProgramTwoTierCols && progRow.program_md_path ? { program_md_path: String(progRow.program_md_path) } : {}),
              ...(schemaMeta.hasProgramTwoTierCols && progRow.program_dir ? { program_dir: String(progRow.program_dir) } : {}),
              ...(activeWaveEntry && activeWaveEntry.wave_md_path ? { active_wave_md_path: String(activeWaveEntry.wave_md_path) } : {}),
              waves: mappedWaves
            };
          }
        }
      } catch (err) {
        void err; // Non-fatal: partial/older wave schema
      }
    }
    return {
      state: hudState,
      updatedAt,
      updatedAtMs,
      source: "sqlite_hud"
    };
  }

  function readPlanningHudFromSqlite(wsPath, opts = {}) {
    try {
      if (!wsPath || typeof wsPath !== "string") return null;
      const plansDbPath = resolvePlansDbPath(opts);
      if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;

      const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
      const laneId = resolveEffectiveLaneId(wsPath, opts);
      const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
      let db = null;
      try {
        db = openPlansDbReadOnly(plansDbPath);
        if (!db) return null;
        const schemaMeta = getPlansDbHudSchemaMeta(db, plansDbPath);
        if (!schemaMeta.hasTable) return null;

        const hudRes = readHudStateOnDb(db, schemaMeta, { normLower, laneId, partitionKey });
        if (hudRes && hudRes.missingCols) {
          if (db) {
            try { db.close(); } catch (err) { void err; }
            db = null;
          }
          const fb = readPlanningStateFromSqlite(wsPath, { ...opts, laneId, partitionKey });
          return fb ? { ...fb, source: "pre_v5_fallback" } : null;
        }
        return hudRes;
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    } catch (err) {
      void err;
      return null;
    }
  }

  function getPlansDbStatSignature(opts = {}) {
    if (contract) return contract.getPlansDbStatSignature(normalisePlansDbQueryArg(opts));
    return "no_db_contract";
  }

  function buildEmptyPlansAndArchives() {
    return {
      available: false,
      activePlan: null,
      waves: [],
      openDefects: [],
      archives: {
        totalCount: 0,
        pinnedCount: 0,
        rollingCount: 0,
        expiringSoonCount: 0,
        collections: [],
        rawBytesTotal: 0,
        storedBytesTotal: 0,
        savingsPct: 0,
        rows: []
      },
      jobMetrics: {
        totalJobs: 0,
        avgFirstPassRatePct: 0,
        totalRetries: 0,
        totalDefectsCaught: 0,
        totalDefectsResolved: 0,
        recent: []
      },
      hotspots: [],
      invariantsCount: 0,
      baselinesCount: 0
    };
  }

  function readCockpitPlansAndArchivesFromSqlite(wsPath, opts = {}) {
    const out = buildEmptyPlansAndArchives();
    try {
      if (!wsPath || typeof wsPath !== "string") return out;
      const plansDbPath = resolvePlansDbPath(opts);
      if (!plansDbPath || !fs.existsSync(plansDbPath)) return out;
      const DatabaseSync = getSessionSqliteDatabaseSync();
      if (!DatabaseSync) return out;

      const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
      const wsHash = hashWorkspacePath(wsPath);
      if (!wsHash) return out;

      let db = null;
      try {
        db = openPlansDbReadOnly(plansDbPath);
        if (!db) return out;
        const tblRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        const tables = new Set(tblRows.map(r => r && r.name).filter(Boolean));
        if (tables.size === 0) return out;
        out.available = true;

        let prog = null;
        if (tables.has("programs")) {
          const laneId = resolveEffectiveLaneId(wsPath, opts);
          const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
          if (partitionKey) {
            prog = db.prepare(`
              SELECT program_id, workspace_hash, workspace_root, feature, plan_path, plan_nonce,
                     plan_version, executor_profile, working_tree_hash, workflow_phase, active_wave, updated_at
              FROM programs
              WHERE workspace_hash = ?
              ORDER BY updated_at DESC
              LIMIT 1
            `).get(partitionKey);
          }
          if (!prog) {
            prog = db.prepare(`
              SELECT program_id, workspace_hash, workspace_root, feature, plan_path, plan_nonce,
                     plan_version, executor_profile, working_tree_hash, workflow_phase, active_wave, updated_at
              FROM programs
              WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
              ORDER BY updated_at DESC
              LIMIT 1
            `).get(wsHash, normLower);
          }
        }

        if (prog) {
          const activeWave = Number(prog.active_wave || 1);
          let stepRows = [];
          if (tables.has("steps") && tables.has("waves")) {
            stepRows = db.prepare(`
              SELECT s.step_num, s.title, s.model_tier, s.status, s.completed_at
              FROM steps s
              JOIN waves w ON w.wave_id = s.wave_id
              WHERE s.program_id = ? AND w.wave_num = ?
              ORDER BY s.step_num ASC
            `).all(prog.program_id, activeWave);
          }
          out.activePlan = {
            programId: prog.program_id,
            feature: prog.feature || "",
            workflowPhase: prog.workflow_phase || "DISCUSSION",
            executorProfile: prog.executor_profile || "hydrogen",
            activeWave,
            planVersion: prog.plan_version || "4.2",
            planNonce: prog.plan_nonce || "",
            workingTreeHash: prog.working_tree_hash || "",
            planPath: prog.plan_path || "",
            updatedAt: prog.updated_at || "",
            stepsTotal: stepRows.length,
            stepsCompleted: stepRows.filter(s => s && s.status === "COMPLETED").length,
            steps: stepRows.map(s => ({
              stepNum: Number(s.step_num || 0),
              title: String(s.title || ""),
              modelTier: String(s.model_tier || ""),
              status: String(s.status || "PENDING")
            }))
          };

          if (tables.has("waves")) {
            const waveRows = db.prepare(`
              SELECT wave_num, label, status, remediation_pass_count, plan_nonce, updated_at
              FROM waves
              WHERE program_id = ?
              ORDER BY wave_num ASC
            `).all(prog.program_id);
            out.waves = waveRows.map(w => ({
              waveNum: Number(w.wave_num || 1),
              label: String(w.label || ""),
              status: String(w.status || "PENDING"),
              passCount: Number(w.remediation_pass_count || 0),
              updatedAt: w.updated_at || ""
            }));
          }
        }

        if (tables.has("defects")) {
          const defectRows = tables.has("programs")
            ? db.prepare(`
                SELECT d.defect_id, d.severity, d.status, d.wave_num, d.step_num, d.target_file, d.summary, d.source, d.created_at
                FROM defects d
                LEFT JOIN programs p ON p.program_id = d.program_id
                WHERE d.status = 'OPEN'
                  AND (d.workspace_hash = ? OR LOWER(REPLACE(p.workspace_root, '\\', '/')) = ?)
                ORDER BY d.severity ASC, d.created_at DESC
                LIMIT 25
              `).all(wsHash, normLower)
            : db.prepare(`
                SELECT defect_id, severity, status, wave_num, step_num, target_file, summary, source, created_at
                FROM defects
                WHERE status = 'OPEN' AND workspace_hash = ?
                ORDER BY severity ASC, created_at DESC
                LIMIT 25
              `).all(wsHash);
          out.openDefects = defectRows.map(d => ({
            id: d.defect_id,
            severity: d.severity || "P1",
            status: d.status || "OPEN",
            waveNum: d.wave_num != null ? Number(d.wave_num) : null,
            stepNum: d.step_num != null ? Number(d.step_num) : null,
            targetFile: d.target_file || "",
            summary: d.summary || "",
            source: d.source || "",
            createdAt: d.created_at || ""
          }));
        }

        if (tables.has("plan_archives")) {
          const archRows = db.prepare(`
            SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
                   retention_mode, ttl_days, expires_at, executor_profile,
                   steps_total, steps_completed, defects_caught, defects_resolved,
                   compression_codec, raw_bytes, stored_bytes, archived_at
            FROM plan_archives
            WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            ORDER BY archived_at DESC
          `).all(wsHash, normLower);

          let pinnedCount = 0;
          let rollingCount = 0;
          let expiringSoonCount = 0;
          let rawBytesTotal = 0;
          let storedBytesTotal = 0;
          const collSet = new Set();
          const soonCutoffMs = Date.now() + (7 * 86400000);
          for (const r of archRows) {
            if (!r) continue;
            rawBytesTotal += Number(r.raw_bytes || 0);
            storedBytesTotal += Number(r.stored_bytes || 0);
            if (r.collection_name && String(r.collection_name).trim()) {
              collSet.add(String(r.collection_name).trim());
            }
            if (r.retention_mode === "permanent") {
              pinnedCount++;
            } else {
              rollingCount++;
              if (r.expires_at) {
                const expMs = Date.parse(r.expires_at);
                if (Number.isFinite(expMs) && expMs <= soonCutoffMs) {
                  expiringSoonCount++;
                }
              }
            }
          }
          const savingsPct = rawBytesTotal > 0
            ? Math.max(0, Math.round(((rawBytesTotal - storedBytesTotal) / rawBytesTotal) * 100))
            : 0;
          out.archives = {
            totalCount: archRows.length,
            pinnedCount,
            rollingCount,
            expiringSoonCount,
            collections: Array.from(collSet).sort(),
            rawBytesTotal,
            storedBytesTotal,
            savingsPct,
            rows: archRows.slice(0, 15).map(r => ({
              archiveId: r.archive_id,
              collectionName: r.collection_name || "",
              feature: r.feature || "",
              waveNum: Number(r.wave_num || 1),
              totalWaves: Number(r.total_waves || 1),
              status: r.status || "",
              retentionMode: r.retention_mode || "rolling",
              ttlDays: r.ttl_days != null ? Number(r.ttl_days) : null,
              expiresAt: r.expires_at || null,
              stepsTotal: Number(r.steps_total || 0),
              stepsCompleted: Number(r.steps_completed || 0),
              defectsCaught: Number(r.defects_caught || 0),
              defectsResolved: Number(r.defects_resolved || 0),
              codec: r.compression_codec || "raw",
              rawBytes: Number(r.raw_bytes || 0),
              storedBytes: Number(r.stored_bytes || 0),
              archivedAt: r.archived_at || ""
            }))
          };
        }

        if (tables.has("job_metrics")) {
          const agg = db.prepare(`
            SELECT COUNT(*) AS total_jobs,
                   COALESCE(SUM(steps_total), 0) AS steps_sum,
                   COALESCE(SUM(first_pass_steps), 0) AS fp_sum,
                   COALESCE(SUM(retry_count), 0) AS retries_sum,
                   COALESCE(SUM(defects_caught), 0) AS caught_sum,
                   COALESCE(SUM(defects_resolved), 0) AS resolved_sum
            FROM job_metrics
            WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          `).get(wsHash, normLower);
          const recentRows = db.prepare(`
            SELECT metric_id, feature, wave_num, executor_profile, steps_total, first_pass_steps,
                   retry_count, amendments_count, remediation_passes, defects_caught, defects_resolved,
                   slice_cache_hits, duration_ms, completed_at
            FROM job_metrics
            WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            ORDER BY completed_at DESC
            LIMIT 10
          `).all(wsHash, normLower);
          const stepsSum = Number((agg && agg.steps_sum) || 0);
          const fpSum = Number((agg && agg.fp_sum) || 0);
          out.jobMetrics = {
            totalJobs: Number((agg && agg.total_jobs) || 0),
            avgFirstPassRatePct: stepsSum > 0 ? Math.round((fpSum / stepsSum) * 100) : 0,
            totalRetries: Number((agg && agg.retries_sum) || 0),
            totalDefectsCaught: Number((agg && agg.caught_sum) || 0),
            totalDefectsResolved: Number((agg && agg.resolved_sum) || 0),
            recent: recentRows.map(m => ({
              metricId: m.metric_id,
              feature: m.feature || "",
              waveNum: Number(m.wave_num || 1),
              executorProfile: m.executor_profile || "hydrogen",
              stepsTotal: Number(m.steps_total || 0),
              firstPassSteps: Number(m.first_pass_steps || 0),
              retryCount: Number(m.retry_count || 0),
              amendmentsCount: Number(m.amendments_count || 0),
              remediationPasses: Number(m.remediation_passes || 0),
              defectsCaught: Number(m.defects_caught || 0),
              defectsResolved: Number(m.defects_resolved || 0),
              sliceCacheHits: Number(m.slice_cache_hits || 0),
              durationMs: Number(m.duration_ms || 0),
              completedAt: m.completed_at || ""
            }))
          };
        }

        if (tables.has("file_risk_stats")) {
          const hsFilteredRows = db.prepare(`
            SELECT target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at
            FROM file_risk_stats
            WHERE workspace_hash = ?
              AND LOWER(REPLACE(target_file, '\\', '/')) != 'checksums.json'
              AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%/checksums.json'
              AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%.min.%'
              AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%-mini.%'
            ORDER BY defect_count DESC, rollback_count DESC, retry_count DESC, touch_count DESC
            LIMIT 5
          `).all(wsHash);
          out.hotspots = hsFilteredRows.map(h => ({
            targetFile: h.target_file || "",
            touchCount: Number(h.touch_count || 0),
            retryCount: Number(h.retry_count || 0),
            rollbackCount: Number(h.rollback_count || 0),
            defectCount: Number(h.defect_count || 0),
            lastDefectSeverity: h.last_defect_severity || null,
            lastEventAt: h.last_event_at || ""
          }));
        }

        if (tables.has("module_invariants")) {
          const invRow = db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM module_invariants
            WHERE (workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?) AND active = 1
          `).get(wsHash, normLower);
          out.invariantsCount = Number((invRow && invRow.cnt) || 0);
        }

        if (tables.has("ui_baselines")) {
          const baseRow = db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM ui_baselines
            WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          `).get(wsHash, normLower);
          out.baselinesCount = Number((baseRow && baseRow.cnt) || 0);
        }

        return out;
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    } catch (err) {
      void err;
      return out;
    }
  }

  function readArchiveSummaryOnDb(db, schemaMeta, ctx) {
    if (!schemaMeta || !schemaMeta.hasPlanArchives) return null;
    const rows = db.prepare(`
      SELECT collection_name, retention_mode, expires_at
      FROM plan_archives
      WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
    `).all(ctx.wsHash, ctx.normLower);
    if (!Array.isArray(rows) || rows.length === 0) return null;

    let pinnedCount = 0;
    let rollingCount = 0;
    let expiringSoonCount = 0;
    const collSet = new Set();
    const soonCutoffMs = Date.now() + (7 * 86400000);
    for (const r of rows) {
      if (r && r.retention_mode === "permanent") {
        pinnedCount++;
        if (r.collection_name && String(r.collection_name).trim()) {
          collSet.add(String(r.collection_name).trim());
        }
      } else {
        rollingCount++;
        if (r && r.expires_at) {
          const expMs = Date.parse(r.expires_at);
          if (Number.isFinite(expMs) && expMs <= soonCutoffMs) {
            expiringSoonCount++;
          }
        }
      }
    }
    return {
      totalCount: rows.length,
      pinnedCount,
      rollingCount,
      collections: Array.from(collSet).sort(),
      expiringSoonCount
    };
  }

  function readArchiveSummaryFromSqlite(wsPath, opts = {}) {
    try {
      if (!wsPath || typeof wsPath !== "string") return null;
      const plansDbPath = resolvePlansDbPath(opts);
      if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;
      const DatabaseSync = getSessionSqliteDatabaseSync();
      if (!DatabaseSync) return null;

      const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
      const wsHash = hashWorkspacePath(wsPath);
      let db = null;
      try {
        db = openPlansDbReadOnly(plansDbPath);
        if (!db) return null;
        const schemaMeta = getPlansDbHudSchemaMeta(db, plansDbPath);
        return readArchiveSummaryOnDb(db, schemaMeta, { wsHash, normLower });
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    } catch (err) {
      void err;
      return null;
    }
  }

  function hydrateResumePlansDbSnapshot(wsPath, opts = {}) {
    const safeOpts = (opts && typeof opts === "object") ? opts : {};
    const result = { pgState: null, archiveSummary: null, laneBound: false, openCount: 0 };
    if (!wsPath || typeof wsPath !== "string") return result;

    const plansDbPath = resolvePlansDbPath(safeOpts);
    const wsHash = hashWorkspacePath(wsPath);
    const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
    const explicitLane = safeOpts.laneId || safeOpts.lane_id || safeOpts.lane || safeOpts.channel_name;
    const laneId = (explicitLane && String(explicitLane).trim())
      ? normalizeLaneId(stripWorkspaceHashLanePrefix(explicitLane, wsHash))
      : "default";
    const partitionKey = safeOpts.partitionKey || computeLanePartitionKey(wsPath, laneId);
    const convId = String(safeOpts.conversationId || safeOpts.conversation_id || "").trim();
    const needsLaneBind = Boolean(convId && convId !== "active-successor-session" && wsHash);

    const fallbackToLegacyState = () => loadPlanningGuardWorkspaceState(wsPath, {
      ...safeOpts,
      hudOnly: false,
      preferHud: false,
      laneId,
      partitionKey
    });

    if (!plansDbPath || !fs.existsSync(plansDbPath)) {
      result.pgState = fallbackToLegacyState();
      return result;
    }
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync) {
      result.pgState = fallbackToLegacyState();
      return result;
    }

    const parseNonNegIntOpt = (raw, fallback) => {
      if (typeof raw !== "number" && typeof raw !== "string") return fallback;
      if (typeof raw === "string" && raw.trim() === "") return fallback;
      const num = Number(raw);
      return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
    };
    const isSqliteBusyErr = (err) => {
      const msg = `${err && err.code ? err.code : ""} ${err && err.errstr ? err.errstr : ""} ${err && err.message ? err.message : ""}`;
      return (err && typeof err.errcode === "number" && (err.errcode & 0xff) === 5) || /SQLITE_BUSY|database is locked/i.test(msg);
    };

    const busyTimeoutMs = parseNonNegIntOpt(safeOpts.busyTimeoutMs, 5000);
    const busyPragma = busyTimeoutMs === 5000
      ? "PRAGMA busy_timeout = 5000;"
      : `PRAGMA busy_timeout = ${busyTimeoutMs};`;
    const maxAttempts = 3;
    const retryDelayMs = parseNonNegIntOpt(safeOpts.retryDelayMs, 40);

    let hudRes = null;
    let needsFallback = false;
    let readCompleted = false;
    let sawBusy = false;

    if (needsLaneBind) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let db = null;
        try {
          result.openCount += 1;
          db = new DatabaseSync(plansDbPath);
          db.exec(busyPragma);
          const schemaMeta = getPlansDbHudSchemaMeta(db, plansDbPath);
          if (schemaMeta.hasConversationLanes) {
            const nowIso = new Date().toISOString();
            db.prepare(`
              INSERT INTO conversation_lanes (conversation_id, workspace_hash, lane_id, updated_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(conversation_id) DO UPDATE SET
                workspace_hash = excluded.workspace_hash,
                lane_id = excluded.lane_id,
                updated_at = excluded.updated_at
            `).run(convId, wsHash, laneId, nowIso);
            result.laneBound = true;
          }
          hudRes = readHudStateOnDb(db, schemaMeta, { normLower, laneId, partitionKey });
          try {
            result.archiveSummary = readArchiveSummaryOnDb(db, schemaMeta, { wsHash, normLower });
          } catch (archErr) {
            void archErr;
            result.archiveSummary = null;
          }
          readCompleted = true;
          break;
        } catch (err) {
          if (!isSqliteBusyErr(err)) {
            needsFallback = true;
            break;
          }
          sawBusy = true;
          if (attempt < maxAttempts && retryDelayMs > 0) {
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs * attempt);
            } catch (sleepErr) { void sleepErr; }
          }
        } finally {
          if (db) {
            try { db.close(); } catch (err) { void err; }
          }
        }
      }
      if (sawBusy && !readCompleted && safeOpts.statusOut && typeof safeOpts.statusOut === "object") {
        safeOpts.statusOut.busyDeferred = true;
      }
    }

    if (!readCompleted && !needsFallback) {
      let db = null;
      try {
        result.openCount += 1;
        db = openPlansDbReadOnly(plansDbPath);
        if (db) {
          const schemaMeta = getPlansDbHudSchemaMeta(db, plansDbPath);
          hudRes = readHudStateOnDb(db, schemaMeta, { normLower, laneId, partitionKey });
          try {
            result.archiveSummary = readArchiveSummaryOnDb(db, schemaMeta, { wsHash, normLower });
          } catch (archErr) {
            void archErr;
            result.archiveSummary = null;
          }
          readCompleted = true;
        }
      } catch (err) {
        void err;
        needsFallback = true;
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    }

    if (hudRes && hudRes.state) {
      result.pgState = hudRes.state;
    } else if (needsFallback || !readCompleted || !hudRes || hudRes.missingCols) {
      result.pgState = fallbackToLegacyState();
    }
    return result;
  }

  function loadPlanningGuardWorkspaceState(wsPath, opts = {}) {
    const safeOpts = (opts && typeof opts === "object") ? opts : {};
    const laneId = resolveEffectiveLaneId(wsPath, safeOpts);
    const partitionKey = safeOpts.partitionKey || computeLanePartitionKey(wsPath, laneId);
    const scopedOpts = { ...safeOpts, laneId, partitionKey };
    const useHudReader = Boolean(scopedOpts.hudOnly === true || scopedOpts.preferHud === true);
    if (useHudReader) {
      const hudRes = readPlanningHudFromSqlite(wsPath, scopedOpts);
      if (hudRes && hudRes.state) {
        return hudRes.state;
      }
    }

    let jsonState = null;
    let jsonUpdatedMs = 0;
    let jsonMtimeMs = 0;
    try {
      const jsonCandidates = resolvePlanningGuardWorkspaceJsonCandidates(wsPath, partitionKey, scopedOpts);
      for (const pgFile of jsonCandidates) {
        if (!pgFile || !fs.existsSync(pgFile)) continue;
        const st = fs.statSync(pgFile);
        jsonMtimeMs = Number(st.mtimeMs) || 0;
        const parsed = JSON.parse(fs.readFileSync(pgFile, "utf8"));
        if (parsed && typeof parsed === "object") {
          jsonState = parsed;
          jsonUpdatedMs = parsed.updated_at ? (Date.parse(parsed.updated_at) || 0) : jsonMtimeMs;
          break;
        }
      }
    } catch (err) {
      void err;
      jsonState = null;
    }

    // Initial HUD lookup already ran above when useHudReader is true; fall back directly to full SQLite state.
    const sqlRes = readPlanningStateFromSqlite(wsPath, scopedOpts);
    if (sqlRes && sqlRes.state) {
      if (!jsonState) return sqlRes.state;
      const sqlTs = sqlRes.updatedAtMs || 0;
      const jsonRefTs = Math.max(jsonUpdatedMs, jsonMtimeMs > sqlTs + 100 ? jsonMtimeMs : 0);
      if (sqlTs >= jsonRefTs) {
        return sqlRes.state;
      }
    }
    return jsonState;
  }

  function buildSprintReadyTag(sr) {
    if (!sr || typeof sr !== "object") return "";
    const feat = sanitizeAnirToken(sr.active_feature || "SPRINT", 6);
    return `[SPRINT_READY: FEATURE := ${feat} | STAGE := ${sr.stage || "STAGE_2_EXECUTION"} | STEP := ${sr.next_step}/${sr.total_steps} | MODEL := ${sr.recommended_dropdown || "Gemini 4 Hydrogen (XHigh)"} | LANE := ${sr.lane_id || "default"} | PRE_CACHE_ON_APPROVE=true | PLAN := ${sr.plan_path || "NONE"} | TREE := ${sr.working_tree_hash || "untracked"} | NONCE := ${sr.plan_nonce || "none"} | READY_CMD := sprint]`;
  }

  return {
    normalisePlansDbQueryArg,
    resolvePlansDbPath,
    resolvePlanningGuardActiveStatusFile,
    resolvePlanningGuardWorkspaceJsonCandidates,
    resolveConversationLaneFromPlansDb,
    resolveEffectiveLaneId,
    bindConversationLaneInPlansDb,
    readPlanningGuardWorkspaceLanes,
    openPlansDbReadOnly,
    getPlansDbHudSchemaMeta,
    readPlanningStateFromSqlite,
    readPlanningHudFromSqlite,
    getPlansDbStatSignature,
    buildEmptyPlansAndArchives,
    readCockpitPlansAndArchivesFromSqlite,
    readArchiveSummaryFromSqlite,
    hydrateResumePlansDbSnapshot,
    loadPlanningGuardWorkspaceState,
    buildSprintReadyTag
  };
}

module.exports = {
  createPlansReader
};
