'use strict';

/**
 * wg_encyclopedia.js
 * L1 Leaf Module: Air-Gapped 3-Zoom SQLite Encyclopaedia (node:sqlite) for workbench-guard.
 *
 * Strict invariants:
 *   - Pure Node.js built-ins only (zero local require() calls).
 *   - Pure 7-bit ASCII, LF line endings, no BOM, zero empty catch blocks.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ENCYCLOPEDIA_TRUST_TIERS = { SOVEREIGN_PROVEN: 2.5, STACK_REFERENCE: 1.0, ARCHIVE_QUARANTINE: 0.0 };
const ENCYCLOPEDIA_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS encyclopedia_entries (
    entry_id TEXT PRIMARY KEY,
    canonical_topic_key TEXT NOT NULL,
    source_origin TEXT NOT NULL,
    source_ref TEXT DEFAULT '',
    domain_tags TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    zoom0_gist TEXT NOT NULL,
    zoom1_anir TEXT NOT NULL,
    zoom2_body TEXT NOT NULL,
    trust_tier TEXT NOT NULL DEFAULT 'STACK_REFERENCE',
    visibility_scope TEXT NOT NULL DEFAULT 'INTERNAL_ONLY',
    lifecycle_status TEXT NOT NULL DEFAULT 'ACTIVE',
    superseded_by TEXT DEFAULT '',
    version_pin TEXT DEFAULT '',
    content_sha256 TEXT NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_enc_topic_status ON encyclopedia_entries(canonical_topic_key, lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_enc_sha256 ON encyclopedia_entries(content_sha256);
CREATE INDEX IF NOT EXISTS idx_enc_vis_tier ON encyclopedia_entries(visibility_scope, trust_tier, lifecycle_status);
CREATE VIRTUAL TABLE IF NOT EXISTS encyclopedia_fts USING fts5(
    entry_id UNINDEXED,
    canonical_topic_key,
    domain_tags,
    title,
    zoom1_anir,
    zoom2_body,
    tokenize='porter unicode61'
);
DROP TRIGGER IF EXISTS trg_enc_ai;
DROP TRIGGER IF EXISTS trg_enc_ad;
DROP TRIGGER IF EXISTS trg_enc_au;
CREATE TRIGGER trg_enc_ai AFTER INSERT ON encyclopedia_entries
WHEN NEW.lifecycle_status = 'ACTIVE' AND NEW.trust_tier != 'ARCHIVE_QUARANTINE'
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = NEW.entry_id;
    INSERT INTO encyclopedia_fts(entry_id, canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body)
    VALUES (NEW.entry_id, NEW.canonical_topic_key, NEW.domain_tags, NEW.title, NEW.zoom1_anir, NEW.zoom2_body);
END;
CREATE TRIGGER trg_enc_ad AFTER DELETE ON encyclopedia_entries
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = OLD.entry_id;
END;
CREATE TRIGGER trg_enc_au AFTER UPDATE OF
    canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body, trust_tier, lifecycle_status, visibility_scope
ON encyclopedia_entries
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = OLD.entry_id OR entry_id = NEW.entry_id;
    INSERT INTO encyclopedia_fts(entry_id, canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body)
    SELECT NEW.entry_id, NEW.canonical_topic_key, NEW.domain_tags, NEW.title, NEW.zoom1_anir, NEW.zoom2_body
    WHERE NEW.lifecycle_status = 'ACTIVE' AND NEW.trust_tier != 'ARCHIVE_QUARANTINE';
END;
CREATE TABLE IF NOT EXISTS encyclopedia_links (
    src_entry_id TEXT NOT NULL,
    dst_entry_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (src_entry_id, dst_entry_id, relation_type)
);
CREATE TABLE IF NOT EXISTS encyclopedia_query_gaps (
    query_hash TEXT PRIMARY KEY,
    raw_query TEXT NOT NULL,
    domain_hint TEXT DEFAULT '',
    miss_count INTEGER NOT NULL DEFAULT 1,
    best_bm25 REAL DEFAULT 0.0,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    resolved_entry_id TEXT DEFAULT ''
);
`;

function createEncyclopediaEngine(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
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
  const SPINE_DIR = typeof safeDeps.SPINE_DIR === 'string'
    ? safeDeps.SPINE_DIR
    : path.join(USER_HOME, '.gemini', 'antigravity', 'spine');

  const bootstrappedEncPaths = new Set();

  function normFsKey(p) {
    const s = String(p || '').replace(/\\/g, '/');
    return (process.platform === 'win32' || process.platform === 'darwin') ? s.toLowerCase() : s;
  }

  function resolveCanonicalPath(targetPath, depth = 0) {
    if (depth > 32) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink resolution exceeded maximum depth (32): "${targetPath}".`);
    }
    if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
      throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte path.');
    }
    let cursor = path.resolve(targetPath.trim());
    const trailing = [];
    let hops = depth;
    while (true) {
      try {
        const real = fs.realpathSync(cursor);
        return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
      } catch (err) {
        if (err && err.code === 'ELOOP') {
          throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink loop detected at "${cursor}".`);
        }
      }
      let lstat = null;
      try {
        lstat = fs.lstatSync(cursor);
      } catch (err) {
        void err;
        lstat = null;
      }
      if (lstat && lstat.isSymbolicLink()) {
        if (hops >= 32) {
          throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink resolution exceeded maximum depth (32): "${targetPath}".`);
        }
        const linkTarget = fs.readlinkSync(cursor);
        let nextTarget;
        if (path.isAbsolute(linkTarget)) {
          nextTarget = linkTarget;
        } else {
          const linkDir = path.dirname(cursor);
          let canonDir;
          try {
            canonDir = fs.realpathSync(linkDir);
          } catch (dirErr) {
            if (dirErr && dirErr.code === 'ELOOP') {
              throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink loop detected at "${linkDir}".`);
            }
            canonDir = resolveCanonicalPath(linkDir, hops + 1);
          }
          nextTarget = path.resolve(canonDir, linkTarget);
        }
        cursor = trailing.length > 0 ? path.join(nextTarget, ...trailing.reverse()) : nextTarget;
        trailing.length = 0;
        hops += 1;
        continue;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return trailing.length > 0 ? path.join(cursor, ...trailing.reverse()) : cursor;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }

  function isPathInsideRoot(candidatePath, rootDir) {
    if (!candidatePath || !rootDir) return false;
    let canonCand;
    let canonRoot;
    try {
      canonCand = resolveCanonicalPath(candidatePath);
      canonRoot = resolveCanonicalPath(rootDir);
    } catch (err) {
      void err;
      return false;
    }
    const normCand = normFsKey(canonCand).replace(/\/+$/, '');
    const normRoot = normFsKey(canonRoot).replace(/\/+$/, '');
    if (!normCand || !normRoot) return false;
    return normCand.startsWith(normRoot + '/');
  }

  function resolveEncyclopediaDbPath(overridePath) {
    const rawEnv = process.env.AGY_ENCYCLOPEDIA_DB;
    if (typeof rawEnv === 'string' && rawEnv.includes('\0')) {
      throw new Error('PATH_TRAVERSAL_BLOCKED: Null byte in AGY_ENCYCLOPEDIA_DB.');
    }
    const envPath = (typeof rawEnv === 'string' && rawEnv.trim()) ? path.resolve(rawEnv.trim()) : '';
    const defaultPath = envPath || path.join(SPINE_DIR, 'encyclopedia.db');
    if (overridePath === undefined || overridePath === null || (typeof overridePath === 'string' && !overridePath.trim())) {
      return resolveCanonicalPath(defaultPath);
    }
    if (typeof overridePath !== 'string' || overridePath.includes('\0')) {
      throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte encyclopedia db_path.');
    }
    const rawResolved = path.resolve(overridePath.trim());
    const canonPath = resolveCanonicalPath(rawResolved);
    if (global.__WORKBENCH_GUARD_STDIO_ACTIVE__ === true) {
      if (path.extname(rawResolved).toLowerCase() !== '.db' || path.extname(canonPath).toLowerCase() !== '.db') {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Encyclopedia db_path must be a .db file ("${overridePath}").`);
      }
      const insideSpine = isPathInsideRoot(canonPath, SPINE_DIR);
      let matchesEnv = false;
      if (envPath) {
        try {
          matchesEnv = normFsKey(canonPath) === normFsKey(resolveCanonicalPath(envPath));
        } catch (err) {
          void err;
          matchesEnv = false;
        }
      }
      if (!insideSpine && !matchesEnv) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Encyclopedia db_path resolves outside SPINE_DIR ("${overridePath}").`);
      }
    }
    return canonPath;
  }

  function withEncyclopediaDb(overridePath, fn) {
    if (!NodeDatabaseSync) {
      throw new Error('Built-in node:sqlite DatabaseSync requires Node.js 22.5+ runtime.');
    }
    const dbPath = resolveEncyclopediaDbPath(overridePath);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const needInit = !bootstrappedEncPaths.has(dbPath) || !fs.existsSync(dbPath);
    const db = new NodeDatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA mmap_size=67108864; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;');
      if (needInit) {
        db.exec('PRAGMA journal_mode=WAL;');
        db.exec(ENCYCLOPEDIA_SCHEMA_DDL);
        bootstrappedEncPaths.add(dbPath);
      }
      return fn(db, dbPath);
    } finally {
      db.close();
    }
  }

  function loadEncyclopediaConfig() {
    try {
      const cfgPath = path.join(USER_HOME, '.gemini', 'antigravity', 'spine', 'encyclopedia_config.json');
      if (fs.existsSync(cfgPath)) {
        return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      }
    } catch (err) {
      void err;
    }
    return { default_partition: 'default', partitions: {}, alias_map: { deadlock: 'wal', lock: 'wal' } };
  }

  function resolveEncyclopediaPartitionDbPath(args, titleOrQuery, bodyText, domainTags) {
    if (args && args.db_path) return args.db_path;
    const rawPart = String((args && (args.partition || args.brain)) || 'auto').toLowerCase();
    if (process.env.AGY_ENCYCLOPEDIA_DB && rawPart === 'auto') return undefined;
    const cfg = loadEncyclopediaConfig();
    let targetPart = rawPart;
    if (targetPart === 'auto') {
      if (cfg.auto_route_pattern && cfg.auto_route_partition) {
        try {
          const rx = new RegExp(cfg.auto_route_pattern, 'i');
          if (rx.test(`${domainTags || ''} ${titleOrQuery || ''} ${String(bodyText || '').slice(0, 1500)}`)) {
            targetPart = cfg.auto_route_partition;
          }
        } catch (err) {
          void err;
        }
      }
      if (targetPart === 'auto') targetPart = cfg.default_partition || 'default';
    }
    const resolved = cfg.partitions && cfg.partitions[targetPart];
    return (resolved && fs.existsSync(resolved)) ? resolved : undefined;
  }

  function compileEncFtsQuery(rawQuery) {
    const stop = new Set(['and', 'or', 'not', 'near', 'the', 'for', 'with', 'from', 'that', 'this', 'into', 'what', 'how']);
    const matches = String(rawQuery || '').match(/[A-Za-z0-9_]{2,}/g) || [];
    const aliasMap = (loadEncyclopediaConfig().alias_map) || {};
    const terms = [];
    for (const tok of matches) {
      const low = tok.toLowerCase();
      if (!stop.has(low) && !terms.includes(low)) {
        terms.push(low);
        const alias = aliasMap[low];
        if (alias && !terms.includes(alias) && terms.length < 10) terms.push(alias);
      }
      if (terms.length >= 10) break;
    }
    return terms.map(t => `"${t}"`).join(' OR ');
  }

  function decomposeEncThreeZooms(title, body) {
    const cleanBody = String(body || '').replace(/\r\n?/g, '\n').trim();
    let parseBody = cleanBody;
    let fmDesc = '';
    const fmMatch = cleanBody.match(/^---\n([\s\S]*?)\n---\n?/);
    if (fmMatch) {
      parseBody = cleanBody.slice(fmMatch[0].length).trim();
      const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
      if (descMatch) fmDesc = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
    }
    const lines = parseBody.split('\n');
    const titleLow = String(title || '').trim().toLowerCase();
    let firstPara = fmDesc;
    if (!firstPara) {
      for (const ln of lines) {
        const s = ln.trim().replace(/^[#*\->\s]+/, '').trim();
        if (s.length >= 20 && s.toLowerCase() !== titleLow) { firstPara = s; break; }
      }
    }
    const zoom0 = (firstPara || String(title || 'Untitled Entry')).slice(0, 220);
    const bullets = [];
    if (fmDesc) bullets.push(`- DESCRIPTION: ${fmDesc.slice(0, 165)}`);
    for (const ln of lines) {
      const s = ln.trim();
      if (!s || s.length < 12 || s.toLowerCase() === titleLow) continue;
      if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('[') || /^#{2,3}\s+/.test(s) || /^\d+(?:\.\d+)*[.)]\s+\S/.test(s) || /ANIR|INVARIANT|PRAGMA|def |function |CREATE |SELECT /.test(s)) {
        const bLine = (s.startsWith('- ') || s.startsWith('* ')) ? s.slice(0, 180) : `- ${s.replace(/^#+\s*/, '').slice(0, 178)}`;
        if (!bullets.includes(bLine)) bullets.push(bLine);
      }
      if (bullets.length >= 12) break;
    }
    const slug = String(title || 'ENTRY').toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'ENTRY';
    const bulletText = bullets.length > 0 ? bullets.join('\n') : `- SUMMARY: ${zoom0}`;
    const zoom1 = `### [ANIR_CONTRACT: ${slug}]\n- TITLE: ${title}\n${bulletText}`.slice(0, 1800);
    return { zoom0, zoom1, zoom2: cleanBody };
  }

  function extractZoom2Window(body, query, maxChars = 10000) {
    const text = String(body || '');
    if (text.length <= maxChars) return text;
    const qTerms = compileEncFtsQuery(query).split(' OR ').map(t => t.replace(/"/g, '').trim()).filter(Boolean);
    const sections = text.split(/(?=^#{1,3}\s+)/m);
    if (sections.length <= 1 || qTerms.length === 0) return text.slice(0, maxChars);
    const scored = sections.map((sec, idx) => {
      const low = sec.toLowerCase();
      let hits = 0;
      for (const t of qTerms) {
        hits += (low.split(t).length - 1) * 3 + (low.slice(0, 160).includes(t) ? 10 : 0);
      }
      return { hits, idx, sec };
    }).sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx));
    const selected = [];
    let total = 0;
    for (const item of scored) {
      if (item.hits === 0 && selected.length > 0) break;
      if (total + item.sec.length > maxChars) {
        const rem = maxChars - total;
        if (rem > 300) selected.push({ idx: item.idx, sec: item.sec.slice(0, rem) });
        break;
      }
      selected.push(item);
      total += item.sec.length + 2;
    }
    selected.sort((a, b) => a.idx - b.idx);
    return (selected.length > 0 ? selected.map(s => s.sec).join('\n\n') : text).slice(0, maxChars);
  }

  function runEncyclopediaQuery(args, callback) {
    const startNs = process.hrtime.bigint();
    const query = String((args && args.query) || '').trim();
    const zoom = [0, 1, 2].includes(Number(args && args.zoom)) ? Number(args.zoom) : 1;
    const domain = String((args && args.domain) || '').trim();
    const topK = Math.max(1, Math.min(Number((args && args.top_k) || 5), 25));
    const fmt = String((args && args.format) || 'markdown').toLowerCase();
    if (!query) {
      return callback({ isError: true, content: [{ type: 'text', text: 'workbench_encyclopedia_query requires a non-empty `query` string.' }] });
    }
    try {
      const resolvedDb = resolveEncyclopediaPartitionDbPath(args, query, query, domain);
      const out = withEncyclopediaDb(resolvedDb, (db, dbPath) => {
        const ftsQ = compileEncFtsQuery(query);
        if (!ftsQ) return { query, zoom, db_path: dbPath, hits: [], gap_logged: false };
        let sql = `
          SELECT e.*, (-bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0)) AS raw_score
          FROM encyclopedia_fts
          JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
          WHERE encyclopedia_fts MATCH ?
            AND e.lifecycle_status = 'ACTIVE'
            AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        `;
        const params = [ftsQ];
        if (domain) {
          sql += " AND LOWER(e.domain_tags || ' ' || e.canonical_topic_key || ' ' || e.source_origin) LIKE ?";
          params.push(`%${domain.toLowerCase()}%`);
        }
        sql += ' ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC LIMIT ?;';
        params.push(Math.max(topK * 6, 30));
        const rawRows = db.prepare(sql).all(...params);
        const seenEntryIds = new Set();
        const rows = [];
        for (const r of rawRows) {
          if (!seenEntryIds.has(r.entry_id)) {
            seenEntryIds.add(r.entry_id);
            rows.push(r);
          }
        }
        const scored = rows.map(r => {
          const base = Math.max(Number(r.raw_score || 0), 0.001);
          let mult = ENCYCLOPEDIA_TRUST_TIERS[r.trust_tier] !== undefined ? ENCYCLOPEDIA_TRUST_TIERS[r.trust_tier] : 1.0;
          if (r.version_pin) mult *= 0.85;
          const hitBoost = 1.0 + Math.min(0.25, 0.05 * Math.log1p(Math.max(0, Number(r.hit_count || 0))));
          const score = Math.round(base * mult * hitBoost * 10000) / 10000;
          const content = zoom === 0 ? r.zoom0_gist : (zoom === 1 ? r.zoom1_anir : extractZoom2Window(r.zoom2_body, query, 10000));
          return {
            entry_id: r.entry_id,
            canonical_topic_key: r.canonical_topic_key,
            title: r.title,
            domain_tags: r.domain_tags,
            trust_tier: r.trust_tier,
            visibility_scope: r.visibility_scope,
            score,
            content
          };
        }).sort((a, b) => b.score - a.score).slice(0, topK);

        const nowIso = new Date().toISOString();
        let gapLogged = false;
        const isRhetoricPartition = String(dbPath || '').toLowerCase().endsWith('rhetoric.db');
        if (scored.length > 0) {
          const upd = db.prepare('UPDATE encyclopedia_entries SET hit_count = hit_count + 1, last_hit_at = ? WHERE entry_id = ?;');
          for (const h of scored) upd.run(nowIso, h.entry_id);
        } else if (!isRhetoricPartition) {
          const qHash = crypto.createHash('sha256').update(query.toLowerCase()).digest('hex').slice(0, 16);
          const ex = db.prepare('SELECT miss_count, first_seen_at FROM encyclopedia_query_gaps WHERE query_hash = ?;').get(qHash);
          const mc = ex ? Number(ex.miss_count) + 1 : 1;
          const fsIso = ex ? ex.first_seen_at : nowIso;
          db.prepare(`
            INSERT OR REPLACE INTO encyclopedia_query_gaps
            (query_hash, raw_query, domain_hint, miss_count, best_bm25, first_seen_at, last_seen_at, resolved_entry_id)
            VALUES (?, ?, ?, ?, 0.0, ?, ?, '');
          `).run(qHash, query.slice(0, 300), domain.slice(0, 80), mc, fsIso, nowIso);
          gapLogged = true;
        }
        return { query, zoom, db_path: dbPath, hits: scored, gap_logged: gapLogged };
      });
      const elapsedMs = (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2);
      out.latency_ms = Number(elapsedMs);
      if (fmt === 'json') {
        return callback({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      }
      let md = `### workbench_encyclopedia_query (Zoom-${zoom} | ${out.hits.length} hits in ${elapsedMs}ms)\n`;
      if (out.hits.length === 0) {
        md += `*Zero matching entries for \`${query}\` (gap logged: \`${out.gap_logged}\`).*`;
      } else {
        for (const h of out.hits) {
          md += `\n#### [${h.score}] ${h.title} (\`${h.canonical_topic_key}\` | \`${h.trust_tier}\`)\n${h.content}\n`;
        }
      }
      callback({ content: [{ type: 'text', text: md.trim() }] });
    } catch (err) {
      callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia query error: ${err.message}` }] });
    }
  }

  function runEncyclopediaLearn(args, callback) {
    const startNs = process.hrtime.bigint();
    const title = String((args && args.title) || '').trim();
    const body = String((args && args.body) || '').trim();
    const fmt = String((args && args.format) || 'markdown').toLowerCase();
    if (!title || !body) {
      return callback({ isError: true, content: [{ type: 'text', text: 'workbench_encyclopedia_learn requires non-empty `title` and `body` strings.' }] });
    }
    const topicKey = (String((args && args.canonical_topic_key) || '').trim() ||
      title.toLowerCase().replace(/[^a-z0-9_.:/-]+/g, '-').replace(/^-+|-+$/g, '')).slice(0, 120) || 'topic';
    const domainTags = String((args && args.domain_tags) || 'sovereign').trim();
    const tierRaw = String((args && args.trust_tier) || 'SOVEREIGN_PROVEN').toUpperCase();
    const tier = Object.prototype.hasOwnProperty.call(ENCYCLOPEDIA_TRUST_TIERS, tierRaw) ? tierRaw : 'SOVEREIGN_PROVEN';
    const visRaw = String((args && args.visibility_scope) || 'INTERNAL_ONLY').toUpperCase();
    const vis = (visRaw === 'PUBLIC_SAFE' || visRaw === 'INTERNAL_ONLY') ? visRaw : 'INTERNAL_ONLY';
    const supersedePrior = (args && args.supersede_prior !== undefined) ? Boolean(args.supersede_prior) : true;
    const purgeSuperseded = (args && args.purge_superseded !== undefined) ? Boolean(args.purge_superseded) : !(args && args.db_path);

    try {
      const resolvedDb = resolveEncyclopediaPartitionDbPath(args, title, body, domainTags);
      const out = withEncyclopediaDb(resolvedDb, (db) => {
        const nowIso = new Date().toISOString();
        const normBody = body.replace(/\r\n?/g, '\n').trim();
        const sha = crypto.createHash('sha256').update(normBody, 'utf8').digest('hex');
        const entryId = `enc-${crypto.createHash('sha256').update(`${topicKey}||${sha}`, 'utf8').digest('hex').slice(0, 16)}`;
        const dup = db.prepare("SELECT entry_id FROM encyclopedia_entries WHERE content_sha256 = ? AND lifecycle_status = 'ACTIVE' LIMIT 1;").get(sha);
        if (dup && dup.entry_id !== entryId) {
          return { entry_id: dup.entry_id, canonical_topic_key: topicKey, status: 'DEDUPLICATED', sha256: sha, superseded_ids: [] };
        }
        const { zoom0, zoom1, zoom2 } = decomposeEncThreeZooms(title, normBody);
        const supersededIds = [];
        db.exec('BEGIN IMMEDIATE;');
        try {
          if (supersedePrior) {
            const priors = db.prepare("SELECT entry_id FROM encyclopedia_entries WHERE canonical_topic_key = ? AND entry_id != ? AND lifecycle_status = 'ACTIVE';").all(topicKey, entryId);
            const delStmt = db.prepare('DELETE FROM encyclopedia_entries WHERE entry_id = ?;');
            const supStmt = db.prepare("UPDATE encyclopedia_entries SET lifecycle_status = 'SUPERSEDED', superseded_by = ?, updated_at = ? WHERE entry_id = ?;");
            const lnkStmt = db.prepare("INSERT OR IGNORE INTO encyclopedia_links(src_entry_id, dst_entry_id, relation_type, created_at) VALUES (?, ?, 'SUPERSEDES', ?);");
            for (const p of priors) {
              supersededIds.push(p.entry_id);
              if (purgeSuperseded) {
                delStmt.run(p.entry_id);
              } else {
                supStmt.run(entryId, nowIso, p.entry_id);
                lnkStmt.run(entryId, p.entry_id, nowIso);
              }
            }
          }
          const existing = db.prepare('SELECT created_at, hit_count, last_hit_at, content_sha256, trust_tier, source_origin, domain_tags, visibility_scope, zoom0_gist, zoom1_anir FROM encyclopedia_entries WHERE entry_id = ?;').get(entryId);
          const createdAt = existing ? existing.created_at : nowIso;
          const hitCount = existing ? Number(existing.hit_count) : 0;
          const lastHitAt = existing ? existing.last_hit_at : '';
          if (
            existing &&
            supersededIds.length === 0 &&
            existing.content_sha256 === sha &&
            existing.trust_tier === tier &&
            existing.source_origin === 'WORKBENCH_LEARN' &&
            existing.domain_tags === domainTags &&
            existing.visibility_scope === vis &&
            existing.zoom0_gist === zoom0 &&
            existing.zoom1_anir === zoom1
          ) {
            db.exec('COMMIT;');
            return { entry_id: entryId, canonical_topic_key: topicKey, trust_tier: tier, visibility_scope: vis, status: 'UNCHANGED', superseded_ids: [], sha256: sha };
          }
          db.prepare(`
            INSERT OR REPLACE INTO encyclopedia_entries (
              entry_id, canonical_topic_key, source_origin, source_ref, domain_tags,
              title, zoom0_gist, zoom1_anir, zoom2_body, trust_tier, visibility_scope,
              lifecycle_status, superseded_by, version_pin, content_sha256,
              hit_count, last_hit_at, created_at, updated_at
            ) VALUES (?, ?, 'WORKBENCH_LEARN', '', ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', '', '', ?, ?, ?, ?, ?);
          `).run(entryId, topicKey, domainTags, title, zoom0, zoom1, zoom2, tier, vis, sha, hitCount, lastHitAt, createdAt, nowIso);
          db.exec('COMMIT;');
        } catch (txErr) {
          try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
          throw txErr;
        }
        return { entry_id: entryId, canonical_topic_key: topicKey, trust_tier: tier, visibility_scope: vis, status: 'UPSERTED', superseded_ids: supersededIds, sha256: sha };
      });
      const elapsedMs = (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2);
      out.latency_ms = Number(elapsedMs);
      if (fmt === 'json') {
        return callback({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      }
      const text = `### workbench_encyclopedia_learn (${out.status} in ${elapsedMs}ms)\n- **Entry ID**: \`${out.entry_id}\`\n- **Topic Key**: \`${out.canonical_topic_key}\`\n- **Superseded**: \`${out.superseded_ids.length}\` prior entries`;
      callback({ content: [{ type: 'text', text }] });
    } catch (err) {
      callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia learn error: ${err.message}` }] });
    }
  }

  function runEncyclopediaGaps(args, callback) {
    const limit = Math.max(1, Math.min(Number((args && args.limit) || 20), 100));
    const fmt = String((args && args.format) || 'markdown').toLowerCase();
    try {
      const gaps = withEncyclopediaDb(args && args.db_path, (db) => {
        return db.prepare("SELECT * FROM encyclopedia_query_gaps WHERE resolved_entry_id = '' ORDER BY miss_count DESC, last_seen_at DESC LIMIT ?;").all(limit);
      });
      if (fmt === 'json') {
        return callback({ content: [{ type: 'text', text: JSON.stringify({ count: gaps.length, gaps }, null, 2) }] });
      }
      let md = `### workbench_encyclopedia_gaps (${gaps.length} unresolved gaps)\n`;
      if (gaps.length === 0) {
        md += '*Zero unresolved query gaps.*';
      } else {
        for (const g of gaps) {
          md += `- **${g.raw_query}** (misses: \`${g.miss_count}\`, domain: \`${g.domain_hint || 'any'}\`, last: \`${g.last_seen_at}\`)\n`;
        }
      }
      callback({ content: [{ type: 'text', text: md.trim() }] });
    } catch (err) {
      callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia gaps error: ${err.message}` }] });
    }
  }

  return {
    resolveEncyclopediaDbPath,
    withEncyclopediaDb,
    loadEncyclopediaConfig,
    resolveEncyclopediaPartitionDbPath,
    decomposeEncThreeZooms,
    runEncyclopediaQuery,
    runEncyclopediaLearn,
    runEncyclopediaGaps
  };
}

module.exports = {
  createEncyclopediaEngine
};
