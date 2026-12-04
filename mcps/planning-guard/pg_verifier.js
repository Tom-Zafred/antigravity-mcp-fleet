/**
 * planning-guard v3.10.0 - L1 Deterministic Blueprint & Patch Verifier (pg_verifier.js)
 * Architecture: Flat 7-File Acyclic DAG (L1: imports ./pg_state + Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const pgState = require('./pg_state');

function splitPipeAware(body) {
  const segments = [];
  let cur = '';
  let inQuote = null;
  let inRegex = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const prev = i > 0 ? body[i - 1] : '';
    if (inQuote) {
      cur += ch;
      if (ch === inQuote && prev !== '\\') inQuote = null;
      continue;
    }
    if (inRegex) {
      cur += ch;
      if (ch === '/' && prev !== '\\') inRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '/' && /(?:=|:\s*)$/.test(cur.trim())) {
      inRegex = true;
      cur += ch;
      continue;
    }
    if (ch === '|') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function stripWrappingQuotes(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function validatePatchedBuffersSyntax(memFiles, workspaceRoot = '') {
  const errors = [];
  const entries = memFiles instanceof Map
    ? Array.from(memFiles.entries())
    : Object.entries(memFiles || {});
  const pyBatch = [];

  for (const [relFile, content] of entries) {
    const normRel = String(relFile || '').replace(/\\/g, '/');
    const ext = path.extname(normRel).toLowerCase();
    const text = typeof content === 'string' ? content : String(content || '');

    if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
      try {
        new vm.Script(text, { filename: normRel });
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        // Ignore pure ESM module-boundary errors when validating .mjs / ESM via vm.Script
        if (/Cannot use import statement outside a module|Unexpected token 'export'/i.test(msg)) {
          continue;
        }
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: ${msg}`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(text);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: Invalid JSON (${msg})`);
      }
    } else if (ext === '.py') {
      pyBatch.push({ file: normRel, code: text });
    }
  }

  if (pyBatch.length > 0) {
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
    try {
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
      let out = '';
      let lastPyErr = null;
      for (const [pyBin, pyArgs] of pyCandidates) {
        try {
          out = execFileSync(pyBin, pyArgs, pyExecOpts);
          lastPyErr = null;
          break;
        } catch (candErr) {
          lastPyErr = candErr;
          if (!candErr || candErr.code !== 'ENOENT') throw candErr;
        }
      }
      if (!lastPyErr) {
        const pyErrs = JSON.parse(String(out || '[]').trim() || '[]');
        for (const pe of pyErrs) {
          errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${pe}]`);
        }
      }
    } catch (pyExecErr) {
      // Only degrade gracefully on ENOENT (no python installed); fail closed on timeout or SyntaxError
      const errCode = pyExecErr && pyExecErr.code ? String(pyExecErr.code) : '';
      const stderr = pyExecErr && pyExecErr.stderr ? String(pyExecErr.stderr) : '';
      if (errCode === 'ETIMEDOUT') {
        errors.push('BLOCKED_BY_PATCH_SYNTAX_ERROR [python_timeout]: Python AST syntax verifier timed out after 30000ms');
      } else if (stderr && /SyntaxError/i.test(stderr)) {
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [python]: ${stderr.trim().slice(0, 200)}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function validateHygieneDirectiveStrict(rawBody, stepNum = 1) {
  const body = String(rawBody || '').trim();
  const segments = splitPipeAware(body);
  const parsed = {
    stepNum,
    raw: body,
    file: null,
    bom: null,
    eol: null,
    noEmdash: false,
    noNonAscii: false,
    freshMini: null
  };
  const unknownTokens = [];
  const errors = [];

  if (segments.length === 0) {
    errors.push(`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Empty [HYGIENE_${stepNum}] directive.`);
    return { ok: false, parsed, unknownTokens, errors };
  }

  for (const seg of segments) {
    if (!seg) continue;
    if (/^file\s*=/i.test(seg)) {
      parsed.file = stripWrappingQuotes(seg.replace(/^file\s*=/i, '')).replace(/\\/g, '/');
    } else if (/^BOM\s*=\s*([01])$/i.test(seg)) {
      parsed.bom = Number(seg.match(/^BOM\s*=\s*([01])$/i)[1]);
    } else if (/^EOL\s*=\s*(LF|CRLF)$/i.test(seg)) {
      parsed.eol = seg.match(/^EOL\s*=\s*(LF|CRLF)$/i)[1].toUpperCase();
    } else if (/^!EMDASH$/i.test(seg)) {
      parsed.noEmdash = true;
    } else if (/^!NONASCII$/i.test(seg)) {
      parsed.noNonAscii = true;
    } else if (/^ASCII\s*=\s*([01])$/i.test(seg)) {
      parsed.noNonAscii = Number(seg.match(/^ASCII\s*=\s*([01])$/i)[1]) === 1;
    } else if (/^FRESH_MINI\s*=/i.test(seg)) {
      parsed.freshMini = stripWrappingQuotes(seg.replace(/^FRESH_MINI\s*=/i, '')).replace(/\\/g, '/');
    } else {
      unknownTokens.push(seg);
    }
  }

  if (unknownTokens.length > 0) {
    errors.push(
      `BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Unknown/shell token(s) in [HYGIENE_${stepNum}]: ${unknownTokens.join(', ')}. Allowed tokens: file=, BOM=0|1, EOL=LF|CRLF, !EMDASH, !NONASCII, ASCII=0|1, FRESH_MINI=.`
    );
  }

  return { ok: errors.length === 0, parsed, unknownTokens, errors };
}

function validateSweepDirectiveStrict(rawBody, workspaceRoot = '', stepNum = 1) {
  const body = String(rawBody || '').trim();
  const segments = splitPipeAware(body);
  const parsed = {
    stepNum,
    raw: body,
    dir: '.',
    pattern: null,
    flags: '',
    expectMax: null,
    expectMin: null,
    glob: null
  };
  const unknownKeys = [];
  const errors = [];
  let hasDir = false;

  for (const seg of segments) {
    if (!seg) continue;
    const eqIdx = seg.indexOf('=');
    if (eqIdx <= 0) {
      unknownKeys.push(seg);
      continue;
    }
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const rawVal = seg.slice(eqIdx + 1).trim();

    if (key === 'dir' || key === 'path' || key === 'scope') {
      parsed.dir = stripWrappingQuotes(rawVal).replace(/\\/g, '/');
      hasDir = true;
    } else if (key === 'pattern') {
      const rxMatch = rawVal.match(/^\/((?:\\.|[^/])+)\/([gimsuy]*)$/);
      if (rxMatch) {
        parsed.pattern = rxMatch[1];
        if (rxMatch[2]) parsed.flags = rxMatch[2];
      } else {
        parsed.pattern = stripWrappingQuotes(rawVal);
      }
    } else if (key === 'flags') {
      parsed.flags = stripWrappingQuotes(rawVal);
    } else if (key === 'expect_max' || key === 'expect') {
      const n = Number(stripWrappingQuotes(rawVal));
      if (!Number.isFinite(n) || n < 0) {
        errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid ${key}=${rawVal}.`);
      } else {
        parsed.expectMax = n;
      }
    } else if (key === 'expect_min') {
      const n = Number(stripWrappingQuotes(rawVal));
      if (!Number.isFinite(n) || n < 0) {
        errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid expect_min=${rawVal}.`);
      } else {
        parsed.expectMin = n;
      }
    } else if (key === 'glob') {
      parsed.glob = stripWrappingQuotes(rawVal);
    } else {
      unknownKeys.push(key);
    }
  }

  if (unknownKeys.length > 0) {
    errors.push(
      `BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Unknown key(s) in [SWEEP_${stepNum}]: ${unknownKeys.join(', ')}. Allowed keys: dir, path, scope, pattern, flags, expect_max, expect, expect_min, glob.`
    );
  }
  if (!parsed.pattern) {
    errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Missing required pattern= in [SWEEP_${stepNum}].`);
  } else {
    try {
      new RegExp(parsed.pattern, parsed.flags || '');
    } catch (rxErr) {
      errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Uncompilable regex /${parsed.pattern}/${parsed.flags}: ${rxErr.message}`);
    }
  }
  if (parsed.expectMin !== null && parsed.expectMax !== null && parsed.expectMin > parsed.expectMax) {
    errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: expect_min (${parsed.expectMin}) > expect_max (${parsed.expectMax}).`);
  }
  if (workspaceRoot && hasDir && parsed.dir) {
    const absTarget = path.isAbsolute(parsed.dir)
      ? parsed.dir
      : path.resolve(workspaceRoot, parsed.dir);
    if (!fs.existsSync(absTarget)) {
      errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Target path does not exist on disk: ${parsed.dir}`);
    }
  }

  return { ok: errors.length === 0, parsed, unknownKeys, errors };
}

function stripQuotedStrings(str) {
  let out = '';
  let inQuote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const prev = i > 0 ? str[i - 1] : '';
    if (inQuote) {
      if (ch === inQuote && prev !== '\\') {
        inQuote = null;
      }
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function validateVerifyCmdSafe(cmd, stepNum = 1) {
  const raw = String(cmd || '').trim();
  const errors = [];
  if (!raw) return { ok: true, errors };
  const unquoted = stripQuotedStrings(raw);

  if (/\bcmd(?:\.exe)?\s+\/c\b/i.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Disallowed cmd /c wrapper in verify command.`);
  }
  if (/(?:^|\s)~\//.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Bare ~/ path is not portable on Windows shells; use process.env.USERPROFILE or relative path.`);
  }
  if (/(?:^|\s)(?:[12]?>>?|<|2>&1)(?:\s|$)/.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Shell redirection is disallowed in verify commands.`);
  }
  if (/;/.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Bare semicolon command chaining (;) is disallowed in [VERIFY_${stepNum}]; use cross-shell && instead.`);
  }

  return { ok: errors.length === 0, errors };
}

function parsePlanStructure(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const steps = new Map();
  let curStep = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const stepM = line.match(/^\[STEP_(\d+)\b([^\]]*)\]/i);
    if (stepM) {
      curStep = Number(stepM[1]);
      if (!steps.has(curStep)) {
        steps.set(curStep, {
          stepNum: curStep,
          header: line,
          ops: [],
          cmds: [],
          hygiene: [],
          sweeps: [],
          verifyCmds: [],
          probes: []
        });
      }
      continue;
    }
    if (!curStep) continue;
    const bucket = steps.get(curStep);

    // Classic v4.1 OP format: [OP_k.m: EDIT|WRITE file #Lstart-Lend | ANCHOR: "..." | SPEC: ...]
    const opV41 = line.match(/^\[(OP_\d+\.\d+):\s+(EDIT|WRITE|DELETE)\s+([^\s\]|]+)(?:\s+#L(\d+)-L(\d+))?(.*)$/i);
    if (opV41) {
      const rest = opV41[6] || '';
      const anchorM = rest.match(/\|\s*ANCHOR:\s*"((?:\\.|[^"])*)"/i);
      const specM = rest.match(/\|\s*SPEC:\s*(.+?)\]$/i);
      bucket.ops.push({
        opId: opV41[1],
        verb: opV41[2].toUpperCase(),
        file: opV41[3].replace(/\\/g, '/'),
        startLine: opV41[4] ? Number(opV41[4]) : null,
        endLine: opV41[5] ? Number(opV41[5]) : null,
        anchor: anchorM ? anchorM[1].replace(/\\"/g, '"') : null,
        spec: specM ? specM[1] : rest,
        allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
        planLine: i + 1
      });
      continue;
    }

    // Machine v4.2 pipe format: [OP_k.m|EDIT|file|@sym:fn|L10-25|SHA:8]
    const opV42 = line.match(/^\[(OP_\d+\.\d+)\|(EDIT|WRITE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)-(\d+))?(?:\|SHA:([a-f0-9]{6,64}))?.*\]$/i);
    if (opV42) {
      bucket.ops.push({
        opId: opV42[1],
        verb: opV42[2].toUpperCase(),
        file: opV42[3].trim().replace(/\\/g, '/'),
        anchor: opV42[4] ? opV42[4].trim() : null,
        startLine: opV42[5] ? Number(opV42[5]) : null,
        endLine: opV42[6] ? Number(opV42[6]) : null,
        shaPrefix: opV42[7] ? opV42[7].toLowerCase() : null,
        spec: '',
        allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
        planLine: i + 1
      });
      continue;
    }

    const cmdM = line.match(/^\[CMD_(\d+(?:\.\d+)?)\s*[:|]\s*(.+)\]$/i);
    if (cmdM) {
      bucket.cmds.push({ cmdId: `CMD_${cmdM[1]}`, cmd: cmdM[2].trim(), planLine: i + 1 });
      continue;
    }

    const hygM = line.match(/^\[HYGIENE_(\d+)\s*:\s*(.+)\]$/i);
    if (hygM) {
      bucket.hygiene.push({ stepNum: Number(hygM[1]), raw: hygM[2].trim(), planLine: i + 1 });
      continue;
    }
    const swpM = line.match(/^\[SWEEP_(\d+)\s*:\s*(.+)\]$/i);
    if (swpM) {
      bucket.sweeps.push({ stepNum: Number(swpM[1]), raw: swpM[2].trim(), planLine: i + 1 });
      continue;
    }
    const verM = line.match(/^\[VERIFY_(\d+)\s*:\s*(.+)\]$/i);
    if (verM) {
      const cleaned = verM[2].trim().replace(/^VERIFY_CMD:\s*/i, '').replace(/\s*\|\s*EXPECT:.*$/i, '').trim();
      bucket.verifyCmds.push({ stepNum: Number(verM[1]), cmd: cleaned, planLine: i + 1 });
      continue;
    }
    const prbM = line.match(/^\[PROBE_(\d+)\s*:\s*(.+)\]$/i);
    if (prbM) {
      bucket.probes.push({ stepNum: Number(prbM[1]), cmd: prbM[2].trim(), planLine: i + 1 });
    }
  }
  return steps;
}

