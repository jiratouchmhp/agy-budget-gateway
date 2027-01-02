#!/usr/bin/env node
/**
 * Linux .deb and .rpm package builder for AI Enterprise Gateway (agy-connect).
 *
 * Delegates to `nfpm` (using `packaging/linux/nfpm.yaml`) whenever `nfpm` is installed
 * on PATH and no custom script/desktop overrides are given (CLI-32 consolidation).
 * Retains the deprecated zero-dependency Node.js (>= 20) offline fallback strictly for
 * minimal build containers (such as `apps/api/Dockerfile` `node:24-slim`) where `nfpm`
 * is unavailable, or when `--no-nfpm` is passed explicitly.
 *
 * Produces:
 *   - <out-dir>/agy-connect-linux-<arch>.deb (ar + control.tar.gz + data.tar.gz)
 *   - <out-dir>/agy-connect-linux-<arch>.rpm (RPM v4 compatible: v3.0 lead + immutable signature header + immutable metadata header + gzipped newc CPIO)
 *
 * Usage:
 *   node packaging/linux/build_linux_pkgs.mjs \
 *     --binary /path/to/agy-connect-linux-amd64 \
 *     --arch amd64 \
 *     --version 2.0.0 \
 *     --out-dir /path/to/out
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const DEFAULT_NFPM_YAML = path.join(SCRIPT_DIR, 'nfpm.yaml');
const DEFAULT_DESKTOP = path.join(SCRIPT_DIR, 'agy-connect-url-handler.desktop');
const DEFAULT_POSTINST = path.join(SCRIPT_DIR, 'postinstall.sh');
const DEFAULT_PRERM = path.join(SCRIPT_DIR, 'preremove.sh');
const PKG_NAME = 'agy-connect';
const PKG_RELEASE = '1';
const PKG_VENDOR = 'AI Enterprise Gateway';
const PKG_HOMEPAGE = 'https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway';
const PKG_MAINTAINER = 'AI Enterprise Gateway Maintainers <maintainers@users.noreply.github.com>';
const PKG_SUMMARY = 'AI Enterprise Gateway (agy-connect) zero-key-exposure DPoP broker';
const PKG_DESCRIPTION =
  'AI Enterprise Gateway (agy-connect) provides a hardened 127.0.0.1 loopback DPoP proxy and ' +
  'agy-connect:// URL protocol handler with OS Keychain credential storage and ' +
  'automatic pre-install config backup and clean revert.';
const PKG_LICENSE = 'Apache-2.0';

function parseArgs(argv) {
  const opts = {
    binary: '',
    arch: '',
    version: '2.0.0',
    outDir: '',
    desktop: DEFAULT_DESKTOP,
    postinst: DEFAULT_POSTINST,
    prerm: DEFAULT_PRERM,
    noNfpm: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node build_linux_pkgs.mjs --binary <path> --arch <amd64|arm64> --version <2.0.0> --out-dir <dir> [--no-nfpm]',
      );
      process.exit(0);
    }
    if (arg === '--no-nfpm') {
      opts.noNfpm = true;
      continue;
    }
    const next = argv[i + 1];
    switch (arg) {
      case '--binary':
        opts.binary = next || '';
        i++;
        break;
      case '--arch':
        opts.arch = (next || '').trim().toLowerCase();
        i++;
        break;
      case '--version':
        opts.version = (next || '').trim();
        i++;
        break;
      case '--out-dir':
        opts.outDir = next || '';
        i++;
        break;
      case '--desktop':
        opts.desktop = next || '';
        i++;
        break;
      case '--postinst':
        opts.postinst = next || '';
        i++;
        break;
      case '--prerm':
        opts.prerm = next || '';
        i++;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.binary) throw new Error('--binary is required');
  if (opts.arch !== 'amd64' && opts.arch !== 'arm64') {
    throw new Error(`--arch must be 'amd64' or 'arm64' (got '${opts.arch}')`);
  }
  if (!/^[0-9][0-9A-Za-z.+~-]{0,63}$/.test(opts.version)) {
    throw new Error(`Invalid --version '${opts.version}'`);
  }
  if (!opts.outDir) throw new Error('--out-dir is required');
  return opts;
}

function readLF(filePath) {
  return Buffer.from(fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function writeOctal(buf, offset, length, value) {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const str = oct.padStart(length - 1, '0').slice(-(length - 1)) + '\0';
  buf.write(str, offset, length, 'ascii');
}

/**
 * Build a POSIX USTAR tar archive buffer from an array of entries.
 * Each entry: { name: string, type: 'file' | 'dir', mode: number, data?: Buffer, mtime: number }
 */
function createUstarTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    const data = isDir ? Buffer.alloc(0) : entry.data;
    const hdr = Buffer.alloc(512, 0);

    const nameBytes = Buffer.byteLength(entry.name, 'utf8');
    if (nameBytes > 100) {
      throw new Error(`TAR path exceeds 100 bytes: ${entry.name}`);
    }
    hdr.write(entry.name, 0, 100, 'utf8');
    writeOctal(hdr, 100, 8, entry.mode);
    writeOctal(hdr, 108, 8, 0); // uid = root
    writeOctal(hdr, 116, 8, 0); // gid = root
    writeOctal(hdr, 124, 12, data.length);
    writeOctal(hdr, 136, 12, entry.mtime);
    hdr.fill(0x20, 148, 156); // checksum placeholder spaces
    hdr.write(isDir ? '5' : '0', 156, 1, 'ascii');
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    hdr.write('root', 265, 32, 'ascii');
    hdr.write('root', 297, 32, 'ascii');
    writeOctal(hdr, 329, 8, 0); // devmajor
    writeOctal(hdr, 337, 8, 0); // devminor

    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += hdr[i];
    const chkStr = chksum.toString(8).padStart(6, '0') + '\0 ';
    hdr.write(chkStr, 148, 8, 'ascii');

    chunks.push(hdr);
    if (data.length > 0) {
      chunks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  // End-of-archive marker: two 512-byte zero blocks.
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

/**
 * Build a Debian-compatible `ar` archive from members: [{ name, data, mtime, mode }]
 */
function createArArchive(members) {
  const parts = [Buffer.from('!<arch>\n', 'ascii')];
  for (const m of members) {
    if (m.name.length > 16) {
      throw new Error(`ar member name exceeds 16 bytes: ${m.name}`);
    }
    const hdr = Buffer.alloc(60, 0x20);
    hdr.write(m.name.padEnd(16, ' '), 0, 16, 'ascii');
    hdr.write(String(m.mtime).padEnd(12, ' '), 16, 12, 'ascii');
    hdr.write('0'.padEnd(6, ' '), 28, 6, 'ascii');
    hdr.write('0'.padEnd(6, ' '), 34, 6, 'ascii');
    hdr.write((m.mode || 0o100644).toString(8).padEnd(8, ' '), 40, 8, 'ascii');
    hdr.write(String(m.data.length).padEnd(10, ' '), 48, 10, 'ascii');
    hdr.write('`\n', 58, 2, 'ascii');
    parts.push(hdr, m.data);
    if (m.data.length % 2 === 1) {
      parts.push(Buffer.from('\n', 'ascii'));
    }
  }
  return Buffer.concat(parts);
}

function buildDebPackage({ binaryData, desktopData, postinstData, prermData, arch, version, mtime }) {
  const installedKiB = Math.max(1, Math.ceil((binaryData.length + desktopData.length) / 1024));
  const controlText = [
    `Package: ${PKG_NAME}`,
    `Version: ${version}`,
    `Architecture: ${arch}`,
    `Maintainer: ${PKG_MAINTAINER}`,
    `Homepage: ${PKG_HOMEPAGE}`,
    `Installed-Size: ${installedKiB}`,
    'Section: utils',
    'Priority: optional',
    'Recommends: zenity | kdialog',
    `Description: ${PKG_SUMMARY}`,
    ' Local loopback DPoP broker and agy-connect:// URL protocol handler',
    ' for AI Enterprise Gateway developer workstations.',
    '',
  ].join('\n');

  const binMd5 = crypto.createHash('md5').update(binaryData).digest('hex');
  const desktopMd5 = crypto.createHash('md5').update(desktopData).digest('hex');
  const md5sumsText =
    `${binMd5}  usr/bin/agy-connect\n` +
    `${desktopMd5}  usr/share/applications/agy-connect-url-handler.desktop\n`;

  const controlTar = createUstarTar([
    { name: './', type: 'dir', mode: 0o755, mtime },
    { name: './control', type: 'file', mode: 0o644, data: Buffer.from(controlText, 'utf8'), mtime },
    { name: './md5sums', type: 'file', mode: 0o644, data: Buffer.from(md5sumsText, 'utf8'), mtime },
    { name: './postinst', type: 'file', mode: 0o755, data: postinstData, mtime },
    { name: './prerm', type: 'file', mode: 0o755, data: prermData, mtime },
  ]);
  const controlTarGz = zlib.gzipSync(controlTar, { level: 9 });

  const dataTar = createUstarTar([
    { name: './', type: 'dir', mode: 0o755, mtime },
    { name: './usr/', type: 'dir', mode: 0o755, mtime },
    { name: './usr/bin/', type: 'dir', mode: 0o755, mtime },
    { name: './usr/bin/agy-connect', type: 'file', mode: 0o755, data: binaryData, mtime },
    { name: './usr/share/', type: 'dir', mode: 0o755, mtime },
    { name: './usr/share/applications/', type: 'dir', mode: 0o755, mtime },
    {
      name: './usr/share/applications/agy-connect-url-handler.desktop',
      type: 'file',
      mode: 0o644,
      data: desktopData,
      mtime,
    },
  ]);
  const dataTarGz = zlib.gzipSync(dataTar, { level: 9 });

  return createArArchive([
    { name: 'debian-binary', data: Buffer.from('2.0\n', 'ascii'), mtime, mode: 0o100644 },
    { name: 'control.tar.gz', data: controlTarGz, mtime, mode: 0o100644 },
    { name: 'data.tar.gz', data: dataTarGz, mtime, mode: 0o100644 },
  ]);
}

// ---------------------------------------------------------------------------
// RPM v4 Compatible Binary Builder
// (v3.0 Lead + Immutable Signature Header + Immutable Main Header + newc CPIO)
// ---------------------------------------------------------------------------

const RPM_TYPE = {
  INT16: 3,
  INT32: 4,
  INT64: 5,
  STRING: 6,
  BIN: 7,
  STRING_ARRAY: 8,
  I18NSTRING: 9,
};

const RPM_REGION_TAG = {
  HEADERSIGNATURES: 62,
  HEADERIMMUTABLE: 63,
};

const RPM_HASH_SHA256 = 8;
const RPMVERIFY_ALL = 0xffffffff;

function alignUp(value, alignment) {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

/**
 * Serialize an RPM header structure with strict ascending tag sorting, data alignment,
 * and optional RPM v4 immutable region tag + 16-byte negative-offset region trailer
 * (RPMTAG_HEADERSIGNATURES = 62 or RPMTAG_HEADERIMMUTABLE = 63).
 *
 * @param {Array<{tag: number, type: number, value: any}>} entries
 * @param {number | null} [regionTag=null]
 */
function encodeRpmHeader(entries, regionTag = null) {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].tag === sorted[i - 1].tag) {
      throw new Error(`Duplicate RPM header tag: ${sorted[i].tag}`);
    }
  }
  const indexParts = [];
  const dataParts = [];
  let dataOffset = 0;

  const pushPadding = (alignment) => {
    const aligned = alignUp(dataOffset, alignment);
    if (aligned > dataOffset) {
      dataParts.push(Buffer.alloc(aligned - dataOffset, 0));
      dataOffset = aligned;
    }
  };

  for (const item of sorted) {
    let count = 0;
    let payloadBuf;

    switch (item.type) {
      case RPM_TYPE.INT16: {
        pushPadding(2);
        const vals = Array.isArray(item.value) ? item.value : [item.value];
        count = vals.length;
        payloadBuf = Buffer.alloc(count * 2);
        for (let i = 0; i < count; i++) {
          payloadBuf.writeUInt16BE(vals[i] & 0xffff, i * 2);
        }
        break;
      }
      case RPM_TYPE.INT32: {
        pushPadding(4);
        const vals = Array.isArray(item.value) ? item.value : [item.value];
        count = vals.length;
        payloadBuf = Buffer.alloc(count * 4);
        for (let i = 0; i < count; i++) {
          payloadBuf.writeUInt32BE(vals[i] >>> 0, i * 4);
        }
        break;
      }
      case RPM_TYPE.INT64: {
        pushPadding(8);
        const vals = Array.isArray(item.value) ? item.value : [item.value];
        count = vals.length;
        payloadBuf = Buffer.alloc(count * 8);
        for (let i = 0; i < count; i++) {
          payloadBuf.writeBigUInt64BE(BigInt(vals[i]), i * 8);
        }
        break;
      }
      case RPM_TYPE.STRING: {
        count = 1;
        payloadBuf = Buffer.concat([Buffer.from(String(item.value), 'utf8'), Buffer.from([0])]);
        break;
      }
      case RPM_TYPE.BIN: {
        payloadBuf = Buffer.from(item.value);
        count = payloadBuf.length;
        break;
      }
      case RPM_TYPE.STRING_ARRAY:
      case RPM_TYPE.I18NSTRING: {
        const vals = Array.isArray(item.value) ? item.value : [String(item.value)];
        count = vals.length;
        payloadBuf = Buffer.concat(
          vals.map((s) => Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])])),
        );
        break;
      }
      default:
        throw new Error(`Unsupported RPM header type: ${item.type}`);
    }

    const idx = Buffer.alloc(16);
    idx.writeUInt32BE(item.tag, 0);
    idx.writeUInt32BE(item.type, 4);
    idx.writeUInt32BE(dataOffset, 8);
    idx.writeUInt32BE(count, 12);
    indexParts.push(idx);

    dataParts.push(payloadBuf);
    dataOffset += payloadBuf.length;
  }

  let totalEntries = sorted.length;
  if (regionTag !== null) {
    // RPM v4 immutable region: region tag entry is entry 0 (62/63 < 100),
    // pointing to a 16-byte trailer appended immediately after the last regular
    // entry's data with NO extra padding (hdrblobImport checks rdlen + 16 == dl).
    totalEntries = sorted.length + 1;

    const regionIdx = Buffer.alloc(16);
    regionIdx.writeUInt32BE(regionTag, 0);
    regionIdx.writeUInt32BE(RPM_TYPE.BIN, 4);
    regionIdx.writeUInt32BE(dataOffset, 8);
    regionIdx.writeUInt32BE(16, 12);
    indexParts.unshift(regionIdx);

    const regionTrailer = Buffer.alloc(16);
    regionTrailer.writeUInt32BE(regionTag, 0);
    regionTrailer.writeUInt32BE(RPM_TYPE.BIN, 4);
    regionTrailer.writeInt32BE(-(totalEntries * 16), 8);
    regionTrailer.writeUInt32BE(16, 12);
    dataParts.push(regionTrailer);
    dataOffset += 16;
  }

  const intro = Buffer.alloc(16);
  intro[0] = 0x8e;
  intro[1] = 0xad;
  intro[2] = 0xe8;
  intro[3] = 0x01; // header version 1
  intro.writeUInt32BE(0, 4); // reserved
  intro.writeUInt32BE(totalEntries, 8);
  intro.writeUInt32BE(dataOffset, 12);

  return Buffer.concat([intro, ...indexParts, ...dataParts]);
}

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, '0');
}

