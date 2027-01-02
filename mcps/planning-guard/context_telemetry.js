'use strict';

/**
 * context_telemetry.js
 * Shared zero-dependency closed-DB protobuf decoder, Dual-Cap telemetry engine,
 * config-aware Token-Diet auditor, and boundary-safe secret redactor for
 * workbench-guard and session-guard.
 *
 * Strict invariants:
 *   - Pure Node.js built-ins only (zero external runtime dependencies).
 *   - !EXTERNAL_SQLITE_WAL_LOCK: never opens active WAL-locked conversation DBs.
 *   - Read-only immutable SQLite access via node:sqlite (?mode=ro&immutable=1).
 *   - Pure 7-bit ASCII, LF line endings, no BOM, zero PII/UUID literals.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');

const TOKEN_GROUP_ENUM_NAMES = {
  1: 'System Prompt',
  2: 'Tools',
  3: 'Rules',
  4: 'Mcp Tools',
  5: 'Skills',
  6: 'Subagents',
  7: 'Chat Messages',
  8: 'Workflows',
  9: 'Plugins',
  10: 'Other',
};

const MAX_LRU_ENTRIES = 64;
const dbDecodeCache = new Map();

function lruGet(key) {
  if (!dbDecodeCache.has(key)) return undefined;
  const val = dbDecodeCache.get(key);
  dbDecodeCache.delete(key);
  dbDecodeCache.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (dbDecodeCache.has(key)) dbDecodeCache.delete(key);
  dbDecodeCache.set(key, val);
  if (dbDecodeCache.size > MAX_LRU_ENTRIES) {
    const oldest = dbDecodeCache.keys().next().value;
    dbDecodeCache.delete(oldest);
  }
}

/**
 * Minimal bounds-checked Protocol Buffers wire decoder (wire types 0, 1, 2, 5).
 * Returns array of { field, wire, value }.
 */
