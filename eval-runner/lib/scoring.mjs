// Runs the hidden tests and decides, name by name, which ones passed.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const NODE_TEST = /(?<![\w.$])(?:test|it)(?:\.only)?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const JS_TS_FILE = /\.[cm]?[jt]s$/;
const NODE_TEST_IMPORT = /(?:^|[\s;])import\b[^;\n]*['"]node:test['"]|require\(\s*['"]node:test['"]\s*\)/m;
const TEST_WRAPPER_CALL = /(?<![\w.$])(?:test|it|describe|suite)(?:\s*\.\s*(?:only|skip|todo))?\s*\(/;
const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'do', 'else', 'of', 'yield', 'await',
]);

function stripJs(source) {
  const text = String(source ?? '');
  let code = '';
  let noStrings = '';
  let prev = { type: 'punct', value: ';' };
  const allowsRegex = () =>
    prev.type === 'punct' ? ![']', ')', '++', '--'].includes(prev.value) : prev.type === 'id' && REGEX_KEYWORDS.has(prev.value);

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch <= ' ') {
      code += ch;
      noStrings += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) break;
      code += '\n';
      noStrings += '\n';
      i = nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      code += ' ';
      noStrings += ' ';
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i += 2;
        else if (quote !== '`' && text[i] === '\n') break;
        else i += 1;
      }
      code += text.slice(start, Math.min(text.length, i + 1));
      noStrings += `${quote}${quote}`;
      prev = { type: 'str', value: '' };
      continue;
    }
    if (ch === '/' && allowsRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < text.length && text[i] !== '\n') {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '[') {
          inClass = true;
          i += 1;
        } else if (text[i] === ']') {
          inClass = false;
          i += 1;
        } else if (text[i] === '/' && !inClass) {
          i += 1;
          while (i < text.length && /[a-zA-Z]/.test(text[i])) i += 1;
          break;
        } else {
          i += 1;
        }
      }
      code += text.slice(start, i);
      noStrings += '0';
      prev = { type: 'str', value: '' };
      i -= 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
      const word = text.slice(start, i);
      code += word;
      noStrings += word;
      prev = { type: 'id', value: word };
      i -= 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_.]/.test(text[i])) i += 1;
      const num = text.slice(start, i);
      code += num;
      noStrings += num;
      prev = { type: 'num', value: num };
      i -= 1;
      continue;
    }
    if ((ch === '+' && text[i + 1] === '+') || (ch === '-' && text[i + 1] === '-')) {
      const pair = ch + ch;
      code += pair;
      noStrings += pair;
      prev = { type: 'punct', value: pair };
      i += 1;
      continue;
    }
    code += ch;
    noStrings += ch;
    prev = { type: 'punct', value: ch };
  }
  return { code, noStrings };
}

/** True when a JS/TS file contains code beyond comments, whitespace, and empty semicolons. */
export function hasExecutableJs(source) {
  return stripJs(source).noStrings.replace(/;/g, '').trim().length > 0;
}

/** True when a JS/TS file imports `node:test` or registers tests via `test`/`it`/`describe`/`suite`. */
export function hasJsTestWrapper(source) {
  const { code, noStrings } = stripJs(source);
  return NODE_TEST_IMPORT.test(code) || TEST_WRAPPER_CALL.test(noStrings);
}

/** True for a non-empty JS/TS check script that has no `test(...)` wrapper. */
export function isPlainCheckScript(file) {
  if (!file || !JS_TS_FILE.test(file.path)) return false;
  const { code, noStrings } = stripJs(file.content);
  if (noStrings.replace(/;/g, '').trim().length === 0) return false;
  return !NODE_TEST_IMPORT.test(code) && !TEST_WRAPPER_CALL.test(noStrings);
}

/** Picks `*.test.*`/`*.spec.*` files when present, otherwise standalone plain JS/TS check scripts. */
export function selectNodeTestFiles(files) {
  const list = files ?? [];
  const testFiles = list.filter((f) => isTestFile(f.path, 'node'));
  return testFiles.length > 0 ? testFiles : list.filter((f) => isPlainCheckScript(f));
}

export const MAX_TEST_NAME_CHARS = 300;
export const MAX_FAILED_NAMES = 500;

export const unquote = (raw) =>
  raw.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|[\s\S])/g, (full, all, a, b, c) => {
    const hex = a ?? b ?? c;
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return { n: '\n', t: '\t', r: '\r' }[all] ?? all;
  });