/**
 * Build an SVR4 portable ASCII `newc` CPIO archive buffer.
 * Each entry: { cpioPath: string, mode: number, ino: number, mtime: number, data: Buffer }
 */
function createNewcCpio(files) {
  const parts = [];
  const pushCpioEntry = ({ cpioPath, mode, ino, nlink, mtime, devminor, data }) => {
    const nameBuf = Buffer.concat([Buffer.from(cpioPath, 'utf8'), Buffer.from([0])]);
    const header =
      '070701' +
      hex8(ino) +
      hex8(mode) +
      hex8(0) + // uid
      hex8(0) + // gid
      hex8(nlink) +
      hex8(mtime) +
      hex8(data.length) +
      hex8(0) + // devmajor
      hex8(devminor) +
      hex8(0) + // rdevmajor
      hex8(0) + // rdevminor
      hex8(nameBuf.length) +
      hex8(0); // check (0 for newc)

    const hdrBuf = Buffer.from(header, 'ascii');
    parts.push(hdrBuf, nameBuf);

    const hdrPlusName = hdrBuf.length + nameBuf.length;
    const namePad = (4 - (hdrPlusName % 4)) % 4;
    if (namePad > 0) parts.push(Buffer.alloc(namePad, 0));

    if (data.length > 0) {
      parts.push(data);
      const dataPad = (4 - (data.length % 4)) % 4;
      if (dataPad > 0) parts.push(Buffer.alloc(dataPad, 0));
    }
  };

  for (const f of files) {
    pushCpioEntry({
      cpioPath: f.cpioPath,
      mode: f.mode,
      ino: f.ino,
      nlink: 1,
      mtime: f.mtime,
      devminor: 1,
      data: f.data,
    });
  }

  pushCpioEntry({
    cpioPath: 'TRAILER!!!',
    mode: 0,
    ino: 0,
    nlink: 1,
    mtime: 0,
    devminor: 0,
    data: Buffer.alloc(0),
  });

  return Buffer.concat(parts);
}

