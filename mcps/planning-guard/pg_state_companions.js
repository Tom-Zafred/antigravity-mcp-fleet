/**
 * planning-guard v7.0.1 - L0 Companion Rules & Explicit svn add Parser (pg_state_companions.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');

function resolveCompanionBundleSiblings(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/');
  if (!norm) return [];
  const slashIdx = norm.lastIndexOf('/');
  const dirPrefix = slashIdx >= 0 ? norm.slice(0, slashIdx + 1) : '';
  const baseName = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  const extMatch = baseName.match(/\.(js|css)$/i);
  if (!extMatch) return [];
  const ext = extMatch[0];
  const stem = baseName.slice(0, -ext.length);
  if (!stem) return [];

  const candidates = [];
  if (/(?:\.min|-mini)$/i.test(stem)) {
    const rawStem = stem.replace(/(?:\.min|-mini)$/i, '');
    if (rawStem) {
      candidates.push(
        `${rawStem}${ext}`,
        `${rawStem}Origin${ext}`,
        `${rawStem}-Origin${ext}`,
        `${rawStem}_Origin${ext}`,
        `${rawStem}.min${ext}`,
        `${rawStem}-mini${ext}`
      );
    }
  } else {
    candidates.push(`${stem}.min${ext}`, `${stem}-mini${ext}`);
    if (stem.length > 6 && /Origin$/i.test(stem)) {
      const originBase = stem.slice(0, -6).replace(/[-_]+$/, '');
      if (originBase) {
        candidates.push(`${originBase}-mini${ext}`, `${originBase}.min${ext}`);
      }
    }
  }

  const selfLower = baseName.toLowerCase();
  const seen = new Set([selfLower]);
  const out = [];
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(`${dirPrefix}${cand}`);
    }
  }
  return out;
}

function resolvePackageCompanionFiles(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return [];
  const m = norm.match(/^mcps\/([^\/]+)\/(.+)$/i);
  if (!m) return [];
  const pkgName = m[1];
  const innerPath = m[2];
  if (!pkgName || !innerPath) return [];
  if (innerPath.toLowerCase() === 'checksums.json') return [];
  return [`mcps/${pkgName}/checksums.json`];
}

function splitShellCommandSegments(cmdStr) {
  const segs = [];
  let cur = '';
  let inQuote = null;
  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i];
    const next = i + 1 < cmdStr.length ? cmdStr[i + 1] : '';
    if (inQuote) {
      cur += ch;
      if (ch === '\\' && next) {
        cur += next;
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\r' || ch === '\n') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function tokenizeShellArgs(argStr) {
  const out = [];
  let cur = '';
  let inQuote = null;
  let hasContent = false;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else {
        cur += ch;
        hasContent = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      hasContent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasContent) {
        out.push(cur);
        cur = '';
        hasContent = false;
      }
      continue;
    }
    cur += ch;
    hasContent = true;
  }
  if (hasContent) out.push(cur);
  return out;
}

function extractExplicitSvnAddTargets(stepCmds = [], workspaceRoot = '') {
  const allowedAbs = new Set();
  if (!workspaceRoot || !Array.isArray(stepCmds) || stepCmds.length === 0) return allowedAbs;
  const wsAbs = path.resolve(workspaceRoot);
  const flagWithValue = new Set(['--depth', '--targets', '--changelist', '--cl', '--config-dir', '--encoding', '--username', '--password']);
  for (const cmdItem of stepCmds) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr || !/\bsvn(?:\.exe)?\s+add\b/i.test(cmdStr)) continue;
    for (const seg of splitShellCommandSegments(cmdStr)) {
      const svnAddM = seg.match(/^(?:&\s*)?svn(?:\.exe)?\s+add(?:\s+([\s\S]*))?$/i);
      if (!svnAddM || !svnAddM[1]) continue;
      const tokens = tokenizeShellArgs(svnAddM[1]);
      const segCandidates = [];
      let hasWildcardOrUnsafe = false;
      for (let i = 0; i < tokens.length; i++) {
        const tok = String(tokens[i] || '').trim();
        if (!tok) continue;
        if (tok.startsWith('-')) {
          if (flagWithValue.has(tok.toLowerCase())) i++;
          continue;
        }
        if (/[*?\[\]]/.test(tok) || tok === '.' || tok === '..' || tok === '/' || tok === '\\' || /[\\/]$/.test(tok)) {
          hasWildcardOrUnsafe = true;
          break;
        }
        const absTarget = path.isAbsolute(tok) ? path.resolve(tok) : path.resolve(wsAbs, tok);
        const relCheck = path.relative(wsAbs, absTarget);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          hasWildcardOrUnsafe = true;
          break;
        }
        if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory()) {
          hasWildcardOrUnsafe = true;
          break;
        }
        segCandidates.push(absTarget.replace(/\\/g, '/').toLowerCase());
      }
      if (!hasWildcardOrUnsafe) {
        for (const c of segCandidates) allowedAbs.add(c);
      }
    }
  }
  return allowedAbs;
}

function matchCompanionGlob(value, pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_DIR__')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/__GLOBSTAR_DIR__/g, '(?:.*/)?')
    .replace(/__GLOBSTAR__/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(value);
  } catch (err) {
    void err;
    return false;
  }
}

