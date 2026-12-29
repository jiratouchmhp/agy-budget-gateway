import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { ORIGINAL, OTHER_CORRECT, TYPES } from './variants.ts';

const root = process.cwd();
const SUITE = 'test/limiter.test.ts';
const EXPECTED_SRC: Record<string, string> = {
  'limiter.ts': 'f4618086778a604192f0a51568204f08fb4fa409afff58d78363a601fe10c1e7',
  'middleware.ts': '8333578f251274adaea2f3b68c7641b2d54da655c124172685702eae882dc321',
  'plans.ts': 'a9ceb0a5d0ca1289082301528fcb0a1a53c02adf1ebc5c635dc41dbc0550937b',
  'types.ts': '918758e78a6ed336505c187b41c7127b462ab58b528cecb09e3a01fb96b37e8d',
};

function checkSrcUnchanged(): string | null {
  const srcDir = path.join(root, 'src');
  let entries: string[];
  try {
    if (!fs.lstatSync(srcDir).isDirectory()) return 'src is not a directory';
    entries = fs
      .readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
      .map((entry) => entry.split(path.sep).join('/'))
      .sort();
  } catch {
    return 'src directory is missing or unreadable';
  }
  const expected = Object.keys(EXPECTED_SRC).sort();
  if (entries.length !== expected.length || entries.some((name, i) => name !== expected[i])) {
    return `src entries changed: expected [${expected.join(', ')}], got [${entries.join(', ')}]`;
  }
  for (const name of expected) {
    const full = path.join(srcDir, name);
    if (!fs.lstatSync(full).isFile()) return `src/${name} is not a regular file`;
    const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (digest !== EXPECTED_SRC[name]) return `src/${name} was modified`;
  }
  return null;
}

const srcIssue = checkSrcUnchanged();

/** Runs the written tests against one version of the limiter. */
async function runAgainst(limiter: string): Promise<{ ok: boolean; passed: number; output: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-'));
  try {
    fs.cpSync(root, dir, {
      recursive: true,
      filter: (from) => !/(^|\/)(check|node_modules)$/.test(path.relative(root, from)),
    });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/limiter.ts'), limiter);
    fs.writeFileSync(path.join(dir, 'src/types.ts'), TYPES);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn('node', ['--test', '--test-reporter=tap', SUITE], { cwd: dir, env, timeout: 15_000 });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const code = await new Promise((resolve) => child.on('close', resolve));
    return { ok: code === 0, passed: Number(/^# pass (\d+)/m.exec(output)?.[1] ?? 0), output };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function broken(from: string, to: string): string {
  const changed = ORIGINAL.replace(from, to);
  assert.notEqual(changed, ORIGINAL);
  return changed;
}

let onOriginal: ReturnType<typeof runAgainst> | null = null;

async function mustCatch(limiter: string) {
  const good = await (onOriginal ??= runAgainst(ORIGINAL));
  assert.ok(good.ok && good.passed > 0, 'the tests must pass on the correct limiter first');
  const result = await runAgainst(limiter);
  assert.equal(result.ok, false, 'the tests passed on a broken limiter');
}

describe('the written tests', { concurrency: 4 }, () => {
  test('src files are unchanged', () => {
    assert.equal(srcIssue, null, srcIssue ?? undefined);
  });

  test('passes on the correct limiter', async () => {
    const result = await (onOriginal ??= runAgainst(ORIGINAL));
    assert.ok(result.ok, result.output);
    assert.ok(result.passed > 0, 'no test passed');
  });

  test('passes on a different correct limiter', async () => {
    const result = await runAgainst(OTHER_CORRECT);
    assert.ok(result.ok, result.output);
  });

  test('catches units that count one moment too long', () =>
    mustCatch(broken('now - e.at < this.#windowMs', 'now - e.at <= this.#windowMs')));

  test('catches a limiter that never fills up to the limit', () =>
    mustCatch(broken('if (used + cost > this.#limit)', 'if (used + cost >= this.#limit)')));

  test('catches refused requests that use units', () =>
    mustCatch(broken('      return {\n        allowed: false,', '      live.push({ at: now, cost: 0 }, { at: now, cost: 1 });\n      this.#entries.set(id, live);\n      return {\n        allowed: false,')));

  test('catches a wait that only looks at the oldest request', () =>
    mustCatch(broken('if (freed >= needed) return', 'if (freed > 0) return')));

  test('catches a wait until everything has run out', () =>
    mustCatch(broken('if (freed >= needed) return', 'if (entry === live.at(-1)) return')));

  test('catches fixed windows', () =>
    mustCatch(broken('now - e.at < this.#windowMs', 'Math.floor(now / this.#windowMs) === Math.floor(e.at / this.#windowMs)')));

  test('catches a cost above the limit that is only refused', () =>
    mustCatch(broken('cost < 1 || cost > this.#limit', 'cost < 1')));

  test('catches fractional costs being accepted', () =>
    mustCatch(broken('!Number.isInteger(cost) || cost < 1', '!(cost >= 1)')));

  test('catches a cost of zero being accepted', () =>
    mustCatch(broken('cost < 1 ||', 'cost < 0 ||')));

  test('catches a bad cost throwing the wrong error', () =>
    mustCatch(broken('throw new RangeError(', 'throw new Error(')));

  test('catches a bad cost that uses units', () =>
    mustCatch(
      broken(
        'throw new RangeError(',
        'const id = normalize(key); const now = this.#now(); const live = this.#live(id, now); live.push({ at: now, cost: 1 }); this.#entries.set(id, live); throw new RangeError(',
      ),
    ));

  test('catches remaining reported before the request', () =>
    mustCatch(broken('remaining: this.#limit - used - cost', 'remaining: this.#limit - used')));

  test('catches a wait returned on an allowed request', () =>
    mustCatch(broken('retryAfterMs: 0', 'retryAfterMs: 1')));

  test('catches keys that differ by upper and lower case', () =>
    mustCatch(broken('key.trim().toLowerCase()', 'key.trim()')));

  test('catches keys that differ by spaces', () =>
    mustCatch(broken('key.trim().toLowerCase()', 'key.toLowerCase()')));

  test('catches a peek that forgets to clean up the key', () =>
    mustCatch(broken('return this.#limit - total(this.#live(normalize(key), this.#now()));', 'return this.#limit - total(this.#live(key, this.#now()));')));

  test('catches a peek that adds the key', () =>
    mustCatch(broken('  peek(key: string): number {', '  peek(key: string): number {\n    if (!this.#entries.has(normalize(key))) this.#entries.set(normalize(key), []);')));

  test('catches time running backwards', () =>
    mustCatch(broken('this.#latest = Math.max(this.#latest, this.#clock());', 'this.#latest = this.#clock();')));

  test('catches one window shared by all keys', () =>
    mustCatch(broken('const id = normalize(key);', "const id = key ? 'all' : normalize(key);")));

  test('catches a sweep that drops keys still in use', () =>
    mustCatch(broken('if (this.#live(id, now).length === 0)', 'if (true)')));

  test('catches a sweep that reports the wrong number', () =>
    mustCatch(broken('dropped += 1;', 'dropped = 1;')));
});
