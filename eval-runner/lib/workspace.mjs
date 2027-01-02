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

export function asText(bytes) {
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

const ALLOWED_MODES = new Set(['100644', '100755']);
const GIT_ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const APPLY_CONFIG = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.symlinks=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.autocrlf=false',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.excludesFile=/dev/null',
  '-c', 'core.quotepath=true',
];

function unquoteGitPath(raw) {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const parts = [];
  for (const [all, code] of raw.slice(1, -1).matchAll(/\\([0-7]{3}|[^0-7])|[^\\]+/g)) {
    if (code === undefined) parts.push(Buffer.from(all));
    else parts.push(code.length === 3 ? Buffer.from([parseInt(code, 8)]) : Buffer.from(GIT_ESCAPES[code] ?? code));
  }
  return Buffer.concat(parts).toString('utf8');
}

function stripGitPrefix(raw, prefix) {
  if (raw.startsWith(`${prefix}/`)) return raw.slice(prefix.length + 1);
  if (raw.startsWith(`"${prefix}/`) && raw.endsWith('"')) return `"${raw.slice(prefix.length + 2)}`;
  return null;
}

function prepareDiff(diff) {
  if (diff.includes('\0') || /\n\.\.\.\[shortened\]$/.test(diff)) throw new Error('Unusable diff');
  const trailingNewline = diff.endsWith('\n');
  const lines = (trailingNewline ? diff.slice(0, -1) : diff).split('\n');
  let header = '';
  let sawMinus = false;
  let sawPlus = false;
  let oldLeft = 0;
  let newLeft = 0;
  let pending = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('+')) newLeft -= 1;
      else if (line.startsWith('-')) oldLeft -= 1;
      else if (line.startsWith(' ')) {
        oldLeft -= 1;
        newLeft -= 1;
      } else if (!line.startsWith('\\')) {
        throw new Error('Malformed hunk line');
      }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      header = line.slice(11);
      sawMinus = false;
      sawPlus = false;
      pending = null;
      continue;
    }
    if (line.startsWith('@@ ')) {
      if (!sawMinus || !sawPlus) throw new Error('Unexpected hunk header');
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!hunk) throw new Error('Malformed hunk header');
      const oldStr = hunk[2] ?? '1';
      const newStr = hunk[4] ?? '1';
      if (hunk[1].length > 9 || oldStr.length > 9 || hunk[3].length > 9 || newStr.length > 9) {
        throw new Error('Hunk range out of bounds');
      }
      const oldCount = Number(oldStr);
      const newCount = Number(newStr);
      const remaining = lines.length - i - 1;
      if (oldCount > remaining || newCount > remaining) throw new Error('Hunk count out of range');
      oldLeft = oldCount;
      newLeft = newCount;
      pending = null;
      continue;
    }
    if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) throw new Error('Binary diff');
    if (line.startsWith('copy from ') || line.startsWith('copy to ')) throw new Error('Copy patches are not allowed');
    const mode = /^(?:(?:new file |deleted file |old |new )?mode |index [0-9a-f]+\.\.[0-9a-f]+ )(\d+)\b/.exec(line);
    if (mode && !ALLOWED_MODES.has(mode[1])) throw new Error(`Disallowed file mode: ${mode[1]}`);
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const target = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
      if (target !== '/dev/null' && (target.startsWith('/') || target.split('/').includes('..'))) {
        throw new Error('Unsafe diff header path');
      }
      if (line.startsWith('--- ')) {
        sawMinus = true;
        sawPlus = false;
      } else {
        if (!sawMinus) throw new Error('Unexpected diff header');
        sawPlus = true;
      }
      continue;
    }
    const from = /^rename from (.+)$/.exec(line);
    if (from) {
      pending = { idx: i, value: from[1] };
      continue;
    }
    const to = /^rename to (.+)$/.exec(line);
    if (to && pending) {
      let fromVal = pending.value;
      let toVal = to[1];
      // `makeDiff` uses `--no-index --no-prefix a b`, which keeps `a/` and `b/` on rename lines.
      if (header === `${fromVal} ${toVal}`) {
        const strippedFrom = stripGitPrefix(fromVal, 'a');
        const strippedTo = stripGitPrefix(toVal, 'b');
        if (strippedFrom !== null && strippedTo !== null) {
          fromVal = strippedFrom;
          toVal = strippedTo;
          lines[pending.idx] = `rename from ${fromVal}`;
          lines[i] = `rename to ${toVal}`;
        }
      }
      safeRelativePath(unquoteGitPath(fromVal));
      safeRelativePath(unquoteGitPath(toVal));
      pending = null;
    } else if (to) {
      safeRelativePath(unquoteGitPath(to[1]));
    }
  }
  if (oldLeft > 0 || newLeft > 0) throw new Error('Truncated hunk');
  if (pending) safeRelativePath(unquoteGitPath(pending.value));
  return trailingNewline ? `${lines.join('\n')}\n` : lines.join('\n');
}

function checkNumstatPaths(output) {
  const parts = output.split('\0');
  let entries = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    entries += 1;
    if (entries > MAX_ENTRIES) throw new Error('Too many files in diff');
    const first = entry.indexOf('\t');
    const second = first === -1 ? -1 : entry.indexOf('\t', first + 1);
    if (second === -1) throw new Error('Unexpected numstat output');
    const added = entry.slice(0, first);
    const deleted = entry.slice(first + 1, second);
    if (!/^\d+$/.test(added) || !/^\d+$/.test(deleted)) throw new Error('Binary diff');
    const rest = entry.slice(second + 1);
    if (rest === '') {
      if (i + 2 >= parts.length) throw new Error('Incomplete rename entry');
      safeRelativePath(parts[i + 1]);
      safeRelativePath(parts[i + 2]);
      i += 2;
    } else {
      safeRelativePath(rest);
    }
  }
}