function isLineCoveredBySpans(lineNum, spans) {
  if (!Array.isArray(spans) || spans.length === 0) return false;
  for (const sp of spans) {
    if (sp.start === null || sp.end === null) return true;
    if (lineNum >= sp.start && lineNum <= sp.end) return true;
  }
  return false;
}

function checkTargetFileHygienePreflight(mdText, workspaceRoot = '') {
  const issues = [];
  if (!workspaceRoot) return { ok: true, issues };
  const steps = parsePlanStructure(mdText);

  for (const [stepNum, bucket] of steps.entries()) {
    if (bucket.hygiene.length === 0) continue;

    // Group EDIT spans per file for this step
    const spansByFile = new Map();
    for (const op of bucket.ops) {
      if (op.verb === 'WRITE') continue;
      const list = spansByFile.get(op.file) || [];
      list.push({ start: op.startLine, end: op.endLine });
      spansByFile.set(op.file, list);
    }

    for (const h of bucket.hygiene) {
      const check = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!check.ok) continue;
      const rule = check.parsed;
      const targetFiles = rule.file
        ? [rule.file]
        : Array.from(spansByFile.keys());

      for (const relFile of targetFiles) {
        const absFile = path.isAbsolute(relFile) ? relFile : path.resolve(workspaceRoot, relFile);
        if (!fs.existsSync(absFile)) continue;
        let buf;
        try {
          buf = fs.readFileSync(absFile);
        } catch (_) {
          continue;
        }
        const spans = spansByFile.get(relFile) || [];
        const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
        if (rule.bom === 0 && hasBom && !isLineCoveredBySpans(1, spans)) {
          issues.push(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing UTF-8 BOM outside planned spans.`);
        }
        const txt = buf.toString('utf8');
        const hasCrlf = /\r\n/.test(txt);
        const lines = txt.split(/\r?\n/);
        if (rule.eol === 'LF' && hasCrlf) {
          const coversWhole = spans.some(sp => sp.start === 1 && sp.end >= lines.length);
          if (!coversWhole) {
            issues.push(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing CRLF line endings outside planned spans.`);
          }
        }
        if (rule.noEmdash) {
          const uncoveredEm = [];
          for (let li = 0; li < lines.length; li++) {
            if (lines[li].includes('\u2014') && !isLineCoveredBySpans(li + 1, spans)) {
              uncoveredEm.push(li + 1);
            }
          }
          if (uncoveredEm.length > 0) {
            issues.push(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing U+2014 em-dash(es) outside planned spans at line(s) ${uncoveredEm.slice(0, 8).join(', ')}.`);
          }
        }
        if (rule.noNonAscii) {
          const uncoveredNonAscii = [];
          for (let li = 0; li < lines.length; li++) {
            if (/[^\x00-\x7F]/.test(lines[li]) && !isLineCoveredBySpans(li + 1, spans)) {
              uncoveredNonAscii.push(li + 1);
            }
          }
          if (uncoveredNonAscii.length > 0) {
            issues.push(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing non-ASCII char(s) outside planned spans at line(s) ${uncoveredNonAscii.slice(0, 8).join(', ')}.`);
          }
        }
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findSymbolLineInFile(fileLines, symbolName) {
  const esc = escapeRegExp(symbolName);
  const patterns = [
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=`),
    new RegExp(`^\\s*(?:export\\s+)?class\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:async\\s+)?def\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:public|private|protected|internal|static|async|virtual|override|\\s)*\\b${esc}\\s*\\([^)]*\\)\\s*(?:\\{|:)`),
    new RegExp(`\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b`)
  ];
  const matches = [];
  for (let i = 0; i < fileLines.length; i++) {
    const ln = fileLines[i];
    if (patterns.some(rx => rx.test(ln))) {
      matches.push(i + 1);
    }
  }
  return matches;
}

function verifyOpSpanCoverage(mdText, workspaceRoot = '') {
  const issues = [];
  let checkedOps = 0;
  const steps = parsePlanStructure(mdText);
  if (!workspaceRoot) {
    for (const bucket of steps.values()) checkedOps += bucket.ops.length;
    return { ok: true, issues, checkedOps };
  }

  const createdFiles = new Set();

  for (const [stepNum, bucket] of steps.entries()) {
    for (const op of bucket.ops) {
      checkedOps++;
      if (op.verb === 'WRITE') {
        createdFiles.add(op.file);
        continue;
      }
      if (op.verb === 'DELETE') {
        if (createdFiles.has(op.file)) {
          createdFiles.delete(op.file);
          continue;
        }
        const absDel = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
        if (!fs.existsSync(absDel)) {
          issues.push(`${op.opId}: DELETE target file does not exist on disk: ${op.file}`);
        }
        continue;
      }
      if (op.verb !== 'EDIT') continue;

      if (op.startLine !== null && op.endLine !== null) {
        const span = op.endLine - op.startLine + 1;
        if (span <= 0) {
          issues.push(`${op.opId}: Invalid line range #L${op.startLine}-L${op.endLine}.`);
        } else if (span > pgState.PATCH_SLICE_MAX_LINES && !op.allowLargeRefactor) {
          issues.push(`${op.opId}: Span ${span} lines exceeds max ${pgState.PATCH_SLICE_MAX_LINES} lines.`);
        }
      }

      if (createdFiles.has(op.file)) continue;
      const absFile = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
      if (!fs.existsSync(absFile)) {
        issues.push(`${op.opId}: Target file does not exist on disk: ${op.file}`);
        continue;
      }

      const fileLines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/);
      if (op.endLine !== null && op.endLine > fileLines.length) {
        issues.push(`${op.opId}: Declared end line L${op.endLine} exceeds file length ${fileLines.length} (${op.file}).`);
      }

      if (!op.anchor) {
        if (!op.allowLargeRefactor) {
          issues.push(`${op.opId}: Anchorless EDIT op on existing file ${op.file} requires ANCHOR or ALLOW_LARGE_REFACTOR.`);
        }
      } else if (op.startLine !== null && op.endLine !== null) {
        const winStart = Math.max(1, op.startLine - 15);
        const winEnd = Math.min(fileLines.length, op.endLine + 15);
        const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);

        if (symM) {
          const symName = symM[1];
          const symLines = findSymbolLineInFile(fileLines, symName);
          const inRange = symLines.some(ln => ln >= winStart && ln <= winEnd);
          if (!inRange) {
            issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file}${symLines.length ? ` (found at L${symLines.join(',L')})` : ' (not found)'}.`);
          }
        } else {
          const sliceText = fileLines.slice(winStart - 1, winEnd).join('\n');
          if (!sliceText.includes(op.anchor)) {
            const foundIdx = fileLines.findIndex(l => l.includes(op.anchor));
            issues.push(`${op.opId}: Anchor not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file} (found at ${foundIdx >= 0 ? 'L' + (foundIdx + 1) : 'NONE'}).`);
          }
        }
      } else {
        const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);
        if (symM) {
          const symName = symM[1];
          const symLines = findSymbolLineInFile(fileLines, symName);
          if (symLines.length === 0) {
            issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found in ${op.file}.`);
          }
        } else {
          const fullText = fileLines.join('\n');
          if (!fullText.includes(op.anchor)) {
            issues.push(`${op.opId}: Anchor not found in ${op.file}.`);
          }
        }
      }

      // Flag explicit parenthetical/text line references in SPEC that fall outside the OP span
      if (op.spec && op.startLine !== null && op.endLine !== null) {
        const refRx = /(?:\(\s*lines?\s+(\d+)(?:\s*-\s*(\d+))?\s*\)|\bat\s+lines?\s+(\d+)(?:\s*-\s*(\d+))?)/gi;
        let rm;
        while ((rm = refRx.exec(op.spec)) !== null) {
          const rStart = Number(rm[1] || rm[3]);
          const rEnd = Number(rm[2] || rm[4] || rStart);
          if (rStart < op.startLine || rEnd > op.endLine) {
            issues.push(`${op.opId}: SPEC references line(s) ${rStart}${rEnd !== rStart ? '-' + rEnd : ''} outside declared span #L${op.startLine}-L${op.endLine} (${op.file}).`);
          }
        }
      }
    }
  }

  return { ok: issues.length === 0, issues, checkedOps };
}

