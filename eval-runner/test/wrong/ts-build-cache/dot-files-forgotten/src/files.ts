import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanFilePath, cleanPath, overlap } from './config.ts';

export type RegularFileState = {
  kind: 'file';
  path: string;
  hash: string;
  executable: boolean;
  size: number;
};

export type LinkState = {
  kind: 'link';
  path: string;
  target: string;
  size: 0;
};

/** A file or output symbolic link as the build sees it. */
export type FileState = RegularFileState | LinkState;

export type StoredFile = (RegularFileState & { data: Buffer }) | LinkState;

/** Recorded extra inputs from a step's `deps` file. */
export interface DepState {
  files: RegularFileState[];
  absent: string[];
}

export type DepsSnapshotEntry =
  | { kind: 'file'; hash: string; executable: boolean }
  | { kind: 'dir' }
  | { kind: 'invalid' };

export interface DepsSnapshot {
  entries: Map<string, DepsSnapshotEntry>;
  aliases: Map<string, string>;
}

export const EMPTY_DEPS: DepState = { files: [], absent: [] };

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const isFolder = (file: string) => file.endsWith('/');

export function realRootOf(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function lstatKind(fullPath: string): 'file' | 'folder' | 'link' | undefined {
  try {
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) return 'link';
    if (stat.isDirectory()) return 'folder';
    if (stat.isFile()) return 'file';
    return undefined;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function inspectAbsent(realRoot: string, cleanRel: string, forbiddenOutputs: string[]): 'absent' | 'exists' | 'invalid' {
  if (forbiddenOutputs.some((output) => overlap(cleanRel, output))) return 'invalid';
  const parts = cleanRel.split('/');
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const isLast = i === parts.length - 1;
    const stepPath = path.join(cur, parts[i]);
    let kind: 'file' | 'folder' | 'link' | undefined;
    try {
      kind = lstatKind(stepPath);
    } catch {
      return 'invalid';
    }
    if (!kind) return 'absent';
    if (isLast) return 'exists';
    if (kind === 'link') {
      let real: string;
      let rel: string;
      try {
        ({ real, rel } = resolveInsideRoot(realRoot, stepPath));
      } catch {
        return 'invalid';
      }
      const remaining = parts.slice(i + 1).join('/');
      const resolvedRel = rel === '' ? remaining : `${rel}/${remaining}`;
      if (forbiddenOutputs.some((output) => overlap(resolvedRel, output))) return 'invalid';
      let stat: fs.Stats;
      try {
        stat = fs.statSync(real);
      } catch {
        return 'invalid';
      }
      if (stat.isFile()) return 'absent';
      if (!stat.isDirectory()) return 'invalid';
      cur = real;
    } else if (kind === 'file') {
      return 'absent';
    } else if (kind === 'folder') {
      cur = stepPath;
    } else {
      return 'invalid';
    }
  }
  return 'absent';
}

function resolveInsideRoot(realRoot: string, fullPath: string): { real: string; rel: string } {
  const real = fs.realpathSync(fullPath);
  if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Path escapes the project folder: ${fullPath}`);
  }
  const rel = real === realRoot ? '' : path.relative(realRoot, real).split(path.sep).join('/');
  return { real, rel };
}

function readRegular(realPath: string, relPath: string): RegularFileState {
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) throw new Error(`The path ${relPath} is not a file`);
  const data = fs.readFileSync(realPath);
  return { kind: 'file', path: relPath, hash: sha256(data), executable: (stat.mode & 0o100) !== 0, size: data.length };
}

function walkInputFolder(
  realRoot: string,
  dirFull: string,
  dirRel: string,
  ancestors: Set<string>,
  out: RegularFileState[],
): void {
  const { real } = resolveInsideRoot(realRoot, dirFull);
  const stat = fs.statSync(real);
  if (!stat.isDirectory()) throw new Error(`The input ${dirRel} is not a folder`);
  if (ancestors.has(real)) throw new Error(`Symbolic link cycle at ${dirRel}`);
  ancestors.add(real);
  try {
    const entries = fs.readdirSync(real, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childRel = path.posix.join(dirRel, entry.name);
      const { real: childReal } = resolveInsideRoot(realRoot, path.join(real, entry.name));
      const childStat = fs.statSync(childReal);
      if (childStat.isDirectory()) {
        walkInputFolder(realRoot, childReal, childRel, ancestors, out);
      } else if (childStat.isFile()) {
        out.push(readRegular(childReal, childRel));
      } else {
        throw new Error(`Unsupported input entry: ${childRel}`);
      }
    }
  } finally {
    ancestors.delete(real);
  }
}

/** The input files of a step. In folders, names with a dot in front are ignored before following links. */
export function readInputs(root: string, inputs: string[]): RegularFileState[] {
  const realRoot = realRootOf(root);
  const out: RegularFileState[] = [];
  for (const input of inputs) {
    const clean = cleanPath(input)!;
    const full = path.join(realRoot, clean);
    if (isFolder(input)) {
      walkInputFolder(realRoot, full, clean, new Set(), out);
    } else {
      const { real } = resolveInsideRoot(realRoot, full);
      out.push(readRegular(real, clean));
    }
  }
  return out;
}

/** Reads and checks the extra input paths (and `!` absent paths) listed in a step's `deps` file. */
export function readDeps(root: string, depsPath: string, forbiddenOutputs: string[]): DepState {
  const realRoot = realRootOf(root);
  const cleanDeps = cleanFilePath(depsPath);
  if (cleanDeps === null) throw new Error(`Invalid deps path: ${depsPath}`);
  const depsFull = path.join(realRoot, cleanDeps);
  if (lstatKind(depsFull) !== 'file') {
    throw new Error(`The action did not write ${depsPath}`);
  }
  resolveInsideRoot(realRoot, depsFull);
  const lines = fs.readFileSync(depsFull, 'utf8').split(/\r?\n/);
  const files = new Map<string, RegularFileState>();
  const absent = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('!')) {
      const clean = cleanFilePath(line.slice(1));
      if (clean === null) throw new Error(`Invalid path in ${depsPath}: ${line}`);
      if (forbiddenOutputs.some((output) => overlap(clean, output))) {
        throw new Error(`Disallowed output in ${depsPath}: ${line}`);
      }
      const status = inspectAbsent(realRoot, clean, forbiddenOutputs);
      if (status === 'exists') {
        throw new Error(`Absent path exists in ${depsPath}: ${line}`);
      }
      if (status === 'invalid') {
        throw new Error(`Invalid absent path in ${depsPath}: ${line}`);
      }
      absent.add(clean);
    } else {
      const clean = cleanFilePath(line);
      if (clean === null) throw new Error(`Invalid path in ${depsPath}: ${line}`);
      if (forbiddenOutputs.some((output) => overlap(clean, output))) {
        throw new Error(`Disallowed output in ${depsPath}: ${line}`);
      }
      const { real, rel } = resolveInsideRoot(realRoot, path.join(realRoot, clean));
      if (rel === '' || forbiddenOutputs.some((output) => overlap(rel, output))) {
        throw new Error(`Disallowed output in ${depsPath}: ${line}`);
      }
      if (!files.has(clean)) files.set(clean, readRegular(real, clean));
    }
  }
  return {
    files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
    absent: [...absent].sort((a, b) => (a < b ? -1 : 1)),
  };
}

export function depsMatch(root: string, deps: DepState, forbiddenOutputs: string[] = []): boolean {
  const realRoot = realRootOf(root);
  for (const dep of deps.files) {
    if (forbiddenOutputs.some((output) => overlap(dep.path, output))) return false;
    try {
      const { real, rel } = resolveInsideRoot(realRoot, path.join(realRoot, dep.path));
      if (rel === '' || forbiddenOutputs.some((output) => overlap(rel, output))) return false;
      const now = readRegular(real, dep.path);
      if (now.hash !== dep.hash || now.executable !== dep.executable) return false;
    } catch {
      return false;
    }
  }
  for (const missing of deps.absent) {
    if (inspectAbsent(realRoot, missing, forbiddenOutputs) !== 'absent') return false;
  }
  return true;
}

/** Captures candidate files and directories before a `deps` action runs so mid-run changes can be detected. */
export function snapshotForDeps(root: string, skipRels: string[], cacheDir: string): DepsSnapshot {
  const realRoot = realRootOf(root);
  const cleanSkip = skipRels.map((rel) => cleanPath(rel)).filter((rel): rel is string => rel !== null);
  const skipAbs = [...new Set([path.resolve(cacheDir), realRootOf(cacheDir)])].filter((dir) => dir !== realRoot);
  const entries = new Map<string, DepsSnapshotEntry>();
  const aliases = new Map<string, string>();
  if (!fs.existsSync(realRoot)) return { entries, aliases };

  const shouldSkipRel = (rel: string) => cleanSkip.some((skip) => rel === skip || rel.startsWith(`${skip}/`));
  const shouldSkipAbs = (abs: string) => skipAbs.some((dir) => abs === dir || abs.startsWith(`${dir}${path.sep}`));

  function walk(dirFull: string, relPrefix: string, ancestors: Set<string>): void {
    let names: string[];
    try {
      names = fs.readdirSync(dirFull);
    } catch {
      return;
    }
    for (const name of names) {
      const childRel = relPrefix ? `${relPrefix}/${name}` : name;
      if (shouldSkipRel(childRel)) continue;
      const childFull = path.join(dirFull, name);
      if (shouldSkipAbs(childFull)) continue;
      const lst = fs.lstatSync(childFull, { throwIfNoEntry: false });
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        let real: string;
        let rel: string;
        try {
          ({ real, rel } = resolveInsideRoot(realRoot, childFull));
        } catch {
          entries.set(childRel, { kind: 'invalid' });
          continue;
        }
        if (shouldSkipAbs(real) || (rel !== '' && shouldSkipRel(rel))) continue;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(real);
        } catch {
          entries.set(childRel, { kind: 'invalid' });
          continue;
        }
        if (stat.isDirectory()) {
          if (ancestors.has(real)) {
            aliases.set(childRel, rel);
            continue;
          }
          entries.set(childRel, { kind: 'dir' });
          ancestors.add(real);
          walk(real, childRel, ancestors);
          ancestors.delete(real);
        } else if (stat.isFile()) {
          try {
            const data = fs.readFileSync(real);
            entries.set(childRel, { kind: 'file', hash: sha256(data), executable: (stat.mode & 0o100) !== 0 });
          } catch {
            entries.set(childRel, { kind: 'invalid' });
          }
        } else {
          entries.set(childRel, { kind: 'invalid' });
        }
      } else if (lst.isDirectory()) {
        if (ancestors.has(childFull)) {
          entries.set(childRel, { kind: 'invalid' });
          continue;
        }
        entries.set(childRel, { kind: 'dir' });
        ancestors.add(childFull);
        walk(childFull, childRel, ancestors);
        ancestors.delete(childFull);
      } else if (lst.isFile()) {
        try {
          const data = fs.readFileSync(childFull);
          entries.set(childRel, { kind: 'file', hash: sha256(data), executable: (lst.mode & 0o100) !== 0 });
        } catch {
          entries.set(childRel, { kind: 'invalid' });
        }
      } else {
        entries.set(childRel, { kind: 'invalid' });
      }
    }
  }

  walk(realRoot, '', new Set([realRoot]));
  return { entries, aliases };
}

function resolveSnapshotAlias(snapshot: DepsSnapshot, rel: string): string | null {
  let cur = rel;
  for (let hop = 0; hop < 40; hop += 1) {
    const parts = cur.split('/');
    let prefix = '';
    let matched = false;
    for (let i = 0; i < parts.length; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const target = snapshot.aliases.get(prefix);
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

export function depsChangedSince(snapshot: DepsSnapshot, deps: DepState): boolean {
  for (const dep of deps.files) {
    const key = resolveSnapshotAlias(snapshot, dep.path);
    if (!key) return true;
    const prev = snapshot.entries.get(key);
    if (!prev || prev.kind !== 'file' || prev.hash !== dep.hash || prev.executable !== dep.executable) return true;
  }
  for (const missing of deps.absent) {
    const key = resolveSnapshotAlias(snapshot, missing);
    if (key === null || key === '') return true;
    if (snapshot.entries.has(key)) return true;
    const parts = key.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      const node = snapshot.entries.get(prefix);
      if (node?.kind === 'invalid') return true;
      if (node?.kind === 'file') break;
    }
  }
  return false;
}

function checkOutputParents(realRoot: string, cleanRel: string): 'ok' | 'missing' | 'invalid' {
  const parts = cleanRel.split('/');
  let cur = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    const kind = lstatKind(cur);
    if (!kind) return 'missing';
    if (kind !== 'folder') return 'invalid';
  }
  return 'ok';
}

function listOutputFolder(realRoot: string, folder: string): string[] {
  return fs
    .readdirSync(path.join(realRoot, folder), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      if (entry.name.startsWith('.')) return [];
      const file = path.posix.join(folder, entry.name);
      if (entry.isSymbolicLink()) return [file];
      return entry.isDirectory() ? listOutputFolder(realRoot, file) : [file];
    });
}

/** All files and symbolic links currently under some outputs, without following links. */
function listOutputs(realRoot: string, outputs: string[]): string[] {
  return [
    ...new Set(
      outputs.flatMap((output) => {
        const file = cleanPath(output)!;
        if (checkOutputParents(realRoot, file) !== 'ok') return [];
        const kind = lstatKind(path.join(realRoot, file));
        if (kind === 'folder') return listOutputFolder(realRoot, file);
        return kind ? [file] : [];
      }),
    ),
  ];
}

function readOutputState(realRoot: string, file: string): FileState {
  const full = path.join(realRoot, file);
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) {
    return { kind: 'link', path: file, target: fs.readlinkSync(full), size: 0 };
  }
  const data = fs.readFileSync(full);
  return { kind: 'file', path: file, hash: sha256(data), executable: (stat.mode & 0o100) !== 0, size: data.length };
}

export const readOutputs = (root: string, outputs: string[]): FileState[] => {
  const realRoot = realRootOf(root);
  return listOutputs(realRoot, outputs).map((file) => readOutputState(realRoot, file));
};

export const missingOutputs = (root: string, outputs: string[]): string[] => {
  const realRoot = realRootOf(root);
  return outputs.filter((output) => {
    const clean = cleanPath(output)!;
    const parents = checkOutputParents(realRoot, clean);
    if (parents === 'invalid') return true;
    if (parents === 'missing') return !isFolder(output);
    const kind = lstatKind(path.join(realRoot, clean));
    if (isFolder(output)) return kind !== undefined && kind !== 'folder';
    return kind !== 'file' && kind !== 'link';
  });
};

export function removeOutputs(root: string, outputs: string[]): void {
  const realRoot = realRootOf(root);
  for (const output of outputs) {
    const clean = cleanPath(output)!;
    const parts = clean.split('/');
    let cur = realRoot;
    let stopped = false;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]);
      const kind = lstatKind(cur);
      if (!kind) {
        stopped = true;
        break;
      }
      if (kind === 'link') {
        fs.unlinkSync(cur);
        stopped = true;
        break;
      }
      if (kind !== 'folder') {
        stopped = true;
        break;
      }
    }
    if (!stopped) fs.rmSync(path.join(realRoot, clean), { recursive: true, force: true });
  }
}

function clearNonDirAncestors(realRoot: string, targetRel: string): void {
  const parts = targetRel.split('/');
  let cur = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    const kind = lstatKind(cur);
    if (!kind) break;
    if (kind !== 'folder') {
      fs.rmSync(cur, { recursive: true, force: true });
      break;
    }
  }
}

function pruneExtraDirs(dirFull: string): boolean {
  let empty = true;
  for (const entry of fs.readdirSync(dirFull, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      empty = false;
    } else if (entry.isDirectory()) {
      if (!pruneExtraDirs(path.join(dirFull, entry.name))) empty = false;
    } else {
      empty = false;
    }
  }
  if (empty) fs.rmdirSync(dirFull);
  return empty;
}

/** Makes the outputs equal to the stored files and links. Does not touch what is already right or follow links. */
export function putBack(root: string, outputs: string[], files: StoredFile[]): void {
  const realRoot = realRootOf(root);
  const folderOutputs = outputs.filter(isFolder).map((output) => cleanPath(output)!);
  for (const dir of folderOutputs) {
    if (checkOutputParents(realRoot, dir) === 'invalid') clearNonDirAncestors(realRoot, dir);
    const full = path.join(realRoot, dir);
    const kind = lstatKind(full);
    if (kind && kind !== 'folder') fs.rmSync(full, { recursive: true, force: true });
  }

  const wanted = new Set(files.map((file) => file.path));
  for (const file of listOutputs(realRoot, outputs)) {
    if (!wanted.has(file)) fs.rmSync(path.join(realRoot, file), { force: true });
  }

  for (const entry of files) {
    clearNonDirAncestors(realRoot, entry.path);
    const full = path.join(realRoot, entry.path);
    const kind = lstatKind(full);
    if (entry.kind === 'link') {
      if (kind === 'link' && fs.readlinkSync(full) === entry.target) continue;
      if (kind) fs.rmSync(full, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.symlinkSync(entry.target, full);
    } else {
      if (kind === 'file') {
        const now = readOutputState(realRoot, entry.path);
        if (now.kind === 'file' && now.hash === entry.hash && now.executable === entry.executable) continue;
      }
      if (kind) fs.rmSync(full, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, entry.data);
      fs.chmodSync(full, entry.executable ? 0o755 : 0o644);
    }
  }

  for (const dir of folderOutputs) {
    const full = path.join(realRoot, dir);
    if (lstatKind(full) === 'folder') pruneExtraDirs(full);
  }
}
