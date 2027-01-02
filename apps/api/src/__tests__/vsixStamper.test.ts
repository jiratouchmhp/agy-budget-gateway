import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStampedVsixCache,
  getCachedStampedVsix,
  parseZipEntries,
  readZipEntryBuffer,
  stampVsixWithDefaults,
  upsertZipEntry,
  type VsixRuntimeDefaults,
} from '../services/vsixStamper.js';
import { clearSetupArtifactHashCache, resolveVsixRuntimeDefaults } from '../routes/setup.js';
import { buildApp, type BuiltApp } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EXT_ROOT = path.join(REPO_ROOT, 'client', 'agy-connect-vscode');
const EXT_VERSION = (
  JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;
const BUILD_VSIX_URL = pathToFileURL(path.join(EXT_ROOT, 'scripts', 'build_vsix.mjs')).href;

async function buildRealBaseVsix(outPath: string): Promise<{
  outPath: string;
  buffer: Buffer;
  entryNames: string[];
}> {
  const mod = (await import(BUILD_VSIX_URL)) as {
    buildVsix: (opts: { rootDir: string; outPath: string }) => {
      outPath: string;
      entryNames: string[];
    };
  };
  const result = mod.buildVsix({ rootDir: EXT_ROOT, outPath });
  return {
    outPath: result.outPath,
    buffer: fs.readFileSync(result.outPath),
    entryNames: result.entryNames,
  };
}

describe('vsixStamper (Pure-Node PKZIP Pre-Configured VSIX Stamping)', () => {
  let built: BuiltApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearStampedVsixCache();
    clearSetupArtifactHashCache();
    if (built) {
      await built.app.close();
      built = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('stamps a real VSIX built by build_vsix.mjs, preserves all entries, passes Python zipfile validation, and produces deterministic SHA-256', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsix-stamp-unit-'));
    tempDirs.push(tmpDir);

    const base = await buildRealBaseVsix(path.join(tmpDir, 'base.vsix'));
    const baseEntries = parseZipEntries(base.buffer);
    const baseContentMap = new Map<string, Buffer>();
    for (const entry of baseEntries) {
      baseContentMap.set(entry.name, readZipEntryBuffer(entry));
    }

    const defaults: VsixRuntimeDefaults = {
      defaultPortalUrl: 'https://portal.acme-ai.cloud/me',
      defaultBrokerUrl: 'https://gw.acme-ai.cloud/agy-broker',
      defaultGatewayUrl: 'https://gw.acme-ai.cloud',
      trustedBrokerHosts: ['gw.acme-ai.cloud', 'portal.acme-ai.cloud'],
      preconfiguredHost: 'portal.acme-ai.cloud',
      requirePinnedHost: true,
      extensionBuildHash: crypto.createHash('sha256').update(base.buffer).digest('hex').slice(0, 16),
    };

    const stamped1 = stampVsixWithDefaults(base.buffer, defaults);
    const stamped2 = stampVsixWithDefaults(base.buffer, defaults);

    // 100% deterministic bytes & SHA-256 + build metadata
    expect(stamped1.sha256).toBe(stamped2.sha256);
    expect(stamped1.sizeBytes).toBe(stamped1.buffer.length);
    expect(stamped1.buffer.equals(stamped2.buffer)).toBe(true);
    expect(stamped1.sha256).toBe(
      crypto.createHash('sha256').update(stamped1.buffer).digest('hex'),
    );
    expect(stamped1.baseVsixSha256).toBe(
      crypto.createHash('sha256').update(base.buffer).digest('hex'),
    );
    expect(stamped1.extensionBuildHash).toBe(stamped1.baseVsixSha256.slice(0, 16));
    expect(stamped1.extensionVersion).toBe(EXT_VERSION);

    // Our pure-Node PKZIP parser reads every original entry intact + extension/defaults.json
    const stampedEntries = parseZipEntries(stamped1.buffer);
    expect(stampedEntries.length).toBe(baseEntries.length + 1);

    for (const [name, originalBytes] of baseContentMap.entries()) {
      const found = stampedEntries.find((e) => e.name === name);
      expect(found, `Missing preserved entry ${name}`).toBeDefined();
      expect(readZipEntryBuffer(found!).equals(originalBytes)).toBe(true);
    }

    const defaultsEntry = stampedEntries.find((e) => e.name === 'extension/defaults.json');
    expect(defaultsEntry).toBeDefined();
    const defaultsText = readZipEntryBuffer(defaultsEntry!).toString('utf8');
    expect(defaultsText).toBe(`${JSON.stringify(defaults, null, 2)}\n`);
    expect(JSON.parse(defaultsText)).toEqual(defaults);

    // Cross-validate with Python stdlib zipfile (CRC-32, EOCD, Central Directory, inflate)
    const stampedPath = path.join(tmpDir, 'stamped.vsix');
    fs.writeFileSync(stampedPath, stamped1.buffer);
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        [
          'import json, sys, zipfile',
          'with zipfile.ZipFile(sys.argv[1], "r") as zf:',
          '    bad = zf.testzip()',
          '    assert bad is None, f"Corrupt ZIP entry: {bad}"',
          '    names = zf.namelist()',
          '    data = json.loads(zf.read("extension/defaults.json").decode("utf-8"))',
          '    print(json.dumps({"count": len(names), "defaults": data, "hasPkg": "extension/package.json" in names}))',
        ].join('\n'),
        stampedPath,
      ],
      { encoding: 'utf8' },
    );
    const parsedPy = JSON.parse(pyOut);
    expect(parsedPy.count).toBe(baseEntries.length + 1);
    expect(parsedPy.hasPkg).toBe(true);
    expect(parsedPy.defaults).toEqual(defaults);
  });

  it('re-stamps an already-stamped VSIX cleanly without duplicate extension/defaults.json entries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsix-restamp-'));
    tempDirs.push(tmpDir);

    const base = await buildRealBaseVsix(path.join(tmpDir, 'base.vsix'));
    const firstDefaults = {
      defaultPortalUrl: 'https://alpha.corp.internal/me',
      defaultBrokerUrl: 'https://alpha.corp.internal/api/v1/broker',
      defaultGatewayUrl: 'https://gw-alpha.corp.internal',
      trustedBrokerHosts: ['alpha.corp.internal'],
      preconfiguredHost: 'alpha.corp.internal',
    };
    const secondDefaults = {
      defaultPortalUrl: 'https://beta.corp.internal/me',
      defaultBrokerUrl: 'https://gw-beta.corp.internal/agy-broker',
      defaultGatewayUrl: 'https://gw-beta.corp.internal',
      trustedBrokerHosts: ['gw-beta.corp.internal', 'beta.corp.internal'],
      preconfiguredHost: 'beta.corp.internal',
    };

    const stampedFirst = stampVsixWithDefaults(base.buffer, firstDefaults);
    const restamped = stampVsixWithDefaults(stampedFirst.buffer, secondDefaults);

    const entries = parseZipEntries(restamped.buffer);
    const defaultsEntries = entries.filter((e) => e.name === 'extension/defaults.json');
    expect(defaultsEntries).toHaveLength(1);
    expect(JSON.parse(readZipEntryBuffer(defaultsEntries[0]!).toString('utf8'))).toEqual({
      ...secondDefaults,
      requirePinnedHost: true,
      extensionBuildHash: restamped.extensionBuildHash,
    });

    // Direct upsertZipEntry replacement preserves entry count
    const replacedAgain = upsertZipEntry(
      restamped.buffer,
      'extension/defaults.json',
      Buffer.from('{"replaced":true}\n', 'utf8'),
    );
    const entriesAgain = parseZipEntries(replacedAgain);
    expect(entriesAgain.filter((e) => e.name === 'extension/defaults.json')).toHaveLength(1);
    expect(entriesAgain.length).toBe(entries.length);

    // Verify bounded LRU cache in getCachedStampedVsix handles >8 variants cleanly
    const vsixFile = path.join(tmpDir, 'base.vsix');
    const stat = fs.statSync(vsixFile);
    for (let i = 0; i < 10; i += 1) {
      const res = await getCachedStampedVsix(vsixFile, stat, {
        ...secondDefaults,
        preconfiguredHost: `host-${i}.corp.internal`,
      });
      expect(res.stamped).toBe(true);
      expect(res.preconfiguredHost).toBe(`host-${i}.corp.internal`);
    }
  });

  it('skips placeholder example.com / .example domains and accepts HTTPS or safe dev localhost in resolveVsixRuntimeDefaults', () => {
    const baseCfg = {
      controlPlaneHost: '',
      gatewayPublicHost: '',
      trustIapHeaders: false,
      authMode: 'self_serve' as const,
    };

    expect(
      resolveVsixRuntimeDefaults(
        {
          controlPlaneHost: 'https://portal.example.com',
          gatewayPublicHost: 'https://gw.example.com',
          officialDownloadDomain: null,
        },
        baseCfg,
        false,
      ),
    ).toBeNull();

    expect(
      resolveVsixRuntimeDefaults(
        {
          controlPlaneHost: 'https://portal.agency.example',
          gatewayPublicHost: 'https://gw.agency.example',
          officialDownloadDomain: null,
        },
        baseCfg,
        false,
      ),
    ).toBeNull();

    const localhostDefaults = resolveVsixRuntimeDefaults(
      {
        controlPlaneHost: 'http://127.0.0.1:8080',
        gatewayPublicHost: 'http://127.0.0.1:4000',
        officialDownloadDomain: null,
      },
      baseCfg,
      false,
    );
    expect(localhostDefaults).toEqual({
      defaultPortalUrl: 'http://127.0.0.1:8080/me',
      defaultBrokerUrl: 'http://127.0.0.1:8080/api/v1/broker',
      defaultGatewayUrl: 'http://127.0.0.1:4000',
      trustedBrokerHosts: ['127.0.0.1'],
      preconfiguredHost: '127.0.0.1',
      requirePinnedHost: true,
    });

    const relayDefaults = resolveVsixRuntimeDefaults(
      {
        controlPlaneHost: 'https://portal.acme.dev/',
        gatewayPublicHost: 'https://gateway.acme.dev/',
        officialDownloadDomain: null,
      },
      { ...baseCfg, trustIapHeaders: true },
      false,
    );
    expect(relayDefaults).toEqual({
      defaultPortalUrl: 'https://portal.acme.dev/me',
      defaultBrokerUrl: 'https://gateway.acme.dev/agy-broker',
      defaultGatewayUrl: 'https://gateway.acme.dev',
      trustedBrokerHosts: ['gateway.acme.dev', 'portal.acme.dev'],
      preconfiguredHost: 'portal.acme.dev',
      requirePinnedHost: true,
    });
  });

  it('serves the immutable release .vsix, verbatim SHA256SUMS, and optional signature across /extension.vsix, /manifest, and /checksums.txt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsix-e2e-'));
    tempDirs.push(tmpDir);

    const vsixPath = path.join(tmpDir, 'agy-connect.vsix');
    const base = await buildRealBaseVsix(vsixPath);
    const unstampedSha = crypto.createHash('sha256').update(base.buffer).digest('hex');

    const fakeBin = Buffer.from('#!/bin/sh\necho ok\n', 'utf8');
    const fakeBinSha = crypto.createHash('sha256').update(fakeBin).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-linux-amd64'), fakeBin);

    // Seed a static SHA256SUMS file containing the immutable release VSIX hash
    const rawSums =
      [
        `${fakeBinSha}  agy-connect-linux-amd64`,
        `${unstampedSha}  agy-connect.vsix`,
      ].join('\n') + '\n';
    fs.writeFileSync(path.join(tmpDir, 'SHA256SUMS'), rawSums, 'utf8');

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      trustIapHeaders: true,
      gatewayPublicHost: 'https://gw.platform.acme.dev',
      controlPlaneHost: 'https://portal.platform.acme.dev',
      clientDownloadsDir: tmpDir,
    });

    const [vsixRes, manifestRes, checksumsRes, missingSigRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/setup/extension.vsix' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt.sig' }),
    ]);

    expect(vsixRes.statusCode).toBe(200);
    expect(manifestRes.statusCode).toBe(200);
    expect(checksumsRes.statusCode).toBe(200);
    expect(missingSigRes.statusCode).toBe(404);

    // Immutable VSIX: exact bytes and SHA-256 preserved, no extension/defaults.json injected
    const downloadedBuf = vsixRes.rawPayload;
    const downloadedSha = crypto.createHash('sha256').update(downloadedBuf).digest('hex');
    expect(downloadedSha).toBe(unstampedSha);
    expect(downloadedBuf.equals(base.buffer)).toBe(true);
    expect(Number(vsixRes.headers['content-length'])).toBe(downloadedBuf.length);

    const entries = parseZipEntries(downloadedBuf);
    expect(entries.find((e) => e.name === 'extension/defaults.json')).toBeUndefined();

    // Verify /api/v1/setup/manifest reports the immutable sha256, buildHash, version, and sizeBytes
    const manifestJson = manifestRes.json();
    expect(manifestJson.extensionVersion).toBe(EXT_VERSION);
    expect(manifestJson.extensionBuildHash).toBe(unstampedSha.slice(0, 16));
    expect(manifestJson.vsixSha256).toBe(unstampedSha);
    expect(manifestJson.checksumsSigUrl).toBeNull();
    expect(manifestJson.autoUpdateSupported).toBe(true);
    const vsixArt = manifestJson.artifacts.find(
      (a: { id: string }) => a.id === 'extension-vsix',
    );
    expect(vsixArt).toMatchObject({
      id: 'extension-vsix',
      available: true,
      sizeBytes: downloadedBuf.length,
      sha256: unstampedSha,
      preconfiguredForHost: null,
    });

    // Verify /api/v1/setup/checksums.txt serves SHA256SUMS verbatim
    expect(checksumsRes.body).toBe(rawSums);

    // Optional detached signature is served verbatim when SHA256SUMS.sig exists
    const fakeSig = Buffer.from('dGVzdC1lZDI1NTE5LXNpZ25hdHVyZQ==\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'SHA256SUMS.sig'), fakeSig);
    const [sigRes1, sigRes2, signedManifestRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt.sig' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/SHA256SUMS.sig' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' }),
    ]);
    expect(sigRes1.statusCode).toBe(200);
    expect(sigRes1.rawPayload.equals(fakeSig)).toBe(true);
    expect(sigRes2.statusCode).toBe(200);
    expect(sigRes2.rawPayload.equals(fakeSig)).toBe(true);
    expect(signedManifestRes.json().checksumsSigUrl).toBe(
      'https://gw.platform.acme.dev/agy-broker/setup/checksums.txt.sig',
    );
  });
});
