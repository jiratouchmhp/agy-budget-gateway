'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  isTrustedHost,
  normalizeTrustedBrokerHosts,
  validateTrustedExternalUrl,
} = require('./uriValidator');
const { BRAND_NAME } = require('./brand');
const { withRefreshFileLock } = require('./jsonFiles');
const { createOutboundRequest } = require('./netTransport');

// Injected at build time via `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64` in `scripts/build_vsix.mjs`.
// When empty/unset, `autoUpdate` stays clamped to `"notify"` and unsigned installs fail closed.
const PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 = '';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_CHECKSUMS_BYTES = 1 * 1024 * 1024; // 1 MiB safety cap for SHA256SUMS
const MAX_SIGNATURE_BYTES = 16 * 1024; // 16 KiB safety cap for detached Ed25519 signature
const UPDATE_JITTER_RATIO = 0.2; // ±20% jitter on scheduled update checks
const INSTALL_LOCK_TIMEOUT_MS = 15 * 1000;
const INSTALL_LOCK_STALE_MS = 5 * 60 * 1000;

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const DEFAULT_EXPECTED_PUBLISHER = 'antigravity-gateway';
const DEFAULT_EXPECTED_NAME = 'agy-connect';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_JSON_ENTRY_BYTES = 4 * 1024 * 1024; // 4 MiB safety cap for ZIP JSON entries
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024; // 1 MiB safety cap for manifest JSON
const MAX_VSIX_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap for downloaded VSIX
const MAX_TRUSTED_REDIRECTS = 2;
const DEFAULT_MANIFEST_TIMEOUT_MS = 10 * 1000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 10 * 1000;
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

class AutoUpdateError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'AutoUpdateError';
    this.code = code;
  }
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
 * Computes unsigned IEEE 802.3 CRC-32 checksum for PKZIP entry validation.
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Parses a SemVer 2.0.0 string (supporting optional leading `v`/`V`, pre-release tags,
 * and `+build` metadata).
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[] } | null}
 */
function parseSemver(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return null;
  const noV = cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned.slice(1) : cleaned;
  const noBuild = noV.split('+')[0];
  const dashIdx = noBuild.indexOf('-');
  const coreStr = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
  const preStr = dashIdx >= 0 ? noBuild.slice(dashIdx + 1).trim() : '';
  const parts = coreStr.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const nums = [0, 0, 0];
  for (let i = 0; i < parts.length; i += 1) {
    if (!/^\d+$/.test(parts[i])) return null;
    nums[i] = Number.parseInt(parts[i], 10);
  }
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: preStr ? preStr.split('.') : [],
  };
}

/**
 * Compares two SemVer 2.0.0 strings. Returns `-1` if `a < b`, `0` if `a === b`, `+1` if `a > b`.
 * Handles `1.2.0`, `v1.2.0`, build metadata, and pre-release tags cleanly.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const na = String(a || '').trim().replace(/^[vV]/, '');
    const nb = String(b || '').trim().replace(/^[vV]/, '');
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const diff = Number.parseInt(ia, 10) - Number.parseInt(ib, 10);
      return diff < 0 ? -1 : 1;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluates whether a remote manifest version/build hash warrants offering or installing an update.
 *
 * @param {{
 *   currentVersion: string,
 *   currentBuildHash?: string | null,
 *   remoteVersion?: string | null,
 *   remoteBuildHash?: string | null,
 *   minClientVersion?: string | null
 * }} params
 * @returns {{
 *   available: boolean,
 *   mandatory: boolean,
 *   reason: 'below_min_client_version' | 'newer_version' | 'newer_build_hash' | 'up_to_date',
 *   targetVersion: string | null,
 *   targetBuildHash: string | null
 * }}
 */
function shouldOfferUpdate({
  currentVersion,
  currentBuildHash = null,
  remoteVersion = null,
  remoteBuildHash = null,
  minClientVersion = null,
} = {}) {
  const curVer = String(currentVersion || '').trim();
  const curHash =
    typeof currentBuildHash === 'string' && currentBuildHash.trim()
      ? currentBuildHash.trim()
      : null;
  const remVer =
    typeof remoteVersion === 'string' && remoteVersion.trim() ? remoteVersion.trim() : null;
  const remHash =
    typeof remoteBuildHash === 'string' && remoteBuildHash.trim()
      ? remoteBuildHash.trim()
      : null;
  const minVer =
    typeof minClientVersion === 'string' && minClientVersion.trim()
      ? minClientVersion.trim()
      : null;

  const mandatory = Boolean(minVer && curVer && compareSemver(curVer, minVer) < 0);
  const newerVersion = Boolean(remVer && curVer && compareSemver(remVer, curVer) > 0);
  const sameVersionNewerBuild = Boolean(
    remVer &&
      curVer &&
      compareSemver(remVer, curVer) === 0 &&
      curHash &&
      remHash &&
      /^\d+$/.test(curHash) &&
      /^\d+$/.test(remHash) &&
      BigInt(remHash) > BigInt(curHash),
  );
  const serverBehindMinVersion = Boolean(
    mandatory &&
      (!remVer ||
        compareSemver(remVer, minVer) < 0 ||
        (compareSemver(remVer, curVer) === 0 && !sameVersionNewerBuild)),
  );
  const available = !serverBehindMinVersion && (mandatory || newerVersion || sameVersionNewerBuild);

  let reason = 'up_to_date';
  if (serverBehindMinVersion) {
    reason = 'server_below_min_client_version';
  } else if (mandatory) {
    reason = 'below_min_client_version';
  } else if (newerVersion) {
    reason = 'newer_version';
  } else if (sameVersionNewerBuild) {
    reason = 'newer_build_hash';
  }

  return {
    available,
    mandatory,
    serverBehindMinVersion,
    reason,
    targetVersion: remVer || minVer || curVer || null,
    targetBuildHash: remHash || null,
  };
}

/**
 * Pure-Node PKZIP EOCD + Central Directory reader with `zlib.inflateRawSync` and strict
 * IEEE 802.3 CRC-32 & uncompressed size verification. Reads and parses a single JSON entry
 * from a `.vsix` archive buffer without shelling out to any external unzip binary.
 *
 * Returns `null` when the archive is valid but `entryName` does not exist inside it.
 * Throws `AutoUpdateError(..., 'INVALID_VSIX_ARCHIVE')` on corrupt archives, CRC mismatches,
 * unsupported compression methods, or invalid JSON.
 *
 * @param {Buffer} vsixBuffer
 * @param {string} entryName
 * @returns {any | null}
 */
