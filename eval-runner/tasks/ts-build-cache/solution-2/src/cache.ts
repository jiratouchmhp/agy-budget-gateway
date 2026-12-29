import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalJson,
  checkAbsentDepMatch,
  checkDepsEntryMatch,
  compareStrings,
  isExecutableMode,
  lstatOrNull,
  normalizeRelPath,
  readRegularFileNoFollow,
  resolveCanonicalRoot,
  safeEnsureRealDir,
  safeRemoveNoFollow,
  sha256,
  type CollectedOutputs,
  type NormalizedPath,
  type ParsedDeps,
} from './paths.ts';

interface StoredFileRecord {
  rel: string;
  size: number;
  mode: number;
  executable: boolean;
  sha256: string;
}

interface StoredSymlinkRecord {
  rel: string;
  target: string;
}

interface ManifestPayload {
  version: 1;
  baseKey: string;
  variantKey: string;
  outputs: string[];
  files: StoredFileRecord[];
  symlinks: StoredSymlinkRecord[];
  emptyDirs: string[];
  deps: ParsedDeps | null;
  totalBytes: number;
}

interface ManifestEnvelope {
  sha256: string;
  payload: ManifestPayload;
}

export interface StagedEntry {
  id: string;
  baseKey: string;
  variantKey: string;
  stagingDir: string;
  totalBytes: number;
}

export type BaseInputItem =
  | ['f', string, string, boolean]
  | ['l', string, string];

export interface BaseKeyParts {
  actionName: string;
  actionVersion: number;
  settings: Record<string, unknown>;
  env: [string, string | null][];
  inputs: BaseInputItem[];
  outputs: string[];
  deps: string | null;
}

export function computeBaseKey(parts: BaseKeyParts): string {
  return sha256(
    canonicalJson({
      v: 1,
      action: [parts.actionName, parts.actionVersion],
      settings: parts.settings,
      env: parts.env,
      inputs: parts.inputs,
      outputs: parts.outputs,
      deps: parts.deps,
    }),
  );
}

export function computeVariantKey(deps: ParsedDeps | null): string {
  if (deps === null) return 'default';
  return sha256(
    canonicalJson({
      present: deps.present.map((d) => [d.rel, d.sha256, d.executable]),
      absent: deps.absent,
    }),
  );
}

interface ProcessMutex {
  locked: boolean;
  waiters: { cancelled: boolean; acquire: () => void }[];
}

const inProcessLocks = new Map<string, ProcessMutex>();

function acquireProcessMutex(key: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  let mutex = inProcessLocks.get(key);
  if (!mutex) {
    mutex = { locked: false, waiters: [] };
    inProcessLocks.set(key, mutex);
  }
  if (!mutex.locked) {
    mutex.locked = true;
    return Promise.resolve(true);
  }
  const activeMutex = mutex;
  return new Promise<boolean>((resolve) => {
    const entry = {
      cancelled: false,
      acquire: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(true);
      },
    };
    const onAbort = () => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      const idx = activeMutex.waiters.indexOf(entry);
      if (idx !== -1) activeMutex.waiters.splice(idx, 1);
      if (!activeMutex.locked && activeMutex.waiters.length === 0) {
        inProcessLocks.delete(key);
      }
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    activeMutex.waiters.push(entry);
  });
}

