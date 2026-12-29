import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface NormalizedPath {
  /** Normalized POSIX relative path with no leading `./` and no trailing `/`. */
  rel: string;
  /** True when the original path ended with `/`. */
  isDir: boolean;
  /** `rel` with a trailing `/` when `isDir` is true. */
  canonical: string;
}

export interface FileHashEntry {
  kind: 'file';
  rel: string;
  sha256: string;
  executable: boolean;
}

export interface CollectedOutputFile {
  rel: string;
  size: number;
  mode: number;
  executable: boolean;
  sha256?: string;
}

export interface CollectedOutputSymlink {
  rel: string;
  target: string;
}

export interface CollectedOutputs {
  files: CollectedOutputFile[];
  symlinks: CollectedOutputSymlink[];
  emptyDirs: string[];
}

export interface DepFileRecord {
  rel: string;
  sha256: string;
  executable: boolean;
}

export interface ParsedDeps {
  present: DepFileRecord[];
  absent: string[];
}

export type SnapshotNode =
  | { kind: 'file'; sha256: string; executable: boolean }
  | { kind: 'dir' }
  | { kind: 'invalid' };

export interface WorkspaceSnapshot {
  nodes: Map<string, SnapshotNode>;
  dirAliases: Map<string, string>;
  truncated: boolean;
  startTimeMs: number;
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic JSON encoding where object keys are sorted at every depth and array order is kept. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    const n = value as number;
    if (Number.isFinite(n)) return Object.is(n, -0) ? '0' : JSON.stringify(n);
    return String(n);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(item === undefined ? 'null' : canonicalJson(item));
    }
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareStrings);
    const parts: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

export function normalizeRelPath(raw: string, disallowTrailingSlash = false): NormalizedPath | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) return null;
  if (raw.startsWith('/') || path.isAbsolute(raw)) return null;
  const isDir = raw.endsWith('/');
  if (disallowTrailingSlash && isDir) return null;
  let norm = path.posix.normalize(raw);
  while (norm.endsWith('/') && norm.length > 1) norm = norm.slice(0, -1);
  if (norm === '' || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return null;
  }
  return { rel: norm, isDir, canonical: isDir ? `${norm}/` : norm };
}

export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function isExecutableMode(mode: number): boolean {
  return (mode & 0o111) !== 0;
}

/** Resolves a path to its canonical location even when trailing segments do not yet exist. */
export function resolveCanonicalRoot(root: string): string {
  const abs = path.resolve(root);
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return abs;
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInsideRoot(canonicalRoot: string, resolved: string): boolean {
  if (resolved === canonicalRoot) return false;
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  return resolved.startsWith(prefix);
}

export function isInsideOrEqualRoot(canonicalRoot: string, resolved: string): boolean {
  return resolved === canonicalRoot || isInsideRoot(canonicalRoot, resolved);
}

export function toRelPosix(canonicalRoot: string, absPath: string): string {
  return path.relative(canonicalRoot, absPath).split(path.sep).join('/');
}

export function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/** Reads a regular file without following a symbolic link at the final path component. */
export function readRegularFileNoFollow(filePath: string): { data: Buffer; stat: fs.Stats } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
    const data = fs.readFileSync(fd);
    return { data, stat };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Removes `rel` under `canonicalRoot` without ever following a symbolic link.
 * If any parent component along the way is a symbolic link, removes that link itself instead.
 */
export function safeRemoveNoFollow(canonicalRoot: string, rel: string): void {
  const parts = rel.split('/');
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const st = lstatOrNull(cur);
    if (!st) return;
    if (st.isSymbolicLink()) {
      fs.unlinkSync(cur);
      return;
    }
    if (!st.isDirectory()) return;
  }
  const target = path.join(cur, parts[parts.length - 1]);
  const st = lstatOrNull(target);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fs.unlinkSync(target);
  } else {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

/**
 * Ensures `rel` under `canonicalRoot` is a real directory with no symbolic links along the way.
 * Any existing symbolic link or non-directory at or above `rel` is removed and replaced with a directory.
 */
export function safeEnsureRealDir(canonicalRoot: string, rel: string): string {
  if (!fs.existsSync(canonicalRoot)) {
    fs.mkdirSync(canonicalRoot, { recursive: true });
  }
  const parts = rel.split('/');
  let cur = canonicalRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) {
      fs.mkdirSync(cur);
    } else if (st.isDirectory()) {
      continue;
    } else {
      fs.rmSync(cur, { recursive: true, force: true });
      fs.mkdirSync(cur);
    }
  }
  return cur;
}