function parseZipJsonEntry(vsixBuffer, entryName) {
  if (!Buffer.isBuffer(vsixBuffer) || vsixBuffer.length < 22) {
    throw new AutoUpdateError('Invalid VSIX archive: buffer is too small', 'INVALID_VSIX_ARCHIVE');
  }
  const targetName = String(entryName || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!targetName || targetName.includes('\0')) {
    throw new AutoUpdateError(`Invalid ZIP entry name "${entryName}"`, 'INVALID_VSIX_ARCHIVE');
  }

  let eocdPos = -1;
  const minPos = Math.max(0, vsixBuffer.length - 65557);
  for (let i = vsixBuffer.length - 22; i >= minPos; i -= 1) {
    if (vsixBuffer.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = vsixBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === vsixBuffer.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new AutoUpdateError(
      'Invalid VSIX archive: End of Central Directory record not found',
      'INVALID_VSIX_ARCHIVE',
    );
  }

  const diskNumber = vsixBuffer.readUInt16LE(eocdPos + 4);
  const cdDisk = vsixBuffer.readUInt16LE(eocdPos + 6);
  const totalEntries = vsixBuffer.readUInt16LE(eocdPos + 10);
  const cdSize = vsixBuffer.readUInt32LE(eocdPos + 12);
  const cdOffset = vsixBuffer.readUInt32LE(eocdPos + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new AutoUpdateError(
      'Invalid VSIX archive: multi-disk PKZIP archives are not supported',
      'INVALID_VSIX_ARCHIVE',
    );
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new AutoUpdateError(
      'Invalid VSIX archive: ZIP64 archives are not supported',
      'INVALID_VSIX_ARCHIVE',
    );
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new AutoUpdateError(
      'Invalid VSIX archive: Central Directory exceeds archive bounds',
      'INVALID_VSIX_ARCHIVE',
    );
  }

  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let matched = null;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (ptr + 46 > cdEnd || vsixBuffer.readUInt32LE(ptr) !== CENTRAL_DIR_HEADER_SIG) {
      throw new AutoUpdateError(
        `Invalid VSIX archive: corrupt Central Directory header at entry ${idx}`,
        'INVALID_VSIX_ARCHIVE',
      );
    }

    const method = vsixBuffer.readUInt16LE(ptr + 10);
    const expectedCrc = vsixBuffer.readUInt32LE(ptr + 16);
    const compressedSize = vsixBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = vsixBuffer.readUInt32LE(ptr + 24);
    const nameLen = vsixBuffer.readUInt16LE(ptr + 28);
    const extraLen = vsixBuffer.readUInt16LE(ptr + 30);
    const commentLen = vsixBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = vsixBuffer.readUInt32LE(ptr + 42);

    const headerEnd = ptr + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw new AutoUpdateError(
        `Invalid VSIX archive: truncated Central Directory entry ${idx}`,
        'INVALID_VSIX_ARCHIVE',
      );
    }

    const name = vsixBuffer
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString('utf8')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    ptr = headerEnd;

    if (name === targetName) {
      if (matched) {
        throw new AutoUpdateError(
          `Invalid VSIX archive: duplicate ZIP entry "${targetName}"`,
          'INVALID_VSIX_ARCHIVE',
        );
      }
      matched = {
        method,
        expectedCrc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      };
    }
  }

  if (!matched) {
    return null;
  }

  if (matched.uncompressedSize > MAX_JSON_ENTRY_BYTES) {
    throw new AutoUpdateError(
      `VSIX entry "${targetName}" exceeds maximum safe JSON size`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  if (
    matched.localHeaderOffset + 30 > vsixBuffer.length ||
    vsixBuffer.readUInt32LE(matched.localHeaderOffset) !== LOCAL_FILE_HEADER_SIG
  ) {
    throw new AutoUpdateError(
      `Invalid VSIX archive: bad local file header for "${targetName}"`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  const lNameLen = vsixBuffer.readUInt16LE(matched.localHeaderOffset + 26);
  const lExtraLen = vsixBuffer.readUInt16LE(matched.localHeaderOffset + 28);
  const dataStart = matched.localHeaderOffset + 30 + lNameLen + lExtraLen;
  const dataEnd = dataStart + matched.compressedSize;
  if (dataEnd > cdOffset) {
    throw new AutoUpdateError(
      `Invalid VSIX archive: entry "${targetName}" data exceeds archive bounds`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  const compressed = vsixBuffer.subarray(dataStart, dataEnd);
  let content;
  if (matched.method === 0) {
    content = Buffer.from(compressed);
  } else if (matched.method === 8) {
    try {
      content = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_JSON_ENTRY_BYTES });
    } catch (err) {
      throw new AutoUpdateError(
        `Invalid VSIX archive: failed to inflate "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
        'INVALID_VSIX_ARCHIVE',
      );
    }
  } else {
    throw new AutoUpdateError(
      `Invalid VSIX archive: unsupported compression method ${matched.method} for "${targetName}"`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  if (content.length !== matched.uncompressedSize) {
    throw new AutoUpdateError(
      `Invalid VSIX archive: uncompressed size mismatch for "${targetName}"`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  if (crc32(content) !== matched.expectedCrc) {
    throw new AutoUpdateError(
      `Invalid VSIX archive: CRC-32 mismatch for "${targetName}"`,
      'INVALID_VSIX_ARCHIVE',
    );
  }

  try {
    return JSON.parse(content.toString('utf8'));
  } catch (err) {
    throw new AutoUpdateError(
      `Invalid VSIX archive: malformed JSON in "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
      'INVALID_VSIX_ARCHIVE',
    );
  }
}

/**
 * Checks whether a single host rule inside an incoming `.vsix` `defaults.json` is strictly
 * authorized by the currently pinned `requiredTrustedHosts` policy.
 * - Exact equality matches both exact hosts (`portal.acme.example`) and identical wildcards (`*.acme.example`).
 * - Exact hostnames may also match a required wildcard rule (strict narrowing).
 * - Narrower wildcards (`*.sub.acme.example`) match a broader required wildcard (`*.acme.example`).
 * - Broadening an exact pin into a wildcard or introducing any untrusted host is strictly rejected.
 *
 * @param {string} candidateRule
 * @param {string[]} requiredRules
 * @returns {boolean}
 */
function isHostRuleAuthorizedByPolicy(candidateRule, requiredRules) {
  const normCandidate = String(candidateRule || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (!normCandidate) return false;

  const normRequired = requiredRules
    .map((r) => String(r || '').trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  if (normRequired.length === 0) return false;

  if (normRequired.includes(normCandidate)) {
    return true;
  }

  if (normCandidate.startsWith('*.')) {
    const suffix = normCandidate.slice(2);
    if (!suffix || suffix.includes('*') || suffix.startsWith('.')) {
      return false;
    }
    return isTrustedHost(suffix, normRequired);
  }

  if (normCandidate.includes('*')) {
    return false;
  }

  return isTrustedHost(normCandidate, normRequired);
}

/**
 * Parses a base64-encoded Ed25519 public key (either 32-byte raw or 44-byte SPKI DER).
 * @param {string} keyB64
 * @returns {crypto.KeyObject}
 */
function parseEd25519PublicKey(keyB64) {
  const cleaned = typeof keyB64 === 'string' ? keyB64.trim() : '';
  if (!cleaned) {
    throw new AutoUpdateError(
      'No pinned Ed25519 update signing public key is configured (automatic installs disabled)',
      'SIGNATURE_KEY_MISSING',
    );
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padded =
    normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4));
  let raw;
  try {
    raw = Buffer.from(padded, 'base64');
  } catch {
    throw new AutoUpdateError('Pinned Ed25519 public key is not valid base64', 'SIGNATURE_KEY_INVALID');
  }
  const spkiDer = raw.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, raw]) : raw;
  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  } catch {
    throw new AutoUpdateError('Pinned update signing public key is invalid', 'SIGNATURE_KEY_INVALID');
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new AutoUpdateError('Pinned update signing public key must be Ed25519', 'SIGNATURE_KEY_INVALID');
  }
  return keyObj;
}

/**
 * Parses `SHA256SUMS` / `checksums.txt` lines (`<64-hex>  <filename>` or `<64-hex> *<filename>`).
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseChecksumsFile(text) {
  const entries = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim();
    if (!rawName) continue;
    entries.set(rawName, hash);
    const base = path.posix.basename(rawName.replace(/\\/g, '/'));
    if (base && !entries.has(base)) {
      entries.set(base, hash);
    }
  }
  return entries;
}

function decodeEd25519Signature(signatureBuffer) {
  const buf = Buffer.isBuffer(signatureBuffer)
    ? signatureBuffer
    : typeof signatureBuffer === 'string'
      ? Buffer.from(signatureBuffer, 'utf8')
      : null;
  if (!buf || buf.length === 0) return null;
  if (buf.length === 64) return buf;
  const text = buf.toString('utf8').trim();
  if (/^[A-Za-z0-9+/=_-]+$/.test(text)) {
    const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
    const padded =
      normalized.length % 4 === 0
        ? normalized
        : normalized + '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length === 64) return decoded;
  }
  return null;
}

/**
 * Verifies a detached Ed25519 signature over raw `SHA256SUMS` bytes and confirms
 * `expectedSha256` appears in the signed checksums file for one of `expectedFilenames`.
 */
function verifyChecksumsSignature({
  checksumsBuffer,
  signatureBuffer,
  pinnedPublicKeyB64,
  expectedFilenames = ['agy-connect.vsix', 'extension.vsix'],
  expectedSha256,
}) {
  const pubKey = parseEd25519PublicKey(pinnedPublicKeyB64);
  if (!Buffer.isBuffer(checksumsBuffer) || checksumsBuffer.length === 0) {
    throw new AutoUpdateError('Signed SHA256SUMS payload is missing or empty', 'SIGNATURE_MISSING');
  }
  const rawSig = decodeEd25519Signature(signatureBuffer);
  if (!rawSig) {
    throw new AutoUpdateError(
      'Detached Ed25519 signature is missing or malformed (expected 64-byte raw or base64 signature)',
      'SIGNATURE_INVALID',
    );
  }
  let valid = false;
  try {
    valid = crypto.verify(null, checksumsBuffer, pubKey, rawSig);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AutoUpdateError(
      'Ed25519 signature verification failed for SHA256SUMS',
      'SIGNATURE_INVALID',
    );
  }

  const normalizedExpected =
    typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    throw new AutoUpdateError(
      'Expected SHA-256 checksum is missing or invalid',
      'CHECKSUM_MISMATCH',
    );
  }

  const checksums = parseChecksumsFile(checksumsBuffer.toString('utf8'));
  const names = (Array.isArray(expectedFilenames) ? expectedFilenames : [expectedFilenames])
    .filter((n) => typeof n === 'string' && n.trim())
    .map((n) => n.trim());

  let matchedHash = null;
  let matchedName = null;
  for (const name of names) {
    if (checksums.has(name)) {
      matchedHash = checksums.get(name);
      matchedName = name;
      break;
    }
  }
  if (!matchedHash) {
    throw new AutoUpdateError(
      `Signed SHA256SUMS does not contain an entry for ${names[0] || 'agy-connect.vsix'}`,
      'CHECKSUM_NOT_SIGNED',
    );
  }
  if (
    !crypto.timingSafeEqual(Buffer.from(matchedHash, 'hex'), Buffer.from(normalizedExpected, 'hex'))
  ) {
    throw new AutoUpdateError(
      `VSIX checksum does not match signed SHA256SUMS entry for ${matchedName}`,
      'CHECKSUM_MISMATCH',
    );
  }
  return { verified: true, filename: matchedName, sha256: matchedHash };
}

function applyUpdateJitter(delayMs, randomFn = Math.random, ratio = UPDATE_JITTER_RATIO) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  const rRaw = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  const r = Number.isFinite(rRaw) ? Math.max(0, Math.min(0.999999999, rRaw)) : 0.5;
  const factor = 1 - ratio + r * ratio * 2;
  return Math.max(1, Math.round(delayMs * factor));
}

