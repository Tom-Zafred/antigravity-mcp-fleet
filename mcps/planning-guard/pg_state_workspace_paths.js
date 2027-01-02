/**
 * planning-guard v7.0.1 - L0 Workspace, Transcript & Plan Path Resolver (pg_state_workspace_paths.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + pg_state_constants + pg_state_bridges)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  WORKSPACE_STATES_DIR,
  RESOLVED_BRAIN_DIR,
  normFsKey,
  resolveCanonicalPath,
  tryResolveCanonicalPath,
  isPathStrictlyInsideRoot,
  isProtectedGovernancePath,
  getAllowedPlanArtifactRoots,
  assertPlanArtifactPathAllowed
} = require('./pg_state_constants');
const { getSqliteBridges, normalizeLaneId, isIdeBinaryDirectory } = require('./pg_state_bridges');

let cachedTranscriptPath = null;
let cachedTranscriptResolvedAt = 0;
let lastKnownRealWorkspaceRoot = null;

function resolveActiveTranscriptPath(conversationId) {
  const brainDir = RESOLVED_BRAIN_DIR;

  if (conversationId) {
    const candidate = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(candidate)) return candidate;
  }

  const now = Date.now();
  if (cachedTranscriptPath && (now - cachedTranscriptResolvedAt < 15000) && fs.existsSync(cachedTranscriptPath)) {
    return cachedTranscriptPath;
  }

  try {
    if (fs.existsSync(brainDir)) {
      const dirs = fs.readdirSync(brainDir);
      let latestPath = null;
      let latestMtime = 0;
      for (const d of dirs) {
        const p = path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          if (fs.existsSync(p)) {
            const stat = fs.statSync(p);
            if (stat.mtimeMs > latestMtime) {
              latestMtime = stat.mtimeMs;
              latestPath = p;
            }
          }
        } catch (err) { void err; }
      }
      if (latestPath) {
        cachedTranscriptPath = latestPath;
        cachedTranscriptResolvedAt = now;
      }
      return latestPath;
    }
  } catch (err) { void err; }
  return null;
}

function findVcsRootUpwards(startPath) {
  if (!startPath || typeof startPath !== 'string') return null;
  try {
    let curr = path.resolve(startPath);
    if (fs.existsSync(curr) && fs.statSync(curr).isFile()) {
      curr = path.dirname(curr);
    }
    for (let depth = 0; depth < 12; depth++) {
      if (fs.existsSync(path.join(curr, '.svn')) || fs.existsSync(path.join(curr, '.git'))) {
        return curr;
      }
      const parent = path.dirname(curr);
      if (!parent || parent === curr) break;
      curr = parent;
    }
  } catch (err) { void err; }
  return null;
}

function resolveFallbackWorkspaceRoot(args, cwd) {
  const candidateFile = args.target_file || args.file_path || args.path || args.plan_path || '';
  if (candidateFile && !/\.gemini[\\\/]antigravity[\\\/]brain/i.test(candidateFile)) {
    const vcsRoot = findVcsRootUpwards(candidateFile);
    if (vcsRoot) {
      lastKnownRealWorkspaceRoot = vcsRoot;
      return vcsRoot;
    }
  }

  const envWs = process.env.ANTIGRAVITY_WORKSPACE || process.env.WORKSPACE_FOLDER || process.env.VSCODE_CWD;
  if (envWs && fs.existsSync(envWs)) {
    return path.resolve(envWs);
  }

  if (lastKnownRealWorkspaceRoot && fs.existsSync(lastKnownRealWorkspaceRoot)) {
    return lastKnownRealWorkspaceRoot;
  }

  // LB-4 Stage 3: Inspect active transcript for Active Workspaces / Cwd (Priority)
  try {
    const tp = resolveActiveTranscriptPath(args.conversation_id);
    if (tp && fs.existsSync(tp)) {
      const head = fs.readFileSync(tp, 'utf8').slice(0, 32768);
      const m = head.match(/Active Workspaces:\s*[\r\n]+-\s*([^\r\n"<]+)/i) || head.match(/"Cwd"\s*:\s*"([^"]+)"/);
      if (m && m[1]) {
        const cand = path.resolve(m[1].trim().replace(/\\\\/g, '\\'));
        if (!isIdeBinaryDirectory(cand) && fs.existsSync(cand)) {
          return (lastKnownRealWorkspaceRoot = cand);
        }
      }
    }
  } catch (err) { void err; }

  // LB-4: Resolve latest non-IDE, non-mock workspace directly from SQLite workspace_state
  try {
    const latestResolver = getSqliteBridges().latestWorkspaceResolver;
    if (typeof latestResolver === 'function') {
      const sqlRoot = latestResolver({ excludeMock: true, excludeIdeBinary: true });
      if (sqlRoot && !isIdeBinaryDirectory(sqlRoot) && !/__mock/i.test(sqlRoot) && fs.existsSync(sqlRoot)) {
        return (lastKnownRealWorkspaceRoot = path.resolve(sqlRoot));
      }
    }
  } catch (err) { void err; }

  return cwd;
}

function resolveDefaultWorkspaceRoot(argsOrPath) {
  if (typeof argsOrPath === 'string' && argsOrPath.trim()) {
    const resolved = path.resolve(argsOrPath.trim());
    if (!isIdeBinaryDirectory(resolved) && fs.existsSync(resolved)) {
      lastKnownRealWorkspaceRoot = resolved;
    }
    return resolved;
  }

  const args = (argsOrPath && typeof argsOrPath === 'object') ? argsOrPath : {};
  const explicitWs = args.workspace_path || args.workspace_root || args.workspace || args.target_dir || args.cwd;
  if (typeof explicitWs === 'string' && explicitWs.trim()) {
    const resolved = path.resolve(explicitWs.trim());
    if (!isIdeBinaryDirectory(resolved) && fs.existsSync(resolved)) {
      lastKnownRealWorkspaceRoot = resolved;
    }
    return resolved;
  }

  if (global.__PLANNING_GUARD_TEST_CLIENT__) {
    return path.join(os.tmpdir(), '__mock_planning_guard_test_client_ws__');
  }

  const cwd = process.cwd();
  if (!isIdeBinaryDirectory(cwd)) {
    return cwd;
  }

  return resolveFallbackWorkspaceRoot(args, cwd);
}

function resolveWorkspaceStateFile(argsOrPath) {
  const root = resolveDefaultWorkspaceRoot(argsOrPath);
  const normalized = root.toLowerCase().replace(/\\/g, '/');
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 16);
  const args = (argsOrPath && typeof argsOrPath === 'object' && !Array.isArray(argsOrPath)) ? argsOrPath : {};

  let laneId = 'default';
  const explicitLane = args.lane || args.lane_id || args.channel_name;
  const laneResolver = getSqliteBridges().laneResolver;
  if (typeof explicitLane === 'string' && explicitLane.trim()) {
    laneId = normalizeLaneId(explicitLane);
  } else if (typeof laneResolver === 'function') {
    let convId = args.conversation_id ? String(args.conversation_id).trim() : '';
    if (!convId && typeof args.transcript_path === 'string' && args.transcript_path.trim()) {
      const uuidMatch = args.transcript_path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (uuidMatch) convId = uuidMatch[1];
    }
    if (!convId && typeof args.plan_path === 'string' && args.plan_path.trim()) {
      const planUuidMatch = args.plan_path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (planUuidMatch) convId = planUuidMatch[1];
    }
    if (convId) {
      try {
        const res = laneResolver(convId, root);
        if (typeof res === 'string' && res.trim()) {
          laneId = normalizeLaneId(res);
        } else if (res && typeof res === 'object' && res.found && res.isActive !== false && res.laneId) {
          laneId = normalizeLaneId(res.laneId);
        }
      } catch (err) { void err; }
    }
  }

  const partitionKey = laneId === 'default' ? hash : `${hash}--${laneId}`;

  if (WORKSPACE_STATES_DIR) {
    try {
      if (!fs.existsSync(WORKSPACE_STATES_DIR)) {
        fs.mkdirSync(WORKSPACE_STATES_DIR, { recursive: true });
      }
      return {
        filePath: path.join(WORKSPACE_STATES_DIR, `workspace-${partitionKey}.json`),
        workspaceRoot: root,
        hash,
        laneId,
        partitionKey
      };
    } catch (err) {
      void err; // Fallback to local directory
    }
  }

  return {
    filePath: path.join(__dirname, laneId === 'default' ? 'state.json' : `state--${laneId}.json`),
    workspaceRoot: root,
    hash: 'global',
    laneId,
    partitionKey: laneId === 'default' ? 'global' : `global--${laneId}`
  };
}

function harvestBlastRadiusFiles(steps, planPath, explicitFiles, workspaceRoot) {
  const harvested = new Set();
  if (Array.isArray(explicitFiles)) {
    for (const f of explicitFiles) {
      if (typeof f === 'string' && f.trim()) {
        harvested.add(f.trim().replace(/\\/g, '/'));
      }
    }
  }

  const wsExists = workspaceRoot && fs.existsSync(workspaceRoot);
  const candidateTexts = [...(Array.isArray(steps) ? steps : [])];
  if (planPath && typeof planPath === 'string' && fs.existsSync(planPath)) {
    try {
      candidateTexts.push(fs.readFileSync(planPath, 'utf-8'));
    } catch (err) { void err; }
  }

  const tokenRegex = /(?:file:\/\/\/([A-Za-z]:\/[^\s)"'`#]+|\/[^\s)"'`#]+)|`([A-Za-z0-9_.\-\/\\]+\.[A-Za-z0-9]{1,8})`)/g;
  const replaceBlockRx = /^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm;
  const specSegRx = /\|\s*(?:SPEC|ANCHOR)\s*[:=][\s\S]*?(?=\s*\|\s*(?:SPEC|ANCHOR|SHA256|TARGET_START|TARGET_END|FILE|MODEL|VERIFY|ASSERT|ALLOW_LARGE_REFACTOR|STATUS|CONTRACT|HYGIENE|SWEEP|NO_COLLISION|POST_CHECK|DEPS)\s*[:=\]|]|\s*;;|\s*\](?=\s*\[|\s*$)|$)/gi;
  for (const text of candidateTexts) {
    if (typeof text !== 'string') continue;
    const sanitisedText = text.replace(replaceBlockRx, '').split(/\r?\n/).map((line) => (
      /(?:\[OP_[0-9.]+|\bOP_[0-9.]+\s*:|\[ISA_OP\|)/i.test(line) ? line.replace(specSegRx, '') : line
    )).join('\n');
    tokenRegex.lastIndex = 0;
    let m;
    while ((m = tokenRegex.exec(sanitisedText)) !== null) {
      const rawCandidate = (m[1] || m[2] || '').trim();
      if (!rawCandidate || /^(?:node|npm|svn|git|pwsh|http)/i.test(rawCandidate)) continue;
      if (wsExists) {
        const resolved = path.isAbsolute(rawCandidate)
          ? path.resolve(rawCandidate)
          : path.resolve(workspaceRoot, rawCandidate);
        const parentDir = path.dirname(resolved);
        const isBareFilename = !path.isAbsolute(rawCandidate) && !/[\\\/]/.test(rawCandidate);
        if (fs.existsSync(resolved) || (!isBareFilename && fs.existsSync(parentDir))) {
          harvested.add(resolved.replace(/\\/g, '/'));
        }
      }
    }
  }
  return Array.from(harvested);
}

function syncPlanMarkdownStep(planPath, stepNum, newStatusTag, workspaceRoot) {
  if (!planPath || typeof planPath !== 'string' || /^sqlite:\/\//i.test(planPath.trim())) return false;
  try {
    const check = assertPlanArtifactPathAllowed(planPath, workspaceRoot);
    if (!check.ok || !fs.existsSync(check.canonicalPath)) return false;
    const original = fs.readFileSync(check.canonicalPath, 'utf-8');
    const stepHeaderRegex = new RegExp(`((?:^|\\n)\\s*(?:[-*+]|\\d+\\.|#{1,6})\\s*(?:\\*\\*)?Step\\s+${stepNum}\\b[^\\n]*?)(?:\\[(?:WAITING[ _]APPROVAL|IN[ _]PROGRESS|PENDING|EXECUTED|COMPLETED|FAILED)\\])`, 'gi');
    const updated = original.replace(stepHeaderRegex, `$1[${newStatusTag}]`);
    if (updated !== original) { fs.writeFileSync(check.canonicalPath, updated, 'utf-8'); return true; }
  } catch (err) { void err; }
  return false;
}

function resolvePlanDiskPath(planPath, workspaceRoot) {
  if (!planPath || typeof planPath !== 'string' || /^sqlite:\/\//i.test(planPath.trim())) return '';
  const check = assertPlanArtifactPathAllowed(planPath, workspaceRoot);
  return (check.ok && fs.existsSync(check.canonicalPath)) ? check.canonicalPath : '';
}

module.exports = {
  resolveActiveTranscriptPath, findVcsRootUpwards, resolveDefaultWorkspaceRoot, resolveWorkspaceStateFile,
  harvestBlastRadiusFiles, syncPlanMarkdownStep, resolvePlanDiskPath,
  normFsKey, resolveCanonicalPath, tryResolveCanonicalPath, isPathStrictlyInsideRoot,
  isProtectedGovernancePath, getAllowedPlanArtifactRoots, assertPlanArtifactPathAllowed
};