/**
 * Walks `rel` from `canonicalRoot`, following symlinks and verifying that every symlink
 * (including intermediate folder links) exists, does not cycle, and stays within `canonicalRoot`.
 */
export function resolveInputPath(
  canonicalRoot: string,
  rel: string,
  expectDir: boolean,
): { resolved: string; stat: fs.Stats } {
  const parts = rel.split('/');
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    const stepPath = path.join(cur, parts[i]);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(stepPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Input does not exist: ${rel}${expectDir ? '/' : ''}`);
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync(stepPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ELOOP') throw new Error(`Symbolic link forms a cycle: ${rel}`);
        throw new Error(`Symbolic link is broken: ${rel}`);
      }
      const allowed = isLast && !expectDir ? isInsideRoot(canonicalRoot, real) : isInsideOrEqualRoot(canonicalRoot, real);
      if (!allowed) {
        throw new Error(`Symbolic link resolves outside the project folder: ${rel}`);
      }
      cur = real;
    } else {
      cur = stepPath;
    }
    if (!isLast) {
      const st = fs.statSync(cur);
      if (!st.isDirectory()) {
        throw new Error(`Input does not exist: ${rel}${expectDir ? '/' : ''}`);
      }
    }
  }
  const finalStat = fs.statSync(cur);
  if (expectDir) {
    if (!finalStat.isDirectory()) {
      throw new Error(`Input folder is not a directory: ${rel}/`);
    }
  } else {
    if (!finalStat.isFile()) {
      throw new Error(`Input path is not a file: ${rel}`);
    }
    if (!isInsideRoot(canonicalRoot, cur)) {
      throw new Error(`Symbolic link resolves outside the project folder: ${rel}`);
    }
  }
  return { resolved: cur, stat: finalStat };
}

function hashResolvedFile(resolved: string, stat: fs.Stats): { sha256: string; executable: boolean } {
  const bytes = fs.readFileSync(resolved);
  return { sha256: sha256(bytes), executable: isExecutableMode(stat.mode) };
}

export function collectInputFiles(
  canonicalRoot: string,
  declaredInputs: NormalizedPath[],
): Map<string, FileHashEntry> {
  const files = new Map<string, FileHashEntry>();

  function walkDir(realDir: string, relPrefix: string, activeDirs: Set<string>): void {
    const entries = fs.readdirSync(realDir, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      // Ignore dotfiles, dotfolders, and dot-named symlinks before following them.
      if (entry.name.startsWith('.')) continue;
      const childRel = `${relPrefix}/${entry.name}`;
      const childPath = path.join(realDir, entry.name);
      const lst = fs.lstatSync(childPath);
      if (lst.isSymbolicLink()) {
        let real: string;
        try {
          real = fs.realpathSync(childPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ELOOP') throw new Error(`Symbolic link forms a cycle: ${childRel}`);
          throw new Error(`Symbolic link is broken: ${childRel}`);
        }
        const st = fs.statSync(real);
        if (st.isDirectory()) {
          if (!isInsideOrEqualRoot(canonicalRoot, real)) {
            throw new Error(`Symbolic link resolves outside the project folder: ${childRel}`);
          }
          if (activeDirs.has(real)) {
            throw new Error(`Symbolic link forms a cycle: ${childRel}`);
          }
          activeDirs.add(real);
          walkDir(real, childRel, activeDirs);
          activeDirs.delete(real);
        } else if (st.isFile()) {
          if (!isInsideRoot(canonicalRoot, real)) {
            throw new Error(`Symbolic link resolves outside the project folder: ${childRel}`);
          }
          if (!files.has(childRel)) {
            const { sha256: digest, executable } = hashResolvedFile(real, st);
            files.set(childRel, { kind: 'file', rel: childRel, sha256: digest, executable });
          }
        } else {
          throw new Error(`Unsupported input entry: ${childRel}`);
        }
      } else if (lst.isDirectory()) {
        if (activeDirs.has(childPath)) {
          throw new Error(`Symbolic link forms a cycle: ${childRel}`);
        }
        activeDirs.add(childPath);
        walkDir(childPath, childRel, activeDirs);
        activeDirs.delete(childPath);
      } else if (lst.isFile()) {
        if (!files.has(childRel)) {
          const { sha256: digest, executable } = hashResolvedFile(childPath, lst);
          files.set(childRel, { kind: 'file', rel: childRel, sha256: digest, executable });
        }
      } else {
        throw new Error(`Unsupported input entry: ${childRel}`);
      }
    }
  }

  for (const input of declaredInputs) {
    if (input.isDir) {
      const { resolved } = resolveInputPath(canonicalRoot, input.rel, true);
      const activeDirs = new Set<string>([resolved]);
      walkDir(resolved, input.rel, activeDirs);
    } else {
      const { resolved, stat } = resolveInputPath(canonicalRoot, input.rel, false);
      if (!files.has(input.rel)) {
        const { sha256: digest, executable } = hashResolvedFile(resolved, stat);
        files.set(input.rel, { kind: 'file', rel: input.rel, sha256: digest, executable });
      }
    }
  }
  return files;
}

/**
 * Collects files, symbolic links, and empty directories under declared outputs without following symlinks.
 * When `hashFiles` is true, computes `sha256` for each collected regular file.
 */
export function collectOutputs(
  canonicalRoot: string,
  declaredOutputs: NormalizedPath[],
  hashFiles: boolean,
): CollectedOutputs {
  const fileMap = new Map<string, CollectedOutputFile>();
  const symlinkMap = new Map<string, CollectedOutputSymlink>();
  const emptyDirSet = new Set<string>();

  function recordFile(rel: string, full: string, lst: fs.Stats): void {
    if (fileMap.has(rel)) return;
    if (hashFiles) {
      const { data, stat } = readRegularFileNoFollow(full);
      fileMap.set(rel, {
        rel,
        size: data.length,
        mode: stat.mode & 0o777,
        executable: isExecutableMode(stat.mode),
        sha256: sha256(data),
      });
    } else {
      fileMap.set(rel, {
        rel,
        size: lst.size,
        mode: lst.mode & 0o777,
        executable: isExecutableMode(lst.mode),
      });
    }
  }

  function walkDir(dirFull: string, dirRel: string): void {
    const names = fs.readdirSync(dirFull).sort(compareStrings);
    if (names.length === 0) {
      emptyDirSet.add(dirRel);
      return;
    }
    for (const name of names) {
      const childFull = path.join(dirFull, name);
      const childRel = `${dirRel}/${name}`;
      const lst = fs.lstatSync(childFull);
      if (lst.isSymbolicLink()) {
        if (!symlinkMap.has(childRel)) {
          symlinkMap.set(childRel, { rel: childRel, target: fs.readlinkSync(childFull) });
        }
      } else if (lst.isFile()) {
        recordFile(childRel, childFull, lst);
      } else if (lst.isDirectory()) {
        walkDir(childFull, childRel);
      } else {
        throw new Error(`Unsupported output entry: ${childRel}`);
      }
    }
  }

  for (const out of declaredOutputs) {
    const parts = out.rel.split('/');
    let cur = canonicalRoot;
    let missing = false;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      const st = lstatOrNull(cur);
      if (!st) {
        if (out.isDir) {
          missing = true;
          break;
        }
        throw new Error(`Missing output file: ${out.canonical}`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Output parent is a symbolic link: ${parts.slice(0, i + 1).join('/')}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Output parent is not a directory: ${parts.slice(0, i + 1).join('/')}`);
      }
    }
    if (missing) continue;

    const full = path.join(cur, parts[parts.length - 1]);
    const st = lstatOrNull(full);
    if (!st) {
      if (out.isDir) continue;
      throw new Error(`Missing output file: ${out.canonical}`);
    }
    if (out.isDir) {
      if (!st.isDirectory()) {
        throw new Error(`Output folder is not a directory: ${out.canonical}`);
      }
      walkDir(full, out.rel);
    } else {
      if (st.isSymbolicLink()) {
        if (!symlinkMap.has(out.rel)) {
          symlinkMap.set(out.rel, { rel: out.rel, target: fs.readlinkSync(full) });
        }
      } else if (st.isFile()) {
        recordFile(out.rel, full, st);
      } else {
        throw new Error(`Output path is not a file: ${out.canonical}`);
      }
    }
  }

  return {
    files: [...fileMap.values()].sort((a, b) => compareStrings(a.rel, b.rel)),
    symlinks: [...symlinkMap.values()].sort((a, b) => compareStrings(a.rel, b.rel)),
    emptyDirs: [...emptyDirSet].sort(compareStrings),
  };
}

