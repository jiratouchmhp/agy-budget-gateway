import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanFilePath, cleanPath } from './config.ts';
import { depsMatch, sha256, type DepState, type FileState, type RegularFileState, type StoredFile } from './files.ts';

/** Everything a step uses before running its action. */
export interface Uses {
  action: string;
  version: number;
  settings: Record<string, unknown>;
  /** `null` for a variable that is not set. */
  env: Record<string, string | null>;
  files: FileState[];
  outputs: string[];
  deps: string | null;
}

interface EntryMeta {
  used: number;
  deps: DepState;
  files: FileState[];
}

interface VerifiedEntry {
  entryDir: string;
  meta: EntryMeta;
  stored: StoredFile[];
  bytes: number;
}

/** The same value with the fields of every object in one order, so that equal values give equal JSON. */
function inOneOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOneOrder);
  if (value === null || typeof value !== 'object') return value;
  const fields = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(fields.map(([name, item]) => [name, inOneOrder(item)]));
}

export function makeKey({ files, outputs, deps, ...rest }: Uses): string {
  const byPath = Object.fromEntries(
    files.map((file) =>
      file.kind === 'link'
        ? [file.path, { kind: 'link', path: file.path, target: file.target }]
        : [file.path, { kind: 'file', path: file.path, hash: file.hash, executable: file.executable }],
    ),
  );
  const cleanOutputs = [
    ...new Set(outputs.map((output) => `${cleanPath(output)!}${output.endsWith('/') ? '/' : ''}`)),
  ].sort((a, b) => (a < b ? -1 : 1));
  const cleanDeps = deps === null ? null : cleanFilePath(deps);
  return sha256(JSON.stringify(inOneOrder({ ...rest, files: byPath, outputs: cleanOutputs, deps: cleanDeps })));
}

function variantKey(deps: DepState): string {
  const sortedFiles = [...deps.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path: file, hash, executable }) => [file, hash, executable]);
  const sortedAbsent = [...deps.absent].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify({ files: sortedFiles, absent: sortedAbsent }));
}

function isRegularFileState(value: unknown): value is RegularFileState {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    item.kind === 'file' &&
    typeof item.path === 'string' &&
    typeof item.hash === 'string' &&
    typeof item.executable === 'boolean' &&
    typeof item.size === 'number' &&
    Number.isInteger(item.size) &&
    item.size >= 0
  );
}

function isFileState(value: unknown): value is FileState {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (item.kind === 'link') {
    return typeof item.path === 'string' && typeof item.target === 'string' && item.size === 0;
  }
  return isRegularFileState(value);
}

function isDepState(value: unknown): value is DepState {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    Array.isArray(item.files) &&
    item.files.every(isRegularFileState) &&
    Array.isArray(item.absent) &&
    item.absent.every((entry) => typeof entry === 'string')
  );
}

function isMeta(value: unknown): value is EntryMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return (
    typeof meta.used === 'number' &&
    Number.isSafeInteger(meta.used) &&
    meta.used >= 0 &&
    isDepState(meta.deps) &&
    Array.isArray(meta.files) &&
    meta.files.every(isFileState)
  );
}

function namesIn(folder: string): string[] {
  try {
    return fs
      .readdirSync(folder)
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => (a < b ? -1 : 1));
  } catch {
    return [];
  }
}

function pruneEmpty(folder: string): void {
  try {
    if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
  } catch {
    // Already gone or not empty.
  }
}

function dropEntry(entryDir: string): void {
  fs.rmSync(entryDir, { recursive: true, force: true });
  pruneEmpty(path.dirname(entryDir));
}

const waitBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(waitBuf, 0, 0, ms);
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
  }
}

/**
 * Two-level layout: `<key>/<variant>/` holds `files.json` and file copies `0`, `1`, ...
 * Symbolic links are recorded by target text inside `files.json` and count 0 bytes.
 */
export class Cache {
  dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private lockDir(): string {
    return path.join(this.dir, '.lock');
  }

  private tryBreakStaleLock(): void {
    const lock = this.lockDir();
    if (!fs.lstatSync(lock, { throwIfNoEntry: false })) return;
    try {
      const pid = Number.parseInt(fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && isPidDead(pid)) {
        fs.rmSync(lock, { recursive: true, force: true });
      }
    } catch {
      // Wait for owner to finish writing pid or release.
    }
  }