function parseProtoWireFields(raw) {
  const fields = [];
  if (!raw || raw.length === 0) return fields;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const len = buf.length;
  let i = 0;

  while (i < len) {
    let tag = 0n;
    let shift = 0n;
    let validVarint = false;
    while (i < len && shift <= 63n) {
      const b = buf[i++];
      tag |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        validVarint = true;
        break;
      }
      shift += 7n;
    }
    if (!validVarint) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0) break;

    if (wire === 0) {
      let val = 0n;
      let vShift = 0n;
      let ok = false;
      while (i < len && vShift <= 63n) {
        const b = buf[i++];
        val |= BigInt(b & 0x7f) << vShift;
        if ((b & 0x80) === 0) {
          ok = true;
          break;
        }
        vShift += 7n;
      }
      if (!ok) break;
      const numVal = val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number(BigInt.asIntN(64, val));
      fields.push({ field, wire: 0, value: numVal });
    } else if (wire === 1) {
      if (i + 8 > len) break;
      fields.push({ field, wire: 1, value: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wire === 2) {
      let subLen = 0n;
      let lShift = 0n;
      let ok = false;
      while (i < len && lShift <= 35n) {
        const b = buf[i++];
        subLen |= BigInt(b & 0x7f) << lShift;
        if ((b & 0x80) === 0) {
          ok = true;
          break;
        }
        lShift += 7n;
      }
      if (!ok) break;
      const nLen = Number(subLen);
      if (nLen < 0 || i + nLen > len) break;
      fields.push({ field, wire: 2, value: buf.subarray(i, i + nLen) });
      i += nLen;
    } else if (wire === 5) {
      if (i + 4 > len) break;
      fields.push({ field, wire: 5, value: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      break;
    }
  }
  return fields;
}

/**
 * Enforces strict !EXTERNAL_SQLITE_WAL_LOCK before touching any external SQLite DB.
 * A conversation DB is considered closed ONLY when:
 *   1. Main .db file exists and is non-empty.
 *   2. Companion -wal file does not exist OR has 0 bytes.
 *   3. Companion -shm file either does not exist, OR is an idle/orphan <=64KB shm
 *      not modified after dbMtimeMs + 60s and not written within the last 2s.
 */
function isClosedConversationDb(dbPath, dbMtimeMs) {
  let mainStat;
  try {
    mainStat = fs.statSync(dbPath);
    if (!mainStat.isFile() || mainStat.size <= 0) {
      return { closed: false, reason: 'empty_or_non_file', walBytes: 0, shmBytes: 0 };
    }
  } catch {
    return { closed: false, reason: 'missing_db', walBytes: 0, shmBytes: 0 };
  }

  const refMtime = typeof dbMtimeMs === 'number' && dbMtimeMs > 0 ? dbMtimeMs : mainStat.mtimeMs;
  const walPath = dbPath + '-wal';
  const shmPath = dbPath + '-shm';

  let walBytes = 0;
  try {
    if (fs.existsSync(walPath)) {
      const wst = fs.statSync(walPath);
      walBytes = wst.size;
      if (walBytes > 0) {
        return { closed: false, reason: 'active_wal_nonzero', walBytes, shmBytes: 0 };
      }
    }
  } catch {
    return { closed: false, reason: 'wal_stat_error', walBytes: -1, shmBytes: 0 };
  }

  let shmBytes = 0;
  try {
    if (fs.existsSync(shmPath)) {
      const sst = fs.statSync(shmPath);
      shmBytes = sst.size;
      const nowMs = Date.now();
      const recentlyTouched = (nowMs - sst.mtimeMs) < 2000;
      const newerThanDb = sst.mtimeMs > (refMtime + 60000);
      if (shmBytes > 65536 || recentlyTouched || newerThanDb) {
        return { closed: false, reason: 'active_shm_guard', walBytes, shmBytes };
      }
    }
  } catch {
    return { closed: false, reason: 'shm_stat_error', walBytes, shmBytes: -1 };
  }

  return { closed: true, reason: 'closed_immutable_ok', walBytes, shmBytes };
}

function normaliseModelTier(tierStr) {
  const raw = String(tierStr || '').trim().toLowerCase();
  if (!raw) return { family: '', exact: '' };
  const exact = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (raw.includes('neon') || /^n4[hlmx]?$/.test(raw) || raw.startsWith('n4')) {
    return { family: 'neon', exact };
  }
  if (raw.includes('helium') || /^he4[hlmx]?$/.test(raw) || raw.startsWith('he4')) {
    return { family: 'helium', exact };
  }
  if (raw.includes('hydrogen') || /^h4[hlmx]?$/.test(raw) || raw.startsWith('h4')) {
    return { family: 'hydrogen', exact };
  }
  if (raw.includes('flash') || /^f(?:38|3|4)/.test(raw)) {
    return { family: 'flash', exact };
  }
  if (raw.includes('pro') || /^p(?:31|3|2)/.test(raw)) {
    return { family: 'pro', exact };
  }
  return { family: exact, exact };
}

function decodeGenMetadataBlob(blob) {
  const topFields = parseProtoWireFields(blob);
  let tierSlug = '';
  const f3 = topFields.find(x => x.field === 3 && x.wire === 2);
  if (f3) {
    const f3Sub = parseProtoWireFields(f3.value);
    const f28 = f3Sub.find(x => x.field === 28 && x.wire === 2);
    if (f28) {
      const decoded = f28.value.toString('utf8').replace(/[^\x20-\x7e]/g, '').trim();
      if (decoded) tierSlug = decoded;
    }
  }

  const f1 = topFields.find(x => x.field === 1 && x.wire === 2);
  if (!f1) return { tierSlug, valid: false };
  const f1_9 = parseProtoWireFields(f1.value).find(x => x.field === 9 && x.wire === 2);
  if (!f1_9) return { tierSlug, valid: false };
  const f1_9_10 = parseProtoWireFields(f1_9.value).find(x => x.field === 10 && x.wire === 2);
  if (!f1_9_10) return { tierSlug, valid: false };

  const ctxFields = parseProtoWireFields(f1_9_10.value);
  const totalContextTokens = (ctxFields.find(x => x.field === 1 && x.wire === 0) || {}).value || 0;
  const requestBudgetTokens = (ctxFields.find(x => x.field === 4 && x.wire === 0) || {}).value || 0;

  const groups = [];
  let wrapperTotalTokens = 0;
  const f3Wrap = ctxFields.find(x => x.field === 3 && x.wire === 2);
  if (f3Wrap) {
    const wrapFields = parseProtoWireFields(f3Wrap.value);
    wrapperTotalTokens = (wrapFields.find(x => x.field === 2 && x.wire === 0) || {}).value || 0;
    for (const gField of wrapFields) {
      if (gField.field !== 1 || gField.wire !== 2) continue;
      const gf = parseProtoWireFields(gField.value);
      const enumId = (gf.find(x => x.field === 2 && x.wire === 0) || {}).value || 0;
      const rawName = gf.find(x => x.field === 1 && x.wire === 2);
      const name = rawName
        ? rawName.value.toString('utf8').replace(/[^\x20-\x7e]/g, '').trim()
        : (TOKEN_GROUP_ENUM_NAMES[enumId] || `Group_${enumId}`);
      const fixedField = gf.find(x => x.field === 3 && x.wire === 0);
      const isFixedOverhead = fixedField ? fixedField.value === 1 : (enumId !== 7);
      const tokens = (gf.find(x => x.field === 4 && x.wire === 0) || {}).value || 0;
      const children = [];
      for (const cField of gf) {
        if (cField.field !== 5 || cField.wire !== 2) continue;
        const cf = parseProtoWireFields(cField.value);
        const cNameField = cf.find(x => x.field === 1 && x.wire === 2);
        const cTokField = cf.find(x => x.field === 3 && x.wire === 0);
        const cName = cNameField
          ? cNameField.value.toString('utf8').replace(/[^\x20-\x7e]/g, '').trim()
          : 'item';
        children.push({
          name: cName.slice(0, 80),
          tokens: cTokField ? cTokField.value : 0,
        });
      }
      groups.push({
        name: name || (TOKEN_GROUP_ENUM_NAMES[enumId] || 'Other'),
        enumId,
        isFixedOverhead,
        tokens,
        childCount: children.length,
        topChildren: children.sort((a, b) => b.tokens - a.tokens).slice(0, 6),
      });
    }
  }

  let fixedOverheadTokens = 0;
  let chatMessagesTokens = 0;
  for (const g of groups) {
    if (g.isFixedOverhead) fixedOverheadTokens += g.tokens;
    else chatMessagesTokens += g.tokens;
  }

  return {
    valid: groups.length > 0 || totalContextTokens > 0,
    tierSlug,
    totalContextTokens: totalContextTokens || wrapperTotalTokens,
    requestBudgetTokens,
    fixedOverheadTokens,
    chatMessagesTokens,
    groups,
  };
}

function decodeExecutorMetadataBlob(blob) {
  if (!blob || blob.length === 0) return { checkpointerLimitTokens: 0 };
  const emFields = parseProtoWireFields(blob);
  const f10 = emFields.find(x => x.field === 10 && x.wire === 2);
  if (!f10) return { checkpointerLimitTokens: 0 };
  const f2 = parseProtoWireFields(f10.value).find(x => x.field === 2 && x.wire === 2);
  if (!f2) return { checkpointerLimitTokens: 0 };
  const f5 = parseProtoWireFields(f2.value).find(x => x.field === 5 && x.wire === 0);
  return { checkpointerLimitTokens: f5 ? f5.value : 0 };
}

function decodeSingleClosedDb(DatabaseSync, dbPath, mtimeMs, size) {
  const cacheKey = `${dbPath}|${Math.floor(mtimeMs)}|${size}`;
  const cached = lruGet(cacheKey);
  if (cached !== undefined) return cached;

  let db = null;
  try {
    const uri = pathToFileURL(dbPath).href + '?mode=ro&immutable=1';
    db = new DatabaseSync(uri, { readOnly: true });
    let gmRow = null;
    try {
      gmRow = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    } catch {
      gmRow = null;
    }
    if (!gmRow || !gmRow.data) {
      lruSet(cacheKey, null);
      return null;
    }
    const gen = decodeGenMetadataBlob(Buffer.from(gmRow.data));
    if (!gen.valid) {
      lruSet(cacheKey, null);
      return null;
    }
    let checkpointerLimitTokens = 0;
    try {
      const emRow = db.prepare('SELECT data FROM executor_metadata ORDER BY idx DESC LIMIT 1').get();
      if (emRow && emRow.data) {
        checkpointerLimitTokens = decodeExecutorMetadataBlob(Buffer.from(emRow.data)).checkpointerLimitTokens;
      }
    } catch {
      checkpointerLimitTokens = 0;
    }
    const result = {
      tierSlug: gen.tierSlug,
      totalContextTokens: gen.totalContextTokens,
      requestBudgetTokens: gen.requestBudgetTokens,
      checkpointerLimitTokens,
      fixedOverheadTokens: gen.fixedOverheadTokens,
      chatMessagesTokens: gen.chatMessagesTokens,
      groups: gen.groups,
      dbMtimeMs: mtimeMs,
    };
    lruSet(cacheKey, result);
    return result;
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch (err) { void err; }
    }
  }
}

/**
 * Decodes the newest closed conversation DB baseline matching preferredModelTier
 * (falling back to newest closed DB of any tier if no tier match exists within maxScan).
 */
function decodeClosedDbContextBaseline(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const conversationsDir = opts.conversationsDir || path.join(homeDir, '.gemini', 'antigravity', 'conversations');
  const maxScan = Math.max(1, Math.min(100, Number(opts.maxScan) || 20));
  const preferredModelTier = String(opts.preferredModelTier || '').trim();
  const prefNorm = normaliseModelTier(preferredModelTier);

  const emptyResult = (reason, activeWalSkipped = 0) => ({
    available: false,
    reason,
    activeWalSkipped,
    scannedClosedCount: 0,
    preferredModelTier,
    baselineTierSlug: '',
    baselineTierMatched: false,
    fixedOverheadTokens: 0,
    chatMessagesTokens: 0,
    totalContextTokens: 0,
    requestBudgetTokens: 0,
    checkpointerLimitTokens: 0,
    effectiveHostLimitTokens: 0,
    groups: [],
    dualCap: {
      requestBudgetTokens: 0,
      checkpointerLimitTokens: 0,
      effectiveHostLimitTokens: 0,
    },
  });

  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return emptyResult('node_sqlite_unavailable');
  }
  if (!DatabaseSync) return emptyResult('node_sqlite_unavailable');

  if (!fs.existsSync(conversationsDir)) {
    return emptyResult('conversations_dir_missing');
  }

  let entries;
  try {
    entries = fs.readdirSync(conversationsDir)
      .filter(fn => fn.endsWith('.db'))
      .map(fn => {
        const full = path.join(conversationsDir, fn);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          return null;
        }
      })
      .filter(x => x && x.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return emptyResult('conversations_dir_unreadable');
  }

  let activeWalSkipped = 0;
  let scannedClosedCount = 0;
  let fallbackDecoded = null;
  let familyMatchedDecoded = null;
  let exactMatchedDecoded = null;

  for (const item of entries) {
    if (scannedClosedCount >= maxScan) break;
    const guard = isClosedConversationDb(item.full, item.mtimeMs);
    if (!guard.closed) {
      if (guard.reason === 'active_wal_nonzero' || guard.reason === 'active_shm_guard') {
        activeWalSkipped++;
      }
      continue;
    }
    scannedClosedCount++;
    const decoded = decodeSingleClosedDb(DatabaseSync, item.full, item.mtimeMs, item.size);
    if (!decoded) continue;

    if (!fallbackDecoded) fallbackDecoded = decoded;
    if (!prefNorm.family) {
      exactMatchedDecoded = decoded;
      break;
    }
    const candNorm = normaliseModelTier(decoded.tierSlug);
    if (candNorm.exact && candNorm.exact === prefNorm.exact) {
      exactMatchedDecoded = decoded;
      break;
    }
    if (!familyMatchedDecoded && candNorm.family && candNorm.family === prefNorm.family) {
      familyMatchedDecoded = decoded;
      // Continue briefly to see if an exact match exists, or stop once family matches on short tier code (e.g. N4H)
      if (/^[nhfp]\d[hlmx]?$/i.test(preferredModelTier)) {
        break;
      }
    }
  }

  const chosen = exactMatchedDecoded || familyMatchedDecoded || fallbackDecoded;
  if (!chosen) {
    return emptyResult('no_decodable_closed_db', activeWalSkipped);
  }

  const baselineTierMatched = Boolean(!prefNorm.family || exactMatchedDecoded || familyMatchedDecoded);
  const reqBudget = chosen.requestBudgetTokens || 0;
  const cpLimit = chosen.checkpointerLimitTokens || 0;
  const effectiveHostLimitTokens = (reqBudget > 0 && cpLimit > 0)
    ? Math.min(reqBudget, cpLimit)
    : (cpLimit || reqBudget || 0);

  return {
    available: true,
    reason: 'ok',
    activeWalSkipped,
    scannedClosedCount,
    preferredModelTier,
    baselineTierSlug: chosen.tierSlug || 'unknown',
    baselineTierMatched,
    fixedOverheadTokens: chosen.fixedOverheadTokens,
    chatMessagesTokens: chosen.chatMessagesTokens,
    totalContextTokens: chosen.totalContextTokens,
    requestBudgetTokens: reqBudget,
    checkpointerLimitTokens: cpLimit,
    effectiveHostLimitTokens,
    sourceDbAgeSec: Math.max(0, Math.round((Date.now() - chosen.dbMtimeMs) / 1000)),
    groups: chosen.groups,
    dualCap: {
      requestBudgetTokens: reqBudget,
      checkpointerLimitTokens: cpLimit,
      effectiveHostLimitTokens,
    },
  };
}