function overlapsAny(rel: string, forbidden: string[]): boolean {
  for (const f of forbidden) {
    if (pathsOverlap(rel, f)) return true;
  }
  return false;
}

type AbsentCheckResult =
  | { status: 'absent' }
  | { status: 'exists' }
  | { status: 'invalid'; reason: string };

function inspectAbsentPath(
  canonicalRoot: string,
  rel: string,
  forbiddenOutputs: string[],
): AbsentCheckResult {
  if (overlapsAny(rel, forbiddenOutputs)) {
    return { status: 'invalid', reason: `deps path overlaps forbidden output: ${rel}` };
  }
  const parts = rel.split('/');
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    const stepPath = path.join(cur, parts[i]);
    let lst: fs.Stats | null;
    try {
      lst = lstatOrNull(stepPath);
    } catch (err) {
      return { status: 'invalid', reason: String(err) };
    }
    if (!lst) {
      return { status: 'absent' };
    }
    if (isLast) {
      // Any entry at the leaf (file, directory, symlink, or broken symlink) counts as existing.
      return { status: 'exists' };
    }
    if (lst.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync(stepPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ELOOP') {
          return { status: 'invalid', reason: `Symbolic link forms a cycle: ${rel}` };
        }
        return { status: 'invalid', reason: `Symbolic link is broken: ${rel}` };
      }
      if (!isInsideOrEqualRoot(canonicalRoot, real)) {
        return { status: 'invalid', reason: `Symbolic link resolves outside the project folder: ${rel}` };
      }
      const st = fs.statSync(real);
      const remaining = parts.slice(i + 1).join('/');
      const resolvedPrefix = real === canonicalRoot ? '' : toRelPosix(canonicalRoot, real);
      const resolvedTargetRel = resolvedPrefix ? `${resolvedPrefix}/${remaining}` : remaining;
      if (overlapsAny(resolvedTargetRel, forbiddenOutputs)) {
        return { status: 'invalid', reason: `deps path resolves to forbidden output: ${rel}` };
      }
      if (st.isFile()) {
        return { status: 'absent' };
      }
      if (!st.isDirectory()) {
        return { status: 'invalid', reason: `Invalid parent in deps path: ${rel}` };
      }
      cur = real;
    } else if (lst.isFile()) {
      return { status: 'absent' };
    } else if (lst.isDirectory()) {
      cur = stepPath;
    } else {
      return { status: 'invalid', reason: `Invalid parent in deps path: ${rel}` };
    }
  }
  return { status: 'absent' };
}

