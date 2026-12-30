/**
 * planning-guard v7.0.1 - L2 Compiler Linter Helpers (pg_compiler_lint_helpers.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { USER_HOME } = require('./pg_state');
const { PATCH_DEFAULT_MAX_LINES } = require('./pg_compiler_tokens');

function extractCallArgKeys(argListStr) {
  const keys = [];
  const s = String(argListStr || '');
  let inQuote = null, depth = 0, i = 0;
  const baseDepth = s.trim().startsWith('{') ? 1 : 0;
  let tokenStart = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (depth === baseDepth && s.slice(tokenStart, i).trim() === '' && baseDepth === 1) {
        const endQ = s.indexOf(ch, i + 1);
        if (endQ !== -1 && /^\s*:/.test(s.slice(endQ + 1))) {
          const qKey = s.slice(i + 1, endQ).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(qKey)) keys.push(qKey);
          i = endQ + 1;
          continue;
        }
      }
      inQuote = ch;
      i++;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; i++; tokenStart = i; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); i++; tokenStart = i; continue; }
    if (ch === ',' && depth === baseDepth) { tokenStart = i + 1; i++; continue; }
    if ((ch === '=' || ch === ':') && depth === baseDepth && s[i + 1] !== '=') {
      const cand = s.slice(tokenStart, i).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cand)) keys.push(cand);
      tokenStart = i + 1;
    }
    i++;
  }
  return keys;
}

function resolveMcpToolSchema(toolName) {
  const mcpDir = USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'mcp') : '';
  if (!mcpDir || !fs.existsSync(mcpDir)) return null;
  let srvHint = null, baseTool = String(toolName || '').trim();
  const prefM = baseTool.match(/^mcp_([a-z0-9_-]+?)_(.+)$/i);
  if (prefM) {
    srvHint = prefM[1];
    baseTool = prefM[2];
  }
  const candidates = [];
  if (srvHint) candidates.push(path.join(mcpDir, srvHint, `${baseTool}.json`));
  try {
    for (const dir of fs.readdirSync(mcpDir)) {
      const p = path.join(mcpDir, dir, `${baseTool}.json`);
      if (!candidates.includes(p)) candidates.push(p);
    }
  } catch (scanErr) {
    void scanErr;
  }
  for (const fp of candidates) {
    if (fs.existsSync(fp)) {
      try {
        return { server: path.basename(path.dirname(fp)), schema: JSON.parse(fs.readFileSync(fp, 'utf8')) };
      } catch (parseErr) {
        void parseErr;
      }
    }
  }
  return null;
}

function extractNodeScriptTargets(cmdStr) {
  const targets = [];
  const raw = String(cmdStr || '');
  const nodeRx = /\bnode(?:\.exe)?\s+([^\r\n;|&]+)/gi;
  let nm;
  while ((nm = nodeRx.exec(raw)) !== null) {
    const tokens = nm[1].trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    for (const tok of tokens) {
      const clean = tok.replace(/^['"]|['"]$/g, '');
      if (!clean) continue;
      if (/^(?:-e|--eval|-p|--print|-v|--version|-h|--help)$/i.test(clean)) break;
      if (clean.startsWith('-')) continue;
      if (/\.(?:js|mjs|cjs)$/i.test(clean) && !clean.startsWith('~/')) targets.push(clean);
      break;
    }
  }
  return targets;
}

/**
 * Collapse contiguous model phases into NEON vs HELIUM families to detect cross-family KV-cache ping-pong.
 */
function analyzeCrossFamilyPhases(phases) {
  const collapsedFamilies = [];
  for (const ph of (Array.isArray(phases) ? phases : [])) {
    const fam = /^NEON/i.test(String((ph && ph.tier) || '')) ? 'NEON' : 'HELIUM';
    if (collapsedFamilies.length === 0 || collapsedFamilies[collapsedFamilies.length - 1] !== fam) {
      collapsedFamilies.push(fam);
    }
  }
  return {
    collapsedFamilies,
    hasCrossFamilyPingPong: new Set(collapsedFamilies).size < collapsedFamilies.length
  };
}

