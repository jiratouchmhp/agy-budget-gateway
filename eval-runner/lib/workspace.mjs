// Puts task files on disk, reads back what the agent changed, and builds the test folder.
// Root does this work, so it never follows links and never runs anything the agent wrote.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_FILE_CHARS, MAX_RESULT_FILES } from './limits.mjs';

const SKIPPED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.gemini', '.agents']);
const MAX_ENTRIES = 5000;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_DEPTH = 24;

export function safeRelativePath(file) {
  const parts = String(file).split('/');
  const bad =
    !file ||
    file.length > 512 ||
    file.includes('\0') ||
    file.includes('\\') ||
    path.posix.isAbsolute(file) ||
    parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git');
  if (bad) throw new Error(`Unsafe file path: ${JSON.stringify(String(file).slice(0, 200))}`);
  return parts.join('/');
}

export function writeFiles(root, files) {
  for (const { path: file, content } of files) {
    const target = path.join(root, safeRelativePath(file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function walk(root, visit) {
  const queue = [{ rel: '', depth: 0 }];
  let entries = 0;
  while (queue.length) {
    const { rel, depth } = queue.shift();
    let names;
    try {
      names = fs.readdirSync(path.join(root, rel)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      entries += 1;
      if (entries > MAX_ENTRIES) return false;
      const child = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fs.lstatSync(path.join(root, child));
      } catch {
        // The name is not valid text, or the path is too long.
        continue;
      }
      if (stat.isDirectory()) {
        if (!SKIPPED_DIRS.has(name) && depth < MAX_DEPTH) queue.push({ rel: child, depth: depth + 1 });
      } else if (visit(child, stat) === false) return false;
    }
  }
  return true;
}

const isSafePath = (file) => {
  try {
    safeRelativePath(file);
    return true;
  } catch {
    return false;
  }
};

/** Removes a folder an agent wrote in. `rm` copes with paths that are too long for Node. */
export function removeTree(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    execFileSync('rm', ['-rf', '--one-file-system', '--', root], { stdio: 'ignore', timeout: 60_000 });
  }
}

/**
 * Regular files owned by `ownerUid`, as bytes. Links, devices and other users' files are left out.
 * `skipped` counts files with a name that no task may use, such as `sub/.git`.
 */
export function readTree(root, ownerUid) {
  const files = new Map();
  let total = 0;
  let skipped = 0;
  const complete = walk(root, (rel, stat) => {
    if (!stat.isFile() || stat.uid !== ownerUid || rel.length > 512) return true;
    if (!isSafePath(rel)) {
      skipped += 1;
      return true;
    }
    if (stat.size > MAX_TOTAL_BYTES - total) return true;
    const fd = fs.openSync(path.join(root, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      files.set(rel, fs.readFileSync(fd));
      total += stat.size;
    } finally {
      fs.closeSync(fd);
    }
    return true;
  });
  return { files, complete, skipped };
}

function asText(bytes) {
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

/** Text files that are new or differ from the task's originals. */
export function changedFiles(original, tree) {
  const before = new Map(original.map((f) => [f.path, f.content]));
  const changed = [];
  for (const [file, bytes] of tree) {
    const content = asText(bytes);
    if (content === null || content.length > MAX_FILE_CHARS || before.get(file) === content) continue;
    changed.push({ path: file, content });
    if (changed.length === MAX_RESULT_FILES) break;
  }
  return changed;
}

/** A diff made in a root-only folder with git settings switched off. */
export function makeDiff(scratch, original, tree) {
  const root = path.join(scratch, 'diff');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'b'));
  writeFiles(path.join(root, 'a'), original);
  writeFiles(
    path.join(root, 'b'),
    [...tree].filter(([file]) => file.length < 400).map(([file, content]) => ({ path: file, content })),
  );
  try {
    execFileSync(
      'git',
      ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-prefix', 'a', 'b'],
      { cwd: root, env: gitEnv(), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 },
    );
    return '';
  } catch (err) {
    // Exit code 1 means "there are differences".
    return err.stdout ? err.stdout.toString('utf8') : '';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const gitEnv = () => ({
  PATH: process.env.PATH,
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Task',
  GIT_AUTHOR_EMAIL: 'task@example.com',
  GIT_COMMITTER_NAME: 'Task',
  GIT_COMMITTER_EMAIL: 'task@example.com',
});

/** Gives the agent an ordinary repository with one commit. */
export function initRepository(root) {
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      env: gitEnv(),
      stdio: 'ignore',
      timeout: 30_000,
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A', '-f');
  git('commit', '-q', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', 'Initial commit');
}

export function chownTree(root, uid, chown) {
  chown(root, uid, uid);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) chownTree(file, uid, chown);
    else chown(file, uid, uid);
  }
}

/**
 * Fresh copy of the agent's files with the hidden tests on top. The tester may add files
 * anywhere, but the hidden tests stay owned by root in folders where it cannot replace them.
 */
export function buildTestFolder(root, tree, hiddenTests, testerUid, chown) {
  fs.mkdirSync(root, { recursive: true });
  for (const [file, content] of tree) writeFiles(root, [{ path: file, content }]);
  const hidden = new Set();
  for (const test of hiddenTests) {
    const rel = safeRelativePath(test.path);
    hidden.add(rel);
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const step = path.join(root, ...parts.slice(0, i));
      const isLast = i === parts.length;
      const stat = fs.lstatSync(step, { throwIfNoEntry: false });
      // The agent may have left a file where a folder must be, or the other way round.
      if (stat && stat.isDirectory() === isLast) fs.rmSync(step, { recursive: true });
      if (!isLast) fs.mkdirSync(step, { recursive: true });
    }
    fs.writeFileSync(path.join(root, rel), test.content);
  }
  const open = (dir, rel) => {
    fs.chmodSync(dir, 0o1777);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) open(file, childRel);
      else {
        fs.chmodSync(file, 0o644);
        if (!hidden.has(childRel)) chown(file, testerUid, testerUid);
      }
    }
  };
  open(root, '');
}