function matchesCompanionTrigger(triggerRaw, norm, normLower, baseName, baseNameLower) {
  const trigger = String(triggerRaw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trigger) return false;
  const tLower = trigger.toLowerCase();
  if (/[*?]/.test(trigger)) {
    if (matchCompanionGlob(norm, trigger)) return true;
    if (!trigger.includes('/') && matchCompanionGlob(baseName, trigger)) return true;
    return false;
  }
  if (tLower.startsWith('.')) return normLower.endsWith(tLower);
  if (tLower.endsWith('/')) return normLower.startsWith(tLower);
  return (
    normLower === tLower ||
    normLower.endsWith(`/${tLower}`) ||
    normLower.startsWith(`${tLower}/`) ||
    baseNameLower === tLower
  );
}

function expandCompanionToken(rawComp, dirName, stemName, baseName, pkgName) {
  let comp = String(rawComp || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!comp) return '';
  if (comp.includes('{dir}')) comp = comp.replace(/\{dir\}/g, dirName === '.' ? '' : dirName);
  if (comp.includes('{name}')) comp = comp.replace(/\{name\}/g, stemName);
  if (comp.includes('{file}')) comp = comp.replace(/\{file\}/g, baseName);
  if (comp.includes('{pkg}')) {
    if (!pkgName) return '';
    comp = comp.replace(/\{pkg\}/g, pkgName);
  }
  comp = path.posix.normalize(comp.replace(/^\/+/, ''));
  if (!comp || comp === '.' || comp.startsWith('..') || comp.includes('/../')) return '';
  return comp;
}

function resolveWorkspaceCompanionFiles(relPath, companionRules = null) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || !Array.isArray(companionRules) || companionRules.length === 0) return [];
  const normLower = norm.toLowerCase();
  const baseName = path.posix.basename(norm);
  const baseNameLower = baseName.toLowerCase();
  const extName = path.posix.extname(baseName);
  const stemName = extName ? baseName.slice(0, -extName.length) : baseName;
  const dirName = path.posix.dirname(norm);
  const pkgMatch = norm.match(/^mcps\/([^\/]+)\//i);
  const pkgName = pkgMatch ? pkgMatch[1] : '';

  const out = new Set();
  for (const rule of companionRules) {
    if (!rule) continue;
    if (typeof rule === 'string') {
      const trimmed = rule.trim();
      if (!trimmed) continue;
      const arrowM = trimmed.match(/^(.+?)(?:=>|->)(.+)$/);
      if (arrowM) {
        if (!matchesCompanionTrigger(arrowM[1], norm, normLower, baseName, baseNameLower)) continue;
        for (const c of arrowM[2].split(/[,;]/)) {
          const exp = expandCompanionToken(c, dirName, stemName, baseName, pkgName);
          if (exp && exp.toLowerCase() !== normLower) out.add(exp);
        }
      } else {
        const exp = expandCompanionToken(trimmed, dirName, stemName, baseName, pkgName);
        if (exp && exp.toLowerCase() !== normLower) out.add(exp);
      }
      continue;
    }
    if (typeof rule === 'object') {
      const trigger = rule.trigger || rule.match || rule.pattern || '';
      if (!matchesCompanionTrigger(trigger, norm, normLower, baseName, baseNameLower)) continue;
      const rawComps = Array.isArray(rule.companions)
        ? rule.companions
        : (typeof rule.companions === 'string'
          ? rule.companions.split(/[,;]/)
          : (rule.companion ? [rule.companion] : []));
      for (const c of rawComps) {
        const exp = expandCompanionToken(c, dirName, stemName, baseName, pkgName);
        if (exp && exp.toLowerCase() !== normLower) out.add(exp);
      }
    }
  }
  return Array.from(out);
}

module.exports = {
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  extractExplicitSvnAddTargets,
  resolveWorkspaceCompanionFiles
};
