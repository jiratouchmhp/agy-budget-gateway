import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { buildVsix, createZipBuffer } from '../scripts/build_vsix.mjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');

const childProcess = require('node:child_process');
const autoUpdater = require('../src/autoUpdater.js');
const configBackup = require('../src/configBackup.js');
const copilotCli = require('../src/copilotCli.js');
const copilotProvider = require('../src/copilotProvider.js');
const dpopCrypto = require('../src/dpopCrypto.js');
const jsonFiles = require('../src/jsonFiles.js');
const loopbackProxy = require('../src/loopbackProxy.js');
const netTransport = require('../src/netTransport.js');
const sessionLease = require('../src/sessionLease.js');
const uninstallHook = require('../src/uninstallHook.js');
const usageTracker = require('../src/usageTracker.js');

function makeStubToken(expSec) {
  const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: 'w3', exp: expSec })).toString('base64url');
  return `agy_bt_${h}.${p}.sig`;
}

function loadExtWithMock(settings = {}) {
  const mockVscode = {
    StatusBarAlignment: { Right: 2 },
    workspace: {
      getConfiguration: (section) => ({
        inspect: (k) => {
          if (section === 'http') return { defaultValue: undefined };
          if (Object.prototype.hasOwnProperty.call(settings, k)) {
            return { globalValue: settings[k], defaultValue: undefined };
          }
          return { defaultValue: undefined };
        },
        get: (k, def) => {
          if (section === 'http') return def;
          return Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : def;
        },
      }),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      onDidChangeWindowState: () => ({ dispose() {} }),
      state: { focused: true },
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
      executeCommand: async () => undefined,
    },
    env: { uriScheme: 'vscode', openExternal: async () => true },
    Uri: { parse: (s) => ({ toString: () => s }), file: (p) => ({ fsPath: p, toString: () => `file://${p}` }) },
  };
  const origLoad = Module._load;
  const extPath = require.resolve('../src/extension.js');
  Module._load = function patched(req, parent, isMain) {
    if (req === 'vscode') return mockVscode;
    return origLoad.call(this, req, parent, isMain);
  };
  delete require.cache[extPath];
  const ext = require('../src/extension.js');
  return {
    ext,
    cleanup() {
      Module._load = origLoad;
      delete require.cache[extPath];
    },
  };
}

function readZipEntry(zipBuf, targetName) {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  const count = zipBuf.readUInt16LE(eocd + 10);
  let ptr = zipBuf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOff = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name === targetName) {
      const lName = zipBuf.readUInt16LE(localOff + 26);
      const lExtra = zipBuf.readUInt16LE(localOff + 28);
      const raw = zipBuf.subarray(localOff + 30 + lName + lExtra, localOff + 30 + lName + lExtra + compSize);
      return method === 8 ? zlib.inflateRawSync(raw).toString('utf8') : raw.toString('utf8');
    }
  }
  return null;
}