function estimateTokensFromBytes(byteLen) {
  return byteLen > 0 ? Math.ceil(byteLen / 4) : 0;
}

function readSkillDescriptorTokens(skillFile) {
  try {
    const raw = fs.readFileSync(skillFile, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    let descriptor = '';
    if (clean.startsWith('---')) {
      const endIdx = clean.indexOf('\n---', 3);
      descriptor = endIdx !== -1 ? clean.slice(0, endIdx + 4) : clean.slice(0, 600);
    } else {
      descriptor = clean.slice(0, 400);
    }
    const nameMatch = descriptor.match(/^name:\s*["']?([^\r\n"']+)["']?/m);
    const descMatch = descriptor.match(/^description:\s*["']?([^\r\n"']+)["']?/m);
    const name = nameMatch ? nameMatch[1].trim() : path.basename(path.dirname(skillFile));
    const descBytes = Buffer.byteLength(descMatch ? descMatch[1] : descriptor, 'utf8');
    return {
      name,
      descriptorTokens: estimateTokensFromBytes(Buffer.byteLength(descriptor, 'utf8')),
      descriptionTokens: estimateTokensFromBytes(descBytes),
      fileBytes: Buffer.byteLength(clean, 'utf8'),
    };
  } catch {
    return null;
  }
}

function collectSkillsUnderDir(rootDir, sourceTag, seenSkillKeys, skillsList, bloatedSkills) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const dirPath = path.join(rootDir, ent.name);
    const skillMd = path.join(dirPath, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    const info = readSkillDescriptorTokens(skillMd);
    if (!info) continue;
    const dedupKey = info.name.toLowerCase();
    if (seenSkillKeys.has(dedupKey)) continue;
    seenSkillKeys.add(dedupKey);
    const rec = {
      name: info.name,
      source: sourceTag,
      descriptorTokens: info.descriptorTokens,
      descriptionTokens: info.descriptionTokens,
    };
    skillsList.push(rec);
    if (info.descriptionTokens > 120) {
      bloatedSkills.push(rec);
    }
  }
}