/**
 * Cryptographically and structurally verifies a downloaded `.vsix` buffer before installation:
 * 1. Validates 64-hex `expectedSha256` and compares SHA-256 via `crypto.timingSafeEqual` (`CHECKSUM_MISMATCH`).
 * 2. Reads `extension/package.json` and verifies publisher & extension name (`PACKAGE_IDENTITY_MISMATCH`).
 * 3. When `expectedVersion` is provided, asserts internal version matches (`PACKAGE_VERSION_MISMATCH`).
 *    When `currentVersion` is provided, asserts internal version is strictly newer (`PACKAGE_VERSION_DOWNGRADE`).
 * 4. When host pinning is active (`requirePinnedHost === true` or `requiredTrustedHosts.length > 0`),
 *    reads `extension/defaults.json` and verifies `defaults.requirePinnedHost === true` AND every
 *    host in `defaults.trustedBrokerHosts` matches `requiredTrustedHosts` (`PACKAGE_PINNING_DOWNGRADE`).
 *    Automatic download-host rotation (`allowTrustedHostRotation`) is intentionally NOT permitted.
 *    When `allowImmutableWithoutDefaults === true` (Ed25519-verified immutable VSIX paired with
 *    OS-managed `managed_extension_settings.json`), an absent `defaults.json` is accepted.
 */
function verifyVsixPackageIntegrity(vsixBuffer, options = {}) {
  const {
    expectedSha256,
    expectedPublisher = DEFAULT_EXPECTED_PUBLISHER,
    expectedName = DEFAULT_EXPECTED_NAME,
    expectedVersion = null,
    currentVersion = null,
    requiredTrustedHosts = [],
    requirePinnedHost = false,
    allowImmutableWithoutDefaults = false,
  } = options;

  if (!Buffer.isBuffer(vsixBuffer) || vsixBuffer.length === 0) {
    throw new AutoUpdateError('Downloaded VSIX payload is empty', 'INVALID_VSIX_ARCHIVE');
  }

  const normalizedExpected =
    typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    throw new AutoUpdateError(
      'Expected SHA-256 checksum is missing or invalid (expected 64 lowercase hex characters)',
      'CHECKSUM_MISMATCH',
    );
  }

  const actualSha256 = crypto.createHash('sha256').update(vsixBuffer).digest('hex');
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  const actualBuf = Buffer.from(actualSha256, 'hex');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AutoUpdateError(
      `VSIX SHA-256 checksum mismatch (expected ${normalizedExpected.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…)`,
      'CHECKSUM_MISMATCH',
    );
  }

  const pkg = parseZipJsonEntry(vsixBuffer, 'extension/package.json');
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new AutoUpdateError(
      'VSIX package is missing extension/package.json',
      'PACKAGE_IDENTITY_MISMATCH',
    );
  }

  const actualPublisher = typeof pkg.publisher === 'string' ? pkg.publisher.trim() : '';
  const actualName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
  const actualVersion = typeof pkg.version === 'string' ? pkg.version.trim() : '';

  if (actualPublisher !== expectedPublisher || actualName !== expectedName || !actualVersion) {
    throw new AutoUpdateError(
      `VSIX package identity mismatch (expected ${expectedPublisher}.${expectedName}, got ${actualPublisher || '?'}.${actualName || '?'})`,
      'PACKAGE_IDENTITY_MISMATCH',
    );
  }

  if (typeof expectedVersion === 'string' && expectedVersion.trim()) {
    const cleanExpectedVer = expectedVersion.trim().replace(/^[vV]/, '');
    const cleanActualVer = actualVersion.replace(/^[vV]/, '');
    if (cleanActualVer !== cleanExpectedVer || compareSemver(actualVersion, expectedVersion) !== 0) {
      throw new AutoUpdateError(
        `VSIX internal version mismatch (expected ${cleanExpectedVer}, got ${cleanActualVer})`,
        'PACKAGE_VERSION_MISMATCH',
      );
    }
  }

  if (typeof currentVersion === 'string' && currentVersion.trim()) {
    if (compareSemver(actualVersion, currentVersion) <= 0) {
      throw new AutoUpdateError(
        `VSIX update rejected: package version ${actualVersion} is not strictly newer than current version ${currentVersion}`,
        'PACKAGE_VERSION_DOWNGRADE',
      );
    }
  }

  const defaults = parseZipJsonEntry(vsixBuffer, 'extension/defaults.json');
  const cleanedRequired = normalizeTrustedBrokerHosts(requiredTrustedHosts);
  const mustEnforcePinning = requirePinnedHost === true || cleanedRequired.length > 0;

  if (mustEnforcePinning) {
    if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
      if (!allowImmutableWithoutDefaults) {
        throw new AutoUpdateError(
          'VSIX update rejected: missing extension/defaults.json under host-pinned policy',
          'PACKAGE_PINNING_DOWNGRADE',
        );
      }
    } else {
      if (defaults.requirePinnedHost !== true) {
        throw new AutoUpdateError(
          'VSIX update rejected: package attempts to downgrade or strip requirePinnedHost',
          'PACKAGE_PINNING_DOWNGRADE',
        );
      }
      const pkgTrusted = normalizeTrustedBrokerHosts(defaults.trustedBrokerHosts);
      if (pkgTrusted.length === 0) {
        throw new AutoUpdateError(
          'VSIX update rejected: package has empty trustedBrokerHosts under host-pinned policy',
          'PACKAGE_PINNING_DOWNGRADE',
        );
      }
      if (cleanedRequired.length > 0) {
        for (const hostRule of pkgTrusted) {
          if (!isHostRuleAuthorizedByPolicy(hostRule, cleanedRequired)) {
            throw new AutoUpdateError(
              `VSIX update rejected: package introduces untrusted host "${hostRule}" outside pinned policy`,
              'PACKAGE_PINNING_DOWNGRADE',
            );
          }
        }
      }
    }
  }

  const buildHash =
    defaults && typeof defaults.extensionBuildHash === 'string' && defaults.extensionBuildHash.trim()
      ? defaults.extensionBuildHash.trim()
      : null;

  return {
    sha256: actualSha256,
    version: actualVersion,
    buildHash,
    publisher: actualPublisher,
    name: actualName,
    defaults: defaults && typeof defaults === 'object' ? defaults : null,
  };
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Resolves the manifest endpoint URL from explicit `manifestUrl`, `brokerUrl`, or `gatewayUrl`.
 * - `https://gw.example/agy-broker` -> `https://gw.example/agy-broker/setup/manifest`
 * - `https://portal.example/api/v1/broker` -> `https://portal.example/api/v1/setup/manifest`
 * - `https://broker.example` -> `https://broker.example/setup/manifest`
 *
 * @param {{ brokerUrl?: string | null, gatewayUrl?: string | null, manifestUrl?: string | null }} [params={}]
 * @returns {string | null}
 */
