'use strict';

/**
 * planning-guard v7.0.1 - Step Verify Command Parser & Parallel Runner (pg_step_verify_cmd.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only node:path and node:child_process)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PARALLEL_NODE_WORKER_SRC = [
  "const fs = require('node:fs');",
  "const { spawn } = require('node:child_process');",
  "const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
  "const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];",
  "const timeoutMs = Math.max(100, Number(payload.timeoutMs) || 60000);",
  "const conc = Math.max(1, Math.min(4, Number(payload.concurrency) || 4, jobs.length || 1));",
  "const startMs = Date.now();",
  "const active = new Map();",
  "const outputs = new Array(jobs.length);",
  "let nextIdx = 0, aborted = false, timedOut = false, firstFail = null, finished = false, activeAtTimeout = [];",
  "function pushTailChunk(arr, stateObj, chunk) {",
  "  arr.push(chunk);",
  "  stateObj.bytes += chunk.length;",
  "  while (stateObj.bytes > 262144 && arr.length > 1) {",
  "    const dropped = arr.shift();",
  "    stateObj.bytes -= dropped.length;",
  "  }",
  "}",
  "function capStr(bufs) { return Buffer.concat(bufs).toString('utf8').slice(-262144); }",
  "function killAll() {",
  "  for (const ent of active.values()) {",
  "    try { ent.child.kill('SIGKILL'); } catch (sigErr) { void sigErr; try { ent.child.kill(); } catch (killErr) { void killErr; } }",
  "  }",
  "}",
  "function finish() {",
  "  if (finished) return;",
  "  finished = true;",
  "  clearTimeout(deadlineTimer);",
  "  const elapsedMs = Date.now() - startMs;",
  "  if (timedOut) {",
  "    const target = activeAtTimeout[0] || firstFail || { rawCmd: jobs[0] ? jobs[0].rawCmd : '', out: [], err: [] };",
  "    const activeCmds = activeAtTimeout.length > 0 ? activeAtTimeout.map(e => e.rawCmd).join(' && ') : target.rawCmd;",
  "    process.stdout.write(JSON.stringify({",
  "      ok: false, timedOut: true, elapsedMs, timeoutMs, failedSubCmd: activeCmds, exitCode: 124,",
  "      stdout: capStr(target.out || []), stderr: capStr(target.err || [])",
  "    }));",
  "    process.exit(124);",
  "  }",
  "  if (firstFail) {",
  "    process.stdout.write(JSON.stringify({",
  "      ok: false, timedOut: false, elapsedMs, timeoutMs, failedSubCmd: firstFail.rawCmd, exitCode: firstFail.code || 1,",
  "      stdout: firstFail.stdout, stderr: firstFail.stderr",
  "    }));",
  "    process.exit(firstFail.code || 1);",
  "  }",
  "  process.stdout.write(JSON.stringify({ ok: true, timedOut: false, elapsedMs, timeoutMs, results: outputs }));",
  "  process.exit(0);",
  "}",
  "const deadlineTimer = setTimeout(() => {",
  "  timedOut = true;",
  "  activeAtTimeout = Array.from(active.values());",
  "  killAll();",
  "  setTimeout(finish, 400).unref();",
  "}, timeoutMs);",
  "function pump() {",
  "  if (finished) return;",
  "  if ((aborted || timedOut || nextIdx >= jobs.length) && active.size === 0) { finish(); return; }",
  "  while (!aborted && !timedOut && active.size < conc && nextIdx < jobs.length) {",
  "    const idx = nextIdx++;",
  "    const job = jobs[idx];",
  "    const out = [], err = [], outState = { bytes: 0 }, errState = { bytes: 0 };",
  "    let child;",
  "    try {",
  "      child = spawn(process.execPath, job.args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });",
  "    } catch (spawnErr) {",
  "      aborted = true;",
  "      firstFail = { idx, rawCmd: job.rawCmd, code: 1, stdout: '', stderr: String((spawnErr && spawnErr.message) || spawnErr) };",
  "      killAll();",
  "      if (active.size === 0) finish();",
  "      return;",
  "    }",
  "    const ent = { idx, rawCmd: job.rawCmd, child, out, err };",
  "    active.set(idx, ent);",
  "    if (child.stdout) child.stdout.on('data', d => pushTailChunk(out, outState, d));",
  "    if (child.stderr) child.stderr.on('data', d => pushTailChunk(err, errState, d));",
  "    let settled = false;",
  "    const onDone = (code, errObj) => {",
  "      if (settled) return;",
  "      settled = true;",
  "      active.delete(idx);",
  "      const sOut = capStr(out);",
  "      const sErr = capStr(err) + (errObj ? ('\\n' + String(errObj.message || errObj)) : '');",
  "      outputs[idx] = { rawCmd: job.rawCmd, stdout: sOut, stderr: sErr, code: code === null ? 1 : code };",
  "      if (!timedOut && (code !== 0 || errObj)) {",
  "        if (!aborted) {",
  "          aborted = true;",
  "          firstFail = { idx, rawCmd: job.rawCmd, code: (typeof code === 'number' && code !== 0) ? code : 1, stdout: sOut, stderr: sErr };",
  "          killAll();",
  "        }",
  "      }",
  "      pump();",
  "    };",
  "    child.on('error', e => onDone(1, e));",
  "    child.on('close', code => onDone(code, null));",
  "  }",
  "}",
  "pump();"
].join('\n');

function splitSafeVerifyAndChain(cmdStr) {
  const raw = String(cmdStr || '').trim();
  if (!raw) return [];
  const parts = [];
  let buf = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      buf += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '&' && raw[i + 1] === '&') {
      const seg = buf.trim();
      if (!seg) return [raw];
      parts.push(seg);
      buf = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '(' || ch === ')' || ch === '`') {
      return [raw];
    }
    buf += ch;
  }
  if (quote) return [raw];
  const tail = buf.trim();
  if (!tail) return [raw];
  parts.push(tail);
  return parts;
}

function parseVerifyArgvTokens(cmdStr) {
  const s = String(cmdStr || '').trim();
  if (!s) return [];
  const tokens = [];
  let cur = '';
  let inTok = false;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      inTok = true;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      inTok = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      inTok = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inTok = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) {
        tokens.push(cur);
        cur = '';
        inTok = false;
      }
      continue;
    }
    cur += ch;
    inTok = true;
  }
  if (quote) return null;
  if (inTok) tokens.push(cur);
  return tokens;
}

function normaliseCheckedTargetKey(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRedundantNodeCheckSubCmd(subCmd, verifyCwd, checkedJsTargets) {
  if (!(checkedJsTargets instanceof Set) || checkedJsTargets.size === 0) return false;
  const tokens = parseVerifyArgvTokens(subCmd);
  if (!tokens || tokens.length < 3) return false;
  if (!/^node(?:\.exe)?$/i.test(path.basename(tokens[0]))) return false;
  if (tokens[1] !== '--check' && tokens[1] !== '-c') return false;
  const fileArgs = tokens.slice(2);
  if (fileArgs.length === 0) return false;
  for (const arg of fileArgs) {
    if (!arg || arg.startsWith('-') || /[*?[\]{}]/.test(arg)) return false;
    const full = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(verifyCwd, arg);
    if (!checkedJsTargets.has(normaliseCheckedTargetKey(full))) return false;
  }
  return true;
}

function extractParallelNodeScriptJob(subCmd, verifyCwd) {
  const tokens = parseVerifyArgvTokens(subCmd);
  if (!tokens || tokens.length < 2) return null;
  if (!/^node(?:\.exe)?$/i.test(path.basename(tokens[0]))) return null;
  const scriptTok = tokens[1];
  if (!scriptTok || scriptTok.startsWith('-') || !/\.(?:js|mjs|cjs)$/i.test(scriptTok)) return null;
  const normScript = scriptTok.replace(/\\/g, '/');
  if (/(?:^|\/)(?:install|align_fleet_versions|build|minify|deploy|setup|init|clean|verify_release_readiness|verify_all|verify_public_fleet|test_all)[^/]*\.(?:js|mjs|cjs)$/i.test(normScript)) {
    return null;
  }
  if (/(?:^|\/)mcps\/[^/]+\/verify\.js$/i.test(normScript)) {
    return null;
  }
  const isReadOnlySuite = /(?:^|\/)(?:verify|test|lint|check|audit|benchmark)[^/]*\.(?:js|mjs|cjs)$/i.test(normScript) ||
    /(?:^|\/)tests\/[^/]+\.(?:js|mjs|cjs)$/i.test(normScript);
  if (!isReadOnlySuite) return null;
  const restArgs = tokens.slice(2);
  for (const a of restArgs) {
    if (/^--?(?:write|fix|install|refresh|refresh-checksums|clean|init|update|sync|deploy|reset|apply|delete|remove|prune|migrate|commit)$/i.test(a)) {
      return null;
    }
  }
  const fullScript = path.isAbsolute(scriptTok) ? path.resolve(scriptTok) : path.resolve(verifyCwd, scriptTok);
  const normFullScript = fullScript.replace(/\\/g, '/');
  if (/(?:^|\/)mcps\/[^/]+\/verify\.js$/i.test(normFullScript)) {
    return null;
  }
  return {
    rawCmd: subCmd,
    scriptKey: normaliseCheckedTargetKey(fullScript),
    args: tokens.slice(1)
  };
}

function runParallelNodeVerifyBatch(jobs, verifyCwd, timeoutMs) {
  const batchStartMs = Date.now();
  const clampedTimeout = Math.max(100, Math.round(Number(timeoutMs) || 60000));
  const payload = JSON.stringify({
    jobs: jobs.map(j => ({ rawCmd: j.rawCmd, args: j.args })),
    timeoutMs: clampedTimeout,
    concurrency: Math.min(4, jobs.length)
  });
  let rawOut = '';
  try {
    rawOut = execFileSync(process.execPath, ['-e', PARALLEL_NODE_WORKER_SRC], {
      cwd: verifyCwd,
      input: payload,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: clampedTimeout + 3000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    }).toString('utf8');
  } catch (execErr) {
    const errStdout = execErr && execErr.stdout ? execErr.stdout.toString('utf8').trim() : '';
    let parsed = null;
    if (errStdout) {
      try { parsed = JSON.parse(errStdout); } catch (parseErr) { void parseErr; }
    }
    if (parsed && parsed.timedOut) {
      const tErr = new Error(`AUTO_VERIFY_TIMEOUT: ${parsed.failedSubCmd || 'parallel verify'}`);
      tErr.code = 'ETIMEDOUT';
      tErr.killed = true;
      tErr.elapsedMs = parsed.elapsedMs;
      tErr.timeoutMs = parsed.timeoutMs || clampedTimeout;
      tErr.failedSubCmd = parsed.failedSubCmd || jobs.map(j => j.rawCmd).join(' && ');
      tErr.stdout = parsed.stdout || '';
      tErr.stderr = parsed.stderr || '';
      throw tErr;
    }
    if (parsed && parsed.ok === false) {
      const fErr = new Error(`Command failed: ${parsed.failedSubCmd || 'parallel verify'}`);
      fErr.status = Number.isFinite(Number(parsed.exitCode)) ? Number(parsed.exitCode) : 1;
      fErr.failedSubCmd = parsed.failedSubCmd || '';
      fErr.stdout = parsed.stdout || '';
      fErr.stderr = parsed.stderr || '';
      throw fErr;
    }
    if (execErr && (execErr.code === 'ETIMEDOUT' || execErr.killed === true)) {
      execErr.code = 'ETIMEDOUT';
      execErr.elapsedMs = Date.now() - batchStartMs;
      execErr.timeoutMs = clampedTimeout;
      execErr.failedSubCmd = jobs.map(j => j.rawCmd).join(' && ');
    }
    throw execErr;
  }
  const parsedOk = rawOut.trim() ? JSON.parse(rawOut.trim()) : { results: [] };
  return Array.isArray(parsedOk.results) ? parsedOk.results : [];
}

module.exports = {
  splitSafeVerifyAndChain,
  parseVerifyArgvTokens,
  normaliseCheckedTargetKey,
  isRedundantNodeCheckSubCmd,
  extractParallelNodeScriptJob,
  runParallelNodeVerifyBatch
};