/**
 * Config-aware Token-Diet auditor with strict deduplication so plugin-owned
 * skills and MCP servers are never double-counted.
 */
function auditConfigTokenDiet(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const workspacePath = opts.workspacePath || '';

  const seenSkillKeys = new Set();
  const seenMcpKeys = new Set();
  const skillsList = [];
  const bloatedSkills = [];
  const mcpServers = [];
  const pluginsList = [];
  const rulesList = [];

  let pluginsTokens = 0;
  let mcpTokens = 0;
  let mcpEagerEquivalentTokens = 0;
  let mcpLazyEstimateTokens = 0;
  let mcpToolsCount = 0;
  let rulesTokens = 0;

  // 1. Installed plugins (scan first so plugin-owned skills/MCPs populate dedup sets)
  const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
  if (fs.existsSync(pluginsDir)) {
    let pDirs = [];
    try { pDirs = fs.readdirSync(pluginsDir, { withFileTypes: true }); } catch { pDirs = []; }
    for (const ent of pDirs) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const pRoot = path.join(pluginsDir, ent.name);
      const manifestPath = path.join(pRoot, 'plugin.json');
      let enabled = true;
      let manifestTokens = 0;
      if (fs.existsSync(manifestPath)) {
        try {
          const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
          manifestTokens = estimateTokensFromBytes(Buffer.byteLength(raw, 'utf8'));
          const parsed = JSON.parse(raw);
          if (parsed && parsed.enabled === false) enabled = false;
          if (parsed && parsed.mcpServers && typeof parsed.mcpServers === 'object') {
            for (const srvKey of Object.keys(parsed.mcpServers)) {
              const normSrv = srvKey.toLowerCase();
              if (!seenMcpKeys.has(normSrv)) {
                seenMcpKeys.add(normSrv);
                mcpServers.push({
                  name: srvKey,
                  source: `plugin:${ent.name}`,
                  toolsCount: 0,
                  eagerTokens: 0,
                  lazyTokens: 0,
                  instructionsTokens: 0,
                });
              }
            }
          }
        } catch (err) {
          void err; // ignore malformed manifest
        }
      }
      if (!enabled) continue;
      pluginsList.push({ name: ent.name, manifestTokens });
      pluginsTokens += Math.min(manifestTokens, 400);

      // Plugin-owned skills (both plugins/<name>/skills/<skill>/SKILL.md and direct SKILL.md)
      const pSkillsDir = path.join(pRoot, 'skills');
      if (fs.existsSync(pSkillsDir)) {
        const directSkill = path.join(pSkillsDir, 'SKILL.md');
        if (fs.existsSync(directSkill)) {
          const info = readSkillDescriptorTokens(directSkill);
          if (info && !seenSkillKeys.has(info.name.toLowerCase())) {
            seenSkillKeys.add(info.name.toLowerCase());
            const rec = {
              name: info.name,
              source: `plugin:${ent.name}`,
              descriptorTokens: info.descriptorTokens,
              descriptionTokens: info.descriptionTokens,
            };
            skillsList.push(rec);
            if (info.descriptionTokens > 120) bloatedSkills.push(rec);
          }
        }
        collectSkillsUnderDir(pSkillsDir, `plugin:${ent.name}`, seenSkillKeys, skillsList, bloatedSkills);
      }
    }
  }

  // 2. Standalone user skills (~/.gemini/config/skills takes precedence over ~/.agents/skills) & built-in skills
  collectSkillsUnderDir(path.join(homeDir, '.gemini', 'config', 'skills'), 'user:gemini', seenSkillKeys, skillsList, bloatedSkills);
  collectSkillsUnderDir(path.join(homeDir, '.agents', 'skills'), 'user:agents', seenSkillKeys, skillsList, bloatedSkills);
  collectSkillsUnderDir(path.join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills'), 'builtin', seenSkillKeys, skillsList, bloatedSkills);

  // 3. MCP server schema cache & mcp_config.json (deduplicated against plugin-owned MCPs)
  const mcpCacheDir = path.join(homeDir, '.gemini', 'antigravity', 'mcp');
  const mcpByNorm = new Map(mcpServers.map(s => [s.name.toLowerCase(), s]));
  if (fs.existsSync(mcpCacheDir)) {
    let sDirs = [];
    try { sDirs = fs.readdirSync(mcpCacheDir, { withFileTypes: true }); } catch { sDirs = []; }
    for (const ent of sDirs) {
      if (!ent.isDirectory()) continue;
      const srvDir = path.join(mcpCacheDir, ent.name);
      const normName = ent.name.toLowerCase();
      let toolsCount = 0;
      let schemaBytes = 0;
      let instrBytes = 0;
      try {
        for (const fn of fs.readdirSync(srvDir)) {
          const fp = path.join(srvDir, fn);
          const st = fs.statSync(fp);
          if (!st.isFile()) continue;
          if (fn.endsWith('.json')) {
            toolsCount++;
            schemaBytes += st.size;
          } else if (fn.toLowerCase() === 'instructions.md') {
            instrBytes += st.size;
          }
        }
      } catch {
        continue;
      }
      const eagerTok = estimateTokensFromBytes(schemaBytes);
      const lazyTok = toolsCount * 9;
      const instrTok = estimateTokensFromBytes(instrBytes);
      if (mcpByNorm.has(normName)) {
        const existing = mcpByNorm.get(normName);
        existing.toolsCount = Math.max(existing.toolsCount, toolsCount);
        existing.eagerTokens = Math.max(existing.eagerTokens, eagerTok);
        existing.lazyTokens = Math.max(existing.lazyTokens, lazyTok);
        existing.instructionsTokens = Math.max(existing.instructionsTokens, instrTok);
      } else {
        seenMcpKeys.add(normName);
        const rec = {
          name: ent.name,
          source: 'mcp_cache',
          toolsCount,
          eagerTokens: eagerTok,
          lazyTokens: lazyTok,
          instructionsTokens: instrTok,
        };
        mcpServers.push(rec);
        mcpByNorm.set(normName, rec);
      }
    }
  }

  const mcpCfgPath = path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
  if (fs.existsSync(mcpCfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8').replace(/^\uFEFF/, ''));
      const srvs = (cfg && cfg.mcpServers && typeof cfg.mcpServers === 'object') ? cfg.mcpServers : {};
      for (const srvName of Object.keys(srvs)) {
        const normName = srvName.toLowerCase();
        if (!seenMcpKeys.has(normName)) {
          seenMcpKeys.add(normName);
          const rec = {
            name: srvName,
            source: 'mcp_config',
            toolsCount: 0,
            eagerTokens: 0,
            lazyTokens: 0,
            instructionsTokens: 0,
          };
          mcpServers.push(rec);
          mcpByNorm.set(normName, rec);
        }
      }
    } catch (err) {
      void err; // ignore malformed mcp_config.json
    }
  }

  for (const s of mcpServers) {
    mcpToolsCount += s.toolsCount;
    mcpEagerEquivalentTokens += s.eagerTokens + s.instructionsTokens;
    mcpLazyEstimateTokens += s.lazyTokens + s.instructionsTokens;
  }
  mcpTokens = mcpLazyEstimateTokens;
  const lazyVsEagerSavedTokens = Math.max(0, mcpEagerEquivalentTokens - mcpLazyEstimateTokens);

  // 4. Rules (Global + Workspace)
  const ruleCandidates = [
    { label: 'global:GEMINI.md', file: path.join(homeDir, '.gemini', 'GEMINI.md') },
  ];
  if (workspacePath) {
    ruleCandidates.push(
      { label: 'workspace:AGENTS.md', file: path.join(workspacePath, 'AGENTS.md') },
      { label: 'workspace:.gemini/GEMINI.md', file: path.join(workspacePath, '.gemini', 'GEMINI.md') }
    );
    const wsRulesDir = path.join(workspacePath, '.agents', 'rules');
    if (fs.existsSync(wsRulesDir)) {
      try {
        for (const fn of fs.readdirSync(wsRulesDir)) {
          if (fn.endsWith('.md')) {
            ruleCandidates.push({ label: `workspace:.agents/rules/${fn}`, file: path.join(wsRulesDir, fn) });
          }
        }
      } catch (err) { void err; }
    }
  }
  for (const rc of ruleCandidates) {
    try {
      if (!fs.existsSync(rc.file)) continue;
      const st = fs.statSync(rc.file);
      if (!st.isFile()) continue;
      const tok = estimateTokensFromBytes(st.size);
      rulesTokens += tok;
      rulesList.push({ label: rc.label, bytes: st.size, tokens: tok });
    } catch (err) { void err; }
  }

  const skillsTokens = skillsList.reduce((acc, s) => acc + s.descriptorTokens, 0);
  const totalEstimatedFixedTokens = pluginsTokens + skillsTokens + mcpTokens + rulesTokens;

  // 5. Actionable Token-Diet recommendations
  const recommendations = [];
  if (bloatedSkills.length > 0) {
    const topBloated = [...bloatedSkills].sort((a, b) => b.descriptionTokens - a.descriptionTokens).slice(0, 3);
    recommendations.push(
      `Trim verbose YAML descriptions (>120 tok) in ${bloatedSkills.length} skill(s): ` +
      topBloated.map(s => `${s.name} (~${s.descriptionTokens} tok)`).join(', ')
    );
  }
  if (rulesTokens > 3200) {
    recommendations.push(`Compact global/workspace rule files (currently ~${rulesTokens} tok) into terse ANIR format.`);
  }
  if (lazyVsEagerSavedTokens > 500) {
    recommendations.push(
      `Lazy MCP schema loading (~9 tok/tool) saves ~${lazyVsEagerSavedTokens.toLocaleString('en-GB')} tok/turn across ${mcpToolsCount} cached tools vs eager loading.`
    );
  }
  if (pluginsList.length > 8) {
    recommendations.push(`Review ${pluginsList.length} enabled plugins and disable unused packs to cut Turn-1 prompt overhead.`);
  }

  return {
    pluginsCount: pluginsList.length,
    plugins: pluginsList,
    skillsCount: skillsList.length,
    mcpServersCount: mcpServers.length,
    mcpToolsCount,
    pluginsTokens,
    skillsTokens,
    mcpTokens,
    mcpEagerEquivalentTokens,
    lazyVsEagerSavedTokens,
    rulesTokens,
    totalEstimatedFixedTokens,
    bloatedSkills: bloatedSkills.sort((a, b) => b.descriptionTokens - a.descriptionTokens).slice(0, 8),
    rules: rulesList,
    topMcpServers: [...mcpServers].sort((a, b) => (b.eagerTokens + b.instructionsTokens) - (a.eagerTokens + a.instructionsTokens)).slice(0, 6),
    recommendations,
  };
}

