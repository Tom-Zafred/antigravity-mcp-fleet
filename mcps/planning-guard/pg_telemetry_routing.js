/**
 * planning-guard v7.0.1 - L1 Telemetry Model Routing & Flight Deck HUD (pg_telemetry_routing.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports strictly from ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  MODEL_TIER_DROPDOWN_MAP,
  SERVER_VERSION
} = require('./pg_state');

function classifyStepModelTier(stepText, profile = 'helium') {
  const s = String(stepText || '');
  const explicitM = s.match(/\[?\bMODEL:\s*(NEON_HIGH|NEON_XHIGH|NEON|HELIUM_XHIGH|HELIUM_EXTRA|HELIUM_HIGH|HELIUM|HYDROGEN_XHIGH|HYDROGEN_HIGH|HYDROGEN|ARGON_HIGH|CARBON_MEDIUM|ARGON_MEDIUM|FLASH_HIGH|FLASH_MEDIUM)\b\]?/i);
  if (explicitM) {
    const tag = explicitM[1].toUpperCase();
    if (tag === 'NEON_HIGH' || tag === 'NEON_XHIGH' || tag === 'NEON') return 'NEON_HIGH';
    if (tag === 'HELIUM_XHIGH' || tag === 'HELIUM_EXTRA' || tag === 'HYDROGEN_XHIGH' || tag === 'ARGON_HIGH' || tag === 'CARBON_MEDIUM') return 'HELIUM_XHIGH';
    return 'HELIUM_HIGH';
  }
  const normProf = String(profile || '').trim().toLowerCase();
  if (normProf === 'neon_high') {
    return 'NEON_HIGH';
  }
  if (normProf === 'helium_xhigh') {
    return 'HELIUM_XHIGH';
  }
  const sanitized = s.replace(/\b(?:security\.html?|schema\.org)\b/gi, '');
  if (/(?:\bserver\.js\b|\.cs\b|\.ashx\b|\.sql\b|\bzpl\b|\bcollation\b|\bobfuscat|\bencrypt|\bcrypto\b|\bhmac\b|\bcompiler\b|\bbytecode\b|\bplaywright\b|\be2e\b|\bdeploy|\bftp\b|\brollback\b|\bdeadlock\b|\bsecurity\b(?!\.(?:html?|css|md|txt|png|svg)\b)|\bschema\b(?!\.(?:org|html?|css|md|txt)\b)|\bmigration\b|\blicens|\bauth\b|\bstate[-_ ]?machine\b)/i.test(sanitized)) {
    return 'HELIUM_XHIGH';
  }
  return 'HELIUM_HIGH';
}

function buildModelPhases(steps, profile = 'helium') {
  const phases = [];
  if (!Array.isArray(steps) || steps.length === 0) return phases;
  for (let i = 0; i < steps.length; i++) {
    const stepNum = i + 1;
    const tier = classifyStepModelTier(steps[i], profile);
    const meta = MODEL_TIER_DROPDOWN_MAP[tier] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH;
    const prev = phases[phases.length - 1];
    if (prev && prev.tier === tier) {
      prev.endStep = stepNum;
      prev.stepNums.push(stepNum);
    } else {
      phases.push({
        phaseIndex: phases.length + 1,
        tier,
        startStep: stepNum,
        endStep: stepNum,
        stepNums: [stepNum],
        primaryDropdown: meta.primaryDropdown,
        secondaryDropdown: meta.secondaryDropdown
      });
    }
  }
  return phases;
}

function analyzeModelPhaseTransitions(steps, profile = 'helium') {
  const phases = buildModelPhases(steps, profile);
  const tierCounts = new Map();
  for (const ph of phases) {
    tierCounts.set(ph.tier, (tierCounts.get(ph.tier) || 0) + 1);
  }
  const repeatedTiers = [];
  for (const [tier, count] of tierCounts.entries()) {
    if (count > 1) repeatedTiers.push(tier);
  }
  return {
    phases,
    phaseTransitions: phases.length > 0 ? phases.length - 1 : 0,
    hasPingPong: repeatedTiers.length > 0,
    repeatedTiers
  };
}

function evaluatePlannerComplexityRubric({ waveCount = 1, layerCount = 1, highRiskDomain = false, xplanPass = 0 } = {}) {
  const triggers = [];
  if (Number(waveCount) >= 3) triggers.push('wave_program>=3W');
  if (Number(layerCount) >= 3) triggers.push('layers>=3');
  if (Boolean(highRiskDomain)) triggers.push('high_risk_domain');
  if (Number(xplanPass) >= 2) triggers.push('xplan_pass>=2');
  const useCarbon = triggers.length >= 2;
  return {
    recommendedModel: useCarbon ? 'Gemini 4 Carbon (High)' : 'Gemini 4 Neon (High)',
    tier: useCarbon ? 'ARCHITECT_CARBON' : 'DEFAULT_NEON',
    triggerCount: triggers.length,
    triggers
  };
}

function evaluatePlannerModelCompatibility(telemetry) {
  const tel = telemetry || { rawLabel: null, modelFamily: 'unknown', effortTier: 'unknown' };
  if (!tel || tel.modelFamily === 'unknown') {
    return { ok: true, bypassedUnknown: true, code: null, actualLabel: (tel && tel.rawLabel) || 'unknown' };
  }
  const isAllowedNeon = Boolean(tel.isNeon && (tel.effortTier === 'high' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown'));
  const isAllowedCarbon = Boolean(tel.isCarbon && (tel.effortTier === 'high' || tel.effortTier === 'medium' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown'));
  const ok = isAllowedNeon || isAllowedCarbon;
  return {
    ok,
    code: ok ? null : 'BLOCKED_BY_PLANNER_MODEL_SENTRY',
    expectedPrimary: 'Gemini 4 Neon (High)',
    expectedSecondary: 'Gemini 4 Carbon (High / Medium) or Gemini 4 Neon (XHigh)',
    actualLabel: tel.rawLabel || 'unknown'
  };
}

function evaluateNonCarbonStepTier(tier, tel, opts = {}) {
  let ok = false;
  let code = null;
  let eofEscapeHatch = false;
  if (tier === 'NEON_HIGH') {
    ok = Boolean(tel.isNeon && (tel.effortTier === 'high' || tel.effortTier === 'unknown'));
    if (!ok) {
      const recentEof = Number((opts && opts.recentEofCount) || 0);
      if (recentEof >= 2 && tel.isHelium && !tel.isRetiredModel && !tel.isLowEffort && (tel.effortTier === 'high' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown')) {
        ok = true;
        eofEscapeHatch = true;
      } else if (tel.isNeon && tel.effortTier === 'xhigh') {
        code = 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY';
      } else if (tel.isRetiredModel || tel.isLowEffort || tel.effortTier === 'medium') {
        code = 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
      } else {
        code = 'BLOCKED_BY_STEP_MODEL_SENTRY';
      }
    }
  } else if (tier === 'HELIUM_XHIGH') {
    ok = Boolean(tel.isHelium && (tel.effortTier === 'xhigh' || tel.effortTier === 'unknown'));
    if (!ok) {
      if (tel.isHelium && tel.effortTier === 'high') code = 'BLOCKED_BY_STEP_EFFORT_UNDERPROVISION';
      else if (tel.isNeon) code = 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY';
      else if (tel.isRetiredModel || tel.isLowEffort || tel.effortTier === 'medium') code = 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
      else code = 'BLOCKED_BY_STEP_MODEL_SENTRY';
    }
  } else {
    // Strict exact-effort enforcement for HELIUM_HIGH steps
    ok = Boolean(tel.isHelium && (tel.effortTier === 'high' || tel.effortTier === 'unknown'));
    if (!ok) {
      if (tel.isHelium && tel.effortTier === 'xhigh') code = 'BLOCKED_BY_STEP_EFFORT_OVERPROVISION';
      else if (tel.isNeon) code = 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY';
      else if (tel.isRetiredModel || tel.isLowEffort || tel.effortTier === 'medium') code = 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
      else code = 'BLOCKED_BY_STEP_MODEL_SENTRY';
    }
  }
  return { ok, code, eofEscapeHatch };
}

function evaluateStepModelCompatibility(requiredTier, telemetry, opts = {}) {
  let tier = String(requiredTier || 'HELIUM_HIGH').toUpperCase();
  if (tier === 'HELIUM_EXTRA' || tier === 'HYDROGEN_XHIGH' || tier === 'ARGON_HIGH' || tier === 'CARBON_MEDIUM') tier = 'HELIUM_XHIGH';
  else if (tier !== 'NEON_HIGH' && tier !== 'HELIUM_XHIGH') tier = 'HELIUM_HIGH';
  const meta = MODEL_TIER_DROPDOWN_MAP[tier] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH;
  const tel = telemetry || { rawLabel: null, modelFamily: 'unknown', effortTier: 'unknown' };
  if (!tel || tel.modelFamily === 'unknown') {
    return {
      ok: true,
      bypassedUnknown: true,
      code: null,
      eofEscapeHatch: false,
      requiredTier: tier,
      expectedPrimary: meta.primaryDropdown,
      expectedSecondary: meta.secondaryDropdown,
      actualLabel: (tel && tel.rawLabel) || 'unknown'
    };
  }
  // Unconditionally hard-block Carbon in ALL Stage 2 execution steps (never EOF-exempt)
  if (tel.isCarbon) {
    return {
      ok: false,
      code: 'BLOCKED_BY_CARBON_IN_EXECUTION_SENTRY',
      eofEscapeHatch: false,
      advisoryStepUpgrade: false,
      requiredTier: tier,
      expectedPrimary: meta.primaryDropdown,
      expectedSecondary: meta.secondaryDropdown,
      actualLabel: tel.rawLabel || 'unknown'
    };
  }
  const { ok, code, eofEscapeHatch } = evaluateNonCarbonStepTier(tier, tel, opts);
  return {
    ok: Boolean(ok),
    code,
    eofEscapeHatch,
    advisoryStepUpgrade: false,
    requiredTier: tier,
    expectedPrimary: meta.primaryDropdown,
    expectedSecondary: meta.secondaryDropdown,
    actualLabel: tel.rawLabel || 'unknown'
  };
}

function formatFlightDeckHud({ phases = [], activeStepNum = 1, bloat = null, telemetry = null, actionCmd = '', compact = false } = {}) {
  const activePhase = phases.find(p => p.stepNums && p.stepNums.includes(activeStepNum)) || phases[0] || {
    phaseIndex: 1,
    tier: 'HELIUM_HIGH',
    startStep: 1,
    endStep: 1,
    stepNums: [1],
    primaryDropdown: MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH.primaryDropdown,
    secondaryDropdown: MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH.secondaryDropdown
  };
  const phaseSchedule = phases.length > 0
    ? phases.map(p => `P${p.phaseIndex}(S${p.startStep}${p.endStep > p.startStep ? '-S' + p.endStep : ''}):${p.tier}`).join(' -> ')
    : `P1(S1):${activePhase.tier}`;
  const effBytes = (bloat && bloat.effectiveBytes) || 0;
  const effKb = Math.round(effBytes / 1024);
  const alreadyOnTarget = Boolean(
    activePhase.tier === 'NEON_HIGH' &&
    telemetry && telemetry.isNeon && telemetry.effortTier !== 'xhigh'
  );
  const nextDirective = actionCmd || (alreadyOnTarget
    ? `Stay on "${activePhase.primaryDropdown}", then type "go" or "go ${activePhase.stepNums.length}".`
    : `Select "${activePhase.primaryDropdown}", then type "go" or "go ${activePhase.stepNums.length}".`);
  if (compact) {
    return `[HUD | FLIGHT_DECK v${SERVER_VERSION} | ACTIVE_MODEL: ${(telemetry && telemetry.rawLabel) || 'Unspecified'} | TARGET_STEP: S${activeStepNum} (${activePhase.tier}) | Volume=${effKb}KB | ${phaseSchedule} | NEXT: ${nextDirective}]`;
  }
  return [
    `[HUD | FLIGHT_DECK v${SERVER_VERSION} | ACTIVE_MODEL: ${(telemetry && telemetry.rawLabel) || 'Unspecified'} | TARGET_STEP: S${activeStepNum} (${activePhase.tier})]`,
    `[HUD_PHASES]: ${phaseSchedule}`,
    `[HUD_CONTEXT]: Volume=${effKb}KB | Reads=${(bloat && bloat.parentReadFileCalls) || 0} | Turns=${(bloat && bloat.plannerTurns) || 0} | ADVISORY_ONLY`,
    `[HUD_NEXT_ACTION]: ${nextDirective}`
  ].join('\n');
}

module.exports = {
  classifyStepModelTier,
  buildModelPhases,
  analyzeModelPhaseTransitions,
  evaluatePlannerComplexityRubric,
  evaluatePlannerModelCompatibility,
  evaluateStepModelCompatibility,
  formatFlightDeckHud
};
