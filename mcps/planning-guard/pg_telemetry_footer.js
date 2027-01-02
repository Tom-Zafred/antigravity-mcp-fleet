/**
 * planning-guard v7.0.1 - L1 Telemetry Operator Options Footer Formatter (pg_telemetry_footer.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins and ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const {
  HEAVY_HELIUM_UPSHIFT_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES
} = require('./pg_state');
const {
  isHardHumanStopGate,
  formatAnirNextDirective,
  formatAnirStopGate
} = require('./pg_anir_directives');

function resolveFooterPhase(stage, opts) {
  return String(opts.workflowPhase || (
    opts.isFailed ? 'STEP_FAILED'
      : opts.isRolledBack ? 'ROLLED_BACK'
        : opts.isCrossFamilyPause ? 'CROSS_FAMILY_PAUSE'
          : (opts.isPostSprint || opts.isQuickFix) ? (opts.xplanGate === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED')
            : stage === 'AWAITING_APPROVAL' ? (opts.ccplanPassed ? 'CCPLAN_PASSED' : 'PLAN_LOCKED')
              : 'DISCUSSION'
  )).toUpperCase();
}

function resolveAwaitingApprovalGuidance(phase, opts, activeModel, targetModel, effKb, needsMigrate) {
  const items = [];
  let recommended = '';
  let alternatives = '';
  const doNotRun = phase === 'CCPLAN_PASSED'
    ? 'Do not run /xplan yet; nothing has been executed. Do not commit or sync Gists mid-job.'
    : 'Do not run /xplan yet; execution has not started. Do not commit or sync Gists mid-job.';

  if (phase === 'CCPLAN_PASSED') {
    if (opts.handoffMigrate || needsMigrate) {
      recommended = `1. Open fresh chat (handoff auto-staged, NO /migrate needed; ${effKb} KB context), switch Model Selection to "${targetModel}", and type "resume sprint".`;
      items.push('new chat -> resume sprint (auto-staged)', 'sprint / go all', 'go <N>', 'go');
    } else if (activeModel !== 'current' && targetModel && activeModel.toLowerCase() !== targetModel.toLowerCase()) {
      recommended = `1. Switch Model Selection to "${targetModel}" -> 2. Type "sprint" to execute all verified steps.`;
      items.push(`switch -> ${targetModel} + sprint`, 'go <N>', 'go');
    } else {
      recommended = `1. Stay on "${targetModel}" -> 2. Type "sprint" to execute all verified steps.`;
      items.push('sprint / go all', 'go <N>', 'go');
    }
    alternatives = 'go 1 (run 1 step then pause) | go <N> (bounded sprint)';
  } else {
    recommended = '1. Stay on "Gemini 4 Neon (High)" -> 2. Type "/ccplan" to audit the blueprint before execution.';
    items.push('ccplan (recommended)');
    if (opts.handoffMigrate) items.push(`/migrate -> ${targetModel} -> /resume + sprint`);
    items.push('sprint / go all', 'go <N>', 'go');
    if (needsMigrate && !opts.handoffMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = opts.handoffMigrate
      ? `Skip audit: /migrate -> switch to "${targetModel}" -> /resume + sprint | Or direct: sprint / go 1`
      : `Skip audit: switch to "${targetModel}" (if different) and type sprint or go 1`;
  }
  return { items, recommended, alternatives, doNotRun };
}

function resolvePostSprintGuidance(phase, opts, activeModel, effKb, needsMigrate) {
  const items = [];
  if (opts.xplanGate === 'RUN_XPLAN' || phase === 'AWAITING_XPLAN') {
    items.push('xplan (recommended)');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    items.push('svn diff');
    return {
      items,
      recommended: '1. Type "/xplan" to run the diff-scoped post-sprint audit.',
      alternatives: 'svn diff (inspect changes before auditing)',
      doNotRun: 'Do not run /ccplan, svn commit, or sync_all_gists.js before /xplan finishes.'
    };
  }
  const resetPrefix = activeModel !== 'current' && !/neon/i.test(activeModel)
    ? '1. Switch Model Selection to "Gemini 4 Neon (High)" -> 2. '
    : '1. ';
  if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
  items.push('next task (discussion)', 'svn diff');
  return {
    items,
    recommended: `${resetPrefix}Describe the next task in discussion or review working-copy changes with "svn diff".`,
    alternatives: needsMigrate ? '/migrate (recommended before next large task) | svn diff' : 'svn diff (inspect uncommitted working copy)',
    doNotRun: 'Commit and Gist sync remain held until the whole job is finished and you explicitly instruct.'
  };
}

function resolveActiveOrPostGuidance(phase, opts, activeModel, targetModel, effKb, needsMigrate) {
  const items = [];
  if (opts.isFailed || phase === 'STEP_FAILED') {
    const k = opts.stepNum || 1;
    items.push(`retry Step ${k} (go)`, `planning_step_rollback(step: ${k})`, 'revise plan (cplan/nplan)');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    return {
      items,
      recommended: `1. Review failure diagnostics for Step ${k} -> 2. Fix root cause and type "go" to retry Step ${k}, or roll back via planning_step_rollback(step: ${k}).`,
      alternatives: `planning_step_rollback(step: ${k}) | cplan / nplan (revise blueprint)`,
      doNotRun: 'Do not run /xplan or commit while a step is failed.'
    };
  }
  if (opts.isRolledBack || phase === 'ROLLED_BACK') {
    const k = opts.stepNum || 1;
    items.push(`re-run Step ${k} (go)`, 'revise plan (cplan/nplan)');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    return {
      items,
      recommended: `1. Verify Step ${k} prerequisites -> 2. Type "go" to re-run Step ${k} or revise via cplan/nplan.`,
      alternatives: 'cplan / nplan (revise blueprint)',
      doNotRun: 'Do not run /xplan before re-executing rolled-back steps.'
    };
  }
  if (opts.isCrossFamilyPause || phase === 'CROSS_FAMILY_PAUSE') {
    const nextDd = opts.nextDropdown || targetModel;
    items.push(`switch -> ${nextDd} + sprint`, 'go');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    return {
      items,
      recommended: `1. Switch Model Selection to "${nextDd}" -> 2. Type "sprint" (or "go") to continue.`,
      alternatives: 'go 1 (step-by-step) | /migrate (if context is heavy)',
      doNotRun: 'Do not run /xplan or /ccplan mid-sprint.'
    };
  }
  if (phase === 'XPLAN_REMEDIATE') {
    items.push('cplan', 'nplan', 'svn diff');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    return {
      items,
      recommended: '1. Stay on "Gemini 4 Neon (High)" -> 2. Author and lock the remediation blueprint via cplan / nplan, then audit with /ccplan.',
      alternatives: 'svn diff (inspect failing changes before replanning)',
      doNotRun: 'Do not commit or sync Gists until P0/P1 findings are remediated and /xplan passes.'
    };
  }
  if (opts.isPostSprint || opts.isQuickFix || phase === 'AWAITING_XPLAN' || phase === 'XPLAN_PASSED') {
    return resolvePostSprintGuidance(phase, opts, activeModel, effKb, needsMigrate);
  }
  if (opts.hasRemainingSteps) {
    items.push('go', 'go <N>', 'sprint / go all');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    return {
      items,
      recommended: '1. Review completed step output -> 2. Type "go" (1 step), "go <N>", or "sprint" to continue remaining steps.',
      alternatives: 'cplan / nplan (amend remaining steps)',
      doNotRun: 'Do not run /xplan until remaining sprint steps finish.'
    };
  }
  items.push('cplan', 'nplan', 'continue discussion');
  if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
  return {
    items,
    recommended: '1. Stay on "Gemini 4 Neon (High)" -> 2. Continue discussion or type "cplan" / "nplan" when ready to lock a blueprint.',
    alternatives: 'svn diff (review uncommitted changes)',
    doNotRun: 'Do not run /ccplan, sprint, go, or /xplan until a blueprint is locked.'
  };
}

function buildFooterExtraLines(opts, phase, recommended, needsMigrate) {
  const extras = [];
  if (opts.waveNextBanner && String(opts.waveNextBanner).trim()) {
    extras.push(String(opts.waveNextBanner).trim());
  }
  if (opts.runnersLine && String(opts.runnersLine).trim()) {
    extras.push(String(opts.runnersLine).trim());
  }
  if (opts.archiveNotice && String(opts.archiveNotice).trim()) {
    extras.push(String(opts.archiveNotice).trim());
  }
  if (opts.consequenceHint && String(opts.consequenceHint).trim()) {
    extras.push(String(opts.consequenceHint).trim());
  }
  if (needsMigrate) {
    extras.push('[MIGRATE_POLICY: STAY on current warm model for /migrate -> switch dropdown ONLY in new chat for /resume]');
  }
  const uatProfileName = (() => {
    const raw = opts.uatProfile;
    if (!raw) return '';
    if (typeof raw === 'string') return raw.trim();
    if (typeof raw === 'object') return String(raw.name || raw.profile || '').trim();
    return '';
  })();
  if (uatProfileName && (phase === 'AWAITING_XPLAN' || phase === 'XPLAN_PASSED' || opts.isPostSprint || opts.isQuickFix)) {
    extras.push(`[POST_UAT: profile=${uatProfileName} | RUN: playwright_run_auth_uat(profile: "${uatProfileName}") | Optional authenticated functional & UI/UX UAT]`);
  }
  extras.push(`[CO-PILOT_NEXT_STEP]: ${recommended}`);
  return extras.length > 0 ? `\n${extras.join('\n')}` : '';
}

function formatOperatorOptionsFooter(opts = {}) {
  const stage = String(opts.stage || 'STAGE_1_DISCUSSION').toUpperCase();
  const effBytes = Number(opts.effectiveBytes || 0);
  const needsMigrate = effBytes >= (HEAVY_HELIUM_UPSHIFT_BYTES || HEAVY_HYDROGEN_UPSHIFT_BYTES);
  const effKb = Math.round(effBytes / 1024);
  const projectName = opts.workspaceRoot ? (path.basename(path.resolve(opts.workspaceRoot)) || String(opts.workspaceRoot)) : 'workspace';
  const activeModel = opts.activeModel || 'current';
  const targetModel = opts.targetModel || 'Gemini 4 Neon (High)';
  const phase = resolveFooterPhase(stage, opts);
  const isHardStop = isHardHumanStopGate(opts.stopGate);

  const guidance = (stage === 'AWAITING_APPROVAL' || phase === 'PLAN_LOCKED' || phase === 'CCPLAN_PASSED')
    ? resolveAwaitingApprovalGuidance(phase, opts, activeModel, targetModel, effKb, needsMigrate)
    : resolveActiveOrPostGuidance(phase, opts, activeModel, targetModel, effKb, needsMigrate);

  const anirLine = isHardStop
    ? formatAnirStopGate({ gate: opts.stopGate, reason: opts.stopReason || guidance.recommended, cmd: guidance.items[0] || 'confirm', model: targetModel })
    : formatAnirNextDirective({ act: phase, model: targetModel, cmd: guidance.items[0] || 'continue', ctx: `${effKb}KB` });
  const extraBlock = buildFooterExtraLines(opts, phase, guidance.recommended, needsMigrate);
  const header = `[NEXT_STEP_GUIDE | Project: ${projectName} | Phase: ${phase} | Model: ${activeModel} -> ${targetModel} | Context: ${effKb}KB]`;
  const opLine = `[OPERATOR_OPTIONS: ${isHardStop ? guidance.items.join(' | ') : (guidance.items[0] || 'continue')}]`;
  if (isHardStop || opts.verboseMenu) {
    return `\n${header}\n${anirLine}\n- RECOMMENDED: ${guidance.recommended}\n- ALTERNATIVES: ${guidance.alternatives}\n- DO_NOT_RUN: ${guidance.doNotRun}${extraBlock}\n${opLine}`;
  }
  const compatDoNotRun = (!opts.compact && (phase === 'PLAN_LOCKED' || phase === 'CCPLAN_PASSED')) ? `\n- DO_NOT_RUN: ${guidance.doNotRun}` : '';
  return `\n${header}\n${anirLine}${compatDoNotRun}${extraBlock}\n${opLine}`;
}

module.exports = {
  formatOperatorOptionsFooter
};