  private withLock<T>(createDir: boolean, fn: () => T, fallback: T): T {
    if (!createDir && !fs.existsSync(this.dir)) return fallback;
    if (createDir) fs.mkdirSync(this.dir, { recursive: true });
    const lock = this.lockDir();
    let attempts = 0;
    while (true) {
      try {
        fs.mkdirSync(lock);
        try {
          fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
        } catch {
          // Best-effort owner pid for stale-lock recovery.
        }
        break;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          if (!createDir) return fallback;
          fs.mkdirSync(this.dir, { recursive: true });
          continue;
        }
        if (code !== 'EEXIST') throw error;
        attempts += 1;
        if (attempts > 200 && attempts % 50 === 0) this.tryBreakStaleLock();
        if (attempts > 10000) fs.rmSync(lock, { recursive: true, force: true });
        sleepSync(1);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  }

  private allEntries(): string[] {
    const found: string[] = [];
    for (const primary of namesIn(this.dir)) {
      const primaryDir = path.join(this.dir, primary);
      const stat = fs.lstatSync(primaryDir, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory()) {
        fs.rmSync(primaryDir, { recursive: true, force: true });
        continue;
      }
      for (const variant of namesIn(primaryDir)) found.push(path.join(primaryDir, variant));
    }
    return found;
  }

  private nextUsed(): number {
    let highest = 0;
    for (const entryDir of this.allEntries()) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(entryDir, 'files.json'), 'utf8'));
        if (isMeta(meta) && meta.used > highest) highest = meta.used;
      } catch {
        // Damaged entries are skipped here and removed when verified.
      }
    }
    return highest + 1;
  }

  private readVerified(entryDir: string): VerifiedEntry | null {
    try {
      const stat = fs.lstatSync(entryDir);
      if (!stat.isDirectory()) {
        dropEntry(entryDir);
        return null;
      }
      const metaPath = path.join(entryDir, 'files.json');
      if (!fs.lstatSync(metaPath).isFile()) {
        dropEntry(entryDir);
        return null;
      }
      const meta: unknown = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!isMeta(meta)) {
        dropEntry(entryDir);
        return null;
      }
      let bytes = 0;
      const stored: StoredFile[] = [];
      for (let i = 0; i < meta.files.length; i += 1) {
        const file = meta.files[i];
        if (file.kind === 'link') {
          stored.push(file);
          continue;
        }
        const blobPath = path.join(entryDir, String(i));
        if (!fs.lstatSync(blobPath).isFile()) {
          dropEntry(entryDir);
          return null;
        }
        const data = fs.readFileSync(blobPath);
        if (data.length !== file.size || sha256(data) !== file.hash) {
          dropEntry(entryDir);
          return null;
        }
        bytes += data.length;
        stored.push({ ...file, data });
      }
      return { entryDir, meta, stored, bytes };
    } catch {
      dropEntry(entryDir);
      return null;
    }
  }

  private touch(entryDir: string, meta: EntryMeta): void {
    const tmp = path.join(entryDir, `.files.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...meta, used: this.nextUsed() }));
      fs.renameSync(tmp, path.join(entryDir, 'files.json'));
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** The files of a matching variant, or null when none matches or all are damaged. */
  read(key: string, root: string, forbiddenOutputs: string[] = []): StoredFile[] | null {
    return this.withLock(
      false,
      () => {
        const primaryDir = path.join(this.dir, key);
        for (const variant of namesIn(primaryDir)) {
          const entryDir = path.join(primaryDir, variant);
          const verified = this.readVerified(entryDir);
          if (!verified) {
            fs.rmSync(primaryDir, { recursive: true, force: true });
            return null;
          }
          if (depsMatch(root, verified.meta.deps, forbiddenOutputs)) {
            this.touch(entryDir, verified.meta);
            return verified.stored;
          }
        }
        return null;
      },
      null,
    );
  }

  private trim(maxBytes: number): void {
    const entries: { entryDir: string; used: number; bytes: number }[] = [];
    let total = 0;
    for (const entryDir of this.allEntries()) {
      const verified = this.readVerified(entryDir);
      if (!verified) continue;
      entries.push({ entryDir, used: verified.meta.used, bytes: verified.bytes });
      total += verified.bytes;
    }
    entries.sort((a, b) => a.used - b.used || (a.entryDir < b.entryDir ? -1 : 1));
    for (const entry of entries) {
      if (total <= maxBytes) break;
      dropEntry(entry.entryDir);
      total -= entry.bytes;
    }
  }

  /** Stores a result in place of an older copy of the same variant. */
  write(key: string, root: string, files: FileState[], deps: DepState, maxBytes?: number): void {
    const size = files.reduce((sum, file) => sum + (file.kind === 'file' ? file.size : 0), 0);
    if (maxBytes !== undefined && size > maxBytes) return;

    this.withLock(
      true,
      () => {
        const primaryDir = path.join(this.dir, key);
        const variant = variantKey(deps);
        const folder = path.join(primaryDir, variant);
        const draft = path.join(primaryDir, `.${variant}.${randomUUID()}.tmp`);
        let backup: string | null = null;
        try {
          fs.mkdirSync(draft, { recursive: true });
          files.forEach((file, i) => {
            if (file.kind === 'file') fs.copyFileSync(path.join(root, file.path), path.join(draft, String(i)));
          });
          const meta: EntryMeta = { used: this.nextUsed(), deps, files };
          fs.writeFileSync(path.join(draft, 'files.json'), JSON.stringify(meta));
          if (fs.existsSync(folder)) {
            backup = path.join(primaryDir, `.old.${variant}.${randomUUID()}`);
            try {
              fs.renameSync(folder, backup);
            } catch {
              backup = null;
              fs.rmSync(folder, { recursive: true, force: true });
            }
          }
          fs.renameSync(draft, folder);
          if (backup) fs.rmSync(backup, { recursive: true, force: true });
          if (maxBytes !== undefined) this.trim(maxBytes);
        } catch {
          fs.rmSync(draft, { recursive: true, force: true });
          if (backup) fs.rmSync(backup, { recursive: true, force: true });
        }
      },
      undefined,
    );
  }
}