/** Reads and validates a step's `deps` file after its action finishes. */
export function parseAndValidateDeps(
  canonicalRoot: string,
  depsRel: string,
  forbiddenOutputs: string[],
): ParsedDeps {
  const parts = depsRel.split('/');
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    const stepPath = path.join(cur, parts[i]);
    const st = lstatOrNull(stepPath);
    if (!st) throw new Error(`Missing deps file: ${depsRel}`);
    if (st.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync(stepPath);
      } catch {
        throw new Error(`Invalid parent symbolic link for deps file: ${depsRel}`);
      }
      if (!isInsideOrEqualRoot(canonicalRoot, real)) {
        throw new Error(`deps file parent resolves outside the project folder: ${depsRel}`);
      }
      const targetSt = fs.statSync(real);
      if (!targetSt.isDirectory()) throw new Error(`Missing deps file: ${depsRel}`);
      cur = real;
    } else if (st.isDirectory()) {
      cur = stepPath;
    } else {
      throw new Error(`Missing deps file: ${depsRel}`);
    }
  }

  const depsFull = path.join(cur, parts[parts.length - 1]);
  const lst = lstatOrNull(depsFull);
  if (!lst) throw new Error(`Missing deps file: ${depsRel}`);
  if (lst.isSymbolicLink()) throw new Error(`deps file must be a regular file, not a symbolic link: ${depsRel}`);
  if (lst.isDirectory()) throw new Error(`deps file is a folder: ${depsRel}`);
  if (!lst.isFile()) throw new Error(`deps file must be a regular file: ${depsRel}`);

  const { data } = readRegularFileNoFollow(depsFull);
  const text = data.toString('utf8');

  const presentMap = new Map<string, DepFileRecord>();
  const absentSet = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith('!')) {
      const rawTarget = line.slice(1);
      const norm = normalizeRelPath(rawTarget, true);
      if (!norm) throw new Error(`Invalid path in deps file: ${line}`);
      if (absentSet.has(norm.rel)) continue;
      const check = inspectAbsentPath(canonicalRoot, norm.rel, forbiddenOutputs);
      if (check.status === 'exists') {
        throw new Error(`Absent deps path exists: ${norm.rel}`);
      }
      if (check.status === 'invalid') {
        throw new Error(check.reason);
      }
      absentSet.add(norm.rel);
    } else {
      const norm = normalizeRelPath(line, true);
      if (!norm) throw new Error(`Invalid path in deps file: ${line}`);
      if (presentMap.has(norm.rel)) continue;
      if (overlapsAny(norm.rel, forbiddenOutputs)) {
        throw new Error(`deps path overlaps forbidden output: ${norm.rel}`);
      }
      const { resolved, stat } = resolveInputPath(canonicalRoot, norm.rel, false);
      const resolvedRel = toRelPosix(canonicalRoot, resolved);
      if (overlapsAny(resolvedRel, forbiddenOutputs)) {
        throw new Error(`deps path resolves to forbidden output: ${norm.rel}`);
      }
      const { sha256: digest, executable } = hashResolvedFile(resolved, stat);
      presentMap.set(norm.rel, { rel: norm.rel, sha256: digest, executable });
    }
  }

  return {
    present: [...presentMap.values()].sort((a, b) => compareStrings(a.rel, b.rel)),
    absent: [...absentSet].sort(compareStrings),
  };
}

