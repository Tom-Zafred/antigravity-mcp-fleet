/**
 * planning-guard v7.0.1 - L0 State Constants, Regexes & Timing Helpers (pg_state_constants.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');

const SERVER_VERSION = '7.0.1';

const USER_HOME = process.env.USERPROFILE || process.env.HOME || '';

const PLANNING_GUARD_HOME_DIR = (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim())
  ? path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim())
  : (USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard') : '');

const WORKSPACE_STATES_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'workspaces') : '';

const MANIFESTS_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'manifests') : '';

const RUNNERS_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'runners') : '';

const WAVE_MANIFESTS_DIR = MANIFESTS_DIR ? path.join(MANIFESTS_DIR, 'waves') : '';

const PROGRAMS_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'programs') : '';

const PLANS_DB_FILE = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'plans.db') : '';

const RECEIPTS_FILE = (process.env.PLANNING_GUARD_RECEIPTS_FILE && process.env.PLANNING_GUARD_RECEIPTS_FILE.trim())
  ? path.resolve(process.env.PLANNING_GUARD_RECEIPTS_FILE.trim())
  : (USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'spine', 'execution_receipts.json') : '');

const AWAITING_APPROVAL_GUARD_TTL_MS = 10 * 60 * 1000;

const PATCH_SLICE_MAX_LINES = 200;

const MAX_AMENDMENTS_PER_SPRINT = 3;

const MAX_AMENDED_FILES_PER_SPRINT = 3;

const CONTEXT_RADAR_WARN_BYTES = 150 * 1024;

const NEON_CONTEXT_RADAR_WARN_BYTES = 120 * 1024;

const CONTEXT_RADAR_PAUSE_BYTES = 210 * 1024;

const BLUEPRINT_WARN_BYTES = 16 * 1024;

const BLUEPRINT_WARN_STEPS = 8;

const NEXT_STEP_CONTEXT_MAX_BYTES = 7168;

const NEXT_STEP_CONTEXT_MAX_LINES = 60;

const SYNTHETIC_HOOK_REGEX = /\b(?:auto-approved|review\s+policy|stop\s+hook|system(?:_message)?|automated|synthetic|undefined|policy|hook)\b/i;

const ANIR_PLAN_VERSION = '4.1';

const ANIR_PLAN_HEADER_REGEX = /\[ANIR_PLAN(?:\s+v(?:2\.[012]|3\.0|4\.[012]|5\.0)|[^\]]*\bVER:\s*(?:4\.[012]|5\.0))?\b[^\]]*\]/i;

const CPLAN_COMMAND_REGEX = /\b(?:cplan|nplan|fplan|aplan)\b/i;

const EXPLICIT_NEON_PROFILE_REGEX = /\b(?:nplan|cplan\s+(?:--)?neon(?:[_-]?high)?|(?:build|rebuild|make|use|switch|run|lock|plan|keep)\b[^\r\n]{0,40}\b(?:for\s+|on\s+|with\s+|to\s+)?neon(?:\s*(?:high|_high|-high))?)\b/i;

const QUICK_FIX_LEADING_FLAG_REGEX = /(?:^|\r?\n)\s*(?:--fix|qfix|quick[-_ ]?fix)(?:\s|$|[:;\-,.])/i;

const QUICK_FIX_EXPLICIT_FLAG_REGEX = /(?:^|\r?\n)\s*(?:--fix|qfix|quick[-_ ]?fix)(?:\s|$|[:;\-,.])|(?<!(?:--|\b(?:eslint|stylelint|prettier|ruff|biome|clippy|audit|lint|check)))\s--fix\s*$/i;

const QUICK_FIX_NATURAL_FIX_REGEX = /^\s*(?:@\[Quote[^\]]*\]\s*)*fix(?:\s+(?:this|it|these|them|nits|above))?\s*[.!]?\s*$/i;

const QUICK_FIX_TRAILING_CLI_LINE_REGEX = /(?:^|\r?\n)[^\r\n]*(?:\b(?:eslint|stylelint|prettier|ruff|biome|clippy|oxlint|markdownlint)\b(?!\.(?!exe\b|cmd\b|bat\b|ps1\b)[A-Za-z0-9_-])|\b(?:npm|pnpm|yarn|bun|npx|cargo)\s+(?:run\s+)?(?:audit|lint|check)\b)[^\r\n]*\s--fix\s*$/i;

const QUICK_FIX_QUESTION_MARK_REGEX = /\?/;

const QUICK_FIX_PLAN_CMD_REGEX = /(?:^|\r?\n)\s*(?:\/?(?:cplan|nplan|ccplan|xplan|fplan|aplan))\b/i;

const QUICK_FIX_DESTRUCTIVE_REGEX = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+[^\s;]+\s+DROP\s+COLUMN|DELETE\s+FROM\s+[A-Za-z0-9_.\[\]]+\s*(?:;|$|\r|\n)|git\s+push\s+(?:--force|-f)\b|rm\s+-(?:rf|fr)\b|(?:Remove-Item|ri|rm|rmdir|del|erase|rd)\b[^\r\n]*(?:(?:--recursive|-(?:Recurse|r))\b[^\r\n]*(?:--force|-(?:Force|fo|f))\b|(?:--force|-(?:Force|fo|f))\b[^\r\n]*(?:--recursive|-(?:Recurse|r))\b)|(?<![\/:\\])(?:rmdir|rd)\b(?:(?:\/[a-z])+\/s(?:\b|(?=\/))|\/s(?:\b|(?=\/))|[^\r\n]*\s(?:\/[a-z])*\/s(?:\b|(?=\/)))|(?<![\/:\\])(?:del|erase)\b(?:(?:\/[a-z])*\/s(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\/[a-z])*\/s(?:\b|(?=\/))|(?:\/[a-z])*\/s(?:\b|(?=\/))[^\r\n]*\s(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\b|(?=\/))[^\r\n]*\s(?:\/[a-z])*\/s(?:\b|(?=\/))|[^\r\n]*\s(?:(?:\/[a-z])*\/s(?:\b|(?=\/))[^\r\n]*(?:\s|(?<=\/[a-z]))(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\b|(?=\/))[^\r\n]*(?:\s|(?<=\/[a-z]))(?:\/[a-z])*\/s(?:\b|(?=\/)))))/i;

const QUICK_FIX_COMMIT_ACTION_REGEX = /\bsvn\s+(?:commit|ci)\b/i;

const QUICK_FIX_GIST_APPLY_REGEX = /--apply\b/i;

const QUICK_FIX_USER_COMMIT_INTENT_REGEX = /\b(?:commit|commited|committed|svn\s+(?:commit|ci)|check[\s-]?in)\b/i;

const QUICK_FIX_USER_SYNC_INTENT_REGEX = /\b(?:sync|synchronise|synchronize|publish|push)\b[\s\S]{0,60}\b(?:gist|gists|github|profile)\b|\b(?:gist|gists|github)\b[\s\S]{0,60}\b(?:sync|synchronise|synchronize|publish|push)\b/i;

const QUICK_FIX_MAX_SOURCE_FILES = 5;

const QUICK_FIX_MINIFIED_FILE_REGEX = /(?:\.min|-mini)\.(?:js|css)$/i;

const BLOAT_THRESHOLD_BYTES = 350 * 1024;

const STAGE1_READ_SENTRY_LIMIT = 15;

const NEON_SNIPER_TURN_LIMIT = 16;

const HEAVY_HELIUM_UPSHIFT_BYTES = 160 * 1024;
const HEAVY_HYDROGEN_UPSHIFT_BYTES = HEAVY_HELIUM_UPSHIFT_BYTES;

const DB_ERROR_SIGNATURE_REGEX = /(?:\bMsg\s+\d{2,5}\b[^\n]*\bLevel\s+\d+|\bSqlException\b|\bSQLException\b|\bSQLSTATE\[|\bORA-\d{4,5}\b|Invalid\s+(?:column|object)\s+name\b|Cannot\s+resolve\s+the\s+collation\s+conflict|String\s+or\s+binary\s+data\s+would\s+be\s+truncated|(?:FOREIGN|UNIQUE|PRIMARY|CHECK)\s+KEY\s+constraint|Incorrect\s+syntax\s+near\b|expects\s+parameter\b|Procedure\s+or\s+function\b|\bDeadlock\b|table_update\.sql|sp_update\.sql|\bDBUpdate\b)/i;

const MODEL_TIER_DROPDOWN_MAP = {
  NEON_HIGH: {
    primaryDropdown: 'Gemini 4 Neon (High)',
    secondaryDropdown: 'Gemini 4 Neon (High)'
  },
  HELIUM_XHIGH: {
    primaryDropdown: 'Gemini Helium (Extra)',
    secondaryDropdown: 'Gemini Helium (Extra)'
  },
  HELIUM_HIGH: {
    primaryDropdown: 'Gemini Helium (High)',
    secondaryDropdown: 'Gemini Helium (High)'
  },
  HYDROGEN_XHIGH: {
    primaryDropdown: 'Gemini Helium (Extra)',
    secondaryDropdown: 'Gemini Helium (Extra)'
  },
  HYDROGEN_HIGH: {
    primaryDropdown: 'Gemini Helium (High)',
    secondaryDropdown: 'Gemini Helium (High)'
  }
};

const SINGLE_STEP_REGEX = /^(?:go|proceed|execute|step|next|next\s+step|step\s+\d+|go\s+step\s+\d+|proceed\s+step\s+\d+|run\s+step\s+\d+|execute\s+step\s+\d+)$/i;

const BOUNDED_SPRINT_REGEX = /^(?:go|proceed|execute|run|sprint|next)\s+(\d+)(?:\s+steps?)?$/i;

const BATCH_REGEX = /^(?:go\s+all|proceed\s+all|execute\s+all|run\s+all|all|sprint|sprint\s+all|go\s+all\s+steps|proceed\s+all\s+steps|execute\s+all\s+steps|run\s+all\s+steps)$/i;

const UNVERIFIED_PLACEBO_REGEX = /\b(?:todo|fixme|will\s+test\s+later|untested|skipped\s+(?:test|verification)|not\s+yet\s+tested)\b/i;

const ROOT_SENSITIVE_CONFIG_REGEX = /^\.(?:env|governance|arc-contract|auth-policy)(?:\.[a-zA-Z0-9_-]+)?$/i;

const ROOT_MANIFEST_LOCKFILE_REGEX = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|packages\.config|[^\/\\]+\.csproj)$/i;

const PROSE_TEST_CLAIM_REGEX = /\b(?:\d+\s*\/\s*\d+(?:\s+[a-z0-9_&-]+){0,4}\s+(?:gates?|tests?|checks?|assertions?|suites?|pillars?)\s+pass(?:ed|ing)?|all\s+(?:\d+\s+)?(?:[a-z0-9_&-]+\s+){0,3}(?:tests?|gates?|suites?|assertions?|pillars?)\s+pass(?:ed|ing)?|verified_pass|exit\s+code\s+0|100%\s+(?:gate|test)\s+pass)\b/i;

const RESOLVED_BRAIN_DIR = (() => {
  let brainDir = path.join(USER_HOME, '.gemini', 'antigravity', 'brain');
  const appDataRoaming = process.env.APPDATA || (process.platform === 'win32' ? path.join(USER_HOME, 'AppData', 'Roaming') : '');
  const wslDistroJson = appDataRoaming ? path.join(appDataRoaming, 'Antigravity', 'wsl-distro.json') : '';
  if (wslDistroJson && fs.existsSync(wslDistroJson)) {
    try {
      const distroInfo = JSON.parse(fs.readFileSync(wslDistroJson, 'utf-8'));
      if (distroInfo && distroInfo.distro) {
        const wslBrain = `\\\\wsl$\\${distroInfo.distro}\\home\\${distroInfo.user || ''}\\.gemini\\antigravity\\brain`;
        if (fs.existsSync(wslBrain)) {
          brainDir = wslBrain;
        }
      }
    } catch (err) { void err; }
  }
  return brainDir;
})();

const sleepSharedBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepMsNonSpinning(ms) {
  try {
    Atomics.wait(sleepSharedBuf, 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

module.exports = {
  SERVER_VERSION,
  USER_HOME,
  PLANNING_GUARD_HOME_DIR,
  WORKSPACE_STATES_DIR,
  MANIFESTS_DIR,
  RUNNERS_DIR,
  WAVE_MANIFESTS_DIR,
  PROGRAMS_DIR,
  PLANS_DB_FILE,
  RECEIPTS_FILE,
  AWAITING_APPROVAL_GUARD_TTL_MS,
  PATCH_SLICE_MAX_LINES,
  MAX_AMENDMENTS_PER_SPRINT,
  MAX_AMENDED_FILES_PER_SPRINT,
  CONTEXT_RADAR_WARN_BYTES,
  NEON_CONTEXT_RADAR_WARN_BYTES,
  CONTEXT_RADAR_PAUSE_BYTES,
  BLUEPRINT_WARN_BYTES,
  BLUEPRINT_WARN_STEPS,
  NEXT_STEP_CONTEXT_MAX_BYTES,
  NEXT_STEP_CONTEXT_MAX_LINES,
  SYNTHETIC_HOOK_REGEX,
  ANIR_PLAN_VERSION,
  ANIR_PLAN_HEADER_REGEX,
  CPLAN_COMMAND_REGEX,
  EXPLICIT_NEON_PROFILE_REGEX,
  QUICK_FIX_LEADING_FLAG_REGEX,
  QUICK_FIX_EXPLICIT_FLAG_REGEX,
  QUICK_FIX_NATURAL_FIX_REGEX,
  QUICK_FIX_TRAILING_CLI_LINE_REGEX,
  QUICK_FIX_QUESTION_MARK_REGEX,
  QUICK_FIX_PLAN_CMD_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_COMMIT_ACTION_REGEX,
  QUICK_FIX_GIST_APPLY_REGEX,
  QUICK_FIX_USER_COMMIT_INTENT_REGEX,
  QUICK_FIX_USER_SYNC_INTENT_REGEX,
  QUICK_FIX_MAX_SOURCE_FILES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  BLOAT_THRESHOLD_BYTES,
  STAGE1_READ_SENTRY_LIMIT,
  NEON_SNIPER_TURN_LIMIT,
  HEAVY_HELIUM_UPSHIFT_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  DB_ERROR_SIGNATURE_REGEX,
  MODEL_TIER_DROPDOWN_MAP,
  SINGLE_STEP_REGEX,
  BOUNDED_SPRINT_REGEX,
  BATCH_REGEX,
  UNVERIFIED_PLACEBO_REGEX,
  ROOT_SENSITIVE_CONFIG_REGEX,
  ROOT_MANIFEST_LOCKFILE_REGEX,
  PROSE_TEST_CLAIM_REGEX,
  RESOLVED_BRAIN_DIR,
  sleepSharedBuf,
  sleepMsNonSpinning
};