function releaseProcessMutex(key: string): void {
  const mutex = inProcessLocks.get(key);
  if (!mutex) return;
  while (mutex.waiters.length > 0) {
    const next = mutex.waiters.shift()!;
    if (!next.cancelled) {
      next.acquire();
      return;
    }
  }
  mutex.locked = false;
  inProcessLocks.delete(key);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function uniqueTag(): string {
  return `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
}

function writeFileAtomic(target: string, data: string | Uint8Array, mode?: number): void {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.tmp-${uniqueTag()}`);
  try {
    fs.writeFileSync(tmp, data);
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function isSafeRel(rel: unknown): rel is string {
  if (typeof rel !== 'string') return false;
  const norm = normalizeRelPath(rel, true);
  return norm !== null && norm.rel === rel;
}

function isValidHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseManifest(variantDir: string, expectedBaseKey: string, expectedVariantKey: string): ManifestPayload | null {
  const manifestPath = path.join(variantDir, 'manifest.json');
  const lst = lstatOrNull(manifestPath);
  if (!lst || !lst.isFile()) return null;
  let envelope: unknown;
  try {
    const { data } = readRegularFileNoFollow(manifestPath);
    envelope = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  const { sha256: digest, payload } = envelope as ManifestEnvelope;
  if (!isValidHex64(digest) || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  if (sha256(canonicalJson(payload)) !== digest) return null;

  if (payload.version !== 1) return null;
  if (payload.baseKey !== expectedBaseKey || payload.variantKey !== expectedVariantKey) return null;
  if (!Array.isArray(payload.outputs) || !payload.outputs.every((o) => typeof o === 'string')) return null;
  if (!Array.isArray(payload.files) || !Array.isArray(payload.symlinks) || !Array.isArray(payload.emptyDirs)) {
    return null;
  }
  if (typeof payload.totalBytes !== 'number' || !Number.isInteger(payload.totalBytes) || payload.totalBytes < 0) {
    return null;
  }

  let sum = 0;
  const seenPaths = new Set<string>();
  for (const f of payload.files) {
    if (
      !f ||
      typeof f !== 'object' ||
      !isSafeRel(f.rel) ||
      typeof f.size !== 'number' ||
      !Number.isInteger(f.size) ||
      f.size < 0 ||
      typeof f.mode !== 'number' ||
      !Number.isInteger(f.mode) ||
      typeof f.executable !== 'boolean' ||
      !isValidHex64(f.sha256)
    ) {
      return null;
    }
    if (seenPaths.has(f.rel)) return null;
    seenPaths.add(f.rel);
    sum += f.size;
  }
  if (sum !== payload.totalBytes) return null;

  for (const s of payload.symlinks) {
    if (!s || typeof s !== 'object' || !isSafeRel(s.rel) || typeof s.target !== 'string') return null;
    if (seenPaths.has(s.rel)) return null;
    seenPaths.add(s.rel);
  }
  for (const d of payload.emptyDirs) {
    if (!isSafeRel(d)) return null;
  }

  if (payload.deps !== null) {
    if (
      typeof payload.deps !== 'object' ||
      !Array.isArray(payload.deps.present) ||
      !Array.isArray(payload.deps.absent)
    ) {
      return null;
    }
    for (const d of payload.deps.present) {
      if (
        !d ||
        typeof d !== 'object' ||
        !isSafeRel(d.rel) ||
        !isValidHex64(d.sha256) ||
        typeof d.executable !== 'boolean'
      ) {
        return null;
      }
    }
    for (const a of payload.deps.absent) {
      if (!isSafeRel(a)) return null;
    }
  }
  if (computeVariantKey(payload.deps) !== expectedVariantKey) return null;

  for (const out of payload.outputs) {
    const norm = normalizeRelPath(out, false);
    if (!norm) return null;
    if (!norm.isDir && !seenPaths.has(norm.rel)) return null;
  }

  return payload;
}

function verifyStoredFiles(variantDir: string, payload: ManifestPayload, keepBuffers: boolean): Map<string, Buffer> | null {
  const buffers = new Map<string, Buffer>();
  const filesRoot = path.join(variantDir, 'files');
  if (payload.files.length > 0) {
    const rootLst = lstatOrNull(filesRoot);
    if (!rootLst || !rootLst.isDirectory()) return null;
  }
  for (const f of payload.files) {
    const parts = f.rel.split('/');
    let cur = filesRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      const st = lstatOrNull(cur);
      if (!st || !st.isDirectory()) return null;
    }
    const full = path.join(cur, parts[parts.length - 1]);
    const st = lstatOrNull(full);
    if (!st || !st.isFile() || st.size !== f.size) return null;
    let data: Buffer;
    try {
      data = readRegularFileNoFollow(full).data;
    } catch {
      return null;
    }
    if (data.length !== f.size || sha256(data) !== f.sha256) return null;
    if (keepBuffers) buffers.set(f.rel, data);
  }
  return buffers;
}

function reconcileFile(full: string, desired: StoredFileRecord, desiredBytes: Buffer): void {
  const st = lstatOrNull(full);
  if (st) {
    if (
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size === desired.size &&
      isExecutableMode(st.mode) === desired.executable
    ) {
      try {
        const { data } = readRegularFileNoFollow(full);
        if (data.equals(desiredBytes)) return;
      } catch {
        // Fall through and rewrite.
      }
    } else if (st.isDirectory()) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
  writeFileAtomic(full, desiredBytes, desired.mode);
}

function reconcileSymlink(full: string, desired: StoredSymlinkRecord): void {
  const st = lstatOrNull(full);
  if (st) {
    if (st.isSymbolicLink()) {
      try {
        if (fs.readlinkSync(full) === desired.target) return;
      } catch {
        // Fall through and recreate.
      }
      fs.unlinkSync(full);
    } else if (st.isDirectory()) {
      fs.rmSync(full, { recursive: true, force: true });
    } else {
      fs.unlinkSync(full);
    }
  }
  fs.symlinkSync(desired.target, full);
}

function restoreOutputs(
  canonicalRoot: string,
  declaredOutputs: NormalizedPath[],
  payload: ManifestPayload,
  buffers: Map<string, Buffer>,
): void {
  const fileMap = new Map<string, StoredFileRecord>(payload.files.map((f) => [f.rel, f]));
  const symlinkMap = new Map<string, StoredSymlinkRecord>(payload.symlinks.map((s) => [s.rel, s]));
  const emptyDirSet = new Set<string>(payload.emptyDirs);

  // Build parent-to-child map for directories inside declared outputs.
  const dirChildren = new Map<string, Set<string>>();
  const addAncestors = (rel: string, includeSelf: boolean): void => {
    const parts = rel.split('/');
    const limit = includeSelf ? parts.length : parts.length - 1;
    for (let i = 0; i < limit; i++) {
      const parent = i === 0 ? '' : parts.slice(0, i).join('/');
      const child = parts[i];
      let set = dirChildren.get(parent);
      if (!set) {
        set = new Set();
        dirChildren.set(parent, set);
      }
      set.add(child);
    }
    if (includeSelf && !dirChildren.has(rel)) {
      dirChildren.set(rel, new Set());
    }
  };
  const addLeaf = (rel: string): void => {
    const slash = rel.lastIndexOf('/');
    const parent = slash === -1 ? '' : rel.slice(0, slash);
    const name = slash === -1 ? rel : rel.slice(slash + 1);
    let set = dirChildren.get(parent);
    if (!set) {
      set = new Set();
      dirChildren.set(parent, set);
    }
    set.add(name);
    if (parent) addAncestors(parent, true);
  };

  for (const f of payload.files) addLeaf(f.rel);
  for (const s of payload.symlinks) addLeaf(s.rel);
  for (const d of payload.emptyDirs) addAncestors(d, true);

  function reconcileDir(dirFull: string, dirRel: string): void {
    const desiredNames = dirChildren.get(dirRel) ?? new Set<string>();
    const existingNames = fs.readdirSync(dirFull);
    for (const name of existingNames) {
      if (!desiredNames.has(name)) {
        fs.rmSync(path.join(dirFull, name), { recursive: true, force: true });
      }
    }
    for (const name of desiredNames) {
      const childRel = `${dirRel}/${name}`;
      const childFull = path.join(dirFull, name);
      const desiredFile = fileMap.get(childRel);
      if (desiredFile) {
        reconcileFile(childFull, desiredFile, buffers.get(childRel)!);
        continue;
      }
      const desiredSymlink = symlinkMap.get(childRel);
      if (desiredSymlink) {
        reconcileSymlink(childFull, desiredSymlink);
        continue;
      }
      // Desired directory (either parent of desired entries or emptyDir).
      const st = lstatOrNull(childFull);
      if (!st) {
        fs.mkdirSync(childFull);
      } else if (!st.isDirectory()) {
        fs.rmSync(childFull, { recursive: true, force: true });
        fs.mkdirSync(childFull);
      }
      reconcileDir(childFull, childRel);
    }
  }

  // Reconcile declared folders first (shallowest first), then declared files.
  const dirs = declaredOutputs.filter((o) => o.isDir).sort((a, b) => compareStrings(a.rel, b.rel));
  const files = declaredOutputs.filter((o) => !o.isDir).sort((a, b) => compareStrings(a.rel, b.rel));

  for (const out of dirs) {
    const hasContent = dirChildren.has(out.rel) || emptyDirSet.has(out.rel);
    if (!hasContent) {
      safeRemoveNoFollow(canonicalRoot, out.rel);
      continue;
    }
    const dirFull = safeEnsureRealDir(canonicalRoot, out.rel);
    reconcileDir(dirFull, out.rel);
  }

  for (const out of files) {
    const slash = out.rel.lastIndexOf('/');
    if (slash !== -1) {
      safeEnsureRealDir(canonicalRoot, out.rel.slice(0, slash));
    } else if (!fs.existsSync(canonicalRoot)) {
      fs.mkdirSync(canonicalRoot, { recursive: true });
    }
    const full = path.join(canonicalRoot, ...out.rel.split('/'));
    const desiredFile = fileMap.get(out.rel);
    if (desiredFile) {
      reconcileFile(full, desiredFile, buffers.get(out.rel)!);
      continue;
    }
    const desiredSymlink = symlinkMap.get(out.rel);
    if (desiredSymlink) {
      reconcileSymlink(full, desiredSymlink);
    }
  }
}

export class Cache {
  readonly dir: string;
  readonly entriesDir: string;
  readonly tmpDir: string;
  readonly lruPath: string;
  readonly lockDir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
    this.entriesDir = path.join(this.dir, 'entries');
    this.tmpDir = path.join(this.dir, 'tmp');
    this.lruPath = path.join(this.dir, 'lru.json');
    this.lockDir = path.join(this.dir, '.lock');
  }

  exists(): boolean {
    return fs.existsSync(this.dir);
  }

  /** Runs `fn` while holding both an in-process mutex and a cross-process directory lock on `cacheDir`. */
  async runLocked<T>(
    fn: () => T,
    signal?: AbortSignal,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const lockKey = resolveCanonicalRoot(this.dir);
    const gotMutex = await acquireProcessMutex(lockKey, signal);
    if (!gotMutex) return { acquired: false };
    try {
      if (signal?.aborted) return { acquired: false };
      fs.mkdirSync(this.dir, { recursive: true });
      const waitStart = Date.now();
      let acquiredFs = false;
      while (!acquiredFs) {
        if (signal?.aborted) return { acquired: false };
        try {
          fs.mkdirSync(this.lockDir);
          acquiredFs = true;
          try {
            fs.writeFileSync(path.join(this.lockDir, 'pid'), String(process.pid));
          } catch {
            // Best-effort owner pid for stale-lock recovery.
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            fs.mkdirSync(this.dir, { recursive: true });
            continue;
          }
          if (code !== 'EEXIST') throw err;
          const elapsed = Date.now() - waitStart;
          if (elapsed > 250) {
            this.tryBreakStaleLock();
          }
          const ok = await sleepAbortable(3, signal);
          if (!ok) return { acquired: false };
        }
      }
      try {
        if (signal?.aborted) return { acquired: false };
        return { acquired: true, value: fn() };
      } finally {
        fs.rmSync(this.lockDir, { recursive: true, force: true });
      }
    } finally {
      releaseProcessMutex(lockKey);
    }
  }

  private tryBreakStaleLock(): void {
    const st = lstatOrNull(this.lockDir);
    if (!st) return;
    const age = Date.now() - st.mtimeMs;
    if (age > 30_000) {
      fs.rmSync(this.lockDir, { recursive: true, force: true });
      return;
    }
    if (age < 500) return;
    try {
      const pidText = fs.readFileSync(path.join(this.lockDir, 'pid'), 'utf8').trim();
      const pid = Number.parseInt(pidText, 10);
      if (Number.isInteger(pid) && pid > 0 && isPidDead(pid)) {
        fs.rmSync(this.lockDir, { recursive: true, force: true });
      }
    } catch {
      // Owner pid may not be readable yet; wait for timeout.
    }
  }

  private readLruOrder(): string[] {
    const st = lstatOrNull(this.lruPath);
    if (!st || !st.isFile()) return [];
    try {
      const raw = JSON.parse(readRegularFileNoFollow(this.lruPath).data.toString('utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const order = (raw as { order?: unknown }).order;
      if (!Array.isArray(order)) return [];
      const seen = new Set<string>();
      const clean: string[] = [];
      for (const item of order) {
        if (typeof item === 'string' && !seen.has(item)) {
          seen.add(item);
          clean.push(item);
        }
      }
      return clean;
    } catch {
      return [];
    }
  }

  private writeLruOrder(order: string[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.lruPath, JSON.stringify({ version: 1, order }));
  }

  private touchLru(order: string[], id: string): void {
    const idx = order.indexOf(id);
    if (idx !== -1) order.splice(idx, 1);
    order.push(id);
  }

  private removeVariantDir(baseKey: string, variantKey: string): void {
    const baseDir = path.join(this.entriesDir, baseKey);
    fs.rmSync(path.join(baseDir, variantKey), { recursive: true, force: true });
    try {
      if (fs.readdirSync(baseDir).length === 0) fs.rmdirSync(baseDir);
    } catch {
      // Ignore cleanup race.
    }
  }

  /**
   * Must be called inside `runLocked`. Looks up an intact matching result for `baseKey`,
   * removes any damaged variants encountered, marks the hit as MRU, and restores outputs.
   */
  lookupAndRestoreSync(
    canonicalRoot: string,
    baseKey: string,
    hasDeps: boolean,
    declaredOutputs: NormalizedPath[],
    forbiddenOutputs: string[],
  ): boolean {
    const baseDir = path.join(this.entriesDir, baseKey);
    const baseLst = lstatOrNull(baseDir);
    if (!baseLst) return false;
    if (!baseLst.isDirectory()) {
      fs.rmSync(baseDir, { recursive: true, force: true });
      return false;
    }

    const order = this.readLruOrder();
    const rank = new Map<string, number>();
    for (let i = 0; i < order.length; i++) rank.set(order[i], i);

    let orderDirty = false;
    const rawVariants = fs.readdirSync(baseDir);
    const variantKeys = hasDeps ? rawVariants : rawVariants.includes('default') ? ['default'] : [];

    // Check most recently used variants first.
    variantKeys.sort((a, b) => {
      const ra = rank.get(`${baseKey}/${a}`) ?? -1;
      const rb = rank.get(`${baseKey}/${b}`) ?? -1;
      if (ra !== rb) return rb - ra;
      return compareStrings(b, a);
    });

    for (const variantKey of variantKeys) {
      const id = `${baseKey}/${variantKey}`;
      const variantDir = path.join(baseDir, variantKey);
      const vLst = lstatOrNull(variantDir);
      if (!vLst || !vLst.isDirectory()) {
        fs.rmSync(variantDir, { recursive: true, force: true });
        const idx = order.indexOf(id);
        if (idx !== -1) {
          order.splice(idx, 1);
          orderDirty = true;
        }
        continue;
      }

      const payload = parseManifest(variantDir, baseKey, variantKey);
      if (!payload) {
        this.removeVariantDir(baseKey, variantKey);
        const idx = order.indexOf(id);
        if (idx !== -1) {
          order.splice(idx, 1);
          orderDirty = true;
        }
        continue;
      }

      if (hasDeps) {
        if (payload.deps === null) continue;
        let matches = true;
        for (const dep of payload.deps.present) {
          if (!checkDepsEntryMatch(canonicalRoot, dep, forbiddenOutputs)) {
            matches = false;
            break;
          }
        }
        if (!matches) continue;
        for (const rel of payload.deps.absent) {
          if (!checkAbsentDepMatch(canonicalRoot, rel, forbiddenOutputs)) {
            matches = false;
            break;
          }
        }
        if (!matches) continue;
      } else {
        if (payload.deps !== null) continue;
      }

      const buffers = verifyStoredFiles(variantDir, payload, true);
      if (!buffers) {
        this.removeVariantDir(baseKey, variantKey);
        const idx = order.indexOf(id);
        if (idx !== -1) {
          order.splice(idx, 1);
          orderDirty = true;
        }
        continue;
      }

      restoreOutputs(canonicalRoot, declaredOutputs, payload, buffers);
      this.touchLru(order, id);
      this.writeLruOrder(order);
      return true;
    }

    if (orderDirty) {
      this.writeLruOrder(order);
    }
    try {
      if (fs.existsSync(baseDir) && fs.readdirSync(baseDir).length === 0) fs.rmdirSync(baseDir);
    } catch {
      // Ignore cleanup race.
    }
    return false;
  }

  /**
   * Copies collected output files into a private staging directory and writes `manifest.json`.
   * Returns `null` if `maxBytes` is exceeded or if an output file disappears while reading.
   */
  stageResult(
    canonicalRoot: string,
    baseKey: string,
    declaredOutputs: NormalizedPath[],
    collected: CollectedOutputs,
    deps: ParsedDeps | null,
    maxBytes?: number,
  ): StagedEntry | null {
    let estimatedBytes = 0;
    for (const f of collected.files) estimatedBytes += f.size;
    if (maxBytes !== undefined && estimatedBytes > maxBytes) return null;

    fs.mkdirSync(this.tmpDir, { recursive: true });
    const stagingDir = path.join(this.tmpDir, `stage-${uniqueTag()}`);
    const filesRoot = path.join(stagingDir, 'files');
    fs.mkdirSync(stagingDir);

    try {
      const storedFiles: StoredFileRecord[] = [];
      let totalBytes = 0;

      for (const f of collected.files) {
        const parts = f.rel.split('/');
        let cur = canonicalRoot;
        let parentInvalid = false;
        for (let i = 0; i < parts.length - 1; i++) {
          cur = path.join(cur, parts[i]);
          const pst = lstatOrNull(cur);
          if (!pst || !pst.isDirectory()) {
            parentInvalid = true;
            break;
          }
        }
        if (parentInvalid) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
          return null;
        }
        const srcFull = path.join(cur, parts[parts.length - 1]);
        let data: Buffer;
        let stat: fs.Stats;
        try {
          const read = readRegularFileNoFollow(srcFull);
          data = read.data;
          stat = read.stat;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
            fs.rmSync(stagingDir, { recursive: true, force: true });
            return null;
          }
          throw err;
        }
        totalBytes += data.length;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
          return null;
        }
        const dstFull = path.join(filesRoot, ...f.rel.split('/'));
        fs.mkdirSync(path.dirname(dstFull), { recursive: true });
        fs.writeFileSync(dstFull, data);
        storedFiles.push({
          rel: f.rel,
          size: data.length,
          mode: stat.mode & 0o777,
          executable: isExecutableMode(stat.mode),
          sha256: sha256(data),
        });
      }

      const variantKey = computeVariantKey(deps);
      const outputs = [...new Set(declaredOutputs.map((o) => o.canonical))].sort(compareStrings);
      const payload: ManifestPayload = {
        version: 1,
        baseKey,
        variantKey,
        outputs,
        files: storedFiles,
        symlinks: collected.symlinks,
        emptyDirs: collected.emptyDirs,
        deps,
        totalBytes,
      };
      const envelope: ManifestEnvelope = {
        sha256: sha256(canonicalJson(payload)),
        payload,
      };
      fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(envelope));

      return {
        id: `${baseKey}/${variantKey}`,
        baseKey,
        variantKey,
        stagingDir,
        totalBytes,
      };
    } catch (err) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
  }

  discardStaged(staged: StagedEntry): void {
    fs.rmSync(staged.stagingDir, { recursive: true, force: true });
  }

  /**
   * Must be called inside `runLocked`. Atomically moves a staged entry into `entries/`,
   * marks it most recently used, and when `maxBytes` is set, validates all entries,
   * removes damaged ones, and trims least recently used entries until total `<= maxBytes`.
   */
  commitStagedSync(staged: StagedEntry, maxBytes?: number): void {
    if (maxBytes !== undefined && staged.totalBytes > maxBytes) {
      this.discardStaged(staged);
      return;
    }

    const baseDir = path.join(this.entriesDir, staged.baseKey);
    const targetDir = path.join(baseDir, staged.variantKey);
    fs.mkdirSync(baseDir, { recursive: true });

    let displacedDir: string | null = null;
    if (lstatOrNull(targetDir)) {
      fs.mkdirSync(this.tmpDir, { recursive: true });
      displacedDir = path.join(this.tmpDir, `old-${uniqueTag()}`);
      fs.renameSync(targetDir, displacedDir);
    }

    try {
      fs.renameSync(staged.stagingDir, targetDir);
    } catch (err) {
      if (displacedDir && lstatOrNull(displacedDir) && !lstatOrNull(targetDir)) {
        fs.renameSync(displacedDir, targetDir);
      }
      this.discardStaged(staged);
      throw err;
    } finally {
      if (displacedDir) {
        fs.rmSync(displacedDir, { recursive: true, force: true });
      }
    }

    const order = this.readLruOrder();
    this.touchLru(order, staged.id);

    if (maxBytes === undefined) {
      this.writeLruOrder(order);
      return;
    }

    // Scan every stored entry, drop damaged ones, and track valid sizes.
    const validSizes = new Map<string, number>();
    validSizes.set(staged.id, staged.totalBytes);
    let totalBytes = staged.totalBytes;

    const entriesLst = lstatOrNull(this.entriesDir);
    if (entriesLst && entriesLst.isDirectory()) {
      for (const baseKey of fs.readdirSync(this.entriesDir)) {
        const bDir = path.join(this.entriesDir, baseKey);
        const bLst = lstatOrNull(bDir);
        if (!bLst || !bLst.isDirectory()) {
          fs.rmSync(bDir, { recursive: true, force: true });
          continue;
        }
        const variants = fs.readdirSync(bDir);
        for (const variantKey of variants) {
          const id = `${baseKey}/${variantKey}`;
          if (id === staged.id) continue;
          const vDir = path.join(bDir, variantKey);
          const vLst = lstatOrNull(vDir);
          if (!vLst || !vLst.isDirectory()) {
            fs.rmSync(vDir, { recursive: true, force: true });
            continue;
          }
          const payload = parseManifest(vDir, baseKey, variantKey);
          if (!payload || !verifyStoredFiles(vDir, payload, false)) {
            fs.rmSync(vDir, { recursive: true, force: true });
            continue;
          }
          validSizes.set(id, payload.totalBytes);
          totalBytes += payload.totalBytes;
        }
        try {
          if (fs.readdirSync(bDir).length === 0) fs.rmdirSync(bDir);
        } catch {
          // Ignore.
        }
      }
    }

    // Reconcile LRU order with the actual set of valid entries on disk.
    const prunedOrder = order.filter((id) => validSizes.has(id));
    const inOrder = new Set(prunedOrder);
    const untracked = [...validSizes.keys()].filter((id) => !inOrder.has(id)).sort(compareStrings);
    const fullOrder = [...untracked, ...prunedOrder];

    while (totalBytes > maxBytes && fullOrder.length > 0) {
      const victimId = fullOrder.shift()!;
      const victimSize = validSizes.get(victimId) ?? 0;
      const slash = victimId.indexOf('/');
      const vBase = victimId.slice(0, slash);
      const vKey = victimId.slice(slash + 1);
      this.removeVariantDir(vBase, vKey);
      validSizes.delete(victimId);
      totalBytes -= victimSize;
    }

    this.writeLruOrder(fullOrder);
  }
}