function buildRpmLead(pkgFullName, rpmArch) {
  const lead = Buffer.alloc(96, 0);
  lead[0] = 0xed;
  lead[1] = 0xab;
  lead[2] = 0xee;
  lead[3] = 0xdb;
  lead[4] = 3; // RPM major 3
  lead[5] = 0; // RPM minor 0
  lead.writeUInt16BE(0, 6); // type: 0 = binary
  lead.writeUInt16BE(rpmArch === 'aarch64' ? 19 : 1, 8); // archnum
  lead.write(pkgFullName.slice(0, 65), 10, 65, 'ascii');
  lead.writeUInt16BE(1, 76); // osnum: 1 = Linux
  lead.writeUInt16BE(5, 78); // signature_type: 5 = header-style
  return lead;
}

function detectElfColor(data) {
  if (
    data.length >= 5 &&
    data[0] === 0x7f &&
    data[1] === 0x45 &&
    data[2] === 0x4c &&
    data[3] === 0x46
  ) {
    if (data[4] === 2) return 2; // 64-bit ELF
    if (data[4] === 1) return 1; // 32-bit ELF
  }
  return 0;
}

function buildRpmPackage({ binaryData, desktopData, postinstData, prermData, arch, version, mtime }) {
  const rpmArch = arch === 'arm64' ? 'aarch64' : 'x86_64';
  const rpmVersion = version.replace(/-/g, '~');

  const files = [
    {
      dirIndex: 0,
      basename: 'agy-connect',
      cpioPath: './usr/bin/agy-connect',
      mode: 0o100755,
      ino: 1,
      mtime,
      color: detectElfColor(binaryData),
      data: binaryData,
      sha256: crypto.createHash('sha256').update(binaryData).digest('hex'),
    },
    {
      dirIndex: 1,
      basename: 'agy-connect-url-handler.desktop',
      cpioPath: './usr/share/applications/agy-connect-url-handler.desktop',
      mode: 0o100644,
      ino: 2,
      mtime,
      color: 0,
      data: desktopData,
      sha256: crypto.createHash('sha256').update(desktopData).digest('hex'),
    },
  ];

  const cpioPayload = createNewcCpio(files);
  const compressedPayload = zlib.gzipSync(cpioPayload, { level: 9 });
  const installedSize = files.reduce((acc, f) => acc + f.data.length, 0);
  const payloadSha256 = crypto.createHash('sha256').update(compressedPayload).digest('hex');
  const payloadAltSha256 = crypto.createHash('sha256').update(cpioPayload).digest('hex');

  const mainHeader = encodeRpmHeader(
    [
      { tag: 100, type: RPM_TYPE.STRING_ARRAY, value: ['C'] }, // RPMTAG_HEADERI18NTABLE
      { tag: 1000, type: RPM_TYPE.STRING, value: PKG_NAME }, // RPMTAG_NAME
      { tag: 1001, type: RPM_TYPE.STRING, value: rpmVersion }, // RPMTAG_VERSION
      { tag: 1002, type: RPM_TYPE.STRING, value: PKG_RELEASE }, // RPMTAG_RELEASE
      { tag: 1004, type: RPM_TYPE.I18NSTRING, value: [PKG_SUMMARY] }, // RPMTAG_SUMMARY
      { tag: 1005, type: RPM_TYPE.I18NSTRING, value: [PKG_DESCRIPTION] }, // RPMTAG_DESCRIPTION
      { tag: 1006, type: RPM_TYPE.INT32, value: [mtime] }, // RPMTAG_BUILDTIME
      { tag: 1007, type: RPM_TYPE.STRING, value: 'build.antigravity.local' }, // RPMTAG_BUILDHOST
      { tag: 1009, type: RPM_TYPE.INT32, value: [installedSize] }, // RPMTAG_SIZE
      { tag: 1011, type: RPM_TYPE.STRING, value: PKG_VENDOR }, // RPMTAG_VENDOR
      { tag: 1014, type: RPM_TYPE.STRING, value: PKG_LICENSE }, // RPMTAG_LICENSE
      { tag: 1015, type: RPM_TYPE.STRING, value: PKG_MAINTAINER }, // RPMTAG_PACKAGER
      { tag: 1016, type: RPM_TYPE.I18NSTRING, value: ['Applications/System'] }, // RPMTAG_GROUP
      { tag: 1020, type: RPM_TYPE.STRING, value: PKG_HOMEPAGE }, // RPMTAG_URL
      { tag: 1021, type: RPM_TYPE.STRING, value: 'linux' }, // RPMTAG_OS
      { tag: 1022, type: RPM_TYPE.STRING, value: rpmArch }, // RPMTAG_ARCH
      { tag: 1024, type: RPM_TYPE.STRING, value: postinstData.toString('utf8') }, // RPMTAG_POSTIN
      { tag: 1025, type: RPM_TYPE.STRING, value: prermData.toString('utf8') }, // RPMTAG_PREUN
      { tag: 1028, type: RPM_TYPE.INT32, value: files.map((f) => f.data.length) }, // RPMTAG_FILESIZES
      { tag: 1030, type: RPM_TYPE.INT16, value: files.map((f) => f.mode) }, // RPMTAG_FILEMODES
      { tag: 1033, type: RPM_TYPE.INT16, value: files.map(() => 0) }, // RPMTAG_FILERDEVS
      { tag: 1034, type: RPM_TYPE.INT32, value: files.map((f) => f.mtime) }, // RPMTAG_FILEMTIMES
      { tag: 1035, type: RPM_TYPE.STRING_ARRAY, value: files.map((f) => f.sha256) }, // RPMTAG_FILEDIGESTS
      { tag: 1036, type: RPM_TYPE.STRING_ARRAY, value: files.map(() => '') }, // RPMTAG_FILELINKTOS
      { tag: 1037, type: RPM_TYPE.INT32, value: files.map(() => 0) }, // RPMTAG_FILEFLAGS
      { tag: 1039, type: RPM_TYPE.STRING_ARRAY, value: files.map(() => 'root') }, // RPMTAG_FILEUSERNAME
      { tag: 1040, type: RPM_TYPE.STRING_ARRAY, value: files.map(() => 'root') }, // RPMTAG_FILEGROUPNAME
      { tag: 1044, type: RPM_TYPE.STRING, value: '(none)' }, // RPMTAG_SOURCERPM
      { tag: 1045, type: RPM_TYPE.INT32, value: files.map(() => RPMVERIFY_ALL) }, // RPMTAG_FILEVERIFYFLAGS
      { tag: 1047, type: RPM_TYPE.STRING_ARRAY, value: [PKG_NAME] }, // RPMTAG_PROVIDENAME
      { tag: 1048, type: RPM_TYPE.INT32, value: [0] }, // RPMTAG_REQUIREFLAGS
      { tag: 1049, type: RPM_TYPE.STRING_ARRAY, value: ['/bin/sh'] }, // RPMTAG_REQUIRENAME
      { tag: 1050, type: RPM_TYPE.STRING_ARRAY, value: [''] }, // RPMTAG_REQUIREVERSION
      { tag: 1086, type: RPM_TYPE.STRING_ARRAY, value: ['/bin/sh'] }, // RPMTAG_POSTINPROG
      { tag: 1087, type: RPM_TYPE.STRING_ARRAY, value: ['/bin/sh'] }, // RPMTAG_PREUNPROG
      { tag: 1095, type: RPM_TYPE.INT32, value: files.map(() => 1) }, // RPMTAG_FILEDEVICES
      { tag: 1096, type: RPM_TYPE.INT32, value: files.map((f) => f.ino) }, // RPMTAG_FILEINODES
      { tag: 1097, type: RPM_TYPE.STRING_ARRAY, value: files.map(() => '') }, // RPMTAG_FILELANGS
      { tag: 1112, type: RPM_TYPE.INT32, value: [8] }, // RPMTAG_PROVIDEFLAGS (RPMSENSE_EQUAL)
      { tag: 1113, type: RPM_TYPE.STRING_ARRAY, value: [`${rpmVersion}-${PKG_RELEASE}`] }, // RPMTAG_PROVIDEVERSION
      { tag: 1116, type: RPM_TYPE.INT32, value: files.map((f) => f.dirIndex) }, // RPMTAG_DIRINDEXES
      { tag: 1117, type: RPM_TYPE.STRING_ARRAY, value: files.map((f) => f.basename) }, // RPMTAG_BASENAMES
      { tag: 1118, type: RPM_TYPE.STRING_ARRAY, value: ['/usr/bin/', '/usr/share/applications/'] }, // RPMTAG_DIRNAMES
      { tag: 1124, type: RPM_TYPE.STRING, value: 'cpio' }, // RPMTAG_PAYLOADFORMAT
      { tag: 1125, type: RPM_TYPE.STRING, value: 'gzip' }, // RPMTAG_PAYLOADCOMPRESSOR
      { tag: 1126, type: RPM_TYPE.STRING, value: '9' }, // RPMTAG_PAYLOADFLAGS
      { tag: 1140, type: RPM_TYPE.INT32, value: files.map((f) => f.color) }, // RPMTAG_FILECOLORS
      { tag: 5011, type: RPM_TYPE.INT32, value: [RPM_HASH_SHA256] }, // RPMTAG_FILEDIGESTALGO (8 = SHA256)
      { tag: 5062, type: RPM_TYPE.STRING, value: 'utf-8' }, // RPMTAG_ENCODING
      { tag: 5092, type: RPM_TYPE.STRING_ARRAY, value: [payloadSha256] }, // RPMTAG_PAYLOADDIGEST (compressed)
      { tag: 5093, type: RPM_TYPE.INT32, value: [RPM_HASH_SHA256] }, // RPMTAG_PAYLOADDIGESTALGO (8 = SHA256)
      { tag: 5097, type: RPM_TYPE.STRING_ARRAY, value: [payloadAltSha256] }, // RPMTAG_PAYLOADDIGESTALT (uncompressed)
    ],
    RPM_REGION_TAG.HEADERIMMUTABLE,
  );

  const headerAndPayload = Buffer.concat([mainHeader, compressedPayload]);
  const headerSha1 = crypto.createHash('sha1').update(mainHeader).digest('hex');
  const headerSha256 = crypto.createHash('sha256').update(mainHeader).digest('hex');
  const combinedMd5 = crypto.createHash('md5').update(headerAndPayload).digest();

  const sigHeaderRaw = encodeRpmHeader(
    [
      { tag: 269, type: RPM_TYPE.STRING, value: headerSha1 }, // RPMSIGTAG_SHA1
      { tag: 273, type: RPM_TYPE.STRING, value: headerSha256 }, // RPMSIGTAG_SHA256
      { tag: 1000, type: RPM_TYPE.INT32, value: [headerAndPayload.length] }, // RPMSIGTAG_SIZE
      { tag: 1004, type: RPM_TYPE.BIN, value: combinedMd5 }, // RPMSIGTAG_MD5
      { tag: 1007, type: RPM_TYPE.INT32, value: [cpioPayload.length] }, // RPMSIGTAG_PAYLOADSIZE
    ],
    RPM_REGION_TAG.HEADERSIGNATURES,
  );

  // RPM v3.0 requires Signature Header to be padded to an 8-byte boundary.
  const sigPadLen = (8 - (sigHeaderRaw.length % 8)) % 8;
  const sigHeader =
    sigPadLen > 0 ? Buffer.concat([sigHeaderRaw, Buffer.alloc(sigPadLen, 0)]) : sigHeaderRaw;

  const lead = buildRpmLead(`${PKG_NAME}-${rpmVersion}-${PKG_RELEASE}`, rpmArch);
  return Buffer.concat([lead, sigHeader, mainHeader, compressedPayload]);
}

