'use strict';

/**
 * planning-guard v7.0.1 - L0 Installer v6->v7 Migration & Templates (pg_install_v7_migrate.js)
 * Architecture: Flat Acyclic DAG (L0: Node builtins only, zero local imports)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const fs = require('node:fs');
const path = require('node:path');

function buildV7GeminiInvariants() {
  const startTag = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
  const endTag = '<!-- END_PLANNING_GUARD_INVARIANTS -->';
  return [
    startTag,
    '# PLANNING GUARD INVARIANTS (RFC-003 v7.0.1 | ANIR v5.0 | plans.db v8)',
    '- [TOOLS: 9 CQRS (4 eager<=5500B: status,cplan<=1800B,approve,step_complete; 5 lazy: step_control,get_step,archive,session,cockpit)|14 aliases|--profile=session(3,1 eager<=650B)]',
    '- [PLAN: cplan=Neon(H/X)|Carbon(H/M,>=2T:>=3W,>=3L,risk,xplan>=2)->HELIUM(<=50%N4H)|nplan=NEON_HIGH|auto_ccplan->LOCKED|DISK_FIRST(plan.md->plans.db,1-read S2,!repo_.md)|2T(PATCH<=15L|SPEC>15L)|!ASK_TO_PLAN !WAVE_PUNT|<=8S/<=16KB+[WAVE_PROGRAM]|!EXEC_ON_CPLAN|RequestFeedback=false|Blind-Spot+<=3 code files/step]',
    '- [ANIR: ([STEP_k],[OP_k.m<=200L],[HYGIENE(!EMDASH/!NONASCII)/SWEEP/ASSERT/VERIFY(60..140s)/COMPLETE])|<<<REPLACE+hashes|get_step(k)|update_steps|shift-left(!jQuery,debris,release-only checksums.json)|amend<=3|defects+FK|[CONTEXT_RADAR](96/150/210KB)|!PROSE]',
    '- [MODELS: TURN0_HALT|S1=Neon(High)+<15_reads|Carbon(H/M)(!Helium_S1 !Carbon_Low !clones)|S2=Neon(High)@NEON_HIGH,Helium(H/X)@HELIUM_*(!Carbon_S2 !Hydrogen_RET !Neon_XHigh !non-browser_sub)|N4H_FENCE(125/140K)|NEON_EOF(<=2ed,<=3K,120KB)|SVN:!swarm_add/!worktree|/migrate>=160KB(1-call /resume planning_get_status(resume:true) !DUP_PG_STATUS_ON_RESUME)|WIN_SHELL:!MULTILINE_NODE_E]',
    '- [SESSION: V1 auto-handoffs(CPLAN_LOCKED,GOAL_ACHIEVED,PAUSE_SPRINT_NOW,CROSS_FAMILY_PAUSE,STEP_RATCHET)->plans.db v8|V3 clean [SG2] on health_only|advisory|profile=session]',
    '- [UNLOCK: "go","go <N>","go all","sprint","proceed"|db_error_log(<=3F)|quick_fix(1..5F,!DROP/TRUNCATE/rm-rf,1S)|!SYNTHETIC_HOOK]',
    '- [DEPLOY: AGY_SKIP_MCP_REFRESH=1;DEFER_GIST_SYNC;strict xplan(P0=P1=P2=0;!DEFERRED_P2_BACKLOG;pass>=3 escalate;archive+WAVE_NEXT+VACUUM);[CO-PILOT NEXT STEP]([OPERATOR_OPTIONS]);!unsolicited_commit !unsolicited_gist]',
    '- [HONESTY: !BLOAT|MVP_FIRST|2_PASS_BREAKER|BENCHMARK_FIRST|!NEW_PROSE_RULE->VERIFIER_GATE]',
    endTag
  ].join('\n');
}

function deployV7GeminiInvariants(home) {
  const geminiMdPath = path.join(home, '.gemini', 'GEMINI.md');
  const startTag = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
  const endTag = '<!-- END_PLANNING_GUARD_INVARIANTS -->';
  const invariantSection = '\n' + buildV7GeminiInvariants() + '\n';
  const wasReadOnly = fs.existsSync(geminiMdPath) && ((fs.statSync(geminiMdPath).mode & 0o222) === 0);
  try {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o666); } catch (chmodErr) { void chmodErr; }
    let content = fs.existsSync(geminiMdPath) ? fs.readFileSync(geminiMdPath, 'utf8').replace(/^\uFEFF/, '') : '';
    if (content.includes('(TAG:rfc003-stage1-default-lock)')) {
      content = content.replace(
        /^\[GATE:[^\r\n]*\(TAG:rfc003-stage1-default-lock\)\][^\r\n]*$/m,
        '[GATE: DEFAULT_STAGE1_LOCK_GLOBAL_RFC003_SUPREMACY_AND_NON_RHETORICAL_QUESTION_HALT_ALLOW_VERIFIED_DB_ERROR_LOG_FAST_PATH !EDIT_FILES_BEFORE_CPLAN_OR_DB_ERROR_LOG_FAST_PATH !BYPASS_CPLAN_OR_EXECUTION_GATE !CONTINUE_EXECUTION_ON_QUESTION (TAG:rfc003-stage1-default-lock)]'
      );
    }
    content = (content.includes(startTag) && content.includes(endTag))
      ? content.replace(new RegExp(`${startTag}[\\s\\S]*?${endTag}`, 'g'), invariantSection.trim())
      : (content.trim() + '\n' + invariantSection).trim() + '\n';
    fs.mkdirSync(path.dirname(geminiMdPath), { recursive: true });
    fs.writeFileSync(geminiMdPath, content, 'utf8');
    console.log(`  [OK] Registered v7 planning-guard invariants in ${geminiMdPath}`);
  } catch (err) {
    console.warn(`  [WARN] Could not update ${geminiMdPath}: ${err.message}`);
  } finally {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o444); } catch (chmodErr) { void chmodErr; }
  }
}

function buildV7SkillsMap() {
  const chatMigrate = [
    '---', 'name: chat-migrate',
    'description: "[SKILL:CHAT_MIGRATE] Trigger: /migrate or /resume. Zero-bloat ANIR session handoff."',
    '---', '',
    '# Session Handoff (`/migrate` & `/resume` - `planning-guard v7.0.1`)',
    '[CONTRACT:HOST_RULES_IN_USER_RULES|EAGER:planning_get_status|LAZY:planning_session,planning_cockpit|!LEGACY_DISK_POLLING|!READ_GEMINI_INSTRUCTIONS|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT]',
    '',
    '## `/migrate` (On `ST:WARN` / `UP:MIGRATE` / `ACT:MIGRATE_CACHE_RESET`)',
    '1. `[PRE:DEFECT_FIRST]` Keep unpatched defects/tracebacks as Item #1 of `pending_tasks`; if `[HANDOFF_STAGED|...|NO_MIGRATE_NEEDED]` is already emitted, NO manual `/migrate` is required. `workbench_encyclopedia_learn` is opt-in for novel gotchas only (`!SILENT_BUG_LOSS`).',
    '2. `[CALL|!READ_SCHEMA_JSON]` `call_mcp_tool(planning-guard, planning_session, {action:"export", conversation_id, workspace_path, module_name, completed_milestones, pending_tasks, format:"anir"})` -> `<6 KB` packet, `[MODEL_ROUTING]`, `[SPRINT_READY]`, `[WAVE_QUEUE]`, `[UNCLOSED_STEP_WARNING]`. Note: V1 boundary handoffs (`CPLAN_LOCKED`, `GOAL_ACHIEVED`, `PAUSE_SPRINT_NOW`, `CROSS_FAMILY_PAUSE`, `STEP_RATCHET`) are auto-staged into `plans.db` v8.',
    '3. `[OUT:en-GB]` Report `NEXT_DROPDOWN` (`Gemini 4 Neon (High)` or `Gemini Carbon (High / Medium)` for Stage 1 / `AWAITING_XPLAN` / `XPLAN_PASSED` / `[MODEL: NEON_HIGH]`; `Gemini Helium (High)` for `HELIUM_HIGH` or `Gemini Helium (Extra)` for `HELIUM_XHIGH`) and surface any `[UNCLOSED_STEP_WARNING]`. Instruct: Archive -> New Chat -> `/resume`.',
    '',
    '## `/resume` (Turn 1 Successor Chat - 1-Call Fast-Path)',
    '1. `[TURN0_MODEL_GUARD+CALL:1]` Enforce Turn-0 wrong-model halt BEFORE any file read: check `Model Selection` vs expected stage. Otherwise call `mcp_planning-guard_planning_get_status(conversation_id: "<Conversation-ID>", workspace_path: "<ActiveWorkspacePath>", resume: true, format: "anir")` -> `[SG2|...]` + `[PG_GATE]` + `[SPRINT_READY]` + `[WAVE_QUEUE]` + `[UNCLOSED_STEP_WARNING]` + `[BS07_DRIFT_WARNING]` (`<5 ms`). Legacy `session_get_health(resume: true)` remains aliased.',
    '2. `[AUTO_STAGE1_OR_SKIP]` `!ASK_TO_PLAN`: when user runs `/resume cplan` (or Stage-1 planning is queued), immediately execute queued Stage-1 `cplan` and **STOP** in `AWAITING_APPROVAL`. Do not call redundant `planning_get_status()` after `resume: true`, do not read `.gemini-instructions.md`, and do not re-read `plan.md` when `[PRE_CACHE_INTACT]` is active.',
    '3. `[OUT:en-GB]` Concise rehydration summary: parent link, milestones, roadmap, SVN status, `[PG_GATE]`, `[WAVE_QUEUE]`, unclosed-step notice & model routing.'
  ].join('\n') + '\n';

  const ccplan = [
    '---', 'name: ccplan',
    'description: "[SKILL:CCPLAN|TRIG:ccplan,/ccplan|MODE:ZERO_ROUNDTRIP_MACHINE_AUDIT_AND_AUTO_PROMOTE|LOCK:PRESERVE]"',
    '---', '',
    '# Blueprint Deterministic Audit & Zero-Roundtrip Auto-Promote (`ccplan` v7.0.1)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!EDIT_REPO_CODE|!CALL_APPROVE_EXECUTION|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|!SCAN_FULL_REPO|ALL_FOUND_DEFECTS_IN_PLAN|!WAVE_BACKLOG_PUNTING|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT|DISK_FIRST_PLAN_MD_WITH_SQLITE_SYNC|MAX_READS:8|MAX_REPAIR_RETRIES:1|PRESERVE_GATE:AWAITING_APPROVAL]',
    '',
    '1. `[TURN0_MODEL_GUARD+VERIFY:1_CALL]` Verify active selector is `Gemini 4 Neon (High/XHigh)` or `Gemini Carbon (High/Medium)` (otherwise emit `[BLOCKED] **TURN0_WRONG_MODEL_HALT**` and stop). Call `mcp_planning-guard_planning_get_status(workspace_path, verify_blueprint: true)` (add `probe_baseline: true` when baselines are unverified). If `Workflow Phase` is `AWAITING_XPLAN`, **HALT** and direct the operator to `/xplan`.',
    '2. `[SEMANTIC_SANITY_CHECK]` Inspect `[PREFLIGHT_RECEIPT]`, `[FILE_RISK_HISTORY]`, and `[EXEMPTIONS_ACTIVE]`, audit `<ArtifactDir>/plan.md` and `plans.db` v8 (`<=8` steps, `<=3` code files/step, caller impact, root-cause proof, rollback safety, bounded `60s..140s` verifies, companion parity, release-only `checksums.json`). `!WAVE_BACKLOG_PUNTING`: keep all active defects in the plan.',
    '3. `[PASS:0_BLOCKERS]` Emit `[CCPLAN:PASS]`, surface `[WAVE_QUEUE]` / advisories, keep `AWAITING_APPROVAL` locked, and render the structured **Next Step Guide** (`READY_CMD: sprint` / `go 1`).',
    '4. `[AUTO_REPAIR_AND_PROMOTE]` If blockers remain, read only cited slices, repair `<ArtifactDir>/plan.md` via `edit_file`/`write_file`, re-lock via `planning_cplan(feature, plan_path, preserve_progress: true)` (`!ASK_TO_PLAN`, max `1` retry, never unlock), cite `file://` anchors, and **HALT** in `AWAITING_APPROVAL`.'
  ].join('\n') + '\n';

  const xplan = [
    '---', 'name: xplan',
    'description: "[SKILL:XPLAN|TRIG:xplan,/xplan|MODE:ZERO_NIT_DIFF_AUDIT_AND_WAVE_REMEDIATION|LOCK:PRESERVE]"',
    '---', '',
    '# Post-Sprint Zero-Nit Diff Audit & Wave Remediation (`xplan` v7.0.1)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|DIFF_SCOPED_ONLY|ZERO_NIT_P0_P1_P2|ALL_FOUND_DEFECTS_IN_PLAN|!WAVE_BACKLOG_PUNTING|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT|SQLITE_NATIVE_PARITY|MAX_READS:8|BOUNDED_AUTO_REMEDIATE_ONLY]',
    '',
    '1. `[TURN0_MODEL_GUARD+SMART_RESUME]` Verify active selector is `Gemini 4 Neon (High/XHigh)` or `Gemini Carbon (High/Medium)`. On `/resume xplan`, skip redundant `planning_get_status` when `planning_get_status(resume: true)` already returned `[PG_GATE]` and `[WAVE_QUEUE]`. If `STAGE := AWAITING_APPROVAL` with a locked `CCPLAN_PASSED` `NEON_HIGH` `<=2`-step `pass < 3` `xplan_remediation` plan (`STEP := 0/N`), do NOT halt on `0 executed steps`: immediately unlock via `planning_approve_execution(developer_confirmation: "xplan auto-remediate")`, complete the locked remediation step(s), and continue directly to Step 2 audit. Otherwise halt on `[UNCLOSED_EXECUTING_STEPS]` or `0` executed steps unless `--force`.',
    '2. `[AUDIT:MACHINE+SEMANTIC_DIFF+ALL_WAVES|!READ_SCHEMA_JSON]` Call `call_mcp_tool(workbench-guard, workbench_xplan_audit, {workspace_path, all_waves:true, format:"anir"})` (omit `all_waves` on non-final waves) and inspect `svn diff` for logic defects, regex flaws, edge cases, and contract drift. `!WAVE_BACKLOG_PUNTING`.',
    '3. `[VERDICT:ZERO_NIT_PASS]` ONLY when `P0 == 0 && P1 == 0 && P2 == 0`: call `planning_get_status(workspace_path, mark_xplan_verdict: "PASS")`, confirm `[SQLITE_CLEANUP: PURGED_AND_VACUUMED]` on final wave, emit `[XPLAN:PASS|P0:0|P1:0|P2:0]`, and render **Next Step Guide**.',
    '4. `[VERDICT:AUTO_REMEDIATE_OR_ESCALATE]` On any `P0`/`P1`/`P2`, call `planning_get_status(workspace_path, mark_xplan_verdict: "FAIL", defects_observed: [...])`. Escalate if `pass >= 3`; otherwise write ALL-defects ANIR remediation plan to `<ArtifactDir>/plan.md` and lock via `planning_cplan(..., xplan_remediation: true)` (`!ASK_TO_PLAN`). If `[WARM_CHAT_FAST_TRACK]` and `CCPLAN_PASSED` (`NEON_HIGH`, `<=2` steps, `pass < 3`), immediately unlock via `planning_approve_execution(developer_confirmation: "xplan auto-remediate")`, execute, and re-run Step 2-3 audit in the same chat; otherwise **HALT** for handoff.'
  ].join('\n') + '\n';

  const comm = [
    '---', 'name: comm',
    'description: "[SKILL:COMM] Outbound drafting, triage & British English editorial guardrails."',
    '---',
    '# Outbound Communications & Triage (`comm` v7.0.1)',
    '[CONTRACT:STRICT_EN_GB|7bit-ASCII|!EM_DASH|!PRIVATE_LEAKS|!OP_REPETITION|!UNVERIFIED_CLAIMS]',
    '',
    '1. `[PREFLIGHT]` Verify channel boundaries, OP intent, OS/version facts, and prior attempts before drafting.',
    '2. `[TONE]` Concise, grounded British English (7-bit ASCII, brief courtesy allowed, no fawning/hype/trailing questions).',
    '3. `[SECURITY]` Never leak local credentials, private paths, internal tokens, UUIDs, or unredacted debug metadata.',
    '4. `[HANDOFF]` Tracebacks and open defects stay Item #1 in `/migrate` (`planning_session(action: "export")`).'
  ].join('\n') + '\n';

  return { 'chat-migrate': chatMigrate, ccplan, xplan, comm };
}

function resolveSkillTargetContent(skillLabel, existing, desiredContent) {
  if (skillLabel !== 'comm' || existing === null) return desiredContent;
  const normExisting = existing.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const isGenericTemplate = normExisting.startsWith('---\nname: comm\ndescription: "[SKILL:COMM] Outbound drafting, triage & British English editorial guardrails."');
  if (isGenericTemplate) return desiredContent;
  return existing
    .replace(/\bmcp_session-guard_session_export_state\b/g, 'mcp_planning-guard_planning_session')
    .replace(/\bmcp_session-guard_session_get_health\b/g, 'mcp_planning-guard_planning_get_status')
    .replace(/\bsession_export_state\b/g, 'planning_session')
    .replace(/\bsession_get_health\b/g, 'planning_get_status');
}

function deployV7Skills(home) {
  const skills = buildV7SkillsMap();
  const updated = [];
  for (const [skillLabel, desiredContent] of Object.entries(skills)) {
    const targetPath = path.join(home, '.gemini', 'config', 'skills', skillLabel, 'SKILL.md');
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
      const targetContent = resolveSkillTargetContent(skillLabel, existing, desiredContent);
      if (existing !== targetContent) {
        fs.writeFileSync(targetPath, targetContent, 'utf8');
        updated.push(skillLabel);
        console.log(`  [OK] Upgraded ${skillLabel} skill (${targetPath}) to v7.0.1`);
      }
    } catch (skillErr) {
      console.warn(`  [WARN] Could not upgrade ${skillLabel} skill (${targetPath}): ${skillErr.message}`);
    }
  }
  return { ok: true, updated };
}

function removeLegacyMcpConfigEntry(cfgPath) {
  if (!fs.existsSync(cfgPath)) return false;
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    if (!cfg || !cfg.mcpServers || !Object.prototype.hasOwnProperty.call(cfg.mcpServers, 'session-guard')) {
      return false;
    }
    const backupPath = `${cfgPath}.v6.bak`;
    if (!fs.existsSync(backupPath)) fs.writeFileSync(backupPath, raw, 'utf8');
    delete cfg.mcpServers['session-guard'];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

function migrateLegacySessionGuardToV7(home, opts = {}) {
  const result = {
    ok: true,
    version: '7.0.1',
    removedConfigEntries: [],
    copiedFiles: [],
    alreadyMigrated: false
  };
  if (!home || typeof home !== 'string') return { ...result, ok: false, error: 'MISSING_HOME' };
  const pgDir = path.join(home, '.gemini', 'antigravity', 'planning-guard');
  const sgDir = path.join(home, '.gemini', 'antigravity', 'session-guard');
  const markerPath = path.join(pgDir, 'v7_migration.json');
  const defaultCfgs = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];
  const cfgPaths = Array.isArray(opts.mcpConfigPaths) && opts.mcpConfigPaths.length > 0
    ? opts.mcpConfigPaths
    : defaultCfgs;

  for (const cfgPath of cfgPaths) {
    if (removeLegacyMcpConfigEntry(cfgPath)) {
      result.removedConfigEntries.push(cfgPath);
    }
  }
  try {
    fs.mkdirSync(pgDir, { recursive: true });
    if (fs.existsSync(sgDir)) {
      const tailSrc = path.join(sgDir, 'last_ls_exit_tail.log');
      const tailDst = path.join(pgDir, 'last_ls_exit_tail.log');
      if (fs.existsSync(tailSrc) && !fs.existsSync(tailDst)) {
        fs.copyFileSync(tailSrc, tailDst);
        result.copiedFiles.push('last_ls_exit_tail.log');
      }
      const wmSrc = path.join(sgDir, 'reanchor_watermarks.json');
      const wmDst = path.join(pgDir, 'reanchor_watermarks.json');
      if (fs.existsSync(wmSrc) && !fs.existsSync(wmDst)) {
        fs.copyFileSync(wmSrc, wmDst);
        result.copiedFiles.push('reanchor_watermarks.json');
      }
      try {
        if (fs.readdirSync(sgDir).length === 0) fs.rmdirSync(sgDir);
      } catch (rmErr) {
        void rmErr;
      }
    }
    if (fs.existsSync(markerPath) && result.removedConfigEntries.length === 0 && result.copiedFiles.length === 0) {
      result.alreadyMigrated = true;
      return result;
    }
    const payload = {
      version: '7.0.1',
      migratedAt: new Date().toISOString(),
      profile: opts.profile === 'session' ? 'session' : 'full',
      removedConfigEntries: result.removedConfigEntries,
      copiedFiles: result.copiedFiles
    };
    fs.writeFileSync(markerPath, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    result.ok = false;
    result.error = err && err.message ? err.message : 'MIGRATION_FAILED';
  }
  return result;
}

module.exports = {
  buildV7GeminiInvariants,
  deployV7GeminiInvariants,
  buildV7SkillsMap,
  deployV7Skills,
  migrateLegacySessionGuardToV7
};