const REDACT_MARKER = '[redacted]';
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\bAIza[0-9A-Za-z_-]{20,64}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,128}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,64}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,100}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|csrf[_-]?token|client[_-]?secret|password|passwd|secret|token)\s*([:=])\s*["']?([^\s"'`,;]{6,})["']?/gi,
];

/**
 * Redacts sensitive tokens/secrets BEFORE truncating to maxChars and guarantees
 * a '[redacted]' marker is never sliced across the truncation boundary.
 */
function redactBeforeTruncate(text, maxChars = 160) {
  let s = String(text == null ? '' : text);
  if (!s) return '';

  for (const rx of SECRET_PATTERNS) {
    if (rx.source.startsWith('\\b(api[_-]?key')) {
      s = s.replace(rx, (_m, k, sep) => `${k}${sep}${REDACT_MARKER}`);
    } else if (rx.source.startsWith('\\bBearer')) {
      s = s.replace(rx, `Bearer ${REDACT_MARKER}`);
    } else {
      s = s.replace(rx, REDACT_MARKER);
    }
  }

  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) {
    return s;
  }

  // Ensure truncation boundary never cuts inside '[redacted]'
  let cut = limit;
  let idx = s.indexOf(REDACT_MARKER);
  while (idx !== -1 && idx < cut) {
    const end = idx + REDACT_MARKER.length;
    if (cut > idx && cut < end) {
      cut = idx;
      break;
    }
    idx = s.indexOf(REDACT_MARKER, end);
  }
  return s.slice(0, cut).trimEnd();
}