describe('Wave 3 (v2.0.0) workstation client security hardening', () => {
  it('CLI-01/CLI-11: clamps autoUpdate to notify and fails closed when pinned Ed25519 key is unset', async () => {
    assert.equal(autoUpdater.PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64, '');
    const updater = autoUpdater.createAutoUpdater({
      currentVersion: '2.0.0',
      manifestUrl: 'https://ai.acme.test/api/v1/setup/manifest',
      trustedBrokerHosts: ['ai.acme.test'],
      requirePinnedHost: true,
      autoUpdateMode: 'auto',
      pinnedPublicKeyB64: '',
      fetchManifest: async () => ({
        extensionVersion: '2.1.0',
        vsixSha256: 'a'.repeat(64),
        vsixDownloadUrl: 'https://ai.acme.test/api/v1/setup/extension.vsix',
      }),
      downloadVsix: async () => {
        throw new Error('must not download unsigned auto-update');
      },
      installExtensionFn: async () => {
        throw new Error('must not install unsigned auto-update');
      },
    });
    assert.equal(updater.getState().autoUpdateMode, 'notify');
    assert.equal(updater.getState().signingKeyConfigured, false);
    const check = await updater.checkForUpdates({ installIfAuto: true });
    assert.equal(check.ok, true);
    assert.equal(updater.getState().status, 'available');
    const install = await updater.installPendingUpdate();
    assert.equal(install.ok, false);
    assert.equal(install.code, 'SIGNATURE_KEY_MISSING');
    updater.dispose();
  });

  it('CLI-01/CLI-25: buildVsix injects AGY_UPDATE_SIGNING_PUBLIC_KEY_B64 into VSIX only and sets ExtensionKind=ui', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-vsix-'));
    try {
      const ed = crypto.generateKeyPairSync('ed25519');
      const spkiDer = ed.publicKey.export({ type: 'spki', format: 'der' });
      const raw32B64 = spkiDer.subarray(spkiDer.length - 32).toString('base64');
      const outPath = path.join(tmp, 'signed.vsix');
      buildVsix({ rootDir: EXT_ROOT, outPath, signingPublicKeyB64: raw32B64 });
      const zipBuf = fs.readFileSync(outPath);
      const packagedAuto = readZipEntry(zipBuf, 'extension/src/autoUpdater.js');
      assert.ok(packagedAuto.includes(`const PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 = '${raw32B64}';`));
      const manifest = readZipEntry(zipBuf, 'extension.vsixmanifest');
      assert.ok(manifest.includes('Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"'));
      // Working-tree source remains empty.
      const diskAuto = fs.readFileSync(path.join(EXT_ROOT, 'src', 'autoUpdater.js'), 'utf8');
      assert.ok(diskAuto.includes("const PINNED_UPDATE_SIGNING_PUBLIC_KEY_B64 = '';"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-01/CLI-11: verifies Ed25519 (raw32/SPKI, raw64/b64 sig), rejects version mismatch/downgrade, cross-origin unpinned, jitter, and lock', async () => {
    const ed = crypto.generateKeyPairSync('ed25519');
    const spkiB64 = ed.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const raw32B64 = ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
    const vsixBuf = createZipBuffer([
      {
        name: 'extension/package.json',
        data: Buffer.from(JSON.stringify({ publisher: 'antigravity-gateway', name: 'agy-connect', version: '2.1.0' })),
      },
    ]);
    const sha = crypto.createHash('sha256').update(vsixBuf).digest('hex');
    const sums = Buffer.from(`${sha}  agy-connect.vsix\n`, 'utf8');
    const sigRaw = crypto.sign(null, sums, ed.privateKey);
    const sigB64 = Buffer.from(sigRaw.toString('base64'), 'utf8');

    assert.equal(
      autoUpdater.verifyChecksumsSignature({
        checksumsBuffer: sums,
        signatureBuffer: sigRaw,
        pinnedPublicKeyB64: spkiB64,
        expectedSha256: sha,
      }).verified,
      true,
    );
    assert.equal(
      autoUpdater.verifyChecksumsSignature({
        checksumsBuffer: sums,
        signatureBuffer: sigB64,
        pinnedPublicKeyB64: raw32B64,
        expectedSha256: sha,
      }).verified,
      true,
    );
    assert.throws(
      () =>
        autoUpdater.verifyChecksumsSignature({
          checksumsBuffer: Buffer.from(`${sha}  other.vsix\n`),
          signatureBuffer: sigRaw,
          pinnedPublicKeyB64: spkiB64,
          expectedSha256: sha,
        }),
      (e) => e.code === 'SIGNATURE_INVALID',
    );

    // Version mismatch and downgrade checks
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(vsixBuf, {
          expectedSha256: sha,
          expectedVersion: '2.2.0',
          currentVersion: '2.0.0',
        }),
      (e) => e.code === 'PACKAGE_VERSION_MISMATCH',
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(vsixBuf, {
          expectedSha256: sha,
          expectedVersion: '2.1.0',
          currentVersion: '2.1.0',
        }),
      (e) => e.code === 'PACKAGE_VERSION_DOWNGRADE',
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(vsixBuf, {
          expectedSha256: sha,
          expectedVersion: '2.1.0',
          currentVersion: '2.5.0',
        }),
      (e) => e.code === 'PACKAGE_VERSION_DOWNGRADE',
    );
    // Immutable VSIX without defaults.json allowed only with allowImmutableWithoutDefaults
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(vsixBuf, {
          expectedSha256: sha,
          requiredTrustedHosts: ['ai.acme.test'],
          requirePinnedHost: true,
        }),
      (e) => e.code === 'PACKAGE_PINNING_DOWNGRADE',
    );
    assert.equal(
      autoUpdater.verifyVsixPackageIntegrity(vsixBuf, {
        expectedSha256: sha,
        expectedVersion: '2.1.0',
        currentVersion: '2.0.0',
        requiredTrustedHosts: ['ai.acme.test'],
        requirePinnedHost: true,
        allowImmutableWithoutDefaults: true,
      }).version,
      '2.1.0',
    );

    // SF2: parseManifestUpdateInfo reads manifest.checksumsSigUrl (absolute and relative) alongside checksumsSignatureUrl
    const parsedSig = autoUpdater.parseManifestUpdateInfo(
      {
        extensionVersion: '2.1.0',
        vsixSha256: sha,
        vsixDownloadUrl: 'https://ai.acme.test/api/v1/setup/extension.vsix',
        checksumsUrl: 'https://ai.acme.test/api/v1/setup/checksums.txt',
        checksumsSigUrl: 'https://ai.acme.test/api/v1/setup/custom-checksums.sig',
      },
      'https://ai.acme.test/api/v1/setup/manifest',
    );
    assert.equal(parsedSig.signatureUrl, 'https://ai.acme.test/api/v1/setup/custom-checksums.sig');
    const parsedRelSig = autoUpdater.parseManifestUpdateInfo(
      {
        extensionVersion: '2.1.0',
        vsixSha256: sha,
        checksumsUrl: '/api/v1/setup/checksums.txt',
        checksumsSigUrl: '/api/v1/setup/rel.sig',
      },
      'https://ai.acme.test/api/v1/setup/manifest',
    );
    assert.equal(parsedRelSig.signatureUrl, 'https://ai.acme.test/api/v1/setup/rel.sig');

    // ±20% jitter bounds
    assert.equal(autoUpdater.applyUpdateJitter(10000, () => 0), 8000);
    assert.equal(autoUpdater.applyUpdateJitter(10000, () => 0.999999999), 12000);

    // Unpinned cross-origin downloadUrl rejected
    const crossUpd = autoUpdater.createAutoUpdater({
      currentVersion: '2.0.0',
      manifestUrl: 'https://ai.acme.test/manifest',
      pinnedPublicKeyB64: spkiB64,
      fetchManifest: async () => ({
        extensionVersion: '2.1.0',
        vsixSha256: sha,
        vsixDownloadUrl: 'https://other-cdn.example/agy-connect.vsix',
      }),
      downloadVsix: async () => vsixBuf,
      fetchBuffer: async (u) => (u.endsWith('.sig') ? sigRaw : sums),
      installExtensionFn: async () => {},
    });
    await crossUpd.checkForUpdates();
    const crossRes = await crossUpd.installPendingUpdate();
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.code, 'UNTRUSTED_HOST');
    crossUpd.dispose();

    // Cross-window install lock blocks concurrent install
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-lock-'));
    try {
      const lockPath = path.join(tmp, 'vsix-install.lock');
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      const lockedUpd = autoUpdater.createAutoUpdater({
        currentVersion: '2.0.0',
        manifestUrl: 'https://ai.acme.test/manifest',
        trustedBrokerHosts: ['ai.acme.test'],
        requirePinnedHost: true,
        managedPolicyPinned: true,
        pinnedPublicKeyB64: spkiB64,
        installLockPath: lockPath,
        installLockTimeoutMs: 60,
        useFlock: false,
        fetchManifest: async () => ({
          extensionVersion: '2.1.0',
          vsixSha256: sha,
          vsixDownloadUrl: 'https://ai.acme.test/agy-connect.vsix',
        }),
        downloadVsix: async () => vsixBuf,
        fetchBuffer: async (u) => (u.endsWith('.sig') ? sigRaw : sums),
        installExtensionFn: async () => {},
      });
      await lockedUpd.checkForUpdates();
      const lockedRes = await lockedUpd.installPendingUpdate();
      assert.equal(lockedRes.ok, false);
      assert.equal(lockedRes.code, 'INSTALL_LOCK_BUSY');
      lockedUpd.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-03: enforces managed_extension_settings.json ownership/no-symlink and strictly narrows trustedBrokerHosts', { skip: process.platform === 'win32' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-mdm-'));
    const policyPath = path.join(tmp, 'managed_extension_settings.json');
    const symlinkPath = path.join(tmp, 'link_policy.json');
    const h = loadExtWithMock({
      trustedBrokerHosts: ['sub.acme.example', 'evil.example'],
      requirePinnedHost: false,
      autoUpdate: 'off',
    });
    try {
      assert.equal(
        h.ext.getDefaultManagedSettingsPath('darwin'),
        '/Library/Application Support/Antigravity/managed_extension_settings.json',
      );
      assert.equal(
        h.ext.getDefaultManagedSettingsPath('win32', { ProgramData: 'C:\\ProgramData' }),
        'C:\\ProgramData\\Antigravity\\managed_extension_settings.json',
      );
      assert.equal(
        h.ext.getDefaultManagedSettingsPath('linux'),
        '/etc/antigravity/managed_extension_settings.json',
      );

      fs.writeFileSync(
        policyPath,
        JSON.stringify({
          'agyConnect.trustedBrokerHosts': ['*.acme.example'],
          'agyConnect.requirePinnedHost': true,
          'agyConnect.autoUpdate': 'notify',
        }),
        { mode: 0o644 },
      );
      fs.symlinkSync(policyPath, symlinkPath);

      // Default expectedOwnerUid=0 rejects non-root file
      if (process.getuid() !== 0) {
        assert.deepEqual(h.ext.loadManagedExtensionSettings({ managedSettingsPath: policyPath }), {});
      }
      // Symlink is always rejected
      assert.deepEqual(
        h.ext.loadManagedExtensionSettings({
          managedSettingsPath: symlinkPath,
          expectedOwnerUid: process.getuid(),
        }),
        {},
      );
      // Group-writable and world-writable files and parent directories are rejected (mode & 0o022)
      for (const badFileMode of [0o664, 0o666]) {
        fs.chmodSync(policyPath, badFileMode);
        assert.deepEqual(
          h.ext.loadManagedExtensionSettings({
            managedSettingsPath: policyPath,
            expectedOwnerUid: process.getuid(),
          }),
          {},
        );
      }
      fs.chmodSync(policyPath, 0o644);
      for (const badDirMode of [0o775, 0o777]) {
        fs.chmodSync(tmp, badDirMode);
        assert.deepEqual(
          h.ext.loadManagedExtensionSettings({
            managedSettingsPath: policyPath,
            expectedOwnerUid: process.getuid(),
          }),
          {},
        );
      }
      fs.chmodSync(tmp, 0o700);

      // Valid owner: enforces requirePinnedHost, managed autoUpdate, and intersects trustedBrokerHosts
      const cfg = h.ext.getExtensionConfig({
        managedSettingsPath: policyPath,
        expectedOwnerUid: process.getuid(),
      });
      assert.equal(cfg.requirePinnedHost, true);
      assert.equal(cfg.autoUpdate, 'notify');
      assert.equal(cfg.managedPolicyPinned, true);
      assert.deepEqual(cfg.trustedBrokerHosts, ['sub.acme.example']);

      // When user tries to replace entirely with evil host, base policy stays intact
      assert.deepEqual(
        h.ext.intersectTrustedBrokerHosts(['evil.example'], ['gw.acme.example']),
        ['gw.acme.example'],
      );
    } finally {
      h.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-04/CLI-09: never leaks X-AGY-Local-Secret to rogue health listener, caps health at 64 KiB, and validates adoption/topUp URLs', async () => {
    const secret = 'super-secret-do-not-leak-0123456789';
    let receivedSecretHeader = null;
    let mode = 'rogue';
    const srv = http.createServer((req, res) => {
      if (req.headers['x-agy-local-secret']) {
        receivedSecretHeader = req.headers['x-agy-local-secret'];
      }
      if (mode === 'huge') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(`{"ok":true,"pad":"${'x'.repeat(70 * 1024)}"}`);
        return;
      }
      if (mode === 'rogue') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, deviceId: 'evil-dev', gatewayUrl: 'https://evil.example' }));
        return;
      }
      const nonce = req.headers['x-agy-health-nonce'];
      const hdrs = { 'Content-Type': 'application/json' };
      if (typeof nonce === 'string' && nonce) {
        hdrs['X-AGY-Health-Proof'] = loopbackProxy.computeHealthProof(secret, nonce);
      }
      res.writeHead(200, hdrs);
      if (req.headers['x-agy-local-secret'] !== secret) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.end(JSON.stringify({ ok: true, deviceId: 'good-dev', gatewayUrl: 'https://untrusted.example' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-health-'));
    const h = loadExtWithMock({
      trustedBrokerHosts: ['gw.acme.example'],
      requirePinnedHost: true,
    });
    try {
      const rogueProbe = await h.ext.probeLocalHealth(port, 1000, secret);
      assert.equal(receivedSecretHeader, null, 'raw secret MUST NOT be sent to unverified listener');
      assert.equal(rogueProbe.healthy, true);
      assert.equal(rogueProbe.verified, false);
      assert.equal(rogueProbe.data.deviceId, undefined);

      mode = 'huge';
      const hugeProbe = await h.ext.probeLocalHealth(port, 1000, secret);
      assert.equal(hugeProbe.healthy, false);

      // Valid HMAC proof, but untrusted gatewayUrl -> adoption rejected
      mode = 'untrusted-gw';
      configBackup.applyGatewayConfig({ homeDir: tmp, port, localSecret: secret });
      const ctx = { environmentVariableCollection: { replace() {}, delete() {} }, subscriptions: [] };
      const adoptBadGw = await h.ext.adoptExternalDaemonIfRunning(ctx, { homeDir: tmp });
      assert.equal(adoptBadGw.adopted, false);
      assert.equal(adoptBadGw.reason, 'untrusted_gateway_url');

      // deviceId mismatch -> rejected
      const adoptBadDev = await h.ext.adoptExternalDaemonIfRunning(ctx, {
        homeDir: tmp,
        expectedDeviceId: 'expected-other-dev',
      });
      assert.equal(adoptBadDev.adopted, false);
      assert.equal(adoptBadDev.reason, 'device_id_mismatch');

      // buildTopUpPortalUrl validates trustedBrokerHosts & rejects non-loopback http://
      assert.throws(
        () =>
          h.ext.buildTopUpPortalUrl({
            cloudLinks: { topUpUrl: 'https://evil.example/topup' },
            trustedBrokerHosts: ['portal.acme.example'],
            requirePinnedHost: true,
          }),
        (e) => e.code === 'UNTRUSTED_TOPUP_HOST',
      );
      assert.throws(
        () =>
          h.ext.buildTopUpPortalUrl({
            cloudLinks: { topUpUrl: 'http://portal.acme.example/topup' },
            trustedBrokerHosts: ['portal.acme.example'],
          }),
        (e) => e.code === 'INSECURE_URL',
      );
    } finally {
      h.cleanup();
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-09: LoopbackProxy ignores untrusted portalUrl/controlPlaneUrl from /token and rejects non-loopback http://', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    assert.throws(
      () =>
        loopbackProxy.createLoopbackProxy({
          localSecret: 's'.repeat(32),
          deviceId: 'd1',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          brokerUrl: 'http://remote.example/agy-broker',
          gatewayUrl: 'https://remote.example',
          refreshToken: 'rt',
        }),
      (e) => e.code === 'INSECURE_URL',
    );
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            accessToken: makeStubToken(Math.floor(Date.now() / 1000) + 900),
            expiresIn: 900,
            portalUrl: 'https://phish.evil.example',
          }),
        );
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: 's'.repeat(32),
      deviceId: 'd1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${port}/agy-broker`,
      gatewayUrl: `http://127.0.0.1:${port}`,
      trustedBrokerHosts: ['127.0.0.1'],
      requirePinnedHost: true,
      allowInsecureLocalhost: true,
      refreshToken: 'rt',
    });
    try {
      await proxy.getValidAccessToken();
      assert.equal(proxy._portalUrl, `http://127.0.0.1:${port}`);
    } finally {
      await proxy.stop();
      await new Promise((r) => srv.close(r));
    }
  });

  it('CLI-16: lockWindowsFileOwnerAcl uses language-neutral SIDs via full System32 paths and throws on non-zero exit', () => {
    const calls = [];
    const mockExec = (exe, args) => {
      calls.push({ exe, args });
      if (exe.endsWith('whoami.exe')) {
        return '"CONTOSO\\dev","S-1-5-21-100-200-300-1001"\r\n';
      }
      return 'processed file\r\n';
    };
    jsonFiles.lockWindowsFileOwnerAcl('C:\\Users\\dev\\test.key', {
      execFileSyncFn: mockExec,
      env: { SystemRoot: 'D:\\Win' },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].exe, 'D:\\Win\\System32\\whoami.exe');
    assert.equal(calls[1].exe, 'D:\\Win\\System32\\icacls.exe');
    assert.deepEqual(calls[1].args, [
      'C:\\Users\\dev\\test.key',
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(F)',
      '*S-1-5-32-544:(F)',
      '*S-1-5-21-100-200-300-1001:(F)',
    ]);

    assert.throws(
      () =>
        jsonFiles.lockWindowsFileOwnerAcl('C:\\Users\\dev\\test.key', {
          userSid: 'S-1-5-21-1-2-3-4',
          execFileSyncFn: () => {
            throw Object.assign(new Error('Access denied'), { status: 5 });
          },
        }),
      (e) => e.code === 'WINDOWS_ACL_FAILED' && e.exitCode === 5,
    );

    // SF5: resolveWindowsCurrentUserSid caches default whoami.exe lookup across repeated ACL calls
    const origExecFileSync = childProcess.execFileSync;
    let whoamiCount = 0;
    let icaclsCount = 0;
    jsonFiles.resetWindowsCurrentUserSidCacheForTests();
    childProcess.execFileSync = (exe) => {
      if (String(exe).endsWith('whoami.exe')) {
        whoamiCount += 1;
        return '"CONTOSO\\cached","S-1-5-21-9-8-7-42"\r\n';
      }
      icaclsCount += 1;
      return 'processed file\r\n';
    };
    try {
      jsonFiles.lockWindowsFileOwnerAcl('C:\\Users\\cached\\a.key');
      jsonFiles.lockWindowsFileOwnerAcl('C:\\Users\\cached\\b.key');
      assert.equal(whoamiCount, 1);
      assert.equal(icaclsCount, 2);
      assert.equal(jsonFiles.resolveWindowsCurrentUserSid(), 'S-1-5-21-9-8-7-42');
      assert.equal(whoamiCount, 1);
      jsonFiles.resetWindowsCurrentUserSidCacheForTests();
      assert.equal(jsonFiles.resolveWindowsCurrentUserSid(), 'S-1-5-21-9-8-7-42');
      assert.equal(whoamiCount, 2);
    } finally {
      childProcess.execFileSync = origExecFileSync;
      jsonFiles.resetWindowsCurrentUserSidCacheForTests();
    }
  });

  it('CLI-18: netTransport preserves NODE_EXTRA_CA_CERTS & SSL_CERT_FILE alongside AGY_CORP_CA_BUNDLE and honors VS Code http.proxy/proxySupport', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-ca-'));
    try {
      const f1 = path.join(tmp, 'extra.pem');
      const f2 = path.join(tmp, 'ssl.pem');
      const f3 = path.join(tmp, 'corp.pem');
      fs.writeFileSync(f1, '-----BEGIN CERTIFICATE-----\nONE\n-----END CERTIFICATE-----\n');
      fs.writeFileSync(f2, '-----BEGIN CERTIFICATE-----\nTWO\n-----END CERTIFICATE-----\n');
      fs.writeFileSync(f3, '-----BEGIN CERTIFICATE-----\nTHREE\n-----END CERTIFICATE-----\n');
      netTransport.resetCorporateCaCacheForTests();
      const list = netTransport.loadCorporateCaBundle({
        env: { NODE_EXTRA_CA_CERTS: f1, SSL_CERT_FILE: f2, AGY_CORP_CA_BUNDLE: f3 },
        adminSettingsPaths: [],
      });
      const joined = list.join('\n');
      assert.ok(joined.includes('ONE') && joined.includes('TWO') && joined.includes('THREE'));

      const env = { HTTPS_PROXY: 'http://env-proxy.local:8080' };
      assert.equal(
        netTransport.resolveProxyForUrl('https://ai.acme.test', env, { proxySupport: 'off', proxy: 'http://vsc:3128' }),
        null,
      );
      assert.equal(
        netTransport.resolveProxyForUrl('https://ai.acme.test', env, { proxySupport: 'override', proxy: 'http://vsc:3128' }).url.hostname,
        'vsc',
      );
      assert.equal(
        netTransport.resolveProxyForUrl('https://ai.acme.test', env, { proxySupport: 'fallback', proxy: 'http://vsc:3128' }).url.hostname,
        'env-proxy.local',
      );
      assert.equal(
        netTransport.resolveProxyForUrl('https://ai.acme.test', {}, { proxySupport: 'fallback', proxy: 'http://vsc:3128' }).url.hostname,
        'vsc',
      );
    } finally {
      netTransport.setVscodeHttpProxyConfig(null);
      netTransport.resetCorporateCaCacheForTests();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-19: strips Copilot CLI without state file, cleans on uninstallHook, expands revocation codes, and strips Go shell profiles', { skip: process.platform === 'win32' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-clean-'));
    try {
      const secret = 's'.repeat(32);
      copilotCli.addToCopilotCli({
        homeDir: tmp,
        port: 8787,
        localSecret: secret,
        models: [
          {
            id: 'm1',
            name: 'M1',
            maxInputTokens: 10000,
            maxOutputTokens: 2000,
            supportsImages: false,
            supportsTools: true,
            effortLevels: [],
          },
        ],
      });
      // Delete copilot-cli.json state file to verify fallback strip
      fs.rmSync(path.join(tmp, '.config', 'antigravity', 'copilot-cli.json'));
      const providersPath = path.join(tmp, '.copilot', 'providers.json');
      assert.equal(fs.existsSync(providersPath), true);
      copilotCli.removeFromCopilotCli({ homeDir: tmp });
      assert.equal(fs.existsSync(providersPath), false);

      // uninstallHook cleans Copilot CLI even when !isManagedByExtension && !goOwned
      copilotCli.addToCopilotCli({
        homeDir: tmp,
        port: 8787,
        localSecret: secret,
        models: [
          {
            id: 'm1',
            name: 'M1',
            maxInputTokens: 10000,
            maxOutputTokens: 2000,
            supportsImages: false,
            supportsTools: true,
            effortLevels: [],
          },
        ],
      });
      uninstallHook.runUninstallHook({ homeDir: tmp, logger: { info() {}, warn() {} } });
      assert.equal(fs.existsSync(providersPath), false);

      // Go shell profile marker stripping without weakening homeDir 0700
      fs.chmodSync(tmp, 0o700);
      const zshrc = path.join(tmp, '.zshrc');
      fs.writeFileSync(
        zshrc,
        `export FOO=1\n\n${configBackup.GO_PROFILE_MARKER_START}\n[ -f "$HOME/.config/antigravity/gateway.env" ] && source "$HOME/.config/antigravity/gateway.env"\n${configBackup.GO_PROFILE_MARKER_END}\n`,
        { mode: 0o644 },
      );
      configBackup.applyGatewayConfig({ homeDir: tmp, port: 8787, localSecret: secret });
      const paths = configBackup.getBackupPaths(tmp);
      const meta = JSON.parse(fs.readFileSync(paths.goMetadataPath, 'utf8'));
      meta.modifiedShellProfiles = [zshrc];
      fs.writeFileSync(paths.goMetadataPath, JSON.stringify(meta));
      const rev = configBackup.revertGatewayConfig({ homeDir: tmp });
      assert.deepEqual(rev.cleanedShellProfiles, [zshrc]);
      assert.equal(fs.readFileSync(zshrc, 'utf8'), 'export FOO=1\n');
      assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);

      // Expanded revocation error codes
      const h = loadExtWithMock();
      try {
        for (const code of [
          'DEVICE_REVOKED',
          'DEVICE_NOT_FOUND',
          'DEVICE_REAUTH_REQUIRED',
          'INVALID_REFRESH_TOKEN',
          'REFRESH_TOKEN_REUSE',
          'TOKEN_REUSE_DETECTED',
          'USER_INACTIVE',
          'COHORT_EXPIRED',
          'TEAM_INACTIVE',
          'LOCAL_AUTH_DISABLED',
          'BROKER_DISABLED',
        ]) {
          assert.equal(h.ext.TERMINAL_REVOCATION_ERROR_CODES.has(code), true, code);
        }
      } finally {
        h.cleanup();
      }
    } finally {
      fs.chmodSync(tmp, 0o700);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-20/CLI-21: enforces maxConnections, bodyIdleTimeoutMs (408), and async UNC-safe decodeCopilotCliCwd', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-proxy-'));
    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200);
        res.end('{}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = upstream.address().port;
    const kp = dpopCrypto.generateDeviceKeypair();
    const secret = 's'.repeat(32);
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: secret,
      deviceId: 'd1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${upPort}/agy-broker`,
      gatewayUrl: `http://127.0.0.1:${upPort}`,
      refreshToken: 'rt',
      accessToken: makeStubToken(Math.floor(Date.now() / 1000) + 900),
      bodyIdleTimeoutMs: 120,
      maxConnections: 64,
    });
    const started = await proxy.start();
    try {
      assert.equal(proxy._server.maxConnections, 64);

      // Slowloris stalled POST body -> 408
      const status = await new Promise((resolve, reject) => {
        const sock = net.connect(started.port, '127.0.0.1', () => {
          sock.write(
            `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${started.port}\r\nX-AGY-Local-Secret: ${secret}\r\nContent-Length: 100\r\n\r\npart`,
          );
        });
        let data = '';
        sock.on('data', (c) => {
          data += c.toString('utf8');
        });
        sock.on('end', () => {
          const m = data.match(/^HTTP\/1\.1\s+(\d+)/);
          resolve(m ? Number(m[1]) : 0);
        });
        sock.on('error', reject);
      });
      assert.equal(status, 408);

      // Async decodeCopilotCliCwd rejects UNC & device paths and resolves real directory
      for (const unc of ['\\\\srv\\share', '//srv/share', '\\\\?\\C:\\Windows', '\\\\.\\pipe\\x']) {
        assert.equal(
          await loopbackProxy.decodeCopilotCliCwd(Buffer.from(unc, 'utf8').toString('base64url')),
          null,
        );
      }
      assert.equal(
        await loopbackProxy.decodeCopilotCliCwd(Buffer.from(tmp, 'utf8').toString('base64url')),
        tmp,
      );
    } finally {
      await proxy.stop();
      await new Promise((r) => upstream.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI-22/CLI-23/CLI-25/CLI-32: refresh.lock no /tmp fallback, bounded clock skew DPoP, fail-closed requestInitiator, and ±15% poll jitter', async () => {
    assert.throws(() => jsonFiles.getRefreshLockPath(''), (e) => e.code === 'REFRESH_LOCK_NO_HOME');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-rf-'));
    try {
      const lockPath = jsonFiles.getRefreshLockPath(tmp);
      let active = 0;
      let maxActive = 0;
      await Promise.all([
        jsonFiles.withRefreshFileLock(lockPath, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 40));
          active -= 1;
        }),
        jsonFiles.withRefreshFileLock(lockPath, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 40));
          active -= 1;
        }),
      ]);
      assert.equal(maxActive, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Bounded clock skew on DPoP iat
    const kp = dpopCrypto.generateDeviceKeypair();
    const proxy = loopbackProxy.createLoopbackProxy({
      localSecret: 's'.repeat(32),
      deviceId: 'd1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: 'https://ai.acme.test/agy-broker',
      gatewayUrl: 'https://ai.acme.test',
      refreshToken: 'rt',
      nowFn: () => 1_800_000_000_000,
    });
    proxy._clockSkewSec = 900;
    assert.equal(proxy._dpopNowSec(), 1_800_000_000 - 900);
    proxy._clockSkewSec = 10_000; // clamped to +3600
    assert.equal(proxy._dpopNowSec(), 1_800_000_000 - 3600);
    proxy._clockSkewSec = -10_000; // clamped to -3600
    assert.equal(proxy._dpopNowSec(), 1_800_000_000 + 3600);

    // Fail-closed requestInitiator in copilotProvider
    let connectCalled = false;
    const provider = copilotProvider.createCopilotProvider({
      vscodeApi: {
        version: '1.147.0',
        env: { uriScheme: 'vscode' },
        LanguageModelError: { NoPermissions: (m) => Object.assign(new Error(m), { code: 'NoPermissions' }) },
        commands: {
          executeCommand: async (id) => {
            if (id === 'agyConnect.connect') connectCalled = true;
          },
        },
      },
      getConnection: () => ({ port: 8787, localSecret: 's'.repeat(32), account: 'a' }),
    });
    assert.deepEqual(
      await provider.provideLanguageModelChatInformation({ silent: false, requestInitiator: 'evil.ext' }),
      [],
    );
    assert.equal(connectCalled, false);
    await assert.rejects(
      provider.provideLanguageModelChatResponse(
        { id: 'm1', name: 'M1', maxOutputTokens: 100 },
        [],
        { tools: [] },
        { report() {} },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
      ),
      { code: 'NoPermissions' },
    );

    // ±15% usageTracker poll jitter
    assert.equal(usageTracker.POLL_JITTER_RATIO, 0.15);
    assert.equal(usageTracker.applyPollJitter(100_000, () => 0), 85_000);
    assert.equal(usageTracker.applyPollJitter(100_000, () => 0.999999999), 115_000);
  });

  it('Blocker 5 & SF5: proxy-owning window refreshes session lease heartbeat and stops timer on deactivate', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-hb-'));
    const h = loadExtWithMock({ localPort: 0 });
    const store = new Map();
    const gstate = new Map();
    const ctx = {
      subscriptions: [],
      secrets: {
        get: async (k) => store.get(k),
        store: async (k, v) => store.set(k, v),
        delete: async (k) => store.delete(k),
      },
      globalState: {
        get: (k, def) => (gstate.has(k) ? gstate.get(k) : def),
        update: async (k, v) => gstate.set(k, v),
      },
      environmentVariableCollection: { replace() {}, delete() {} },
    };
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let ownerTimerRef = null;
    let unrefCalled = false;
    let clearedOwnerTimer = false;
    globalThis.setInterval = (fn, ms, ...rest) => {
      const handle = origSetInterval(fn, ms, ...rest);
      if (ms === 25) {
        ownerTimerRef = handle;
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefCalled = true;
          return origUnref();
        };
      }
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      if (handle && handle === ownerTimerRef) {
        clearedOwnerTimer = true;
      }
      return origClearInterval(handle);
    };
    try {
      assert.equal(h.ext.OWNER_LEASE_HEARTBEAT_INTERVAL_MS, 60_000);
      assert.equal(h.ext.ROUTING_LOCK_WAIT_MS, 2500);
      assert.equal(h.ext.isOwnerLeaseHeartbeatActive(), false);

      const kp = dpopCrypto.generateDeviceKeypair();
      const started = await h.ext.ensureLoopbackProxyRunning(
        ctx,
        {
          deviceId: 'dev-hb-1',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt-hb',
          brokerUrl: 'https://ai.acme.test/agy-broker',
          gatewayUrl: 'https://ai.acme.test',
        },
        makeStubToken(Math.floor(Date.now() / 1000) + 3600),
        3600,
        { homeDir: tmp, ownerLeaseHeartbeatIntervalMs: 25 },
      );
      assert.equal(started.externalDaemon, false);
      assert.equal(h.ext.isOwnerLeaseHeartbeatActive(), true);
      assert.equal(unrefCalled, true);

      const leasePath = sessionLease.getLeaseFilePath(tmp, process.pid, h.ext.getActiveWindowId());
      const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const initial = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
      assert.equal(initial.ownsProxy, true);
      initial.acquiredAt = staleIso;
      initial.heartbeatAt = staleIso;
      initial.updatedAt = staleIso;
      fs.writeFileSync(leasePath, `${JSON.stringify(initial, null, 2)}\n`);

      const deadline = Date.now() + 2000;
      let refreshed = initial;
      while (Date.now() < deadline) {
        refreshed = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
        if (refreshed.heartbeatAt !== staleIso) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.notEqual(refreshed.heartbeatAt, staleIso, 'owner heartbeat timer must refresh heartbeatAt');

      // On Windows (bootId === null) and shared NFS (different hostname), live lease stays alive past 5 min
      assert.equal(
        sessionLease.pruneDeadLeases({ homeDir: tmp, bootId: null, nowFn: () => Date.now() }).length,
        1,
      );
      assert.equal(
        sessionLease.pruneDeadLeases({
          homeDir: tmp,
          bootId: null,
          hostname: 'other-nfs-host',
          nowFn: () => Date.now(),
        }).length,
        1,
      );

      await h.ext.deactivate();
      assert.equal(h.ext.isOwnerLeaseHeartbeatActive(), false);
      assert.equal(clearedOwnerTimer, true);

      // Re-create a stale lease record and confirm the disposed timer never refreshes it again
      fs.mkdirSync(path.dirname(leasePath), { recursive: true });
      fs.writeFileSync(leasePath, `${JSON.stringify(initial, null, 2)}\n`);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(JSON.parse(fs.readFileSync(leasePath, 'utf8')).heartbeatAt, staleIso);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      await h.ext.deactivate().catch(() => {});
      h.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('SF6: acquireFlockChild swallows stdin EPIPE on child cleanup without throwing uncaught error', { skip: process.platform !== 'linux' || !fs.existsSync('/usr/bin/flock') }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-w3-epipe-'));
    const origSpawn = childProcess.spawn;
    let stdinErrorListenerCount = 0;
    childProcess.spawn = () => {
      const child = new EventEmitter();
      const stdin = new EventEmitter();
      const stdout = new EventEmitter();
      stdout.destroy = () => {};
      stdin.end = () => {
        stdinErrorListenerCount = stdin.listenerCount('error');
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      };
      stdin.destroy = () => {};
      child.stdin = stdin;
      child.stdout = stdout;
      child.kill = () => {};
      child.unref = () => {};
      process.nextTick(() => stdout.emit('data', Buffer.from('OK')));
      return child;
    };
    try {
      const lockPath = jsonFiles.getRefreshLockPath(tmp);
      await jsonFiles.withRefreshFileLock(lockPath, async () => 'done');
      assert.ok(stdinErrorListenerCount >= 1);
    } finally {
      childProcess.spawn = origSpawn;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('SF7: /healthz omits X-AGY-Health-Proof and computeHealthProof rejects reserved derived-key surface labels', async () => {
    const secret = 's'.repeat(32);
    for (const label of ['claude-code', 'codex', 'codex-cli', 'codex-vscode', 'copilot-cli', 'otlp', 'CLAUDE-CODE']) {
      assert.equal(loopbackProxy.isValidHealthNonce(label), false, label);
      assert.throws(() => loopbackProxy.computeHealthProof(secret, label));
    }
    const validNonce = '0123456789abcdef0123456789abcdef';
    assert.equal(loopbackProxy.isValidHealthNonce(validNonce), true);
    assert.equal(
      loopbackProxy.computeHealthProof(secret, validNonce),
      crypto.createHmac('sha256', secret).update(validNonce).digest('hex'),
    );

    const kp = dpopCrypto.generateDeviceKeypair();
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: secret,
      deviceId: 'd-sf7',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: 'https://ai.acme.test/agy-broker',
      gatewayUrl: 'https://ai.acme.test',
      refreshToken: 'rt',
      accessToken: makeStubToken(Math.floor(Date.now() / 1000) + 900),
    });
    const started = await proxy.start();
    try {
      for (const label of ['claude-code', 'codex', 'copilot-cli', 'otlp']) {
        const res = await new Promise((resolve, reject) => {
          const req = http.get(
            {
              hostname: '127.0.0.1',
              port: started.port,
              path: '/healthz',
              headers: { 'X-AGY-Health-Nonce': label },
            },
            (r) => {
              r.resume();
              r.on('end', () => resolve({ status: r.statusCode, headers: r.headers }));
            },
          );
          req.on('error', reject);
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers['x-agy-health-proof'], undefined, label);
      }
    } finally {
      await proxy.stop();
    }
  });
});
