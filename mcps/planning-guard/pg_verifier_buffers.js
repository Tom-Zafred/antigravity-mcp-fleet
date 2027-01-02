/**
 * planning-guard v7.0.1 - Verifier Patched Buffer Syntax & Contract Checks (pg_verifier_buffers.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins + js_scan + js_ast)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { stripJsCommentsAndLiterals } = require('./pg_verifier_js_scan');
const {
  findDuplicateTopLevelJsFunctions,
  scanSqlLiteralsAndCode,
  extractJsExportsInfo
} = require('./pg_verifier_js_ast');

function normalizeBufferEntries(memFiles) {
  const entries = memFiles instanceof Map
    ? Array.from(memFiles.entries())
    : Object.entries(memFiles || {});
  const memMap = new Map();
  for (const [relFile, content] of entries) {
    const normRel = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
    memMap.set(normRel.toLowerCase(), {
      rawRel: normRel,
      text: typeof content === 'string' ? content : String(content || '')
    });
  }
  return { entries, memMap };
}

function resolveLocalImportTarget(memMap, workspaceRoot, fromRel, spec) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return null;
  const baseDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(baseDir, spec));
  const ext = path.posix.extname(joined).toLowerCase();
  const candidates = ext
    ? [joined]
    : [joined, `${joined}.js`, `${joined}.cjs`, `${joined}.mjs`, `${joined}/index.js`, `${joined}/index.cjs`, `${joined}/index.mjs`];
  for (const cand of candidates) {
    const cNorm = cand.replace(/^\.\//, '');
    const cKey = cNorm.toLowerCase();
    if (memMap.has(cKey)) {
      const hit = memMap.get(cKey);
      return { rel: hit.rawRel, text: hit.text };
    }
    if (workspaceRoot) {
      try {
        const absCand = path.resolve(workspaceRoot, cNorm);
        if (fs.existsSync(absCand) && fs.statSync(absCand).isFile()) {
          return { rel: cNorm, text: fs.readFileSync(absCand, 'utf8') };
        }
      } catch (readErr) {
        void readErr;
      }
    }
  }
  return null;
}

function isTryGuardedImport(src, idx) {
  const lookback = src.slice(Math.max(0, idx - 220), idx);
  let searchFrom = lookback.length;
  while (searchFrom > 0) {
    const lastTry = lookback.lastIndexOf('try', searchFrom - 1);
    if (lastTry < 0) return false;
    searchFrom = lastTry;
    if (lastTry > 0 && /[A-Za-z0-9_$]/.test(lookback[lastTry - 1])) continue;
    const afterTry = lookback.slice(lastTry);
    if (!/^try\s*\{/.test(afterTry)) continue;
    if (/\bcatch\b/.test(afterTry)) return false;
    return true;
  }
  return false;
}

function extractRelativeImportSpecs(cleanSrc) {
  const reqRx = /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  const impRx = /^\s*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm;
  const specs = [];
  let m;
  while ((m = reqRx.exec(cleanSrc)) !== null) {
    if (!isTryGuardedImport(cleanSrc, m.index)) {
      specs.push({ rawNames: m[1], spec: m[2], mode: 'cjs' });
    }
  }
  while ((m = impRx.exec(cleanSrc)) !== null) {
    if (!isTryGuardedImport(cleanSrc, m.index)) {
      specs.push({ rawNames: m[1], spec: m[2], mode: 'esm' });
    }
  }
  return specs;
}

function checkSingleImportContract(normRel, s, target, exportsCache, errors) {
  if (!target) return;
  const tExt = path.posix.extname(target.rel).toLowerCase();
  if (tExt !== '.js' && tExt !== '.cjs' && tExt !== '.mjs') return;
  if (/(?:\.min|-mini)\.(?:js|cjs|mjs)$/i.test(target.rel)) return;
  const key = target.rel.toLowerCase();
  let expInfo = exportsCache.get(key);
  if (!expInfo) {
    expInfo = extractJsExportsInfo(target.text);
    exportsCache.set(key, expInfo);
  }
  if (expInfo.dynamic || expInfo.names.size === 0) return;
  for (const rawItem of s.rawNames.split(',')) {
    const cleaned = rawItem.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!cleaned || cleaned.startsWith('...')) continue;
    const symMatch = s.mode === 'cjs'
      ? cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*[:=]|$)/)
      : cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+|$)/);
    if (!symMatch) continue;
    const sym = symMatch[1];
    if (!expInfo.names.has(sym)) {
      errors.push(`BLOCKED_BY_CONTRACT_DRIFT [${normRel}]: Imported symbol "${sym}" from "${s.spec}" is not exported by ${target.rel}.`);
    }
  }
}

function validatePatchedBuffersContracts(memFiles, workspaceRoot = '') {
  const errors = [];
  const { memMap } = normalizeBufferEntries(memFiles);
  const exportsCache = new Map();
  for (const [, info] of memMap.entries()) {
    const normRel = info.rawRel;
    const ext = path.posix.extname(normRel).toLowerCase();
    if (ext !== '.js' && ext !== '.cjs' && ext !== '.mjs') continue;
    if (/(?:\.min|-mini)\.(?:js|cjs|mjs)$/i.test(normRel)) continue;
    const cleanSrc = stripJsCommentsAndLiterals(info.text, { preserveRequireSpecifiers: true });
    for (const s of extractRelativeImportSpecs(cleanSrc)) {
      const target = resolveLocalImportTarget(memMap, workspaceRoot, normRel, s.spec);
      checkSingleImportContract(normRel, s, target, exportsCache, errors);
    }
  }
  return errors;
}

function checkBufferSyntaxByExt(normRel, ext, text, errors, pyBatch) {
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    try {
      new vm.Script(text, { filename: normRel });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (!/Cannot use import statement outside a module|Unexpected token 'export'/i.test(msg)) {
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: ${msg}`);
      }
    }
    for (const fnName of findDuplicateTopLevelJsFunctions(text)) {
      errors.push(`BLOCKED_BY_DUPLICATE_FUNCTION_DECLARATION [${normRel}]: Duplicate top-level function "${fnName}".`);
    }
    return;
  }
  if (ext === '.sql') {
    if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) {
      errors.push(`BLOCKED_BY_SQL_BOM_VIOLATION [${normRel}]: UTF-8 BOM detected; save SQL files as UTF-8 without BOM.`);
    }
    const sqlScan = scanSqlLiteralsAndCode(text);
    const colMatch = sqlScan.code.match(/\b(?:Croatian|Polish|Cyrillic_General|Turkish|Czech|Slovak|Hungarian|Slovenian)_CI_AS\b/i);
    if (colMatch) {
      errors.push(`BLOCKED_BY_SQL_COLLATION_VIOLATION [${normRel}]: Forbidden regional collation ${colMatch[0]} detected; use Latin1_General_CI_AS or COLLATE DATABASE_DEFAULT.`);
    }
    for (const lit of sqlScan.literals) {
      if (!lit.prefixed && /[^\x00-\x7F]/.test(lit.value)) {
        errors.push(`BLOCKED_BY_SQL_UNPREFIXED_UNICODE [${normRel}:L${lit.line}]: Unprefixed non-ASCII SQL string literal detected; prefix Unicode literals with N'...'.`);
      }
    }
    return;
  }
  if (ext === '.cs' || ext === '.aspx' || ext === '.ascx' || ext === '.ashx') {
    if (/\r\n/.test(text) && /(?:^|[^\r])\n/.test(text)) {
      errors.push(`BLOCKED_BY_MIXED_EOL [${normRel}]: Mixed CRLF and LF line endings detected; use consistent CRLF or LF.`);
    }
    if (/\bCroatian_CI_AS\b/i.test(text)) {
      errors.push(`BLOCKED_BY_SQL_COLLATION_VIOLATION [${normRel}]: Forbidden regional collation Croatian_CI_AS detected; use Latin1_General_CI_AS or COLLATE DATABASE_DEFAULT.`);
    }
    return;
  }
  if (ext === '.json') {
    try {
      JSON.parse(text);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: Invalid JSON (${msg})`);
    }
    return;
  }
  if (ext === '.py') {
    pyBatch.push({ file: normRel, code: text });
  }
}

function formatPyVerifierErr(err) {
  const raw = err && (err.stderr || err.message) ? (err.stderr || err.message) : err;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || 'unknown error');
  return text.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
}

function validatePythonBatchSyntax(pyBatch, workspaceRoot, errors, opts = {}) {
  if (pyBatch.length === 0) return;
  const execFn = opts && typeof opts.exec === 'function' ? opts.exec : execFileSync;
  const pyScript = [
    'import ast, json, sys',
    'items = json.loads(sys.stdin.read())',
    'errs = []',
    'for it in items:',
    '    try:',
    '        ast.parse(it["code"], filename=it["file"])',
    '    except SyntaxError as e:',
    '        errs.append(f\'{it["file"]}:L{e.lineno}: {e.msg}\')',
    'sys.stdout.write(json.dumps(errs))'
  ].join('\n');
  const pyExecOpts = {
    input: JSON.stringify(pyBatch),
    cwd: workspaceRoot || process.cwd(),
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true
  };
  const pyCandidates = [
    ['python', ['-S', '-c', pyScript]],
    ['python3', ['-S', '-c', pyScript]],
    ['py', ['-3', '-S', '-c', pyScript]]
  ];
  let firstVerifierErr = null;
  for (const [pyBin, pyArgs] of pyCandidates) {
    let out = '';
    try {
      out = execFn(pyBin, pyArgs, pyExecOpts);
    } catch (candErr) {
      if (candErr && candErr.code === 'ENOENT') continue;
      if (!firstVerifierErr) firstVerifierErr = { bin: pyBin, err: candErr };
      if (candErr && candErr.code === 'ETIMEDOUT') break;
      continue;
    }
    try {
      const trimmed = String(out == null ? '' : out).trim();
      if (!trimmed) throw new Error('empty stdout from Python AST verifier');
      const pyErrs = JSON.parse(trimmed);
      if (!Array.isArray(pyErrs)) throw new Error('non-array JSON output from Python AST verifier');
      for (const pe of pyErrs) {
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${pe}]`);
      }
      return;
    } catch (parseErr) {
      if (!firstVerifierErr) firstVerifierErr = { bin: pyBin, err: parseErr, parseFailure: true };
    }
  }
  if (!firstVerifierErr) return;
  const pyExecErr = firstVerifierErr.err;
  const errCode = pyExecErr && pyExecErr.code ? String(pyExecErr.code) : '';
  const stderr = pyExecErr && pyExecErr.stderr ? (Buffer.isBuffer(pyExecErr.stderr) ? pyExecErr.stderr.toString('utf8') : String(pyExecErr.stderr)) : '';
  if (errCode === 'ETIMEDOUT') {
    errors.push('BLOCKED_BY_PATCH_SYNTAX_ERROR [python_timeout]: Python AST syntax verifier timed out after 30000ms');
  } else if (!firstVerifierErr.parseFailure && stderr && /SyntaxError/i.test(stderr)) {
    errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [python]: ${stderr.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)}`);
  } else {
    errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [python_verifier_error]: ${firstVerifierErr.bin} failed (${formatPyVerifierErr(pyExecErr)})`);
  }
}

function validatePatchedBuffersSyntax(memFiles, workspaceRoot = '', opts = {}) {
  const errors = [];
  const { entries } = normalizeBufferEntries(memFiles);
  const pyBatch = [];
  for (const [relFile, content] of entries) {
    const normRel = String(relFile || '').replace(/\\/g, '/');
    const ext = path.extname(normRel).toLowerCase();
    const text = typeof content === 'string' ? content : String(content || '');
    checkBufferSyntaxByExt(normRel, ext, text, errors, pyBatch);
  }
  const contractErrs = validatePatchedBuffersContracts(memFiles, workspaceRoot);
  if (contractErrs.length > 0) errors.push(...contractErrs);
  validatePythonBatchSyntax(pyBatch, workspaceRoot, errors, opts);
  return { ok: errors.length === 0, errors };
}

module.exports = {
  validatePatchedBuffersContracts,
  validatePatchedBuffersSyntax
};