function consumeDoubleQuotedBackslashes(str, startIdx) {
  let bsCount = 0;
  while (startIdx + bsCount < str.length && str[startIdx + bsCount] === '\\') {
    bsCount++;
  }
  const nextCh = str[startIdx + bsCount];
  if (nextCh === '"') {
    const outSlashes = '\\'.repeat(Math.floor(bsCount / 2));
    if (bsCount % 2 === 1) {
      return { text: outSlashes + '"', nextIdx: startIdx + bsCount, closeQuote: false };
    }
    return { text: outSlashes, nextIdx: startIdx + bsCount, closeQuote: true };
  }
  return { text: '\\'.repeat(bsCount), nextIdx: startIdx + bsCount - 1, closeQuote: false };
}

function hasUnsafeSubstOutsideSingleQuotes(raw) {
  let inQuote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote === "'") {
      if (ch === "'") inQuote = null;
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(raw, i);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      if (ch === '`' || (ch === '$' && raw[i + 1] === '(')) return true;
      if (ch === '"') inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && raw[i + 1] === '(')) return true;
  }
  return false;
}

function extractUnquotedProbeText(raw) {
  let out = '';
  let inQuote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote === "'") {
      if (ch === "'") inQuote = null;
      out += ' ';
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(raw, i);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        out += ' ';
        continue;
      }
      if (ch === '"') inQuote = null;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return { unquoted: out, unclosedQuote: inQuote !== null };
}