function checkUnsafePwshCmd(cmdStr, isPureMachineAssert) {
  const nodeEvalRx = /\bnode\s+(?:-e|--eval)\s+"((?:[^"\\]|\\.)*)"/g;
  let nm;
  while ((nm = nodeEvalRx.exec(cmdStr)) !== null) {
    if (/(?:=>|[<>|&]|\\'|\$[A-Za-z_])/.test(nm[1])) {
      return 'unsafe operator (=>, <, >, |, &, \\\', or $var interpolation) inside double-quoted node -e';
    }
  }
  const singleEvalRx = /\bnode\s+(?:-e|--eval)\s+'([^']*)'/g;
  let smEval;
  while ((smEval = singleEvalRx.exec(cmdStr)) !== null) {
    if (smEval[1].includes('"')) {
      return 'embedded double quotes inside single-quoted node -e/--eval with (PowerShell 5.1 strips them; write a scratch .js file under <ArtifactDir>/scratch/ instead)';
    }
    if (/(?:=>|[<>|&]|\\")/.test(smEval[1])) {
      return 'fragile inline node -e single-quoted script containing =>, <, >, |, &, or escaped quotes (use a script file or MCP tool)';
    }
  }
  const pwshInvRx = /\b(?:powershell|pwsh)(?:\.exe)?\s+/gi;
  let pm;
  while ((pm = pwshInvRx.exec(cmdStr)) !== null) {
    const rest = cmdStr.slice(pm.index + pm[0].length);
    const flagMatch = rest.match(/^(?:(?!-(?:c|Command|f|File)\b)-[A-Za-z][A-Za-z0-9-]*(?:\s+(?!-)(?:Bypass|RemoteSigned|Unrestricted|AllSigned|Default|Undefined|Hidden|Normal|Minimized|Maximized|STA|MTA|Text|XML|\d+))?\s+)*/i);
    const afterFlags = rest.slice((flagMatch && flagMatch[0] ? flagMatch[0].length : 0));
    const dqCmdMatch = afterFlags.match(/^(?:-c|-Command)\s+"((?:[^"`]|`.)*)"/i);
    if (dqCmdMatch && /(?:&&|\$[A-Za-z_])/.test(dqCmdMatch[1].replace(/`./g, ''))) {
      return 'legacy powershell/pwsh -Command with && or unescaped $ interpolation (use single-quoted -Command \'...\' or a script file)';
    }
    if (/^(?:-f|-File)\s+(?:"[^"]+\.ps1"|'[^']+\.ps1'|[^\s"';]+\.ps1);/i.test(afterFlags)) {
      return 'trailing semicolon glued directly to -File <path>.ps1; (insert whitespace before ";" or invoke directly)';
    }
  }
  if (!isPureMachineAssert && /"~\/|(?:\s|^)~\//.test(cmdStr)) {
    return 'unexpanded POSIX "~/..." path in Windows PowerShell command';
  }
  return null;
}

function lintNodeScriptTargetsAndCmdSafety(cmdEntries, workspaceRoot, syncIsFailClosed, createdByStep, issues, totalSteps = 0) {
  for (const entry of cmdEntries) {
    const cmdStr = String(entry.cmd || '');
    const unquotedAssert = entry.isAssert
      ? cmdStr.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
      : '';
    if (entry.isAssert && /\bNOT_(?:CONTAINS|REGEX)\s*\(/i.test(unquotedAssert)) {
      issues.push(`- **Invalid Assertion Syntax (\`BLOCKED_BY_INVALID_ASSERT_SYNTAX\`)**: \`[${entry.tag}]\` uses unsupported \`NOT_CONTAINS(...)\`/\`NOT_REGEX(...)\`. Use \`!CONTAINS(...)\` or \`!REGEX(...)\` instead.`);
    }
    const isPureMachineAssert = Boolean(
      entry.isAssert &&
      !/\bnode\s+(?:-e|--eval)\b/i.test(unquotedAssert) &&
      /(?<![A-Za-z0-9_])(?:!?(?:CONTAINS|REGEX)|REGEX_MATCH|FILE_EXISTS|EXPORTS|LIVE_MATCH|file_contains)\s*\(/i.test(unquotedAssert)
    );
    const unsafePwshReason = checkUnsafePwshCmd(cmdStr, isPureMachineAssert);
    if (unsafePwshReason) {
      issues.push(`- **Unsafe PowerShell Command (\`BLOCKED_BY_UNSAFE_PWSH_CMD\`)**: \`[${entry.tag}]\` contains ${unsafePwshReason}. Remediation: use \`node --check\`, a script file, \`workbench_run_tests\`, or \`CONTAINS(...)\` (use \`process.env.USERPROFILE\` instead of \`~/\`).`);
    }
    const withoutSyntaxCheck = cmdStr.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (entry.isVerify) {
      const hasSyncGists = /\bsync_all_gists\.js\b/i.test(withoutSyntaxCheck);
      const hasSyncGistsMut = hasSyncGists && (/--apply\b/i.test(withoutSyntaxCheck) || (!syncIsFailClosed && !/--check-only\b/i.test(withoutSyntaxCheck)));
      if (hasSyncGistsMut || /\binstall\.js\b/i.test(withoutSyntaxCheck) || /\b(?:svn\s+(?:commit|ci)|git\s+push)\b/i.test(cmdStr)) {
        issues.push(`- **Mutating Verification Command (\`BLOCKED_BY_MUTATING_VERIFY_CMD\`)**: \`[${entry.tag}]\` executes a mutating command (\`${cmdStr}\`). Verification commands must be read-only (use \`--check-only\` or \`node -c\`).`);
      }
      if (/\b(?:sync_all_gists\.js|audit_gists_full\.js|verify_remote_gists\.js)\b/i.test(withoutSyntaxCheck) || /\bgh\s+api\b/i.test(withoutSyntaxCheck)) {
        issues.push(`- **Slow Network/Suite Auto-Verify Command (\`BLOCKED_BY_SLOW_AUTO_VERIFY_CMD\`)**: \`[${entry.tag}]\` invokes \`sync_all_gists\`/\`audit_gists_full\`/\`verify_remote_gists\`/\`gh api\` inside a \`[VERIFY_*]\` gate. Move slow or remote parity commands to \`[CMD_k]\` and keep \`[VERIFY_k]\` fast and deterministic.`);
      }
      if (totalSteps >= 2 && Number.isFinite(entry.stepNum) && entry.stepNum < totalSteps && /--tier(?:=|\s+)all\b/i.test(withoutSyntaxCheck)) {
        issues.push(`- **Slow Full-Suite Auto-Verify Command (\`BLOCKED_BY_SLOW_AUTO_VERIFY_CMD\`)**: \`[${entry.tag}]\` runs \`--tier=all\` on intermediate Step ${entry.stepNum}/${totalSteps}. Use a targeted \`--gate\`, \`--suite\`, or \`--changed\` check here and reserve \`--tier=all\` for the final step.`);
      }
    }
    if (!entry.isAssert && workspaceRoot && fs.existsSync(workspaceRoot)) {
      for (const scriptTarget of extractNodeScriptTargets(cmdStr)) {
        const envExpanded = USER_HOME
          ? scriptTarget.replace(/^(?:\$\{env:(?:USERPROFILE|HOME)\}|\$env:(?:USERPROFILE|HOME)|%(?:USERPROFILE|HOME)%|\$\{HOME\}|\$HOME)(?=[\\/]|$)/i, () => USER_HOME)
          : scriptTarget;
        const expandedTarget = (envExpanded !== scriptTarget && process.platform !== 'win32')
          ? envExpanded.replace(/\\/g, '/')
          : envExpanded;
        const fullTarget = path.isAbsolute(expandedTarget) ? path.resolve(expandedTarget) : path.resolve(workspaceRoot, expandedTarget);
        const relNorm = expandedTarget.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        const createdStep = Object.prototype.hasOwnProperty.call(createdByStep, relNorm) ? createdByStep[relNorm] : undefined;
        if (!fs.existsSync(fullTarget) && !(createdStep !== undefined && (entry.stepNum === Infinity || createdStep <= entry.stepNum))) {
          issues.push(`- **Missing Command Target (\`BLOCKED_BY_MISSING_CMD_TARGET\`)**: \`[${entry.tag}]\` invokes \`node ${scriptTarget}\`, but \`${scriptTarget}\` does not exist on disk and is not created by an earlier \`WRITE\` op.`);
        }
      }
    }
  }
}

function detectCallServer(callRaw) {
  const fnM = String(callRaw || '').trim().match(/^([A-Za-z0-9_-]+)\s*\(/);
  if (!fnM) return null;
  const toolName = fnM[1];
  const prefM = toolName.match(/^mcp_([a-z0-9_-]+?)_/i);
  if (prefM) return prefM[1].toLowerCase();
  const resolved = resolveMcpToolSchema(toolName);
  if (resolved && resolved.server) return resolved.server.toLowerCase();
  if (/^planning_/i.test(toolName)) return 'planning-guard';
  if (/^session_/i.test(toolName)) return 'session-guard';
  if (/^workbench_/i.test(toolName)) return 'workbench-guard';
  if (/^governance_/i.test(toolName)) return 'governance-guard';
  return null;
}

function lintMcpDeployOrderHazards(mdLines, issues) {
  const unguardedSrvInstalls = new Map();
  let envSkipActive = false;
  for (let li = 0; li < mdLines.length; li++) {
    const ln = mdLines[li];
    if (/^\s*\[STEP_\d+\b/i.test(ln)) envSkipActive = false;
    if (/^\s*\[(?:CALL|COMPLETE)_/i.test(ln)) {
      const callM = ln.match(/^\s*\[CALL_\d+(?:\.\d+)?\s*:\s*(.+)\]\s*$/i);
      const calledSrv = callM ? detectCallServer(callM[1]) : (/planning_step_complete/i.test(ln) ? 'planning-guard' : null);
      if (calledSrv && unguardedSrvInstalls.has(calledSrv)) {
        issues.push(`- **MCP Deploy Order Hazard (\`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD\`)**: \`mcps/${calledSrv}/install.js\` executes before MCP calls to \`${calledSrv}\` without \`AGY_SKIP_MCP_REFRESH=1\`.`);
        unguardedSrvInstalls.delete(calledSrv);
      }
    }
    if (/^\s*\[(?:CMD|VERIFY)_(?:\d+(?:\.\d+)?|CMD)\s*:/i.test(ln) || /^\s*(?:[-*+]|\d+\.)?\s*(?:Run|Execute)\s+/i.test(ln)) {
      const instMatches = Array.from(ln.replace(/\bnode\s+(?:-c|--check)\s+[^\s&|;]+/gi, '').matchAll(/\bmcps[\\\/]([a-z0-9_-]+)[\\\/]install\.js\b/gi));
      const hasSkipHere = /AGY_SKIP_MCP_REFRESH\s*=\s*['"]?1['"]?/i.test(ln);
      if (hasSkipHere && !/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = true;
      for (const im of instMatches) {
        if (!hasSkipHere && !envSkipActive) unguardedSrvInstalls.set(im[1].toLowerCase(), li + 1);
      }
      if (/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = false;
    }
  }
  if (unguardedSrvInstalls.has('planning-guard')) {
    issues.push(`- **MCP Deploy Order Hazard (\`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD\`)**: \`mcps/planning-guard/install.js\` runs without \`AGY_SKIP_MCP_REFRESH=1\`, which severs the active \`planning-guard\` stdio pipe before \`planning_step_complete\`.`);
  }
}

function lintMcpCallArgsAgainstSchemas(anir, issues) {
  for (const [k, calls] of Object.entries(anir.stepCalls || {})) {
    for (const c of calls) {
      const cm = String(c.raw || '').match(/^([A-Za-z0-9_-]+)\s*\(([\s\S]*)\)\s*$/);
      if (!cm) continue;
      const found = resolveMcpToolSchema(cm[1]);
      if (!found || !found.schema) continue;
      const props = (found.schema.parameters && found.schema.parameters.properties) || (found.schema.inputSchema && found.schema.inputSchema.properties);
      if (!props || typeof props !== 'object') continue;
      const badKeys = extractCallArgKeys(cm[2]).filter(key => key !== 'toolSummary' && !Object.prototype.hasOwnProperty.call(props, key));
      if (badKeys.length > 0) {
        issues.push(`- **Invalid MCP Tool Argument (\`BLOCKED_BY_INVALID_MCP_ARG\`)**: \`[CALL_${c.id || k}]\` passes unknown key(s) (${badKeys.join(', ')}) to \`${cm[1]}\`.`);
      }
    }
  }
}

function lintVersionBumpManifest(anir, workspaceRoot, issues) {
  if (!anir.metaBump || !anir.metaBump.module) return;
  const modM = String(anir.metaBump.module).match(/^mcps\/([a-z0-9_-]+)/i);
  if (!modM) return;
  const modPrefix = `mcps/${modM[1].toLowerCase()}`;
  const editedTargets = new Set(
    (anir.ops || []).map(op => {
      const m = op.match(/^\[OP_[0-9.]+:(?:EDIT|WRITE):([^:\]]+)/i);
      return m ? m[1].trim().replace(/\\/g, '/').toLowerCase() : '';
    }).filter(Boolean)
  );
  const requiredFiles = [`${modPrefix}/verify.js`, `${modPrefix}/package.json`, `${modPrefix}/install.js`];
  if (workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'bundle', 'install.js'))) requiredFiles.push('bundle/install.js');
  const missingManifest = requiredFiles.filter(rf => !editedTargets.has(rf));
  if (missingManifest.length > 0) {
    issues.push(`- **Incomplete Version Bump Manifest (\`BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST\`)**: \`[META: BUMP ${anir.metaBump.oldVersion}->${anir.metaBump.newVersion}]\` for \`${modPrefix}\` is missing required manifest/harness target(s): ${missingManifest.join(', ')}.`);
  }
}

function isSingleBalancedAnirVerb(part) {
  const m = /^[A-Z][A-Z0-9_]{1,}\s*\(/.exec(part);
  if (!m) return false;
  let depth = 0, inQ = null;
  for (let i = m[0].length - 1; i < part.length; i++) {
    const ch = part[i];
    if (inQ) { if (ch === '\\') { i++; continue; } if (ch === inQ) inQ = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inQ = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i === part.length - 1;
  }
  return false;
}

function hasPipeDelimitedAnirVerbs(specStr) {
  let depth = 0, inQ = null, start = 0;
  const parts = [];
  for (let i = 0; i < specStr.length; i++) {
    const ch = specStr[i];
    if (inQ) { if (ch === '\\') { i++; continue; } if (ch === inQ) inQ = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inQ = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (ch === '|' && depth === 0) { parts.push(specStr.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(specStr.slice(start).trim());
  return parts.length >= 2 && parts.every(isSingleBalancedAnirVerb);
}

function isProseBloatedSpec(specText) {
  const s = String(specText || '').trim();
  if (!s) return false;
  const hasAnirToken = /(?:^|\s)ANIR_[A-Z0-9_]+(?:\([^)]*\))?:|\[[A-Z][A-Z0-9_]+[:=]|;;|:=|->|<<<REPLACE|PATCH_[A-Z0-9_]+/.test(s);
  if (hasAnirToken || hasPipeDelimitedAnirVerbs(s)) return false;
  if (s.length > 420) return true;
  const scrubbed = s.replace(/\b(?:e\.g|i\.e|vs|etc)\./gi, '');
  const sentences = scrubbed.split(/\.\s+/).filter(part => part.trim().length > 0);
  return sentences.length >= 3;
}

function lintCompiledPatchSizeAndFormat(anir, isV41, options, issues, advisories) {
  const isChecksumsJsonOp = (f) => /(?:^|[\\/])checksums\.json$/i.test(String(f || '').trim());
  const isCodeFileOp = (f) => /\.(?:js|mjs|cjs|ts|cs|sql|py|json)$/i.test(String(f || '')) && !/\.min\.(?:js|css)$/i.test(String(f || '')) && !isChecksumsJsonOp(f);
  const isTestFileOp = (f) => /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(String(f || ''));
  const testStepNumbers = new Set();
  for (const om of (anir && Array.isArray(anir.opMetaList) ? anir.opMetaList : [])) {
    if (!om || om.executed) continue;
    if (isV41 && (om.verb === 'EDIT' || om.verb === 'WRITE') && !isChecksumsJsonOp(om.relFile) && om.specText && isProseBloatedSpec(om.specText)) {
      issues.push(`- **Prose-Bloated SPEC (\`BLOCKED_BY_PROSE_SPEC_VIOLATION\`)**: \`${om.opId}\` on \`${om.relFile}\` contains prose-bloated \`SPEC:\` (${String(om.specText).length} chars) without structured ANIR tokens; compress to telegraphic ANIR or compile as \`<<<REPLACE\`.`);
    }
    if (isTestFileOp(om.relFile)) testStepNumbers.add(om.stepNum);
    if (om.verb !== 'EDIT' || !isCodeFileOp(om.relFile) || om.allowLargeRefactor) continue;
    if (om.lineSpan > 200) {
      if (isV41) issues.push(`- **Oversized OP Span (\`BLOCKED_BY_OVERSIZED_OP_SPAN\`)**: \`${om.opId}\` on \`${om.relFile}\` spans ${om.lineSpan} lines (>200-line precision ceiling). Narrow line coordinates, split into targeted ops, or tag \`ALLOW_LARGE_REFACTOR\`.`);
      else advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) spans ${om.lineSpan} lines (>200)]`);
    } else if (!om.hasAnchor && !om.hasReplace) {
      if (isV41) issues.push(`- **Unanchored Code OP (\`BLOCKED_BY_OVERSIZED_OP_SPAN\`)**: \`${om.opId}\` on \`${om.relFile}\` lacks both \`ANCHOR:\` and compiled \`<<<REPLACE\` patch block.`);
      else advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) lacks ANCHOR and <<<REPLACE]`);
    } else if (om.lineSpan > 0 && om.lineSpan <= PATCH_DEFAULT_MAX_LINES && !om.hasReplace) {
      if (isV41 && options && options.strictPatchPromote === true) issues.push(`- **Uncompiled Small Patch (\`BLOCKED_BY_PATCH_PROMOTE_GATE\`)**: \`${om.opId}\` on \`${om.relFile}\` spans ${om.lineSpan} lines (<=${PATCH_DEFAULT_MAX_LINES}L) without a compiled \`<<<REPLACE\` block.`);
      else advisories.push(`[PATCH_PROMOTE_ADVISORY: ${om.opId} (${om.relFile}) spans ${om.lineSpan}L (<=${PATCH_DEFAULT_MAX_LINES}L) without <<<REPLACE; consider compiling as 2-tier PATCH block]`);
    }
  }
  const testVerifyRx = /\b(?:node(?:\.exe)?\s+(?:--test\b|\S*(?:test|verify)\S*)|(?:unittest|pytest|npm\s+test|dotnet\s+test)\b)/i;
  for (const sNum of testStepNumbers) {
    const hasProbe = Boolean(anir && anir.stepProbes && Array.isArray(anir.stepProbes[sNum]) && anir.stepProbes[sNum].length > 0);
    const stepVerifyText = String((anir && anir.stepVerifyCmds && anir.stepVerifyCmds[sNum]) || '');
    const hasTestVerify = Boolean(stepVerifyText && testVerifyRx.test(stepVerifyText));
    if (!hasProbe && !hasTestVerify) {
      if (isV41) issues.push(`- **Ungrounded Test Step (\`BLOCKED_BY_UNGROUNDED_TEST_STEP\`)**: Step ${sNum} modifies test/verify file(s) without declaring a grounding \`[PROBE_${sNum}: ...]\` directive.`);
      else advisories.push(`[UNGROUNDED_TEST_STEP_ADVISORY: Step ${sNum} edits test file(s) without [PROBE_${sNum}]]`);
    }
  }
}

module.exports = {
  extractCallArgKeys,
  resolveMcpToolSchema,
  extractNodeScriptTargets,
  analyzeCrossFamilyPhases,
  checkUnsafePwshCmd,
  lintNodeScriptTargetsAndCmdSafety,
  lintMcpDeployOrderHazards,
  lintMcpCallArgsAgainstSchemas,
  lintVersionBumpManifest,
  lintCompiledPatchSizeAndFormat
};
