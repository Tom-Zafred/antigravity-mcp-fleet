/**
 * planning-guard v7.0.1 - L1 Telemetry Fast-Path, SQL & Subagent Guardrails (pg_telemetry_guardrails.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins and ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  QUICK_FIX_COMMIT_ACTION_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_GIST_APPLY_REGEX,
  QUICK_FIX_MAX_SOURCE_FILES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  findVcsRootUpwards
} = require('./pg_state');

function getTargetSqlAuditText(workspaceRoot, fullPath) {
  try {
    const vcsRoot = findVcsRootUpwards(workspaceRoot);
    if (vcsRoot && fs.existsSync(path.join(vcsRoot, '.svn'))) {
      const diffOut = execFileSync('svn', ['diff', '--', fullPath], { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, windowsHide: true }).toString('utf8');
      const addedLines = diffOut
        .split(/\r?\n/)
        .filter(l => l.startsWith('+') && !l.startsWith('+++'))
        .map(l => l.slice(1))
        .join('\n');
      if (addedLines.trim().length > 0) return addedLines;
    }
  } catch (diffErr) { void diffErr; }
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch (readErr) {
    void readErr;
    return '';
  }
}

function auditQuickFixDestructiveGuardrails(workspaceRoot, state, targetFiles = [], actionSummary = '', intentFlags = null) {
  const sumStr = String(actionSummary || '');
  const sumM = sumStr.match(QUICK_FIX_DESTRUCTIVE_REGEX);
  if (sumM) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: `Catastrophic destructive operation ("${sumM[0].trim()}") detected in quick_fix summary. Escalate to Stage 1 cplan.`
    };
  }
  const allowCommit = Boolean((intentFlags && intentFlags.allowCommit) || (state && state.approval && state.approval.allow_commit));
  const allowGistApply = Boolean((intentFlags && intentFlags.allowGistApply) || (state && state.approval && state.approval.allow_gist_apply));
  if (QUICK_FIX_COMMIT_ACTION_REGEX.test(sumStr) && !allowCommit) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited svn commit detected in quick_fix summary without explicit operator commit intent.'
    };
  }
  if (QUICK_FIX_GIST_APPLY_REGEX.test(sumStr) && !allowGistApply) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited --apply remote sync detected in quick_fix summary without explicit operator sync intent.'
    };
  }
  const trackedSet = new Set();
  const s1Base = (state && state.step_file_baselines && state.step_file_baselines[1]) || {};
  Object.keys(s1Base).forEach(f => trackedSet.add(f));
  (Array.isArray(targetFiles) ? targetFiles : []).forEach(f => trackedSet.add(f));
  const files = Array.from(trackedSet).filter(Boolean);
  const sourceFiles = files.filter(f => !QUICK_FIX_MINIFIED_FILE_REGEX.test(f));
  if (sourceFiles.length > QUICK_FIX_MAX_SOURCE_FILES) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_SCOPE',
      reason: `quick_fix fast-path touches ${sourceFiles.length} source files (> ${QUICK_FIX_MAX_SOURCE_FILES}-source-file ceiling: ${sourceFiles.join(', ')}). Escalate to Stage 1 cplan.`
    };
  }
  for (const rel of files) {
    const fullPath = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    const rawAuditText = /\.sql$/i.test(fullPath) ? getTargetSqlAuditText(workspaceRoot, fullPath) : '';
    if (!rawAuditText) continue;
    const cleanedSql = rawAuditText.replace(/--[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const dm = cleanedSql.match(QUICK_FIX_DESTRUCTIVE_REGEX);
    if (dm) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
        reason: `Destructive SQL statement ("${dm[0].trim()}") detected in "${rel}". Escalate to Stage 1 cplan.`
      };
    }
  }
  return { ok: true, files };
}

function auditDbHotfixDiffGuardrails(workspaceRoot, state, explicitFiles = []) {
  const trackedSet = new Set();
  const s1Base = (state && state.step_file_baselines && state.step_file_baselines[1]) || {};
  Object.keys(s1Base).forEach(f => trackedSet.add(f));
  const brFiles = (state && state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : [];
  brFiles.forEach(f => trackedSet.add(f));
  (Array.isArray(explicitFiles) ? explicitFiles : []).forEach(f => trackedSet.add(f));
  const files = Array.from(trackedSet).filter(Boolean);
  if (files.length > 3) {
    return {
      ok: false,
      code: 'BLOCKED_BY_HOTFIX_SCOPE_EXCEEDED',
      reason: `DB hotfix fast-path touches ${files.length} files (> 3-file ceiling: ${files.join(', ')}). Escalate to Stage 1 cplan.`
    };
  }
  const warnings = [];
  let hasSqlChange = false;
  let hasCsChange = false;
  for (const rel of files) {
    const fullPath = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel);
    if (!fs.existsSync(fullPath)) continue;
    if (/\.cs(?:proj)?$/i.test(fullPath)) hasCsChange = true;
    if (!/\.sql$/i.test(fullPath)) continue;
    hasSqlChange = true;
    const rawSql = getTargetSqlAuditText(workspaceRoot, fullPath);
    const cleanedSql = rawSql.replace(/--[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const destructiveM = cleanedSql.match(/\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE)\s+(?:IF\s+EXISTS\s+)?(?!#|@)([^\s;,(]+)/i);
    if (destructiveM) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_DB_HOTFIX',
        reason: `Destructive SQL statement detected in "${rel}" (${destructiveM[0]}). Escalate to Stage 1 cplan.`
      };
    }
    if (/\bALTER\s+TABLE\s+[^\s;]+\s+DROP\s+COLUMN\b/i.test(cleanedSql)) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_DB_HOTFIX',
        reason: `Destructive ALTER TABLE DROP COLUMN detected in "${rel}". Escalate to Stage 1 cplan.`
      };
    }
    if (/\bALTER\s+TABLE\s+[^\s;]+\s+ADD\b/i.test(cleanedSql) && !/\bGO\b/im.test(cleanedSql) && !/\bsp_executesql\b/i.test(cleanedSql)) {
      warnings.push(`Same-batch ALTER TABLE ADD in "${rel}" lacks GO / sp_executesql separation (risk of Msg 207).`);
    }
    if (/\bCONSTRAINT\s+(?:DF__|UQ__|FK__|PK__)/i.test(cleanedSql)) {
      warnings.push(`Hardcoded system-generated constraint name (DF__/UQ__) detected in "${rel}" - prefer dynamic sys.default_constraints / sys.key_constraints lookup.`);
    }
    if (/\bCOLLATE\s+(?!DATABASE_DEFAULT\b|Latin1_General_CI_AS\b)[A-Za-z0-9_]+/i.test(cleanedSql)) {
      warnings.push(`Non-default regional COLLATE clause detected in "${rel}" - prefer COLLATE DATABASE_DEFAULT.`);
    }
  }
  return { ok: true, files, warnings, hasSqlChange, hasCsChange };
}

function hasDisallowedStage2SubagentCall(tText, parentTelemetry = null, lastApprovalStepIndex = -1) {
  const allowInherit = Boolean(parentTelemetry && (parentTelemetry.isHelium || parentTelemetry.isNeon));
  // RFC-003 v3.3.0: Ban non-browser flash/flash_lite/pro/neon/carbon/argon/hydrogen in Stage 2; inspect strictly steps after lastApprovalStepIndex
  const disallowedModelRx = allowInherit ? /^(?:flash(?:_lite)?|pro|neon|carbon|argon|hydrogen)\b/i : /^(?:inherit|flash(?:_lite)?|pro|neon|carbon|argon|hydrogen)\b/i;
  for (const rawLine of String(tText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('invoke_subagent')) continue;
    let parsedOk = false;
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        parsedOk = true;
        if (typeof lastApprovalStepIndex === 'number' && lastApprovalStepIndex >= 0 && typeof obj.step_index === 'number' && obj.step_index <= lastApprovalStepIndex) {
          continue;
        }
        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : (obj.name === 'invoke_subagent' ? [obj] : []);
        for (const tc of calls) {
          const fnName = tc.name || (tc.function && tc.function.name) || '';
          if (fnName !== 'invoke_subagent') continue;
          let tcArgs = tc.args || tc.arguments || (tc.function && tc.function.arguments) || {};
          if (typeof tcArgs === 'string') {
            try { tcArgs = JSON.parse(tcArgs); } catch (argErr) { void argErr; tcArgs = {}; }
          }
          const typeName = String(tcArgs.TypeName || tcArgs.typeName || tcArgs.type_name || '').trim().toLowerCase();
          if (typeName === 'browser') continue;
          const modelVal = tcArgs.Model !== undefined ? tcArgs.Model : tcArgs.model;
          if (modelVal === undefined || modelVal === null || String(modelVal).trim() === '') {
            if (!allowInherit) return true;
            continue;
          }
          if (disallowedModelRx.test(String(modelVal).trim())) {
            return true;
          }
        }
      } catch (parseErr) {
        void parseErr;
        parsedOk = false;
      }
    }
    if (!parsedOk) {
      if (/"TypeName"\s*:\s*"browser"/i.test(line)) continue;
      const m = line.match(/"invoke_subagent"[\s\S]{0,300}?"Model"\s*:\s*"([^"]*)"/i);
      if (!m) {
        if (!allowInherit) return true;
      } else if (disallowedModelRx.test(m[1].trim())) {
        return true;
      }
    }
  }
  return false;
}

function isSvnOnlyWorkspace(wsRoot) {
  if (!wsRoot || typeof wsRoot !== 'string') return false;
  try {
    const resolved = path.resolve(wsRoot);
    const vcsRoot = findVcsRootUpwards(resolved) || resolved;
    if (!fs.existsSync(vcsRoot)) return false;
    const hasSvn = fs.existsSync(path.join(vcsRoot, '.svn')) || fs.existsSync(path.join(resolved, '.svn'));
    const hasGit = fs.existsSync(path.join(vcsRoot, '.git')) || fs.existsSync(path.join(resolved, '.git'));
    return Boolean(hasSvn && !hasGit);
  } catch (fsErr) {
    void fsErr;
    return false;
  }
}

function hasDisallowedSvnSwarmOrWorktreeCall(tText, lastApprovalStepIndex = -1, stage2UnlockedAt = null) {
  const stage2UnlockedAtMs = stage2UnlockedAt ? Date.parse(stage2UnlockedAt) : 0;
  for (const rawLine of String(tText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    if (!line.includes('PLANNER_RESPONSE') || (!line.includes('swarm') && !line.includes('invoke_subagent'))) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (parseErr) {
      void parseErr;
      continue;
    }
    if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;
    if (typeof lastApprovalStepIndex === 'number' && lastApprovalStepIndex >= 0 && typeof obj.step_index === 'number' && obj.step_index <= lastApprovalStepIndex) {
      continue;
    }
    if (Number.isFinite(stage2UnlockedAtMs) && stage2UnlockedAtMs > 0 && obj.created_at) {
      const evMs = Date.parse(obj.created_at);
      if (Number.isFinite(evMs) && evMs < stage2UnlockedAtMs) continue;
    }
    const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    for (const tc of calls) {
      const fnName = String((tc && (tc.name || (tc.function && tc.function.name))) || '').trim();
      if (fnName !== 'swarm' && fnName !== 'invoke_subagent') continue;
      let tcArgs = tc.args || tc.arguments || (tc.function && tc.function.arguments) || {};
      if (typeof tcArgs === 'string') {
        try { tcArgs = JSON.parse(tcArgs); } catch (argErr) { void argErr; tcArgs = {}; }
      }
      if (!tcArgs || typeof tcArgs !== 'object') tcArgs = {};
      if (fnName === 'swarm') {
        const actionVal = String(tcArgs.action || '').trim().toLowerCase();
        if (actionVal === 'add') {
          return { blocked: true, tool: 'swarm', detail: 'action: "add"' };
        }
      } else if (fnName === 'invoke_subagent') {
        const wsMode = String(tcArgs.Workspace || tcArgs.workspace || '').trim().toLowerCase();
        if (wsMode === 'share' || wsMode === 'branch') {
          return { blocked: true, tool: 'invoke_subagent', detail: `Workspace: "${wsMode}"` };
        }
      }
    }
  }
  return { blocked: false, tool: null, detail: null };
}

module.exports = {
  auditQuickFixDestructiveGuardrails,
  getTargetSqlAuditText,
  auditDbHotfixDiffGuardrails,
  hasDisallowedStage2SubagentCall,
  isSvnOnlyWorkspace,
  hasDisallowedSvnSwarmOrWorktreeCall
};