/**
 * Names the hidden tests must report, read from their source. `complete` is false when some
 * names are built at run time and cannot be read.
 */
export function expectedTests(files, runner) {
  const names = [];
  let complete = true;
  const selected =
    runner === 'python' ? files.filter((f) => isTestFile(f.path, runner)) : selectNodeTestFiles(files);
  for (const file of selected) {
    const { content } = file;
    let found = 0;
    if (runner === 'python') {
      let className = '';
      for (const line of content.split('\n')) {
        const cls = /^class\s+(\w+)/.exec(line);
        if (cls) className = cls[1];
        const method = /^\s+(?:async\s+)?def\s+(test\w*)\s*\(/.exec(line);
        if (method && className) {
          names.push(`${className}.${method[1]}`);
          found += 1;
        }
      }
    } else if (!isPlainCheckScript(file)) {
      const code = content.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
      for (const match of code.matchAll(NODE_TEST)) {
        found += 1;
        if (match[1] === '`' && match[2].includes('${')) complete = false;
        else names.push(unquote(match[2]));
      }
    }
    if (found === 0) complete = false;
  }
  return { names, complete };
}

export function isTestFile(file, runner) {
  return runner === 'python'
    ? /(^|\/)test_[^/]*\.py$|_test\.py$/.test(file)
    : /\.(test|spec)\.[cm]?[jt]s$/.test(file);
}

/**
 * Reads TAP from `node --test`. The runner writes what the code under test prints as `#`
 * comments, so a printed "ok 1 - name" is never read as a result.
 */
export function parseTap(text) {
  const results = [];
  let yamlEnd = null;
  for (const line of text.split('\n')) {
    if (yamlEnd !== null) {
      if (line === yamlEnd) yamlEnd = null;
    } else if (/^\s+---$/.test(line)) yamlEnd = line.replace('---', '...');
    else {
      const match = /^\s*(not ok|ok) \d+ - (.*)$/.exec(line);
      if (!match) continue;
      const directive = / # (SKIP|TODO)\b.*$/.exec(match[2]);
      const name = match[2]
        .slice(0, directive ? directive.index : undefined)
        .replace(/\\([\\#])/g, '$1');
      results.push({ name, result: directive ? 'skip' : match[1] === 'ok' ? 'pass' : 'fail' });
    }
  }
  return { results, done: /^1\.\.\d+$/m.test(text) && /^# tests \d+$/m.test(text) };
}

export function parsePython(text, code) {
  const results = [];
  let done = false;
  let tampered = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${code} `)) continue;
    try {
      const entry = JSON.parse(line.slice(code.length + 1));
      if (entry.result === 'done') done = true;
      else if (entry.result === 'tampered') tampered = true;
      else results.push(entry);
    } catch {
      // A cut-off line is not a pass.
    }
  }
  return { results, done, tampered };
}

export const tidy = (name) => String(name).trim().replace(/\s+/g, ' ').slice(0, MAX_TEST_NAME_CHARS);

/**
 * Scores parsed test output and also separates runtime-skipped names from tests that actually ran
 * (passed or failed). When `ignoreSkips` is true, tests that were skipped without failing are kept
 * out of `outcome.failedNames` and `outcome.total`.
 */
export function judgeDetails(
  expected,
  { results, done, tampered = false, plainFiles = [] },
  exitCode,
  { label = 'The hidden tests', ignoreSkips = false, syntheticFileNames = null } = {},
) {
  const seen = new Map();
  for (const { name, result } of results) {
    const key = tidy(name);
    if (result === 'pass' && syntheticFileNames?.has(key)) continue;
    const entry = seen.get(key) ?? { pass: 0, fail: 0, skip: 0 };
    if (result === 'pass') entry.pass += 1;
    else if (result === 'skip') entry.skip += 1;
    else entry.fail += 1;
    seen.set(key, entry);
  }
  const skipped = new Set();
  const ran = new Set();
  for (const [key, entry] of seen) {
    if (entry.skip > 0 && entry.fail === 0) skipped.add(key);
    else if (entry.pass > 0 || entry.fail > 0) ran.add(key);
  }

  const wanted = new Map();
  for (const name of expected.names) wanted.set(tidy(name), (wanted.get(tidy(name)) ?? 0) + 1);
  if (!expected.complete) {
    for (const name of seen.keys()) if (!wanted.has(name)) wanted.set(name, 1);
  }
  const failedNames = [];
  let total = 0;
  if (tampered) done = false;
  for (const [name, count] of wanted) {
    if (ignoreSkips && skipped.has(name)) continue;
    total += 1;
    const entry = seen.get(name);
    if (!done || !entry || entry.fail > 0 || (!ignoreSkips && entry.skip > 0) || entry.pass < count) {
      failedNames.push(name);
    }
  }
  if (
    total === 0 &&
    expected.names.length === 0 &&
    done &&
    !tampered &&
    plainFiles.length > 0 &&
    !(ignoreSkips && skipped.size > 0)
  ) {
    for (const file of plainFiles) {
      total += 1;
      if (exitCode !== 0) failedNames.push(tidy(file));
    }
  }
  const allSkippedCleanly = ignoreSkips && total === 0 && done && !tampered && exitCode === 0 && skipped.size > 0;
  // Nothing expected failed, yet something else did, such as a file that crashed.
  if (!allSkippedCleanly && (total === 0 || (failedNames.length === 0 && exitCode !== 0))) {
    failedNames.push(`${label} did not finish cleanly`);
    total += 1;
  }
  const passed = total - failedNames.length;
  if (tampered) failedNames.unshift('The code changed the test tools');
  return {
    outcome: {
      passed,
      total,
      failedNames: failedNames.map((n) => n.slice(0, MAX_TEST_NAME_CHARS)).slice(0, MAX_FAILED_NAMES),
    },
    observed: { skipped, ran },
  };
}

/** A test passes only when every report under its name passed and the run reached its end. */
export function judge(expected, parsed, exitCode, label = 'The hidden tests') {
  return judgeDetails(expected, parsed, exitCode, { label }).outcome;
}

/** Keeps only tests that failed on both runs, so a flaky test is not counted as failed. */
export function combineRerun(first, second) {
  const again = new Set(second.failedNames);
  const failedNames = [...new Set(first.failedNames.filter((name) => again.has(name)))].slice(0, MAX_FAILED_NAMES);
  const total = Math.max(first.total, second.total);
  return { passed: Math.max(0, total - failedNames.length), total, failedNames };
}

export function testCommand(files, runner, driver, { sentinelFd = null } = {}) {
  if (runner === 'python') {
    const paths = files.map((f) => f.path).filter((p) => isTestFile(p, runner));
    const code = randomBytes(16).toString('hex');
    if (sentinelFd !== null) {
      if (!Number.isInteger(sentinelFd) || sentinelFd < 0 || sentinelFd === 1 || sentinelFd === 2) {
        throw new Error(`Invalid sentinelFd: ${sentinelFd}`);
      }
      return {
        command: 'python3',
        args: ['-I', '-B', driver, '--sentinel-fd', String(sentinelFd), ...paths],
        sentinel: code,
        sentinelFd,
        parse: (stdout) => parsePython(stdout, code),
      };
    }
    // Opt-in argv fallback solely for un-sandboxed callers (e.g. validate_tasks.mjs) that
    // invoke `spawnSync` without forwarding a private pipe FD. Sandboxed runs always pass `sentinelFd`.
    return {
      command: 'python3',
      args: ['-I', '-B', driver, '--unsafe-argv-sentinel', code, ...paths],
      sentinel: code,
      parse: (stdout) => parsePython(stdout, code),
    };
  }
  const selected = selectNodeTestFiles(files);
  if (selected.length === 0) {
    return {
      command: 'node',
      args: ['-e', 'process.exit(1)'],
      parse: () => ({ results: [], done: false }),
    };
  }
  const plainFiles = selected.filter((f) => isPlainCheckScript(f)).map((f) => f.path);
  const emptyFiles = new Set(selected.filter((f) => !hasExecutableJs(f.content)).map((f) => f.path));
  return {
    command: 'node',
    // Node passes `--import` on to the process of each test file, including plain check scripts
    // (which run in their own child process with `test_guard.mjs` loaded).
    args: [
      `--import=${path.join(path.dirname(driver), 'test_guard.mjs')}`,
      '--test',
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      ...selected.map((f) => `./${f.path}`),
    ],
    parse: (stdout) => {
      const parsed = parseTap(stdout);
      if (emptyFiles.size > 0) {
        parsed.results = parsed.results.filter((r) => !(r.result === 'pass' && emptyFiles.has(tidy(r.name))));
      }
      if (plainFiles.length > 0 && plainFiles.length === selected.length && parsed.results.length === 0 && parsed.done) {
        return { ...parsed, plainFiles };
      }
      return parsed;
    },
  };
}