function checkSummaryModes(output) {
  for (const line of output.split('\n')) {
    if (line.startsWith(' copy ')) throw new Error('Copy patches are not allowed');
    const single = /^ (?:create|delete|rename) mode (\d+) /.exec(line);
    if (single && !ALLOWED_MODES.has(single[1])) throw new Error(`Disallowed mode: ${single[1]}`);
    const changed = /^ mode change (\d+) => (\d+) /.exec(line);
    if (changed && (!ALLOWED_MODES.has(changed[1]) || !ALLOWED_MODES.has(changed[2]))) {
      throw new Error('Disallowed mode change');
    }
  }
}

const DEFAULT_APPLY_UID = 10001;

function findSetpriv(pathEnv = process.env.PATH) {
  const dirs = new Set([...String(pathEnv ?? '').split(path.delimiter).filter(Boolean), '/usr/bin', '/bin', '/usr/local/bin', '/usr/sbin', '/sbin']);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'setpriv');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next directory.
    }
  }
  return null;
}

/**
 * Builds the `git` (or `setpriv ... -- git` when running as root) invocation for `applyDiff`.
 * Always refuses to execute `git` as UID/GID 0.
 */
export function buildApplyCommand(
  gitArgs,
  {
    currentUid = typeof process.getuid === 'function' ? process.getuid() : 0,
    currentGid = typeof process.getgid === 'function' ? process.getgid() : currentUid,
    uid,
    gid,
    setprivPath,
    pathEnv = process.env.PATH,
  } = {},
) {
  const dropUid = uid ?? (currentUid === 0 ? DEFAULT_APPLY_UID : currentUid);
  const dropGid = gid ?? (uid === undefined && currentUid !== 0 ? currentGid : dropUid);
  if (!Number.isInteger(dropUid) || dropUid < 0 || !Number.isInteger(dropGid) || dropGid < 0) {
    throw new Error('Invalid uid/gid for applyDiff.');
  }
  if (dropUid === 0 || dropGid === 0) {
    throw new Error('applyDiff refuses to run git as root.');
  }
  const fullGitArgs = [...APPLY_CONFIG, ...gitArgs];
  if (currentUid === 0) {
    const bin = setprivPath === undefined ? findSetpriv(pathEnv) : setprivPath;
    if (!bin) throw new Error('setpriv is required to run applyDiff unprivileged.');
    return {
      command: bin,
      args: [
        `--reuid=${dropUid}`,
        `--regid=${dropGid}`,
        '--clear-groups',
        '--no-new-privs',
        '--bounding-set=-all',
        '--inh-caps=-all',
        '--',
        'git',
        ...fullGitArgs,
      ],
      dropUid,
      dropGid,
      needsChown: true,
    };
  }
  return {
    command: 'git',
    args: fullGitArgs,
    dropUid,
    dropGid,
    needsChown: dropUid !== currentUid || dropGid !== currentGid,
  };
}

/**
 * Applies a saved unified diff inside `root` with git settings turned off and dropped to an
 * unprivileged UID/GID (never root). Rejects paths outside `root`, `.git` paths, binary diffs,
 * copy patches, shortened diffs, and symlinks or submodules.
 */
export function applyDiff(root, diff, options = {}) {
  const {
    uid,
    gid,
    chown = fs.lchownSync,
    execFile = execFileSync,
    currentUid,
    currentGid,
    setprivPath,
  } = options;
  if (uid === 0 || gid === 0) throw new Error('applyDiff refuses to run git as root.');
  if (diff === '') return;
  const patch = prepareDiff(diff);
  let existingBytes = 0;
  const okBefore = walk(root, (_rel, stat) => {
    existingBytes += stat.size;
    return stat.isFile() && existingBytes <= MAX_TOTAL_BYTES;
  });
  if (!okBefore || existingBytes + Buffer.byteLength(patch) > MAX_TOTAL_BYTES) {
    throw new Error('Diff exceeds workspace size limit');
  }
  const env = { ...gitEnv(), GIT_ATTR_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(root)) };
  const cmdOpts = { uid, gid, currentUid, currentGid, setprivPath, pathEnv: env.PATH };
  const probe = buildApplyCommand(['version'], cmdOpts);
  if (probe.needsChown) {
    chownTree(root, probe.dropUid, chown, probe.dropGid);
  }
  const gitDir = path.join(root, '.git');
  const hadGit = fs.existsSync(gitDir);
  const run = (args, input) => {
    const { command, args: cmdArgs } = buildApplyCommand(args, cmdOpts);
    return execFile(command, cmdArgs, {
      cwd: root,
      env,
      input,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    }).toString('utf8');
  };
  try {
    if (!hadGit) run(['init', '-q']);
    checkNumstatPaths(run(['apply', '--numstat', '-z'], patch));
    checkSummaryModes(run(['apply', '--summary'], patch));
    run(['apply', '--whitespace=nowarn'], patch);
    const onlyFiles = walk(root, (_rel, stat) => stat.isFile());
    if (!onlyFiles) throw new Error('Applied diff left an unsupported entry');
  } finally {
    if (!hadGit) removeTree(gitDir);
  }
}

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

export function chownTree(root, uid, chown, gid = uid) {
  chown(root, uid, gid);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) chownTree(file, uid, chown, gid);
    else chown(file, uid, gid);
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