function loadFirstPartyIdsForTelemetry(opts = {}) {
  let pp = null;
  for (const rel of ['./policy_predicates.js', '../governance-guard/policy_predicates.js', '../../shared/policy_predicates.js']) {
    try { pp = require(rel); break; } catch (err) { void err; }
  }
  if (pp && typeof pp.resolveFirstPartyPluginIds === 'function') {
    return pp.resolveFirstPartyPluginIds(opts);
  }
  const envRaw = String(process.env.AGY_FIRST_PARTY_PLUGINS || '').trim();
  const base = ['dotnet-licensing'];
  if (envRaw) {
    for (const part of envRaw.split(',')) {
      const clean = part.trim().toLowerCase();
      if (clean) base.push(clean);
    }
  }
  return Array.from(new Set(base));
}

function summarizePluginProvenanceDiet(diet = {}, opts = {}) {
  const firstPartySet = new Set(loadFirstPartyIdsForTelemetry(opts).map((s) => String(s).toLowerCase()));
  let pluginNames = [];
  if (Array.isArray(opts.plugins)) {
    pluginNames = opts.plugins.map((p) => (typeof p === 'string' ? p : String((p && p.name) || ''))).filter(Boolean);
  } else if (diet && Array.isArray(diet.plugins)) {
    pluginNames = diet.plugins.map((p) => (typeof p === 'string' ? p : String((p && p.name) || ''))).filter(Boolean);
  } else {
    const home = opts.userHome || process.env.USERPROFILE || process.env.HOME || os.homedir();
    const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    try {
      if (fs.existsSync(pluginsDir)) {
        pluginNames = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      }
    } catch (err) { void err; }
  }
  const firstParty = [];
  const themes = [];
  const vendorPacks = [];
  for (const name of pluginNames) {
    const low = name.toLowerCase();
    if (firstPartySet.has(low)) firstParty.push(name);
    else if (low.endsWith('-theme') || low.includes('theme')) themes.push(name);
    else vendorPacks.push(name);
  }
  const totalCount = Math.max(1, pluginNames.length);
  const perPluginTok = (diet && diet.pluginsTokens > 0) ? Math.round(diet.pluginsTokens / totalCount) : 300;
  const vendorSavingsTokens = vendorPacks.length * perPluginTok;
  return {
    firstParty,
    themes,
    vendorPacks,
    perPluginTok,
    vendorSavingsTokens,
    summaryLine: `- **Section 5b Plugin Provenance Diet:** first-party=${firstParty.length} [${firstParty.join(', ') || 'none'}] | themes=${themes.length} | vendor_packs=${vendorPacks.length} [${vendorPacks.join(', ') || 'none'}] (est. ~${vendorSavingsTokens.toLocaleString('en-GB')} tok/turn savings if unused vendor packs disabled)`
  };
}

