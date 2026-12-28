import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fitResult } from '../lib/limits.mjs';
import { buildTestFolder, changedFiles, initRepository, makeDiff, readTree, removeTree, safeRelativePath, writeFiles } from '../lib/workspace.mjs';

const me = process.getuid();
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('unsafe paths are refused', () => {
  for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'a\\b', 'a\0', '.git/hooks/pre-commit', 'x/.git/config']) {
    assert.throws(() => safeRelativePath(bad), /Unsafe/, bad);
  }
  assert.equal(safeRelativePath('src/a.ts'), 'src/a.ts');
});

test('collects changes only from ordinary files the agent owns', (t) => {
  const dir = temp(t);
  const secret = path.join(temp(t), 'secret');
  fs.writeFileSync(secret, 'hidden test');
  const original = [{ path: 'a.txt', content: 'one\n' }, { path: 'same.txt', content: 's' }];
  writeFiles(dir, original);
  initRepository(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.symlinkSync(secret, path.join(dir, 'link.txt'));
  fs.symlinkSync(path.dirname(secret), path.join(dir, 'linkdir'));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules/x.js'), 'x');
  fs.writeFileSync(path.join(dir, 'data.bin'), Buffer.from([0, 255, 1]));
  const { files, complete } = readTree(dir, me);
  assert.equal(complete, true);
  assert.deepEqual([...files.keys()].sort(), ['a.txt', 'data.bin', 'same.txt']);
  assert.deepEqual(changedFiles(original, files), [{ path: 'a.txt', content: 'two\n' }]);
  assert.equal(readTree(dir, me + 1).files.size, 0);
});

test('the diff shows edits, new files and deletions, and runs no agent config', (t) => {
  const scratch = temp(t);
  const original = [{ path: 'a.txt', content: 'one\n' }, { path: 'gone.txt', content: 'g\n' }];
  const tree = new Map([
    ['a.txt', Buffer.from('two\n')],
    ['new.txt', Buffer.from('n\n')],
    ['.gitattributes', Buffer.from('* diff=evil\n')],
    ['.gitconfig', Buffer.from('[diff "evil"]\n command = touch ran\n')],
  ]);
  const diff = makeDiff(scratch, original, tree);
  assert.match(diff, /-one\n\+two/);
  assert.match(diff, /deleted file[\s\S]*-g/);
  assert.match(diff, /\+n/);
  assert.equal(makeDiff(scratch, original, new Map(original.map((f) => [f.path, Buffer.from(f.content)]))), '');
});

test('hidden tests replace whatever sits at their path', (t) => {
  const dir = path.join(temp(t), 'check');
  const tree = new Map([
    ['test/hidden.test.ts', Buffer.from('fake')],
    ['checks', Buffer.from('a file where a folder must be')],
    ['src/a.ts', Buffer.from('code')],
    ['deep.test.ts/file', Buffer.from('a folder where a file must be')],
  ]);
  const owners = [];
  buildTestFolder(
    dir,
    tree,
    [
      { path: 'test/hidden.test.ts', content: 'real' },
      { path: 'checks/x.test.ts', content: 'real2' },
      { path: 'deep.test.ts', content: 'real3' },
    ],
    10002,
    (file) => owners.push(path.relative(dir, file)),
  );
  assert.equal(fs.readFileSync(path.join(dir, 'test/hidden.test.ts'), 'utf8'), 'real');
  assert.equal(fs.readFileSync(path.join(dir, 'checks/x.test.ts'), 'utf8'), 'real2');
  assert.equal(fs.readFileSync(path.join(dir, 'deep.test.ts'), 'utf8'), 'real3');
  assert.deepEqual(owners, ['src/a.ts'], 'hidden tests stay with root');
  assert.equal(fs.statSync(path.join(dir, 'test')).mode & 0o7777, 0o1777);
});

test('a result is cut to fit but keeps its score', () => {
  const files = Array.from({ length: 250 }, (_, i) => ({ path: `f${i}`, content: 'x'.repeat(i === 0 ? 300_000 : 20_000) }));
  const tests = { passed: 1, total: 2, failedNames: ['b'] };
  const out = fitResult({ files, diff: 'd'.repeat(900_000), finalText: 'é'.repeat(80_000), errorDetail: 'e'.repeat(9000), tests });
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 1_900_000);
  assert.ok(out.files.length > 0 && out.files.length <= 200);
  assert.ok(out.files.every((f) => f.content.length <= 250_000));
  assert.ok(out.errorDetail.length <= 4000 && out.finalText.length <= 50_000);
  assert.deepEqual(out.tests, tests);
});

test('names no task may use are skipped, not an error', (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub/.git'), 'gitdir: x');
  fs.writeFileSync(path.join(dir, 'a\\b.txt'), 'x');
  fs.writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff, 0xfe])]), 'x');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'x');
  const { files, skipped } = readTree(dir, me);
  assert.deepEqual([...files.keys()], ['ok.txt']);
  assert.equal(skipped, 2);
  assert.match(makeDiff(temp(t), [], files), /ok\.txt/);
  buildTestFolder(path.join(temp(t), 'check'), files, [], 10002, () => {});
});

test('folders nested too deep for Node are removed', (t) => {
  const dir = path.join(temp(t), 'deep');
  fs.mkdirSync(dir);
  execFileSync('python3', ['-c', `import os\nos.chdir(${JSON.stringify(dir)})\nfor _ in range(40):\n    os.mkdir('d' * 200); os.chdir('d' * 200)`]);
  assert.equal(readTree(dir, me).files.size, 0);
  removeTree(dir);
  assert.equal(fs.existsSync(dir), false);
});