function resolveUpdateManifestUrl({ brokerUrl = null, gatewayUrl = null, manifestUrl = null } = {}) {
  if (typeof manifestUrl === 'string' && manifestUrl.trim()) {
    return manifestUrl.trim();
  }
  const broker = typeof brokerUrl === 'string' ? brokerUrl.trim().replace(/\/+$/, '') : '';
  if (broker) {
    if (broker.endsWith('/agy-broker')) {
      return `${broker}/setup/manifest`;
    }
    if (broker.endsWith('/api/v1/broker')) {
      return `${broker.slice(0, -'/broker'.length)}/setup/manifest`;
    }
    return `${broker}/setup/manifest`;
  }
  const gw = typeof gatewayUrl === 'string' ? gatewayUrl.trim().replace(/\/+$/, '') : '';
  if (gw) {
    return `${gw}/agy-broker/setup/manifest`;
  }
  return null;
}

/**
 * Extracts extension update metadata from a `/setup/manifest` JSON response.
 * Supports both top-level (`extensionVersion`, `extensionBuildHash`, `minClientVersion`,
 * `vsixSha256`, `vsixDownloadUrl`) and `artifacts[]` (`kind: 'vsix'`) fields.
 *
 * @param {any} manifest
 * @param {string | null} [manifestUrl=null]
 */
function parseManifestUpdateInfo(manifest, manifestUrl = null) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new AutoUpdateError('Update manifest must be a JSON object', 'INVALID_MANIFEST');
  }

  const vsixArtifact = Array.isArray(manifest.artifacts)
    ? manifest.artifacts.find(
        (a) => a && typeof a === 'object' && (a.kind === 'vsix' || a.id === 'extension-vsix'),
      )
    : null;

  const remoteVersion = firstNonEmptyString(
    manifest.extensionVersion,
    vsixArtifact && vsixArtifact.version,
    manifest.latestVersion,
    manifest.version,
  );
  const remoteBuildHash = firstNonEmptyString(
    manifest.extensionBuildHash,
    vsixArtifact && vsixArtifact.buildHash,
  );
  const minClientVersion = firstNonEmptyString(
    manifest.minClientVersion,
    manifest.minSupportedVersion,
    manifest.minimumVersion,
  );
  const rawSha256 = firstNonEmptyString(manifest.vsixSha256, vsixArtifact && vsixArtifact.sha256);
  const expectedSha256 = rawSha256 ? rawSha256.toLowerCase() : null;

  const resolveRel = (raw) => {
    if (raw && manifestUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      try {
        return new URL(raw, manifestUrl).toString();
      } catch {
        return raw;
      }
    }
    return raw;
  };

  const downloadUrl = resolveRel(
    firstNonEmptyString(manifest.vsixDownloadUrl, vsixArtifact && vsixArtifact.downloadUrl),
  );
  const checksumsUrl = resolveRel(
    firstNonEmptyString(manifest.checksumsUrl, vsixArtifact && vsixArtifact.checksumsUrl),
  );
  const signatureUrl = resolveRel(
    firstNonEmptyString(
      manifest.checksumsSigUrl,
      manifest.checksumsSignatureUrl,
      manifest.signatureUrl,
      manifest.vsixSignatureUrl,
      vsixArtifact && vsixArtifact.signatureUrl,
      checksumsUrl ? `${checksumsUrl}.sig` : null,
    ),
  );
  const artifactFilename = firstNonEmptyString(
    vsixArtifact && vsixArtifact.filename,
    'agy-connect.vsix',
  );

  return {
    remoteVersion,
    remoteBuildHash,
    minClientVersion,
    expectedSha256,
    downloadUrl,
    checksumsUrl,
    signatureUrl,
    artifactFilename,
    vsixAvailable: vsixArtifact
      ? vsixArtifact.available !== false
      : Boolean(downloadUrl && expectedSha256),
  };
}

/**
 * Fetches JSON from a strictly validated manifest URL with zero untrusted redirects.
 */