export function checkDepsEntryMatch(
  canonicalRoot: string,
  dep: DepFileRecord,
  forbiddenOutputs: string[],
): boolean {
  if (overlapsAny(dep.rel, forbiddenOutputs)) return false;
  try {
    const { resolved, stat } = resolveInputPath(canonicalRoot, dep.rel, false);
    const resolvedRel = toRelPosix(canonicalRoot, resolved);
    if (overlapsAny(resolvedRel, forbiddenOutputs)) return false;
    if (isExecutableMode(stat.mode) !== dep.executable) return false;
    const bytes = fs.readFileSync(resolved);
    return sha256(bytes) === dep.sha256;
  } catch {
    return false;
  }
}

export function checkAbsentDepMatch(
  canonicalRoot: string,
  rel: string,
  forbiddenOutputs: string[],
): boolean {
  return inspectAbsentPath(canonicalRoot, rel, forbiddenOutputs).status === 'absent';
}

const MAX_SNAPSHOT_ENTRIES = 20_000;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

/**
 * Snapshots accessible files inside `canonicalRoot` before running a step that declares `deps`,
 * skipping the cache directory and paths the step is forbidden to reference in `deps`.
 */
export function snapshotWorkspaceForDeps(
  canonicalRoot: string,
  skipRels: string[],
  cacheDirAbs: string[],
): WorkspaceSnapshot {
  const nodes = new Map<string, SnapshotNode>();
  const dirAliases = new Map<string, string>();
  let truncated = false;
  let totalBytes = 0;
  const startTimeMs = Date.now();

  if (!fs.existsSync(canonicalRoot)) {
    return { nodes, dirAliases, truncated: false, startTimeMs };
  }

  const skipCache = (abs: string): boolean => {
    for (const c of cacheDirAbs) {
      if (abs === c || abs.startsWith(`${c}${path.sep}`)) return true;
    }
    return false;
  };

  function shouldSkipRel(rel: string): boolean {
    for (const s of skipRels) {
      if (rel === s || rel.startsWith(`${s}/`)) return true;
    }
    return false;
  }

  function walk(realDir: string, relPrefix: string, activeDirs: Set<string>): void {
    if (truncated) return;
    let names: string[];
    try {
      names = fs.readdirSync(realDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (truncated) return;
      if (nodes.size >= MAX_SNAPSHOT_ENTRIES) {
        truncated = true;
        return;
      }
      const childRel = relPrefix ? `${relPrefix}/${name}` : name;
      if (shouldSkipRel(childRel)) continue;
      const childPath = path.join(realDir, name);
      if (skipCache(childPath)) continue;
      const lst = lstatOrNull(childPath);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        let real: string;
        try {
          real = fs.realpathSync(childPath);
        } catch {
          nodes.set(childRel, { kind: 'invalid' });
          continue;
        }
        if (skipCache(real)) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(real);
        } catch {
          nodes.set(childRel, { kind: 'invalid' });
          continue;
        }
        if (st.isDirectory()) {
          if (!isInsideOrEqualRoot(canonicalRoot, real)) {
            nodes.set(childRel, { kind: 'invalid' });
            continue;
          }
          const realRel = real === canonicalRoot ? '' : toRelPosix(canonicalRoot, real);
          if (realRel && shouldSkipRel(realRel)) continue;
          if (activeDirs.has(real)) {
            dirAliases.set(childRel, realRel);
            continue;
          }
          nodes.set(childRel, { kind: 'dir' });
          activeDirs.add(real);
          walk(real, childRel, activeDirs);
          activeDirs.delete(real);
        } else if (st.isFile()) {
          if (!isInsideRoot(canonicalRoot, real)) {
            nodes.set(childRel, { kind: 'invalid' });
            continue;
          }
          if (shouldSkipRel(toRelPosix(canonicalRoot, real))) continue;
          if (totalBytes + st.size > MAX_SNAPSHOT_BYTES) {
            truncated = true;
            return;
          }
          try {
            const bytes = fs.readFileSync(real);
            totalBytes += bytes.length;
            nodes.set(childRel, { kind: 'file', sha256: sha256(bytes), executable: isExecutableMode(st.mode) });
          } catch {
            nodes.set(childRel, { kind: 'invalid' });
          }
        } else {
          nodes.set(childRel, { kind: 'invalid' });
        }
      } else if (lst.isDirectory()) {
        if (activeDirs.has(childPath)) {
          nodes.set(childRel, { kind: 'invalid' });
          continue;
        }
        nodes.set(childRel, { kind: 'dir' });
        activeDirs.add(childPath);
        walk(childPath, childRel, activeDirs);
        activeDirs.delete(childPath);
      } else if (lst.isFile()) {
        if (totalBytes + lst.size > MAX_SNAPSHOT_BYTES) {
          truncated = true;
          return;
        }
        try {
          const bytes = fs.readFileSync(childPath);
          totalBytes += bytes.length;
          nodes.set(childRel, { kind: 'file', sha256: sha256(bytes), executable: isExecutableMode(lst.mode) });
        } catch {
          nodes.set(childRel, { kind: 'invalid' });
        }
      } else {
        nodes.set(childRel, { kind: 'invalid' });
      }
    }
  }

  walk(canonicalRoot, '', new Set<string>([canonicalRoot]));
  return { nodes, dirAliases, truncated, startTimeMs };
}

