#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

export const REQUIRED_SRC_FILES = [
  'antigravityBridge.js',
  'autoUpdater.js',
  'brand.js',
  'chatMessages.js',
  'claudeCode.js',
  'codexCli.js',
  'configBackup.js',
  'copilotCli.js',
  'copilotProvider.js',
  'dpopCrypto.js',
  'extension.js',
  'gatewayProblems.js',
  'jsonFiles.js',
  'loopbackProxy.js',
  'modelVisuals.js',
  'netTransport.js',
  'sessionLease.js',
  'uninstallHook.js',
  'uriValidator.js',
  'usageTracker.js',
  'usageWebview.js',
  'workspaceAttribution.js',
];

export const REQUIRED_ASSET_FILES = ['gateway-activitybar.svg', 'icon.png'];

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
 * @param {Buffer} buf
 * @returns {number}
 */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Converts a Date to MS-DOS packed date and time fields used in PKZIP headers.
 * @param {Date} date
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date) {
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

/**
 * Builds a valid PKZIP / OPC archive Buffer using only Node.js built-ins (store or raw deflate).
 * @param {Array<{ name: string, data: Buffer, mtime?: Date }>} entries
 * @returns {Buffer}
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const archiveName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(archiveName, 'utf8');
    const uncompressed = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(uncompressed);
    const deflated = zlib.deflateRawSync(uncompressed, { level: 9 });

    // Use deflate (method 8) when strictly smaller; otherwise store (method 0).
    const useDeflate = deflated.length < uncompressed.length;
    const method = useDeflate ? 8 : 0;
    const compressed = useDeflate ? deflated : uncompressed;

    const { dosTime, dosDate } = toDosDateTime(entry.mtime || new Date('2026-01-01T00:00:00Z'));
    const flags = 0x0800; // UTF-8 filename encoding

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by: Unix + 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External attributes (-rw-r--r--)
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Disk with central directory
  eocd.writeUInt16LE(entries.length, 8); // Entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // Central directory size
  eocd.writeUInt32LE(offset, 16); // Central directory offset
  eocd.writeUInt16LE(0, 20); // Archive comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
</Types>
`;
}

export function renderVsixManifestXml(pkg) {
  const publisher = escapeXml(pkg.publisher);
  const id = escapeXml(pkg.name);
  const version = escapeXml(pkg.version);
  const displayName = escapeXml(pkg.displayName || pkg.name);
  const description = escapeXml(pkg.description || '');
  const categories = escapeXml(Array.isArray(pkg.categories) ? pkg.categories.join(',') : 'Other');
  const tags = escapeXml(Array.isArray(pkg.keywords) ? pkg.keywords.join(',') : '');
  const vscodeEngine = escapeXml((pkg.engines && pkg.engines.vscode) || '^1.85.0');
  const iconRel =
    typeof pkg.icon === 'string' && pkg.icon.trim()
      ? pkg.icon.trim().replace(/\\/g, '/').replace(/^\.?\//, '')
      : '';
  const iconAssetPath = iconRel ? `extension/${iconRel}` : '';
  const iconMetaXml = iconAssetPath ? `\n    <Icon>${escapeXml(iconAssetPath)}</Icon>` : '';
  const iconAssetXml = iconAssetPath
    ? `\n    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="${escapeXml(iconAssetPath)}" Addressable="true" />`
    : '';

  const extensionKind = Array.isArray(pkg.extensionKind) && pkg.extensionKind.length > 0
    ? escapeXml(pkg.extensionKind.map((k) => String(k || '').trim()).filter(Boolean).join(',') || 'ui')
    : 'ui';

  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${id}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Tags>${tags}</Tags>
    <Categories>${categories}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${vscodeEngine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${extensionKind}" />
    </Properties>${iconMetaXml}
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />${iconAssetXml}
  </Assets>
</PackageManifest>
`;
}

const PINNED_KEY_MARKER = "const PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 = '';";
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function normalizeSigningPublicKeyB64(raw) {
  const cleaned = typeof raw === 'string' ? raw.trim() : '';
  if (!cleaned) return '';
  if (!/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) {
    throw new Error('AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 must be valid base64');
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4));
  const rawBytes = Buffer.from(padded, 'base64');
  const spkiDer =
    rawBytes.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]) : rawBytes;
  const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 must encode an Ed25519 public key');
  }
  return padded;
}

/**
 * Builds the `.vsix` archive from `package.json`, `README.md`, and `src/*.js`.
 * When `signingPublicKeyB64` (or `AGY_UPDATE_SIGNING_PUBLIC_KEY_B64`) is set, injects
 * it into the packaged `extension/src/autoUpdater.js` without modifying the working tree.
 * @param {{ rootDir?: string, outPath?: string, signingPublicKeyB64?: string }} [options={}]
 */
export function buildVsix({ rootDir = DEFAULT_ROOT_DIR, outPath, signingPublicKeyB64 } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const readmePath = path.join(resolvedRoot, 'README.md');
  const srcDir = path.join(resolvedRoot, 'src');
  const assetsDir = path.join(resolvedRoot, 'assets');

  const pkgRaw = fs.readFileSync(pkgPath);
  const pkg = JSON.parse(pkgRaw.toString('utf8'));
  const readmeRaw = fs.readFileSync(readmePath);

  const targetOut = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRoot, 'dist', `${pkg.name || 'agy-connect'}.vsix`);

  const srcFiles = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();

  if (srcFiles.length === 0) {
    throw new Error(`No .js source files found under ${srcDir}`);
  }

  for (const requiredFile of REQUIRED_SRC_FILES) {
    if (!srcFiles.includes(requiredFile)) {
      throw new Error(
        `Required extension source file missing under ${srcDir}: ${requiredFile}`,
      );
    }
  }

  const assetFiles = fs.existsSync(assetsDir)
    ? fs
        .readdirSync(assetsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort()
    : [];

  for (const requiredAsset of REQUIRED_ASSET_FILES) {
    if (!assetFiles.includes(requiredAsset)) {
      throw new Error(
        `Required extension asset missing under ${assetsDir}: ${requiredAsset}`,
      );
    }
  }

  const fixedMtime = new Date('2026-01-01T00:00:00Z');
  const entries = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(renderContentTypesXml(), 'utf8'),
      mtime: fixedMtime,
    },
    {
      name: 'extension.vsixmanifest',
      data: Buffer.from(renderVsixManifestXml(pkg), 'utf8'),
      mtime: fixedMtime,
    },
    {
      name: 'extension/package.json',
      data: pkgRaw,
      mtime: fixedMtime,
    },
    {
      name: 'extension/README.md',
      data: readmeRaw,
      mtime: fixedMtime,
    },
  ];

  const injectedSigningKey = normalizeSigningPublicKeyB64(
    signingPublicKeyB64 !== undefined
      ? signingPublicKeyB64
      : process.env.AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 || '',
  );

  for (const filename of srcFiles) {
    let data = fs.readFileSync(path.join(srcDir, filename));
    if (filename === 'autoUpdater.js' && injectedSigningKey) {
      const source = data.toString('utf8');
      if (!source.includes(PINNED_KEY_MARKER)) {
        throw new Error('autoUpdater.js is missing PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 marker');
      }
      data = Buffer.from(
        source.replace(
          PINNED_KEY_MARKER,
          `const PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 = '${injectedSigningKey}';`,
        ),
        'utf8',
      );
    }
    entries.push({
      name: `extension/src/${filename}`,
      data,
      mtime: fixedMtime,
    });
  }

  for (const filename of assetFiles) {
    entries.push({
      name: `extension/assets/${filename}`,
      data: fs.readFileSync(path.join(assetsDir, filename)),
      mtime: fixedMtime,
    });
  }

  const archiveBuf = createZipBuffer(entries);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });
  fs.writeFileSync(targetOut, archiveBuf);

  const sha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  return {
    outPath: targetOut,
    bytes: archiveBuf.length,
    entryNames: entries.map((e) => e.name),
    sha256,
    publisher: pkg.publisher,
    id: pkg.name,
    version: pkg.version,
  };
}

function parseCliArgs(argv) {
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error('--out requires a file path argument');
      }
      outPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build_vsix.mjs [--out <path>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outPath };
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const { outPath } = parseCliArgs(process.argv.slice(2));
  const result = buildVsix({ rootDir: DEFAULT_ROOT_DIR, outPath: outPath || undefined });
  console.log(
    `[OK] Built ${result.publisher}.${result.id}@${result.version} -> ${result.outPath} (${result.bytes} bytes, ${result.entryNames.length} entries, sha256=${result.sha256})`,
  );
}