function fetchTrustedBuffer(
  targetUrl,
  {
    fieldName,
    trustedBrokerHosts = [],
    requirePinnedHost = false,
    allowInsecureLocalhost = false,
    headers = {},
    timeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS,
    maxBytes = MAX_MANIFEST_BYTES,
    redirectsRemaining = MAX_TRUSTED_REDIRECTS,
  },
) {
  const validated = validateTrustedExternalUrl(targetUrl, fieldName, {
    trustedBrokerHosts,
    requirePinnedHost,
    allowInsecureLocalhost,
  });

  return new Promise((resolve, reject) => {
    const req = createOutboundRequest(
      validated.url,
      {
        method: 'GET',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const statusCode = res.statusCode || 0;

        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          res.resume();
          const location = res.headers && typeof res.headers.location === 'string'
            ? res.headers.location.trim()
            : '';
          if (!location || redirectsRemaining <= 0) {
            reject(
              new AutoUpdateError(
                `Refused redirect (${statusCode}) while fetching ${fieldName}`,
                'UNTRUSTED_REDIRECT',
              ),
            );
            return;
          }
          let resolvedRedirect;
          try {
            resolvedRedirect = new URL(location, validated.url).toString();
            validateTrustedExternalUrl(resolvedRedirect, fieldName, {
              trustedBrokerHosts,
              requirePinnedHost,
              allowInsecureLocalhost,
            });
          } catch (redirectErr) {
            reject(
              new AutoUpdateError(
                `Blocked untrusted redirect while fetching ${fieldName}: ${redirectErr instanceof Error ? redirectErr.message : String(redirectErr)}`,
                'UNTRUSTED_REDIRECT',
              ),
            );
            return;
          }
          fetchTrustedBuffer(resolvedRedirect, {
            fieldName,
            trustedBrokerHosts,
            requirePinnedHost,
            allowInsecureLocalhost,
            headers,
            timeoutMs,
            maxBytes,
            redirectsRemaining: redirectsRemaining - 1,
          }).then(resolve, reject);
          return;
        }

        const chunks = [];
        let total = 0;
        let overflowed = false;

        res.on('data', (chunk) => {
          if (overflowed) return;
          total += chunk.length;
          if (total > maxBytes) {
            overflowed = true;
            req.destroy();
            reject(
              new AutoUpdateError(
                `Response for ${fieldName} exceeded maximum allowed size (${maxBytes} bytes)`,
                'DOWNLOAD_FAILED',
              ),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (overflowed) return;
          resolve({
            statusCode,
            buffer: Buffer.concat(chunks),
            url: validated.url,
          });
        });

        res.on('error', (err) => {
          if (!overflowed) {
            reject(
              new AutoUpdateError(
                `Stream error downloading ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
                'DOWNLOAD_FAILED',
              ),
            );
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      reject(
        new AutoUpdateError(
          `Request for ${fieldName} timed out after ${timeoutMs}ms`,
          'DOWNLOAD_FAILED',
        ),
      );
    });
    req.on('error', (err) => {
      reject(
        new AutoUpdateError(
          `Network error fetching ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
          'DOWNLOAD_FAILED',
        ),
      );
    });
    req.end();
  });
}

/**
 * Downloads a `.vsix` package buffer after validating `downloadUrl` against `trustedBrokerHosts`
 * and blocking any untrusted or insecure HTTP redirects.
 */
async function downloadVsixBufferWithMeta(downloadUrl, options = {}) {
  const resp = await fetchTrustedBuffer(downloadUrl, {
    fieldName: 'downloadUrl',
    trustedBrokerHosts: options.trustedBrokerHosts || [],
    requirePinnedHost: Boolean(options.requirePinnedHost),
    allowInsecureLocalhost: Boolean(options.allowInsecureLocalhost),
    headers: {
      Accept: 'application/vsix, application/octet-stream, */*',
      ...(options.clientVersion ? { 'X-AGY-Client-Version': options.clientVersion } : {}),
    },
    timeoutMs: options.timeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS,
    maxBytes: options.maxBytes || MAX_VSIX_BYTES,
  });

  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new AutoUpdateError(
      `VSIX download failed with HTTP ${resp.statusCode}`,
      'DOWNLOAD_FAILED',
    );
  }
  return { buffer: resp.buffer, finalUrl: resp.url };
}

async function downloadVsixBuffer(downloadUrl, options = {}) {
  const { buffer } = await downloadVsixBufferWithMeta(downloadUrl, options);
  return buffer;
}

/**
 * Creates a stateful, cryptographically verified in-IDE `.vsix` Auto-Updater.
 *
 * @param {{
 *   currentVersion: string,
 *   currentBuildHash?: string | null,
 *   brokerUrl?: string | null,
 *   gatewayUrl?: string | null,
 *   manifestUrl?: string | null,
 *   trustedBrokerHosts?: string[],
 *   requirePinnedHost?: boolean,
 *   allowInsecureLocalhost?: boolean,
 *   autoUpdateMode?: 'auto' | 'notify' | 'off',
 *   expectedPublisher?: string,
 *   expectedName?: string,
 *   getConfig?: () => {
 *     brokerUrl?: string | null,
 *     gatewayUrl?: string | null,
 *     manifestUrl?: string | null,
 *     trustedBrokerHosts?: string[],
 *     requirePinnedHost?: boolean,
 *     allowInsecureLocalhost?: boolean,
 *     autoUpdateMode?: 'auto' | 'notify' | 'off',
 *     currentVersion?: string,
 *     currentBuildHash?: string | null
 *   },
 *   fetchManifest?: (manifestUrl: string) => Promise<any>,
 *   downloadVsix?: (downloadUrl: string) => Promise<Buffer>,
 *   installExtensionFn?: (vsixPath: string, verified: ReturnType<typeof verifyVsixPackageIntegrity>) => Promise<void>,
 *   onStateChange?: (state: Record<string, any>) => void,
 *   onInstalled?: (info: { version: string, buildHash: string | null, sha256: string, mandatory: boolean }) => void,
 *   logger?: { info?: (msg: string) => void, warn?: (msg: string) => void, error?: (msg: string) => void },
 *   nowFn?: () => number,
 *   manifestTimeoutMs?: number,
 *   downloadTimeoutMs?: number
 * }} options
 */
function createAutoUpdater(options = {}) {
  const expectedPublisher = options.expectedPublisher || DEFAULT_EXPECTED_PUBLISHER;
  const expectedName = options.expectedName || DEFAULT_EXPECTED_NAME;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
  const logger = options.logger || null;

  function log(level, msg) {
    if (!logger) return;
    if (level === 'ERROR' && typeof logger.error === 'function') {
      logger.error(msg);
    } else if (level === 'WARN' && typeof logger.warn === 'function') {
      logger.warn(msg);
    } else if (typeof logger.info === 'function') {
      logger.info(msg);
    }
  }

  function resolveRuntimeConfig() {
    const dyn = typeof options.getConfig === 'function' ? options.getConfig() || {} : {};
    const pinnedPublicKeyB64 = String(
      dyn.pinnedPublicKeyB64 !== undefined
        ? dyn.pinnedPublicKeyB64
        : options.pinnedPublicKeyB64 !== undefined
          ? options.pinnedPublicKeyB64
          : PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64,
    ).trim();
    const signingKeyConfigured = Boolean(pinnedPublicKeyB64);
    const rawMode = String(
      dyn.autoUpdateMode !== undefined
        ? dyn.autoUpdateMode
        : options.autoUpdateMode !== undefined
          ? options.autoUpdateMode
          : 'notify',
    )
      .trim()
      .toLowerCase();
    let autoUpdateMode = ['auto', 'notify', 'off'].includes(rawMode) ? rawMode : 'notify';
    // Fail closed: without a build-time pinned Ed25519 key, keep autoUpdate clamped to "notify".
    if (!signingKeyConfigured && autoUpdateMode === 'auto') {
      autoUpdateMode = 'notify';
    }
    const trustedBrokerHosts = normalizeTrustedBrokerHosts(
      dyn.trustedBrokerHosts !== undefined
        ? dyn.trustedBrokerHosts
        : options.trustedBrokerHosts || [],
    );
    const requirePinnedHost = Boolean(
      dyn.requirePinnedHost !== undefined ? dyn.requirePinnedHost : options.requirePinnedHost,
    );
    const allowInsecureLocalhost = Boolean(
      dyn.allowInsecureLocalhost !== undefined
        ? dyn.allowInsecureLocalhost
        : options.allowInsecureLocalhost,
    );
    const managedPolicyPinned = Boolean(
      dyn.managedPolicyPinned !== undefined ? dyn.managedPolicyPinned : options.managedPolicyPinned,
    );
    const currentVersion = String(
      dyn.currentVersion || options.currentVersion || '2.0.0',
    ).trim();
    const currentBuildHash =
      typeof (dyn.currentBuildHash !== undefined ? dyn.currentBuildHash : options.currentBuildHash) ===
        'string' &&
      String(dyn.currentBuildHash !== undefined ? dyn.currentBuildHash : options.currentBuildHash).trim()
        ? String(dyn.currentBuildHash !== undefined ? dyn.currentBuildHash : options.currentBuildHash).trim()
        : null;

    return {
      brokerUrl: dyn.brokerUrl !== undefined ? dyn.brokerUrl : options.brokerUrl || null,
      gatewayUrl: dyn.gatewayUrl !== undefined ? dyn.gatewayUrl : options.gatewayUrl || null,
      manifestUrl: dyn.manifestUrl !== undefined ? dyn.manifestUrl : options.manifestUrl || null,
      trustedBrokerHosts,
      requirePinnedHost,
      allowInsecureLocalhost,
      managedPolicyPinned,
      pinnedPublicKeyB64,
      signingKeyConfigured,
      autoUpdateMode,
      currentVersion,
      currentBuildHash,
    };
  }

  const initialCfg = resolveRuntimeConfig();
  let state = {
    status: 'idle',
    currentVersion: initialCfg.currentVersion,
    currentBuildHash: initialCfg.currentBuildHash,
    remoteVersion: null,
    remoteBuildHash: null,
    installedVersion: null,
    installedBuildHash: null,
    minClientVersion: null,
    mandatory: false,
    serverBehindMinVersion: false,
    reason: 'up_to_date',
    checkedAt: null,
    error: null,
    errorCode: null,
    manifestUrl: null,
    downloadUrl: null,
    checksumsUrl: null,
    signatureUrl: null,
    artifactFilename: 'agy-connect.vsix',
    expectedSha256: null,
    autoUpdateMode: initialCfg.autoUpdateMode,
    signingKeyConfigured: initialCfg.signingKeyConfigured,
    hostPinned: initialCfg.trustedBrokerHosts.length > 0,
    requirePinnedHost: initialCfg.requirePinnedHost,
  };

  let inFlightCheck = null;
  let inFlightInstall = null;
  let initialTimer = null;
  let intervalTimer = null;
  let disposed = false;

  function getState() {
    const cfg = resolveRuntimeConfig();
    return {
      ...state,
      currentVersion: cfg.currentVersion,
      currentBuildHash: cfg.currentBuildHash,
      autoUpdateMode: cfg.autoUpdateMode,
      signingKeyConfigured: cfg.signingKeyConfigured,
      hostPinned: cfg.trustedBrokerHosts.length > 0,
      requirePinnedHost: cfg.requirePinnedHost,
    };
  }

  function updateState(patch) {
    const cfg = resolveRuntimeConfig();
    state = {
      ...state,
      ...patch,
      currentVersion: cfg.currentVersion,
      currentBuildHash: cfg.currentBuildHash,
      autoUpdateMode: cfg.autoUpdateMode,
      signingKeyConfigured: cfg.signingKeyConfigured,
      hostPinned: cfg.trustedBrokerHosts.length > 0,
      requirePinnedHost: cfg.requirePinnedHost,
    };
    if (!disposed && typeof options.onStateChange === 'function') {
      try {
        options.onStateChange(getState());
      } catch {
        // Keep updater resilient if UI listener throws
      }
    }
    return getState();
  }

  function resolveInstallLockPath() {
    if (typeof options.installLockPath === 'string' && options.installLockPath.trim()) {
      return options.installLockPath.trim();
    }
    const homeDir =
      typeof options.homeDir === 'string' && options.homeDir.trim()
        ? options.homeDir.trim()
        : os.homedir();
    if (!homeDir) {
      throw new AutoUpdateError('Cannot determine home directory for install lock', 'INSTALL_LOCK_BUSY');
    }
    return path.join(homeDir, '.config', 'antigravity', 'vsix-install.lock');
  }

  function assertSameOriginIfUnpinned(candidateUrl, fieldName, cfg) {
    if (cfg.trustedBrokerHosts.length > 0 || !state.manifestUrl) return;
    try {
      const manifestOrigin = new URL(state.manifestUrl).origin;
      const candidateOrigin = new URL(candidateUrl).origin;
      if (manifestOrigin !== candidateOrigin) {
        throw new AutoUpdateError(
          `${fieldName} origin (${candidateOrigin}) does not match manifest origin (${manifestOrigin}) while trustedBrokerHosts is empty`,
          'UNTRUSTED_HOST',
        );
      }
    } catch (err) {
      if (err instanceof AutoUpdateError) throw err;
      throw new AutoUpdateError(`Invalid ${fieldName} URL`, 'DOWNLOAD_FAILED');
    }
  }

  async function fetchSignedAssetBuffer(assetUrl, fieldName, cfg, maxBytes) {
    const validated = validateTrustedExternalUrl(assetUrl, fieldName, {
      trustedBrokerHosts: cfg.trustedBrokerHosts,
      requirePinnedHost: cfg.requirePinnedHost,
      allowInsecureLocalhost: cfg.allowInsecureLocalhost,
    });
    assertSameOriginIfUnpinned(validated.url, fieldName, cfg);
    if (typeof options.fetchBuffer === 'function') {
      return options.fetchBuffer(validated.url, fieldName);
    }
    const resp = await fetchTrustedBuffer(validated.url, {
      fieldName,
      trustedBrokerHosts: cfg.trustedBrokerHosts,
      requirePinnedHost: cfg.requirePinnedHost,
      allowInsecureLocalhost: cfg.allowInsecureLocalhost,
      headers: {
        Accept: 'application/octet-stream, text/plain, */*',
        ...(cfg.currentVersion ? { 'X-AGY-Client-Version': cfg.currentVersion } : {}),
      },
      timeoutMs: options.manifestTimeoutMs || DEFAULT_MANIFEST_TIMEOUT_MS,
      maxBytes,
    });
    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      const err = new AutoUpdateError(
        `${fieldName} download failed with HTTP ${resp.statusCode}`,
        'SIGNATURE_MISSING',
      );
      err.statusCode = resp.statusCode;
      throw err;
    }
    return resp.buffer;
  }

  async function fetchAndVerifyDetachedSignature(cfg, finalDownloadUrl, targetSha256) {
    if (!cfg.pinnedPublicKeyB64) {
      throw new AutoUpdateError(
        'Unsigned update rejected: no pinned Ed25519 update signing public key is configured',
        'SIGNATURE_KEY_MISSING',
      );
    }
    const candidatePairs = [];
    if (state.checksumsUrl) {
      candidatePairs.push([
        state.checksumsUrl,
        state.signatureUrl || `${state.checksumsUrl}.sig`,
      ]);
    } else {
      candidatePairs.push([
        new URL('SHA256SUMS', finalDownloadUrl).toString(),
        new URL('SHA256SUMS.sig', finalDownloadUrl).toString(),
      ]);
      candidatePairs.push([
        new URL('checksums.txt', finalDownloadUrl).toString(),
        new URL('checksums.txt.sig', finalDownloadUrl).toString(),
      ]);
    }

    let lastFetchErr = null;
    for (let i = 0; i < candidatePairs.length; i += 1) {
      const [sumsUrl, sigUrl] = candidatePairs[i];
      try {
        const checksumsBuffer = await fetchSignedAssetBuffer(
          sumsUrl,
          'checksumsUrl',
          cfg,
          MAX_CHECKSUMS_BYTES,
        );
        const signatureBuffer = await fetchSignedAssetBuffer(
          sigUrl,
          'signatureUrl',
          cfg,
          MAX_SIGNATURE_BYTES,
        );
        let downloadBasename = null;
        try {
          downloadBasename = path.posix.basename(new URL(finalDownloadUrl).pathname);
        } catch {
          downloadBasename = null;
        }
        return verifyChecksumsSignature({
          checksumsBuffer,
          signatureBuffer,
          pinnedPublicKeyB64: cfg.pinnedPublicKeyB64,
          expectedFilenames: [
            state.artifactFilename,
            'agy-connect.vsix',
            'extension.vsix',
            downloadBasename,
          ],
          expectedSha256: targetSha256,
        });
      } catch (err) {
        if (
          err &&
          (err.code === 'SIGNATURE_INVALID' ||
            err.code === 'CHECKSUM_MISMATCH' ||
            err.code === 'CHECKSUM_NOT_SIGNED' ||
            err.code === 'SIGNATURE_KEY_INVALID' ||
            err.code === 'UNTRUSTED_HOST' ||
            err.code === 'UNTRUSTED_REDIRECT')
        ) {
          throw err;
        }
        lastFetchErr = err;
      }
    }
    throw (
      lastFetchErr ||
      new AutoUpdateError('Unable to fetch SHA256SUMS and detached Ed25519 signature', 'SIGNATURE_MISSING')
    );
  }

  async function installPendingUpdate() {
    if (inFlightInstall) {
      return inFlightInstall;
    }

    const runInstall = async () => {
      const cfg = resolveRuntimeConfig();
      const targetDownloadUrl = state.downloadUrl;
      const targetSha256 = state.expectedSha256;

      if (!targetDownloadUrl) {
        const msg = 'No VSIX download URL available for pending update';
        updateState({ status: 'error', error: msg, errorCode: 'DOWNLOAD_FAILED' });
        return { ok: false, error: msg, code: 'DOWNLOAD_FAILED', state: getState() };
      }

      if (!targetSha256 || !SHA256_HEX_RE.test(targetSha256)) {
        const msg = 'Manifest is missing a valid SHA-256 checksum for the VSIX update';
        updateState({ status: 'error', error: msg, errorCode: 'CHECKSUM_MISMATCH' });
        return { ok: false, error: msg, code: 'CHECKSUM_MISMATCH', state: getState() };
      }

      if (!cfg.pinnedPublicKeyB64) {
        const msg =
          'Unsigned update rejected: no pinned Ed25519 update signing public key is configured';
        updateState({ status: 'error', error: msg, errorCode: 'SIGNATURE_KEY_MISSING' });
        return { ok: false, error: msg, code: 'SIGNATURE_KEY_MISSING', state: getState() };
      }

      if (typeof options.installExtensionFn !== 'function') {
        const msg = 'No extension installer callback configured';
        updateState({ status: 'error', error: msg, errorCode: 'INSTALL_FAILED' });
        return { ok: false, error: msg, code: 'INSTALL_FAILED', state: getState() };
      }

      let tmpDir = null;
      try {
        // Strictly validate downloadUrl against trustedBrokerHosts & requirePinnedHost BEFORE fetching.
        const validatedDownload = validateTrustedExternalUrl(targetDownloadUrl, 'downloadUrl', {
          trustedBrokerHosts: cfg.trustedBrokerHosts,
          requirePinnedHost: cfg.requirePinnedHost,
          allowInsecureLocalhost: cfg.allowInsecureLocalhost,
        });
        assertSameOriginIfUnpinned(validatedDownload.url, 'downloadUrl', cfg);

        updateState({ status: 'installing', error: null, errorCode: null });

        const lockPath = resolveInstallLockPath();
        const lockTimeoutMs =
          typeof options.installLockTimeoutMs === 'number' && options.installLockTimeoutMs > 0
            ? options.installLockTimeoutMs
            : INSTALL_LOCK_TIMEOUT_MS;

        let verified;
        try {
          verified = await withRefreshFileLock(
            lockPath,
            async () => {
              let vsixBuffer;
              let finalDownloadUrl = validatedDownload.url;
              if (typeof options.downloadVsix === 'function') {
                vsixBuffer = await options.downloadVsix(validatedDownload.url);
              } else {
                const downloaded = await downloadVsixBufferWithMeta(validatedDownload.url, {
                  trustedBrokerHosts: cfg.trustedBrokerHosts,
                  requirePinnedHost: cfg.requirePinnedHost,
                  allowInsecureLocalhost: cfg.allowInsecureLocalhost,
                  clientVersion: cfg.currentVersion,
                  timeoutMs: options.downloadTimeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS,
                });
                vsixBuffer = downloaded.buffer;
                finalDownloadUrl = downloaded.finalUrl || validatedDownload.url;
              }
              assertSameOriginIfUnpinned(finalDownloadUrl, 'downloadUrl', cfg);

              // Verify detached Ed25519 signature over SHA256SUMS / checksums.txt before installing.
              const sigCheck = await fetchAndVerifyDetachedSignature(
                cfg,
                finalDownloadUrl,
                targetSha256,
              );

              const pkgVerified = verifyVsixPackageIntegrity(vsixBuffer, {
                expectedSha256: targetSha256,
                expectedPublisher,
                expectedName,
                expectedVersion: state.remoteVersion,
                currentVersion: cfg.currentVersion,
                requiredTrustedHosts: cfg.trustedBrokerHosts,
                requirePinnedHost: cfg.requirePinnedHost,
                allowImmutableWithoutDefaults: Boolean(
                  sigCheck && sigCheck.verified && cfg.managedPolicyPinned,
                ),
              });

              tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-connect-update-'));
              if (process.platform !== 'win32') {
                fs.chmodSync(tmpDir, 0o700);
              }
              const safeVer = pkgVerified.version.replace(/[^A-Za-z0-9._-]/g, '_');
              const tmpVsixPath = path.join(tmpDir, `${expectedName}-${safeVer}.vsix`);
              fs.writeFileSync(tmpVsixPath, vsixBuffer, { mode: 0o600 });

              await options.installExtensionFn(tmpVsixPath, pkgVerified);
              return pkgVerified;
            },
            {
              timeoutMs: lockTimeoutMs,
              staleMs: INSTALL_LOCK_STALE_MS,
              useFlock: options.useFlock,
            },
          );
        } catch (lockErr) {
          if (lockErr && lockErr.code === 'REFRESH_LOCK_TIMEOUT') {
            throw new AutoUpdateError(
              'Another VS Code window is currently installing an extension update',
              'INSTALL_LOCK_BUSY',
            );
          }
          throw lockErr;
        }

        log(
          'INFO',
          `Installed verified ${BRAND_NAME} v${verified.version} (sha256=${verified.sha256.slice(0, 12)}…). Reload window to activate.`,
        );

        const nextState = updateState({
          status: 'installed_reload_required',
          installedVersion: verified.version,
          installedBuildHash: verified.buildHash,
          remoteVersion: verified.version,
          remoteBuildHash: verified.buildHash || state.remoteBuildHash,
          error: null,
          errorCode: null,
        });

        if (!disposed && typeof options.onInstalled === 'function') {
          try {
            options.onInstalled({
              version: verified.version,
              buildHash: verified.buildHash,
              sha256: verified.sha256,
              mandatory: Boolean(state.mandatory),
            });
          } catch {
            // Keep install result resilient if notification handler throws
          }
        }

        return { ok: true, verified, state: nextState };
      } catch (err) {
        const code = err && typeof err.code === 'string' ? err.code : 'INSTALL_FAILED';
        const message = err instanceof Error ? err.message : String(err);
        log('WARN', `Extension auto-update install failed [${code}]: ${message}`);
        updateState({
          status: 'error',
          error: message,
          errorCode: code,
        });
        return { ok: false, error: message, code, state: getState() };
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // Best-effort temp directory cleanup
          }
        }
      }
    };

    inFlightInstall = runInstall().finally(() => {
      inFlightInstall = null;
    });
    return inFlightInstall;
  }

  async function checkForUpdates({ installIfAuto = false, background = false } = {}) {
    if (inFlightCheck) {
      return inFlightCheck;
    }

    const runCheck = async () => {
      const cfg = resolveRuntimeConfig();
      if (background && cfg.autoUpdateMode === 'off') {
        return { skipped: true, reason: 'auto_update_off', state: getState() };
      }

      const rawManifestUrl = resolveUpdateManifestUrl({
        brokerUrl: cfg.brokerUrl,
        gatewayUrl: cfg.gatewayUrl,
        manifestUrl: cfg.manifestUrl,
      });
      if (!rawManifestUrl) {
        return { skipped: true, reason: 'no_manifest_url', state: getState() };
      }

      const checkedAt = new Date(nowFn()).toISOString();
      const prevStatus = state.status;
      updateState({ status: 'checking', error: null, errorCode: null });

      let manifest;
      let validatedManifestUrl;
      try {
        const validated = validateTrustedExternalUrl(rawManifestUrl, 'manifestUrl', {
          trustedBrokerHosts: cfg.trustedBrokerHosts,
          requirePinnedHost: cfg.requirePinnedHost,
          allowInsecureLocalhost: cfg.allowInsecureLocalhost,
        });
        validatedManifestUrl = validated.url;

        if (typeof options.fetchManifest === 'function') {
          manifest = await options.fetchManifest(validatedManifestUrl);
        } else {
          const resp = await fetchTrustedBuffer(validatedManifestUrl, {
            fieldName: 'manifestUrl',
            trustedBrokerHosts: cfg.trustedBrokerHosts,
            requirePinnedHost: cfg.requirePinnedHost,
            allowInsecureLocalhost: cfg.allowInsecureLocalhost,
            headers: {
              Accept: 'application/json',
              'X-AGY-Client-Version': cfg.currentVersion,
            },
            timeoutMs: options.manifestTimeoutMs || DEFAULT_MANIFEST_TIMEOUT_MS,
            maxBytes: MAX_MANIFEST_BYTES,
          });
          if (resp.statusCode < 200 || resp.statusCode >= 300) {
            throw new AutoUpdateError(
              `Manifest endpoint returned HTTP ${resp.statusCode}`,
              'DOWNLOAD_FAILED',
            );
          }
          try {
            manifest = JSON.parse(resp.buffer.toString('utf8'));
          } catch {
            throw new AutoUpdateError('Manifest endpoint returned invalid JSON', 'INVALID_MANIFEST');
          }
        }
      } catch (err) {
        const code = err && typeof err.code === 'string' ? err.code : 'DOWNLOAD_FAILED';
        const message = err instanceof Error ? err.message : String(err);
        log('INFO', `Extension update check failed [${code}]: ${message}`);
        const nextStatus =
          prevStatus === 'installed_reload_required' ? 'installed_reload_required' : 'error';
        updateState({
          status: nextStatus,
          checkedAt,
          error: nextStatus === 'error' ? message : null,
          errorCode: nextStatus === 'error' ? code : null,
        });
        return { skipped: false, ok: false, error: message, code, state: getState() };
      }

      let parsed;
      try {
        parsed = parseManifestUpdateInfo(manifest, validatedManifestUrl);
      } catch (err) {
        const code = err && typeof err.code === 'string' ? err.code : 'INVALID_MANIFEST';
        const message = err instanceof Error ? err.message : String(err);
        updateState({ status: 'error', checkedAt, error: message, errorCode: code });
        return { skipped: false, ok: false, error: message, code, state: getState() };
      }

      const decision = shouldOfferUpdate({
        currentVersion: cfg.currentVersion,
        currentBuildHash: cfg.currentBuildHash,
        remoteVersion: parsed.remoteVersion,
        remoteBuildHash: parsed.remoteBuildHash,
        minClientVersion: parsed.minClientVersion,
      });

      // Preserve installed_reload_required when this exact target release was already installed in-session.
      const alreadyInstalledThisTarget =
        prevStatus === 'installed_reload_required' &&
        state.installedVersion &&
        parsed.remoteVersion &&
        compareSemver(state.installedVersion, parsed.remoteVersion) >= 0 &&
        (!parsed.remoteBuildHash ||
          !state.installedBuildHash ||
          state.installedBuildHash === parsed.remoteBuildHash);

      if (alreadyInstalledThisTarget) {
        updateState({
          status: 'installed_reload_required',
          remoteVersion: parsed.remoteVersion,
          remoteBuildHash: parsed.remoteBuildHash,
          minClientVersion: parsed.minClientVersion,
          mandatory: decision.mandatory,
          serverBehindMinVersion: Boolean(decision.serverBehindMinVersion),
          reason: decision.reason,
          checkedAt,
          manifestUrl: validatedManifestUrl,
          downloadUrl: parsed.downloadUrl,
          checksumsUrl: parsed.checksumsUrl,
          signatureUrl: parsed.signatureUrl,
          artifactFilename: parsed.artifactFilename,
          expectedSha256: parsed.expectedSha256,
          error: null,
          errorCode: null,
        });
        return { skipped: false, ok: true, decision, state: getState() };
      }

      if (!decision.available) {
        updateState({
          status: decision.serverBehindMinVersion ? 'server_behind_min_version' : 'up_to_date',
          remoteVersion: parsed.remoteVersion,
          remoteBuildHash: parsed.remoteBuildHash,
          minClientVersion: parsed.minClientVersion,
          mandatory: Boolean(decision.serverBehindMinVersion && decision.mandatory),
          serverBehindMinVersion: Boolean(decision.serverBehindMinVersion),
          reason: decision.reason,
          checkedAt,
          manifestUrl: validatedManifestUrl,
          downloadUrl: parsed.downloadUrl,
          checksumsUrl: parsed.checksumsUrl,
          signatureUrl: parsed.signatureUrl,
          artifactFilename: parsed.artifactFilename,
          expectedSha256: parsed.expectedSha256,
          error: null,
          errorCode: null,
        });
        return { skipped: false, ok: true, decision, state: getState() };
      }

      updateState({
        status: 'available',
        remoteVersion: decision.targetVersion,
        remoteBuildHash: decision.targetBuildHash,
        minClientVersion: parsed.minClientVersion,
        mandatory: decision.mandatory,
        serverBehindMinVersion: false,
        reason: decision.reason,
        checkedAt,
        manifestUrl: validatedManifestUrl,
        downloadUrl: parsed.downloadUrl,
        checksumsUrl: parsed.checksumsUrl,
        signatureUrl: parsed.signatureUrl,
        artifactFilename: parsed.artifactFilename,
        expectedSha256: parsed.expectedSha256,
        error: null,
        errorCode: null,
      });

      const canAutoInstall = Boolean(
        installIfAuto &&
          cfg.autoUpdateMode === 'auto' &&
          cfg.signingKeyConfigured &&
          parsed.vsixAvailable &&
          parsed.downloadUrl &&
          parsed.expectedSha256 &&
          SHA256_HEX_RE.test(parsed.expectedSha256) &&
          typeof options.installExtensionFn === 'function',
      );

      if (canAutoInstall) {
        const installResult = await installPendingUpdate();
        return { skipped: false, ok: installResult.ok, decision, installResult, state: getState() };
      }

      return { skipped: false, ok: true, decision, state: getState() };
    };

    inFlightCheck = runCheck().finally(() => {
      inFlightCheck = null;
    });
    return inFlightCheck;
  }

  function stop() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearTimeout(intervalTimer);
      intervalTimer = null;
    }
  }

  function start({
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  } = {}) {
    stop();
    if (disposed) return;
    const cfg = resolveRuntimeConfig();
    if (cfg.autoUpdateMode === 'off') {
      return;
    }

    const baseDelay =
      typeof initialDelayMs === 'number' && Number.isFinite(initialDelayMs) && initialDelayMs >= 0
        ? initialDelayMs
        : DEFAULT_INITIAL_DELAY_MS;
    const baseInterval =
      typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0
        ? intervalMs
        : DEFAULT_CHECK_INTERVAL_MS;

    const scheduleRecurring = () => {
      if (disposed) return;
      const nextDelay = applyUpdateJitter(baseInterval, randomFn, UPDATE_JITTER_RATIO);
      intervalTimer = setTimeout(() => {
        intervalTimer = null;
        if (!disposed) {
          checkForUpdates({ installIfAuto: true, background: true })
            .catch(() => {})
            .finally(() => {
              scheduleRecurring();
            });
        }
      }, nextDelay);
      if (typeof intervalTimer.unref === 'function') {
        intervalTimer.unref();
      }
    };

    const delay = baseDelay === 0 ? 0 : applyUpdateJitter(baseDelay, randomFn, UPDATE_JITTER_RATIO);
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (!disposed) {
        checkForUpdates({ installIfAuto: true, background: true })
          .catch(() => {})
          .finally(() => {
            scheduleRecurring();
          });
      }
    }, delay);
    if (typeof initialTimer.unref === 'function') {
      initialTimer.unref();
    }
  }

  function dispose() {
    disposed = true;
    stop();
  }

  return {
    getState,
    checkForUpdates,
    installPendingUpdate,
    start,
    stop,
    dispose,
  };
}

module.exports = {
  PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64,
  UPDATE_JITTER_RATIO,
  DEFAULT_EXPECTED_PUBLISHER,
  DEFAULT_EXPECTED_NAME,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_CHECK_INTERVAL_MS,
  SHA256_HEX_RE,
  MAX_VSIX_BYTES,
  AutoUpdateError,
  crc32,
  parseSemver,
  compareSemver,
  shouldOfferUpdate,
  parseZipJsonEntry,
  isHostRuleAuthorizedByPolicy,
  parseEd25519PublicKey,
  parseChecksumsFile,
  verifyChecksumsSignature,
  applyUpdateJitter,
  verifyVsixPackageIntegrity,
  resolveUpdateManifestUrl,
  parseManifestUpdateInfo,
  downloadVsixBuffer,
  createAutoUpdater,
};