function splitUnquotedAnd(str) {
  const parts = [];
  let cur = '';
  let inQuote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuote === "'") {
      cur += ch;
      if (ch === "'") inQuote = null;
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(str, i);
        cur += str.slice(i, consumed.nextIdx + 1);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      cur += ch;
      if (ch === '"') inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '&' && str[i + 1] === '&') {
      parts.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim() || parts.length > 0) parts.push(cur.trim());
  return parts;
}

function tokenizeProbeArgs(seg) {
  const tokens = [];
  let cur = '';
  let inQuote = null;
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (inQuote === "'") {
      if (ch === "'") {
        inQuote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(seg, i);
        cur += consumed.text;
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      if (ch === '"') {
        inQuote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (inQuote !== null) {
    return { ok: false, error: 'Unclosed quote in probe command.' };
  }
  if (hasToken) tokens.push(cur);
  return { ok: true, tokens };
}

const MUTATING_PROBE_PATTERN = /^(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|touch|mkdir|chmod|chown|svn\s+(?:revert|commit|delete|rm|mv|add|propset|propdel|update|up|switch|merge)|git\s+(?:reset|checkout|restore|clean|commit|push|pull|merge|rebase|stash|rm|mv|add)|npm\s+(?:install|i|ci|uninstall|update|run|exec)|npx|yarn|pnpm)\b/i;

function validateParsedProbeSegment(bin, args, seg, stepNum) {
  if (!bin || /[\\/]/.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted bare read-only executable (node, python, git, svn, rg, fd): ${seg}`;
  }
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  if (/^node(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--(?:eval|print)(?:=|$)|-[A-Za-z]*[ep])/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    if (args.some(a => /^(?:--require(?:=|$)|--import(?:=|$)|--loader(?:=|$)|--experimental-loader(?:=|$)|-[A-Za-z]*r)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Node preload/loader flags (-r/--require/--import/--loader/--experimental-loader) are disallowed in [PROBE_${stepNum}].`;
    }
    if (args.length < 2 || (args[0] !== '--check' && args[0] !== '-c')) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => !a || a.startsWith('-'))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Node flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--command(?:=|$)|-[A-Za-z]*c)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    if (args.length < 3 || args[0] !== '-m' || args[1] !== 'py_compile') {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(2).some(a => !a || a.startsWith('-'))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Python flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^git(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
      }
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => /^--output(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: git diff --output is disallowed in [PROBE_${stepNum}].`;
    }
    if (args.slice(1).some(a => /^(?:--ext-diff|--exec-path(?:=|$)|--config-env(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|-c)$/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed git execution/config flag in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^svn(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
      }
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => /^(?:--diff-cmd|--invoke-diff-cmd|--editor-cmd|--merge-cmd|--config-option)(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed svn external command flag in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^rg(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--pre|--pre-glob)(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: rg --pre preprocessor execution is disallowed in [PROBE_${stepNum}].`;
    }
    return null;
  }
  if (/^fd(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--exec(?:=|$)|--exec-batch(?:=|$)|-[A-Za-z]*[xX])/.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: fd command execution flags (-x/-X/--exec) are disallowed in [PROBE_${stepNum}].`;
    }
    return null;
  }
  if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
}

function validateProbeReadOnly(cmd, stepNum = 1) {
  const raw = String(cmd || '').trim();
  const errors = [];
  if (!raw) return { ok: true, errors, parsedSegments: [] };

  if (/[\r\n]/.test(raw) || hasUnsafeSubstOutsideSingleQuotes(raw)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Subshell substitution or multiline command is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  const { unquoted, unclosedQuote } = extractUnquotedProbeText(raw);
  if (unclosedQuote) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Unclosed quote is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  if (/[;|<>]/.test(unquoted) || /(?:^|[^&])&(?:[^&]|$)/.test(unquoted)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Shell chaining, piping, or redirection is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }

  const segments = splitUnquotedAnd(raw);
  const parsedSegments = [];
  for (const seg of segments) {
    if (!seg) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const tokRes = tokenizeProbeArgs(seg);
    if (!tokRes.ok) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: ${tokRes.error}`);
      continue;
    }
    const tokens = tokRes.tokens;
    if (tokens.length === 0) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const bin = tokens[0];
    const args = tokens.slice(1);
    const segErr = validateParsedProbeSegment(bin, args, seg, stepNum);
    if (segErr) {
      errors.push(segErr);
      continue;
    }
    parsedSegments.push({ bin, args, raw: seg });
  }

  return { ok: errors.length === 0, errors, parsedSegments };
}