function resolveSnapshotAliases(snapshot: WorkspaceSnapshot, rel: string): string | null {
  let cur = rel;
  for (let hop = 0; hop < 40; hop++) {
    const parts = cur.split('/');
    let prefix = '';
    let matched = false;
    for (let i = 0; i < parts.length; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const target = snapshot.dirAliases.get(prefix);
      if (target !== undefined) {
        const rest = parts.slice(i + 1).join('/');
        if (!rest) return target;
        cur = target ? `${target}/${rest}` : rest;
        matched = true;
        break;
      }
    }
    if (!matched) return cur;
  }
  return null;
}

export function depsChangedSinceSnapshot(
  canonicalRoot: string,
  snapshot: WorkspaceSnapshot,
  deps: ParsedDeps,
): boolean {
  for (const dep of deps.present) {
    const key = resolveSnapshotAliases(snapshot, dep.rel);
    if (!key) return true;
    const prev = snapshot.nodes.get(key);
    if (!prev) {
      if (snapshot.truncated) {
        try {
          const st = fs.statSync(path.join(canonicalRoot, dep.rel));
          if (st.mtimeMs >= snapshot.startTimeMs) return true;
        } catch {
          return true;
        }
        continue;
      }
      return true;
    }
    if (prev.kind !== 'file' || prev.sha256 !== dep.sha256 || prev.executable !== dep.executable) {
      return true;
    }
  }
  for (const rel of deps.absent) {
    const key = resolveSnapshotAliases(snapshot, rel);
    if (key === null || key === '') return true;
    if (snapshot.nodes.has(key)) return true;
    const parts = key.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const node = snapshot.nodes.get(prefix);
      if (node && node.kind === 'invalid') return true;
      if (node && node.kind === 'file') break;
    }
  }
  return false;
}