function tryBuildWithNfpm(opts, debPath, rpmPath) {
  if (opts.noNfpm || !fs.existsSync(DEFAULT_NFPM_YAML)) return false;
  const usingDefaults =
    path.resolve(opts.desktop) === path.resolve(DEFAULT_DESKTOP) &&
    path.resolve(opts.postinst) === path.resolve(DEFAULT_POSTINST) &&
    path.resolve(opts.prerm) === path.resolve(DEFAULT_PRERM);
  if (!usingDefaults) return false;
  try {
    execFileSync('nfpm', ['--version'], { stdio: 'ignore' });
  } catch {
    return false;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nfpm-'));
  try {
    const cfgPath = path.join(tmpDir, `nfpm-${opts.arch}.yaml`);
    const rendered = fs
      .readFileSync(DEFAULT_NFPM_YAML, 'utf8')
      .replaceAll('${ARCH}', opts.arch)
      .replaceAll('${VERSION}', opts.version)
      .replaceAll('${BINARY_PATH}', path.resolve(opts.binary))
      .replaceAll('${GPG_KEY_FILE}', process.env.GPG_KEY_FILE || '');
    fs.writeFileSync(cfgPath, rendered, 'utf8');
    execFileSync('nfpm', ['package', '--config', cfgPath, '--packager', 'deb', '--target', debPath], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    execFileSync('nfpm', ['package', '--config', cfgPath, '--packager', 'rpm', '--target', rpmPath], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    return true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const debPath = path.join(opts.outDir, `${PKG_NAME}-linux-${opts.arch}.deb`);
  const rpmPath = path.join(opts.outDir, `${PKG_NAME}-linux-${opts.arch}.rpm`);

  if (tryBuildWithNfpm(opts, debPath, rpmPath)) {
    const debBuf = fs.readFileSync(debPath);
    const rpmBuf = fs.readFileSync(rpmPath);
    const debSha = crypto.createHash('sha256').update(debBuf).digest('hex');
    const rpmSha = crypto.createHash('sha256').update(rpmBuf).digest('hex');
    console.log(`[OK] Built ${debPath} via nfpm (${debBuf.length} bytes, sha256=${debSha})`);
    console.log(`[OK] Built ${rpmPath} via nfpm (${rpmBuf.length} bytes, sha256=${rpmSha})`);
    return;
  }

  console.warn(
    '[WARN] nfpm not available on PATH (or --no-nfpm/custom overrides passed); using deprecated offline Node package builder fallback.',
  );
  const binaryData = fs.readFileSync(opts.binary);
  const desktopData = readLF(opts.desktop);
  const postinstData = readLF(opts.postinst);
  const prermData = readLF(opts.prerm);
  const mtime = Math.floor(Date.now() / 1000);

  const debBuf = buildDebPackage({
    binaryData,
    desktopData,
    postinstData,
    prermData,
    arch: opts.arch,
    version: opts.version,
    mtime,
  });
  fs.writeFileSync(debPath, debBuf);

  const rpmBuf = buildRpmPackage({
    binaryData,
    desktopData,
    postinstData,
    prermData,
    arch: opts.arch,
    version: opts.version,
    mtime,
  });
  fs.writeFileSync(rpmPath, rpmBuf);

  const debSha = crypto.createHash('sha256').update(debBuf).digest('hex');
  const rpmSha = crypto.createHash('sha256').update(rpmBuf).digest('hex');
  console.log(`[OK] Built ${debPath} (${debBuf.length} bytes, sha256=${debSha})`);
  console.log(`[OK] Built ${rpmPath} (${rpmBuf.length} bytes, sha256=${rpmSha})`);
}

main();