/**
 * Formats a concise British English Markdown report combining exact closed-DB
 * TopLevelTokenGroup + Dual-Cap metrics with config-aware Token-Diet findings.
 */
function formatContextOverheadReport(baseline, diet) {
  const lines = [];
  if (baseline && baseline.available) {
    const tierNote = baseline.preferredModelTier
      ? (baseline.baselineTierMatched ? `matched (${baseline.baselineTierSlug})` : `fallback (${baseline.baselineTierSlug} != ${baseline.preferredModelTier})`)
      : baseline.baselineTierSlug;
    lines.push(
      `- **Closed-DB Baseline:** Fixed Turn-1 Overhead = **${baseline.fixedOverheadTokens.toLocaleString('en-GB')} tok** ` +
      `| Chat Messages = ${baseline.chatMessagesTokens.toLocaleString('en-GB')} tok ` +
      `| Tier = \`${tierNote}\` (scanned=${baseline.scannedClosedCount}, active_wal_skipped=${baseline.activeWalSkipped})`
    );
    lines.push(
      `- **Dual Cap Visibility:** Request Budget = **${baseline.requestBudgetTokens.toLocaleString('en-GB')} tok** ` +
      `| Host Checkpointer Limit = **${baseline.checkpointerLimitTokens.toLocaleString('en-GB')} tok**`
    );
    const fixedGroups = (baseline.groups || []).filter(g => g.isFixedOverhead).sort((a, b) => b.tokens - a.tokens);
    if (fixedGroups.length > 0) {
      lines.push(
        '- **TopLevelTokenGroup (Fixed):** ' +
        fixedGroups.map(g => `${g.name}=${g.tokens.toLocaleString('en-GB')}`).join(' | ')
      );
    }
  } else {
    const reason = (baseline && baseline.reason) || 'unavailable';
    const skipped = (baseline && baseline.activeWalSkipped) || 0;
    lines.push(`- **Closed-DB Baseline:** Unavailable (\`${reason}\`, active_wal_skipped=${skipped}); showing static config Token-Diet estimate only.`);
  }

  if (diet) {
    lines.push(
      `- **Config Token-Diet (Deduplicated):** ~${diet.totalEstimatedFixedTokens.toLocaleString('en-GB')} est. fixed tok ` +
      `(plugins=${diet.pluginsCount}, skills=${diet.skillsCount} [${diet.skillsTokens} tok], ` +
      `mcp_servers=${diet.mcpServersCount}/${diet.mcpToolsCount} tools [${diet.mcpTokens} lazy tok; saves ~${diet.lazyVsEagerSavedTokens.toLocaleString('en-GB')} vs eager], ` +
      `rules=${diet.rulesTokens} tok)`
    );
    if (diet.recommendations && diet.recommendations.length > 0) {
      for (const rec of diet.recommendations.slice(0, 4)) {
        lines.push(`  - *Diet Tip:* ${rec}`);
      }
    }
    const prov = summarizePluginProvenanceDiet(diet);
    lines.push(prov.summaryLine);
  }
  return lines.join('\n');
}

module.exports = {
  TOKEN_GROUP_ENUM_NAMES,
  parseProtoWireFields,
  isClosedConversationDb,
  normaliseModelTier,
  decodeGenMetadataBlob,
  decodeExecutorMetadataBlob,
  decodeClosedDbContextBaseline,
  auditConfigTokenDiet,
  summarizePluginProvenanceDiet,
  redactBeforeTruncate,
  formatContextOverheadReport,
};
