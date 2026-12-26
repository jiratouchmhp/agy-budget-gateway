import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const VSIX_DEFAULTS_ENTRY_NAME = 'extension/defaults.json';
const VSIX_PACKAGE_JSON_ENTRY_NAME = 'extension/package.json';
const FIXED_STAMP_MTIME = new Date('2026-01-01T00:00:00Z');
const MAX_STAMPED_VSIX_CACHE_ENTRIES = 8;

export interface VsixRuntimeDefaults {
  defaultPortalUrl: string;
  defaultBrokerUrl: string;
  defaultGatewayUrl: string;
  trustedBrokerHosts: string[];
  preconfiguredHost: string;
  requirePinnedHost: boolean;
  extensionBuildHash: string;
}

export type VsixRuntimeDefaultsInput = Omit<
  VsixRuntimeDefaults,
  'requirePinnedHost' | 'extensionBuildHash'
> & {
  requirePinnedHost?: boolean;
  extensionBuildHash?: string;
};

export interface ParsedZipEntry {
  name: string;
  nameBuf: Buffer;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  diskNumberStart: number;
  internalAttrs: number;
  externalAttrs: number;
  localHeaderOffset: number;
  localExtra: Buffer;
  cdExtra: Buffer;
  comment: Buffer;
  compressedData: Buffer;
}

export interface StampedVsixPayload {
  buffer: Buffer;
  sha256: string;
  sizeBytes: number;
  baseVsixSha256: string;
  extensionBuildHash: string;
  extensionVersion: string | null;
}

export interface StampedVsixResult extends StampedVsixPayload {
  stamped: boolean;
  preconfiguredHost: string | null;
}

// Precompute standard IEEE 802.3 CRC-32 lookup table (polynomial 0xedb88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes unsigned IEEE 802.3 CRC-32 checksum for PKZIP headers.
 */
