/**
 * planning-guard v7.0.1 - L2 SEP-1865 Cockpit Resource Registry (pg_sg_resources.js)
 * Architecture: Acyclic L2 module (./pg_sg_cockpit + Node builtins, MAX_LOC <= 200, MAX_FN_LOC <= 80)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgSgCockpit = require('./pg_sg_cockpit');

const COCKPIT_RESOURCE_URI = 'ui://planning-guard/cockpit.html';
const LEGACY_COCKPIT_RESOURCE_URI = 'ui://session-guard/cockpit.html';
const COCKPIT_MIME_TYPE = 'text/html;profile=mcp-app';

const RESOURCES = Object.freeze([
  {
    uri: COCKPIT_RESOURCE_URI,
    name: 'Planning & Session Cockpit',
    description: 'Self-contained SEP-1865 Session & Planning Cockpit UI (Dual Cap, Token Groups, Prompt Cache & Quick Actions).',
    mimeType: COCKPIT_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } }
  },
  {
    uri: LEGACY_COCKPIT_RESOURCE_URI,
    name: 'Session Cockpit (Legacy URI)',
    description: 'Legacy SEP-1865 alias URI serving the Planning & Session Cockpit UI.',
    mimeType: COCKPIT_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } }
  }
]);

let htmlCache = { filePath: '', mtimeMs: 0, size: 0, html: '' };

function resetResourceHtmlCache() {
  htmlCache = { filePath: '', mtimeMs: 0, size: 0, html: '' };
}

function resolveCockpitHtmlPath(opts = {}) {
  if (opts && typeof opts.htmlPath === 'string' && opts.htmlPath.trim()) {
    return path.resolve(opts.htmlPath.trim());
  }
  const envPg = process.env.PLANNING_GUARD_APP_HTML;
  if (envPg && String(envPg).trim()) return path.resolve(String(envPg).trim());
  const envSg = process.env.SESSION_GUARD_APP_HTML;
  if (envSg && String(envSg).trim()) return path.resolve(String(envSg).trim());
  const localPath = path.join(__dirname, 'cockpit.html');
  if (fs.existsSync(localPath)) return localPath;
  const siblingPath = path.resolve(__dirname, '..', 'session-guard', 'cockpit.html');
  if (fs.existsSync(siblingPath)) return siblingPath;
  return localPath;
}

function readCockpitHtml(opts = {}) {
  const targetPath = resolveCockpitHtmlPath(opts);
  if (!fs.existsSync(targetPath)) {
    const err = new Error(`Cockpit UI resource not found at ${targetPath}`);
    err.code = 'ENOENT';
    throw err;
  }
  const st = fs.statSync(targetPath);
  if (htmlCache.html && htmlCache.filePath === targetPath && htmlCache.mtimeMs === st.mtimeMs && htmlCache.size === st.size) {
    return htmlCache.html;
  }
  const html = fs.readFileSync(targetPath, 'utf8');
  htmlCache = { filePath: targetPath, mtimeMs: st.mtimeMs, size: st.size, html };
  return html;
}

function handleResourcesList() {
  return { resources: RESOURCES.slice() };
}

function handleResourcesRead(params = {}, opts = {}) {
  const uri = params && typeof params.uri === 'string' ? params.uri.trim() : '';
  if (uri !== COCKPIT_RESOURCE_URI && uri !== LEGACY_COCKPIT_RESOURCE_URI) {
    return {
      error: {
        code: -32002,
        message: `Resource not found: ${uri || '(empty)'}`
      }
    };
  }
  try {
    const html = readCockpitHtml(opts);
    return {
      contents: [
        {
          uri,
          mimeType: COCKPIT_MIME_TYPE,
          text: html
        }
      ]
    };
  } catch (err) {
    return {
      error: {
        code: -32603,
        message: `Failed to read cockpit resource: ${err && err.message ? err.message : String(err)}`
      }
    };
  }
}

module.exports = {
  COCKPIT_RESOURCE_URI,
  LEGACY_COCKPIT_RESOURCE_URI,
  COCKPIT_MIME_TYPE,
  RESOURCES,
  readCockpitHtml,
  handleResourcesList,
  handleResourcesRead,
  resetResourceHtmlCache,
  cockpit: pgSgCockpit
};