function probeBaselineVerifyCommands(mdText, workspaceRoot = '', opts = {}) {
  const steps = parsePlanStructure(mdText);
  const timeoutMs = Math.max(5000, Math.min(120000, Number(opts.timeoutMs) || 30000));
  const results = [];
  let allOk = true;

  for (const [stepNum, bucket] of steps.entries()) {
    for (const prb of bucket.probes) {
      const safe = validateVerifyCmdSafe(prb.cmd, stepNum);
      if (!safe.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: safe.errors.join('; ') });
        continue;
      }
      const ro = validateProbeReadOnly(prb.cmd, stepNum);
      if (!ro.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: ro.errors.join('; ') });
        continue;
      }
      let execError = null;
      for (const seg of ro.parsedSegments) {
        const exe = /^node(?:\.exe)?$/i.test(seg.bin) ? process.execPath : seg.bin;
        try {
          execFileSync(exe, seg.args, {
            cwd: workspaceRoot || process.cwd(),
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true
          });
        } catch (err) {
          execError = err;
          break;
        }
      }
      if (!execError) {
        results.push({ stepNum, cmd: prb.cmd, ok: true });
      } else {
        allOk = false;
        const msg = (execError && (execError.stderr || execError.stdout || execError.message)) ? String(execError.stderr || execError.stdout || execError.message).trim().slice(0, 240) : 'Probe command failed';
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: msg });
      }
    }
  }

  return { ok: allOk, results };
}

