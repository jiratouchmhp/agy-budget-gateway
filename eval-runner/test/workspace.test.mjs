import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fitResult } from '../lib/limits.mjs';
import { applyDiff, buildApplyCommand, buildTestFolder, changedFiles, initRepository, makeDiff, readTree, removeTree, safeRelativePath, writeFiles } from '../lib/workspace.mjs';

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

test('applyDiff round-trips edits, additions, deletions, renames, CRLF, no-EOF and empty diffs', (t) => {
  const scratch = temp(t);
  const original = [
    { path: 'a.txt', content: 'one\n' },
    { path: 'gone.txt', content: 'g\n' },
    { path: 'dir/has space.txt', content: 'hi\n' },
    { path: 'ren.txt', content: 'line 1\nline 2\nline 3\nline 4\n' },
    { path: 'a/sub.txt', content: 'inside a 1\ninside a 2\n' },
    { path: 'café.txt', content: 'unicode 1\nunicode 2\n' },
    { path: 'noeol.txt', content: 'start' },
    { path: 'crlf.txt', content: 'x\r\ny\r\n' },
    { path: 'diff-text.txt', content: 'plain\n' },
  ];
  const expected = new Map([
    ['a.txt', Buffer.from('two\n')],
    ['dir/has space.txt', Buffer.from('bye\n')],
    ['new file.txt', Buffer.from('n\n')],
    ['ren2.txt', Buffer.from('line 1\nline 2\nline 3\nline 4b\n')],
    ['b/sub.txt', Buffer.from('inside a 1\ninside a 2\n')],
    ['café2.txt', Buffer.from('unicode 1\nunicode 2\n')],
    ['noeol.txt', Buffer.from('end')],
    ['crlf.txt', Buffer.from('x\r\nz\r\n')],
    ['diff-text.txt', Buffer.from('plain\nnew file mode 120000\n--- /dev/null\n')],
  ]);
  const diff = makeDiff(scratch, original, expected);
  const repo = path.join(temp(t), 'repo');
  fs.mkdirSync(repo);
  writeFiles(repo, original);
  applyDiff(repo, diff);
  assert.equal(fs.existsSync(path.join(repo, '.git')), false, 'temporary .git is cleaned up');
  const got = readTree(repo, me).files;
  assert.deepEqual([...got.keys()].sort(), [...expected.keys()].sort());
  for (const [file, bytes] of expected) assert.deepEqual(got.get(file), bytes, file);

  // Empty diff is valid and changes nothing.
  const untouched = path.join(temp(t), 'empty');
  fs.mkdirSync(untouched);
  writeFiles(untouched, [{ path: 'a.txt', content: 'one\n' }]);
  applyDiff(untouched, '');
  assert.equal(fs.readFileSync(path.join(untouched, 'a.txt'), 'utf8'), 'one\n');

  // Standard git diff renaming a/sub.txt -> b/sub.txt keeps both prefixes intact, and .gitattributes runs no filter.
  const std = path.join(temp(t), 'std');
  fs.mkdirSync(std);
  writeFiles(std, [{ path: 'a/sub.txt', content: 'keep\n' }]);
  const stdDiff = [
    'diff --git a/a/sub.txt b/b/sub.txt',
    'similarity index 100%',
    'rename from a/sub.txt',
    'rename to b/sub.txt',
    'diff --git a/.gitattributes b/.gitattributes',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/.gitattributes',
    '@@ -0,0 +1 @@',
    '+* filter=evil',
    '',
  ].join('\n');
  applyDiff(std, stdDiff);
  assert.equal(fs.readFileSync(path.join(std, 'b/sub.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(std, 'a/sub.txt')), false);
});

test('applyDiff refuses unsafe paths, symlinks, submodules, binary, shortened and stale diffs', (t) => {
  const outside = path.join(temp(t), 'escape.txt');
  const bad = [
    'not a patch\n',
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-wrong\n+two\n',
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n...[shortened]',
    'diff --git a/a.txt b/a.txt\n\0',
    'diff --git a/../escape.txt b/../escape.txt\nnew file mode 100644\n--- /dev/null\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+x\n',
    '--- /dev/null\n+++ ../escape.txt\n@@ -0,0 +1 @@\n+x\n',
    `--- /dev/null\n+++ ${outside}\n@@ -0,0 +1 @@\n+x\n`,
    'diff --git a/sub/.git b/sub/.git\nnew file mode 100644\n--- /dev/null\n+++ b/sub/.git\n@@ -0,0 +1 @@\n+x\n',
    'diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit\nnew file mode 100755\n--- /dev/null\n+++ b/.git/hooks/pre-commit\n@@ -0,0 +1 @@\n+x\n',
    'diff --git "a/x\\\\y" "b/x\\\\y"\nnew file mode 100644\n--- /dev/null\n+++ "b/x\\\\y"\n@@ -0,0 +1 @@\n+x\n',
    'diff --git a/lnk b/lnk\nnew file mode 120000\n--- /dev/null\n+++ b/lnk\n@@ -0,0 +1 @@\n+/etc/passwd\n\\ No newline at end of file\n',
    'diff --git a/a.txt b/a.txt\nold mode 100644\nnew mode 120000\n',
    'diff --git a/sm b/sm\nnew file mode 160000\n--- /dev/null\n+++ b/sm\n@@ -0,0 +1 @@\n+Subproject commit 0000000000000000000000000000000000000000\n',
    'diff --git a/bin.dat b/bin.dat\nBinary files a/bin.dat and b/bin.dat differ\n',
    'diff --git a/bin.dat b/bin.dat\nGIT binary patch\nliteral 0\nHcmV?d00001\n',
  ];
  for (const patch of bad) {
    const repo = path.join(temp(t), 'repo');
    fs.mkdirSync(repo);
    writeFiles(repo, [{ path: 'a.txt', content: 'one\n' }]);
    assert.throws(() => applyDiff(repo, patch), `expected failure for: ${patch.slice(0, 60)}`);
  }
  assert.equal(fs.existsSync(outside), false);

  // Existing symlink cannot be traversed by a diff.
  const repo = path.join(temp(t), 'sym');
  fs.mkdirSync(repo);
  fs.symlinkSync(path.dirname(outside), path.join(repo, 'ext'));
  assert.throws(() =>
    applyDiff(repo, 'diff --git a/ext/escape.txt b/ext/escape.txt\nnew file mode 100644\n--- /dev/null\n+++ b/ext/escape.txt\n@@ -0,0 +1 @@\n+x\n'),
  );
  assert.equal(fs.existsSync(outside), false);
});

test('applyDiff blocks hunk-header overflow bypass, binary patches, truncated hunks and copy amplification', (t) => {
  // Produce a genuine GIT binary patch for \x7fELF\x00\x01\x02\x03.
  const src = temp(t);
  fs.mkdirSync(path.join(src, 'a'));
  fs.mkdirSync(path.join(src, 'b'));
  fs.writeFileSync(path.join(src, 'b/elf.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]));
  let binPatch = '';
  try {
    execFileSync('git', ['diff', '--no-index', '--binary', '--no-prefix', 'a', 'b'], { cwd: src, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    binPatch = err.stdout.toString('utf8');
  }
  assert.match(binPatch, /GIT binary patch/);

  const attacks = [
    `@@ -0,0 +1,99999999999999999999 @@\n${binPatch}`,
    '@@ -0,0 +1,1 @@\ndiff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n',
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,500 @@\n-one\n+two\n',
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-one\n+two\n',
    'diff --git a/a.txt b/copy1.txt\nsimilarity index 100%\ncopy from a.txt\ncopy to copy1.txt\n',
  ];
  for (const patch of attacks) {
    const repo = path.join(temp(t), 'repo');
    fs.mkdirSync(repo);
    writeFiles(repo, [{ path: 'a.txt', content: 'one\n' }]);
    assert.throws(() => applyDiff(repo, patch), `expected rejection: ${patch.slice(0, 60)}`);
    assert.equal(fs.existsSync(path.join(repo, 'elf.bin')), false);
    assert.equal(fs.existsSync(path.join(repo, 'copy1.txt')), false);
  }
});

test('fitResult keeps checkRuns and enforces name and array limits', () => {
  const long = 'x'.repeat(400);
  const checkRuns = {
    startingTests: { passed: 0, total: 600, failedNames: Array.from({ length: 600 }, () => long) },
    ownTests: { passed: 1, total: 1, failedNames: [] },
    newlySkipped: Array.from({ length: 150 }, () => long),
  };
  const out = fitResult({ files: [], diff: '', finalText: '', errorDetail: null, tests: null, checkRuns });
  assert.equal(out.checkRuns.startingTests.failedNames.length, 500);
  assert.ok(out.checkRuns.startingTests.failedNames.every((n) => n.length === 300));
  assert.deepEqual(out.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });
  assert.equal(out.checkRuns.newlySkipped.length, 100);
  assert.ok(out.checkRuns.newlySkipped.every((n) => n.length === 300));
});

test('OPS-21: applyDiff drops to an unprivileged UID/GID via setpriv when root and refuses uid/gid 0', (t) => {
  const rootCmd = buildApplyCommand(['apply', '--whitespace=nowarn'], { currentUid: 0, uid: 10001, gid: 10001, setprivPath: '/usr/bin/setpriv' });
  assert.equal(rootCmd.command, '/usr/bin/setpriv');
  assert.ok(rootCmd.args.includes('--reuid=10001'));
  assert.ok(rootCmd.args.includes('--regid=10001'));
  assert.ok(rootCmd.args.includes('--clear-groups'));
  assert.ok(rootCmd.args.includes('--no-new-privs'));
  assert.ok(rootCmd.args.includes('--bounding-set=-all'));
  assert.equal(rootCmd.needsChown, true);

  // Default uid when root is never 0.
  const defaultRoot = buildApplyCommand(['init', '-q'], { currentUid: 0, setprivPath: '/usr/bin/setpriv' });
  assert.equal(defaultRoot.dropUid, 10001);
  assert.throws(() => buildApplyCommand(['init', '-q'], { currentUid: 0, setprivPath: null }), /setpriv is required/);
  assert.throws(() => buildApplyCommand(['init', '-q'], { currentUid: 0, uid: 0 }), /refuses to run git as root/);
  assert.throws(() => buildApplyCommand(['init', '-q'], { currentUid: 1000, gid: 0 }), /refuses to run git as root/);

  const repo = path.join(temp(t), 'repo');
  fs.mkdirSync(repo);
  writeFiles(repo, [{ path: 'a.txt', content: 'one\n' }]);
  assert.throws(() => applyDiff(repo, '', { uid: 0 }), /refuses to run git as root/);

  const chowned = [];
  const calls = [];
  applyDiff(repo, 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n', {
    currentUid: 0,
    uid: 10001,
    gid: 10001,
    setprivPath: '/usr/bin/setpriv',
    chown: (p, u, g) => chowned.push([path.relative(repo, p) || '.', u, g]),
    execFile: (cmd, args) => {
      calls.push({ cmd, args });
      return Buffer.from('');
    },
  });
  assert.ok(chowned.some(([p, u, g]) => p === '.' && u === 10001 && g === 10001));
  assert.ok(chowned.some(([p, u, g]) => p === 'a.txt' && u === 10001 && g === 10001));
  assert.ok(calls.length >= 4 && calls.every((c) => c.cmd === '/usr/bin/setpriv' && c.args.includes('--reuid=10001')));
});