export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeZipEntryName(entryName: string): string {
  const normalized = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Invalid ZIP entry name: "${entryName}"`);
  }
  return normalized;
}

/**
 * Parses a standard PKZIP archive buffer (EOCD -> Central Directory -> Local Headers),
 * preserving each entry's raw compressed/stored payload and metadata cleanly.
 */
export function parseZipEntries(buf: Buffer): ParsedZipEntry[] {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid PKZIP archive: buffer is too small');
  }

  let eocdPos = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid PKZIP archive: End of Central Directory record not found');
  }

  const diskNumber = buf.readUInt16LE(eocdPos + 4);
  const cdDisk = buf.readUInt16LE(eocdPos + 6);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error('Multi-disk PKZIP archives are not supported');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported');
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error('Invalid PKZIP archive: Central Directory exceeds archive bounds');
  }

  const entries: ParsedZipEntry[] = [];
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (ptr + 46 > cdEnd || buf.readUInt32LE(ptr) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid PKZIP Central Directory header at entry ${idx}`);
    }

    const versionMadeBy = buf.readUInt16LE(ptr + 4);
    const versionNeeded = buf.readUInt16LE(ptr + 6);
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const dosTime = buf.readUInt16LE(ptr + 12);
    const dosDate = buf.readUInt16LE(ptr + 14);
    const entryCrc32 = buf.readUInt32LE(ptr + 16);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const diskNumberStart = buf.readUInt16LE(ptr + 34);
    const internalAttrs = buf.readUInt16LE(ptr + 36);
    const externalAttrs = buf.readUInt32LE(ptr + 38);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const headerEnd = ptr + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw new Error(`Invalid PKZIP Central Directory variable fields at entry ${idx}`);
    }

    const nameBuf = Buffer.from(buf.subarray(ptr + 46, ptr + 46 + nameLen));
    const name = nameBuf.toString('utf8');
    const cdExtra = Buffer.from(buf.subarray(ptr + 46 + nameLen, ptr + 46 + nameLen + extraLen));
    const comment = Buffer.from(
      buf.subarray(ptr + 46 + nameLen + extraLen, ptr + 46 + nameLen + extraLen + commentLen),
    );
    ptr = headerEnd;

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG
    ) {
      throw new Error(`Invalid PKZIP local file header for entry "${name}"`);
    }

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const localExtraStart = localHeaderOffset + 30 + lNameLen;
    const dataStart = localExtraStart + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Invalid PKZIP entry data bounds for "${name}"`);
    }

    const localExtra = Buffer.from(buf.subarray(localExtraStart, dataStart));
    const compressedData = Buffer.from(buf.subarray(dataStart, dataEnd));

    entries.push({
      name,
      nameBuf,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      dosTime,
      dosDate,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      diskNumberStart,
      internalAttrs,
      externalAttrs,
      localHeaderOffset,
      localExtra,
      cdExtra,
      comment,
      compressedData,
    });
  }

  return entries;
}

/**
 * Inflates or returns the uncompressed bytes of a parsed PKZIP entry (verifying CRC-32).
 */
export function readZipEntryBuffer(entry: ParsedZipEntry): Buffer {
  let content: Buffer;
  if (entry.method === 0) {
    content = Buffer.from(entry.compressedData);
  } else if (entry.method === 8) {
    content = zlib.inflateRawSync(entry.compressedData);
  } else {
    throw new Error(`Unsupported PKZIP compression method ${entry.method} for "${entry.name}"`);
  }
  if (content.length !== entry.uncompressedSize) {
    throw new Error(
      `PKZIP size mismatch for "${entry.name}": expected ${entry.uncompressedSize}, got ${content.length}`,
    );
  }
  if (crc32(content) !== entry.crc32) {
    throw new Error(`PKZIP CRC-32 mismatch for "${entry.name}"`);
  }
  return content;
}

function buildEntryFromBuffer(entryName: string, contentBuf: Buffer, mtime: Date): ParsedZipEntry {
  const normalizedName = normalizeZipEntryName(entryName);
  const nameBuf = Buffer.from(normalizedName, 'utf8');
  const uncompressed = Buffer.isBuffer(contentBuf) ? contentBuf : Buffer.from(contentBuf);
  const checksum = crc32(uncompressed);
  const deflated = zlib.deflateRawSync(uncompressed, { level: 9 });

  const useDeflate = deflated.length < uncompressed.length;
  const method = useDeflate ? 8 : 0;
  const compressedData = useDeflate ? deflated : Buffer.from(uncompressed);
  const { dosTime, dosDate } = toDosDateTime(mtime);

  return {
    name: normalizedName,
    nameBuf,
    versionMadeBy: (3 << 8) | 20, // Unix + PKZIP 2.0
    versionNeeded: 20,
    flags: 0x0800, // UTF-8 filename encoding
    method,
    dosTime,
    dosDate,
    crc32: checksum,
    compressedSize: compressedData.length,
    uncompressedSize: uncompressed.length,
    diskNumberStart: 0,
    internalAttrs: 0,
    externalAttrs: (0o100644 << 16) >>> 0,
    localHeaderOffset: 0,
    localExtra: Buffer.alloc(0),
    cdExtra: Buffer.alloc(0),
    comment: Buffer.alloc(0),
    compressedData,
  };
}

function serializeZipEntries(entries: ParsedZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    // Clear bit 3 (data descriptor) because exact CRC-32 & sizes are written directly in headers.
    const safeFlags = entry.flags & ~0x0008;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(entry.versionNeeded, 4);
    localHeader.writeUInt16LE(safeFlags, 6);
    localHeader.writeUInt16LE(entry.method, 8);
    localHeader.writeUInt16LE(entry.dosTime, 10);
    localHeader.writeUInt16LE(entry.dosDate, 12);
    localHeader.writeUInt32LE(entry.crc32, 14);
    localHeader.writeUInt32LE(entry.compressedSize, 18);
    localHeader.writeUInt32LE(entry.uncompressedSize, 22);
    localHeader.writeUInt16LE(entry.nameBuf.length, 26);
    localHeader.writeUInt16LE(entry.localExtra.length, 28);

    localParts.push(localHeader, entry.nameBuf, entry.localExtra, entry.compressedData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(entry.versionMadeBy, 4);
    centralHeader.writeUInt16LE(entry.versionNeeded, 6);
    centralHeader.writeUInt16LE(safeFlags, 8);
    centralHeader.writeUInt16LE(entry.method, 10);
    centralHeader.writeUInt16LE(entry.dosTime, 12);
    centralHeader.writeUInt16LE(entry.dosDate, 14);
    centralHeader.writeUInt32LE(entry.crc32, 16);
    centralHeader.writeUInt32LE(entry.compressedSize, 20);
    centralHeader.writeUInt32LE(entry.uncompressedSize, 24);
    centralHeader.writeUInt16LE(entry.nameBuf.length, 28);
    centralHeader.writeUInt16LE(entry.cdExtra.length, 30);
    centralHeader.writeUInt16LE(entry.comment.length, 32);
    centralHeader.writeUInt16LE(entry.diskNumberStart, 34);
    centralHeader.writeUInt16LE(entry.internalAttrs, 36);
    centralHeader.writeUInt32LE(entry.externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, entry.nameBuf, entry.cdExtra, entry.comment);
    offset +=
      localHeader.length +
      entry.nameBuf.length +
      entry.localExtra.length +
      entry.compressedData.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function extractExtensionVersionFromEntries(entries: ParsedZipEntry[]): string | null {
  const pkgEntry = entries.find(
    (entry) =>
      entry.name.replace(/\\/g, '/').replace(/^\/+/, '') === VSIX_PACKAGE_JSON_ENTRY_NAME,
  );
  if (!pkgEntry) return null;
  try {
    const raw = readZipEntryBuffer(pkgEntry).toString('utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed?.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
    return null;
  } catch {
    return null;
  }
}

function upsertZipEntryInParsed(
  existingEntries: ParsedZipEntry[],
  entryName: string,
  contentBuf: Buffer,
  mtime: Date = FIXED_STAMP_MTIME,
): Buffer {
  const normalizedName = normalizeZipEntryName(entryName);
  const replacement = buildEntryFromBuffer(normalizedName, contentBuf, mtime);

  const nextEntries: ParsedZipEntry[] = [];
  let replaced = false;
  for (const entry of existingEntries) {
    if (entry.name === normalizedName) {
      if (!replaced) {
        nextEntries.push(replacement);
        replaced = true;
      }
      continue;
    }
    nextEntries.push(entry);
  }
  if (!replaced) {
    nextEntries.push(replacement);
  }

  return serializeZipEntries(nextEntries);
}

/**
 * Replaces `entryName` in `baseZipBuf` if already present (deduplicating any prior copies),
 * or appends it at the end, rebuilding local headers, central directory, and EOCD cleanly.
 */
export function upsertZipEntry(
  baseZipBuf: Buffer,
  entryName: string,
  contentBuf: Buffer,
  mtime: Date = FIXED_STAMP_MTIME,
): Buffer {
  const existingEntries = parseZipEntries(baseZipBuf);
  return upsertZipEntryInParsed(existingEntries, entryName, contentBuf, mtime);
}

/**
 * Stamps `extension/defaults.json` into a base `.vsix` PKZIP buffer with deterministic JSON
 * formatting and fixed mtime (`2026-01-01T00:00:00Z`) so SHA-256 is 100% deterministic.
 * Always enforces `requirePinnedHost: true` when `trustedBrokerHosts` is non-empty and
 * records `extensionBuildHash` (first 16 hex chars of the unstamped base VSIX SHA-256)
 * so in-IDE auto-updates detect same-version rebuilds without looping.
 */
export function stampVsixWithDefaults(
  baseVsixBuf: Buffer,
  defaults: VsixRuntimeDefaultsInput,
): StampedVsixPayload {
  const existingEntries = parseZipEntries(baseVsixBuf);
  const extensionVersion = extractExtensionVersionFromEntries(existingEntries);
  const baseVsixSha256 = sha256Hex(baseVsixBuf);
  const trustedBrokerHosts = Array.isArray(defaults.trustedBrokerHosts)
    ? defaults.trustedBrokerHosts.map((h) => String(h).trim()).filter(Boolean)
    : [];
  const requirePinnedHost =
    trustedBrokerHosts.length > 0 ? true : Boolean(defaults.requirePinnedHost);
  const extensionBuildHash =
    typeof defaults.extensionBuildHash === 'string' && defaults.extensionBuildHash.trim().length > 0
      ? defaults.extensionBuildHash.trim()
      : baseVsixSha256.slice(0, 16);

  const normalizedDefaults: VsixRuntimeDefaults = {
    defaultPortalUrl: String(defaults.defaultPortalUrl ?? '').trim(),
    defaultBrokerUrl: String(defaults.defaultBrokerUrl ?? '').trim(),
    defaultGatewayUrl: String(defaults.defaultGatewayUrl ?? '').trim(),
    trustedBrokerHosts,
    preconfiguredHost: String(defaults.preconfiguredHost ?? '').trim(),
    requirePinnedHost,
    extensionBuildHash,
  };
  const jsonBuf = Buffer.from(`${JSON.stringify(normalizedDefaults, null, 2)}\n`, 'utf8');
  const stampedBuf = upsertZipEntryInParsed(
    existingEntries,
    VSIX_DEFAULTS_ENTRY_NAME,
    jsonBuf,
    FIXED_STAMP_MTIME,
  );
  return {
    buffer: stampedBuf,
    sha256: sha256Hex(stampedBuf),
    sizeBytes: stampedBuf.length,
    baseVsixSha256,
    extensionBuildHash,
    extensionVersion,
  };
}

const stampedVsixCache = new Map<string, StampedVsixResult>();

export function clearStampedVsixCache(): void {
  stampedVsixCache.clear();
}

/**
 * Loads and (when `defaults` is non-null and the on-disk archive is a valid PKZIP) stamps a
 * `.vsix` file asynchronously, caching up to 8 results in an LRU Map keyed by
 * `(vsixPath, stat.mtimeMs, stat.size, JSON.stringify(defaults))`.
 */
export async function getCachedStampedVsix(
  vsixPath: string,
  stat: fs.Stats,
  defaults: VsixRuntimeDefaultsInput | null,
): Promise<StampedVsixResult> {
  const cacheKey = `${vsixPath}\0${stat.mtimeMs}\0${stat.size}\0${JSON.stringify(defaults)}`;
  const existing = stampedVsixCache.get(cacheKey);
  if (existing) {
    // LRU touch
    stampedVsixCache.delete(cacheKey);
    stampedVsixCache.set(cacheKey, existing);
    return existing;
  }

  const baseBuf = await fs.promises.readFile(vsixPath);
  const baseVsixSha256 = sha256Hex(baseBuf);
  const defaultBuildHash = baseVsixSha256.slice(0, 16);
  let computed: StampedVsixResult;
  if (defaults) {
    try {
      const stamped = stampVsixWithDefaults(baseBuf, defaults);
      computed = {
        ...stamped,
        stamped: true,
        preconfiguredHost: defaults.preconfiguredHost || null,
      };
    } catch {
      // Graceful fallback when an on-disk fixture is not a valid PKZIP archive.
      computed = {
        buffer: baseBuf,
        sha256: baseVsixSha256,
        sizeBytes: baseBuf.length,
        baseVsixSha256,
        extensionBuildHash: defaultBuildHash,
        extensionVersion: null,
        stamped: false,
        preconfiguredHost: null,
      };
    }
  } else {
    let extensionVersion: string | null = null;
    try {
      extensionVersion = extractExtensionVersionFromEntries(parseZipEntries(baseBuf));
    } catch {
      extensionVersion = null;
    }
    computed = {
      buffer: baseBuf,
      sha256: baseVsixSha256,
      sizeBytes: baseBuf.length,
      baseVsixSha256,
      extensionBuildHash: defaultBuildHash,
      extensionVersion,
      stamped: false,
      preconfiguredHost: null,
    };
  }

  if (stampedVsixCache.size >= MAX_STAMPED_VSIX_CACHE_ENTRIES) {
    const oldestKey = stampedVsixCache.keys().next().value;
    if (oldestKey !== undefined) {
      stampedVsixCache.delete(oldestKey);
    }
  }
  stampedVsixCache.set(cacheKey, computed);
  return computed;
}