function verifyBlueprintDeterministic(mdText, workspaceRoot = '', opts = {}) {
  const text = String(mdText || '');
  const blockers = [];
  const warnings = [];
  const steps = parsePlanStructure(text);

  if (text.includes('\u2014')) {
    blockers.push('BLUEPRINT_HYGIENE: Blueprint contains U+2014 em-dash character(s); use ASCII hyphens.');
  }

  if (steps.size === 0) {
    blockers.push('BLUEPRINT_ZERO_STEPS: Blueprint declares zero [STEP_k] directives.');
  }

  let totalCmds = 0;
  for (const [stepNum, bucket] of steps.entries()) {
    totalCmds += bucket.cmds.length;
    if (bucket.ops.length === 0 && bucket.cmds.length === 0 && bucket.verifyCmds.length === 0) {
      blockers.push(`STEP_ZERO_OPS [Step ${stepNum}]: Step declares zero [OP], [CMD], and [VERIFY] directives.`);
    }
    for (const h of bucket.hygiene) {
      const res = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const sw of bucket.sweeps) {
      const res = validateSweepDirectiveStrict(sw.raw, workspaceRoot, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const vc of bucket.verifyCmds) {
      const res = validateVerifyCmdSafe(vc.cmd, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const prb of bucket.probes) {
      const res = validateVerifyCmdSafe(prb.cmd, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
  }

  const spanRes = verifyOpSpanCoverage(text, workspaceRoot);
  if (!spanRes.ok) blockers.push(...spanRes.issues);
  if (spanRes.checkedOps === 0 && totalCmds === 0) {
    blockers.push('BLUEPRINT_ZERO_OPS: Blueprint declares zero executable [OP] or [CMD] directives.');
  }

  const preHyg = checkTargetFileHygienePreflight(text, workspaceRoot);
  if (!preHyg.ok) blockers.push(...preHyg.issues);

  let probeResults = [];
  if (opts.probeBaseline === true) {
    const pr = probeBaselineVerifyCommands(text, workspaceRoot, opts);
    probeResults = pr.results;
    if (!pr.ok) {
      for (const r of pr.results.filter(x => !x.ok)) {
        blockers.push(`PROBE_FAILED [Step ${r.stepNum}]: ${r.error}`);
      }
    }
  }

  const ok = blockers.length === 0;
  const summaryAnir = `[VERIFY_BLUEPRINT | STATUS: ${ok ? 'PASS' : 'FAIL'} | OPS: ${spanRes.checkedOps} | BLOCKERS: ${blockers.length} | WARNINGS: ${warnings.length}]`;
  return {
    ok,
    blockers,
    warnings,
    checkedOps: spanRes.checkedOps,
    probeResults,
    summaryAnir
  };
}

module.exports = {
  validatePatchedBuffersSyntax,
  validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict,
  validateVerifyCmdSafe,
  validateProbeReadOnly,
  checkTargetFileHygienePreflight,
  verifyOpSpanCoverage,
  probeBaselineVerifyCommands,
  verifyBlueprintDeterministic
};
