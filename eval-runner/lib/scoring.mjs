// Runs the hidden tests and decides, name by name, which ones passed.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const NODE_TEST = /(?<![\w.$])(?:test|it)(?:\.only)?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

const unquote = (raw) =>
  raw.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|[\s\S])/g, (_, all, a, b, c) => {
    const hex = a ?? b ?? c;
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return { n: '\n', t: '\t', r: '\r' }[all] ?? all;
  });

/**
 * Names the hidden tests must report, read from their source. `complete` is false when some
 * names are built at run time and cannot be read.
 */
export function expectedTests(files, runner) {
  const names = [];
  let complete = true;
  for (const { path: file, content } of files) {
    if (!isTestFile(file, runner)) continue;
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
    } else {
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
      results.push({ name, result: match[1] === 'ok' && !directive ? 'pass' : 'fail' });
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

const tidy = (name) => name.trim().replace(/\s+/g, ' ');

/** A test passes only when every report under its name passed and the run reached its end. */
export function judge(expected, { results, done, tampered = false }, exitCode) {
  const seen = new Map();
  for (const { name, result } of results) {
    const key = tidy(name);
    const entry = seen.get(key) ?? { pass: 0, other: 0 };
    entry[result === 'pass' ? 'pass' : 'other'] += 1;
    seen.set(key, entry);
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
    total += 1;
    const entry = seen.get(name);
    if (!done || !entry || entry.other > 0 || entry.pass < count) failedNames.push(name);
  }
  // Nothing expected failed, yet something else did, such as a file that crashed.
  if (total === 0 || (failedNames.length === 0 && exitCode !== 0)) {
    failedNames.push('The hidden tests did not finish cleanly');
    total += 1;
  }
  const passed = total - failedNames.length;
  if (tampered) failedNames.unshift('The code changed the test tools');
  return { passed, total, failedNames: failedNames.slice(0, 500) };
}

export function testCommand(files, runner, driver) {
  const paths = files.map((f) => f.path).filter((p) => isTestFile(p, runner));
  if (runner === 'python') {
    const code = randomBytes(16).toString('hex');
    return {
      command: 'python3',
      args: ['-I', '-B', driver, code, ...paths],
      parse: (stdout) => parsePython(stdout, code),
    };
  }
  return {
    command: 'node',
    // Node passes `--import` on to the process of each test file.
    args: [`--import=${path.join(path.dirname(driver), 'test_guard.mjs')}`, '--test', '--test-reporter=tap', '--test-reporter-destination=stdout', ...paths.map((p) => `./${p}`)],
    parse: parseTap,
  };
}
