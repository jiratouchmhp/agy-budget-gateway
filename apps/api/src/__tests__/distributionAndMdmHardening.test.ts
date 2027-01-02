import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SetupManifestResponseSchema, type MdmBundleResponse } from '@agy/shared';
import { loadConfig } from '../config.js';
import { resolvePublicEndpoints } from '../routes/context.js';
import { buildApp, type BuiltApp } from '../server.js';

function assertValidBash32(script: string): void {
  expect(script).not.toMatch(/\$\{[A-Za-z0-9_]+(?:,,|\^\^)\}/);
  expect(script).not.toContain('sed -i');
  expect(script).not.toMatch(/\b(?:readarray|mapfile)\b/);
  execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
}

describe('External Release Mirrors, Installer Revert & MDM Hardening', () => {
  let built: BuiltApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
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

  it('parses CLIENT_RELEASE_BASE_URL safely in loadConfig (https-only, trimmed, trailing slash stripped)', () => {
    const prev = process.env.CLIENT_RELEASE_BASE_URL;
    try {
      process.env.CLIENT_RELEASE_BASE_URL =
        '  https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v1.1.0///  ';
      const validCfg = loadConfig();
      expect(validCfg.clientReleaseBaseUrl).toBe(
        'https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v1.1.0',
      );

      process.env.CLIENT_RELEASE_BASE_URL = 'http://insecure.example.com/releases/v1.1.0';
      const insecureCfg = loadConfig();
      expect(insecureCfg.clientReleaseBaseUrl).toBe('');

      process.env.CLIENT_RELEASE_BASE_URL = '   ';
      const emptyCfg = loadConfig();
      expect(emptyCfg.clientReleaseBaseUrl).toBe('');
    } finally {
      if (prev === undefined) {
        delete process.env.CLIENT_RELEASE_BASE_URL;
      } else {
        process.env.CLIENT_RELEASE_BASE_URL = prev;
      }
    }
  });

  it('distinguishes bare/API officialDownloadDomain from static release mirror paths in resolvePublicEndpoints', () => {
    const baseCfg = {
      controlPlaneHost: 'https://portal.example.test',
      gatewayPublicHost: 'https://gw.example.test',
      trustIapHeaders: false,
      authMode: 'self_serve' as const,
      clientReleaseBaseUrl: '',
    };

    // 1. Bare origin -> branded API proxy domain (existing behavior)
    const bare = resolvePublicEndpoints(
      {
        controlPlaneHost: baseCfg.controlPlaneHost,
        gatewayPublicHost: baseCfg.gatewayPublicHost,
        officialDownloadDomain: 'https://downloads.ai.gov.example/',
      },
      baseCfg,
    );
    expect(bare.setupBaseUrl).toBe('https://downloads.ai.gov.example/api/v1/setup');
    expect(bare.externalReleaseBaseUrl).toBeNull();

    // 2. Explicit setup API paths -> branded API proxy domain (existing behavior)
    for (const apiPath of [
      'https://downloads.ai.gov.example/setup',
      'https://downloads.ai.gov.example/api/v1/setup',
      'https://downloads.ai.gov.example/agy-broker/setup',
    ]) {
      const apiEndpoints = resolvePublicEndpoints(
        {
          controlPlaneHost: baseCfg.controlPlaneHost,
          gatewayPublicHost: baseCfg.gatewayPublicHost,
          officialDownloadDomain: apiPath,
        },
        baseCfg,
      );
      expect(apiEndpoints.setupBaseUrl).toBe(apiPath);
      expect(apiEndpoints.externalReleaseBaseUrl).toBeNull();
    }

    // 3. Static release mirror path (GitHub Releases / GCS) -> preserves working API setupBaseUrl + sets externalReleaseBaseUrl
    const ghMirror =
      'https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v1.1.0';
    const staticDirect = resolvePublicEndpoints(
      {
        controlPlaneHost: baseCfg.controlPlaneHost,
        gatewayPublicHost: baseCfg.gatewayPublicHost,
        officialDownloadDomain: `${ghMirror}/`,
      },
      baseCfg,
    );
    expect(staticDirect.setupBaseUrl).toBe('https://portal.example.test/api/v1/setup');
    expect(staticDirect.externalReleaseBaseUrl).toBe(ghMirror);

    const gcsMirror = 'https://storage.googleapis.com/enterprise-releases/v1.1.0';
    const staticRelay = resolvePublicEndpoints(
      {
        controlPlaneHost: baseCfg.controlPlaneHost,
        gatewayPublicHost: baseCfg.gatewayPublicHost,
        officialDownloadDomain: gcsMirror,
      },
      { ...baseCfg, trustIapHeaders: true },
    );
    expect(staticRelay.setupBaseUrl).toBe('https://gw.example.test/agy-broker/setup');
    expect(staticRelay.externalReleaseBaseUrl).toBe(gcsMirror);

    // 4. Fallback to config.clientReleaseBaseUrl when officialDownloadDomain is null
    const envFallback = resolvePublicEndpoints(
      {
        controlPlaneHost: baseCfg.controlPlaneHost,
        gatewayPublicHost: baseCfg.gatewayPublicHost,
        officialDownloadDomain: null,
      },
      { ...baseCfg, clientReleaseBaseUrl: `${gcsMirror}/` },
    );
    expect(envFallback.setupBaseUrl).toBe('https://portal.example.test/api/v1/setup');
    expect(envFallback.externalReleaseBaseUrl).toBe(gcsMirror);
  });

  it('serves local artifacts on setupBaseUrl and mirrors missing packages via static officialDownloadDomain or CLIENT_RELEASE_BASE_URL', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mirror-test-'));
    tempDirs.push(tmpDir);

    const localBin = Buffer.from('#!/bin/sh\necho agy-connect-linux\n', 'utf8');
    const localDeb = Buffer.from('!<arch>\nlocal-deb-package\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-linux-amd64'), localBin);
    fs.writeFileSync(path.join(tmpDir, 'agy-connect-linux-amd64.deb'), localDeb);

    const binSha = crypto.createHash('sha256').update(localBin).digest('hex');
    const debSha = crypto.createHash('sha256').update(localDeb).digest('hex');
    const mirroredPkgSha = 'a'.repeat(64);
    fs.writeFileSync(
      path.join(tmpDir, 'checksums.txt'),
      [
        `${binSha}  agy-connect-linux-amd64`,
        `${debSha}  agy-connect-linux-amd64.deb`,
        `${mirroredPkgSha}  agy-connect-macos-universal.pkg`,
      ].join('\n') + '\n',
      'utf8',
    );

    const envMirror = 'https://storage.googleapis.com/agy-public-releases/v2.0.0';
    const relaySecret = 'dist-mdm-test-relay-secret-0123456789';
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      brokerRelaySecret: relaySecret,
      gatewayPublicHost: 'https://gw.example.test',
      controlPlaneHost: 'https://cp.example.test',
      clientDownloadsDir: tmpDir,
      clientReleaseBaseUrl: envMirror,
    });

    // A. With CLIENT_RELEASE_BASE_URL set and officialDownloadDomain unset:
    const envManifestRes = await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' });
    expect(envManifestRes.statusCode).toBe(200);
    const envManifest = SetupManifestResponseSchema.parse(envManifestRes.json());
    expect(envManifest.checksumsUrl).toBe('https://cp.example.test/api/v1/setup/checksums.txt');
    expect(envManifest.artifacts.find((a) => a.id === 'binary-linux-amd64')).toMatchObject({
      available: true,
      downloadUrl: 'https://cp.example.test/api/v1/setup/binary/linux/amd64',
    });
    expect(envManifest.artifacts.find((a) => a.id === 'linux-deb')).toMatchObject({
      available: true,
      sizeBytes: localDeb.length,
      sha256: debSha,
      downloadUrl: 'https://cp.example.test/api/v1/setup/package/linux-deb',
    });
    expect(envManifest.artifacts.find((a) => a.id === 'macos-pkg')).toMatchObject({
      available: true,
      sizeBytes: null,
      sha256: mirroredPkgSha,
      downloadUrl: `${envMirror}/agy-connect-macos-universal.pkg`,
    });
    expect(envManifest.artifacts.find((a) => a.id === 'windows-msi')).toMatchObject({
      available: false,
      sizeBytes: null,
      sha256: null,
      downloadUrl: 'https://cp.example.test/api/v1/setup/package/windows-msi',
    });

    const envRedirectRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/macos-pkg',
    });
    expect(envRedirectRes.statusCode).toBe(302);
    expect(envRedirectRes.headers.location).toBe(`${envMirror}/agy-connect-macos-universal.pkg`);
    expect(envRedirectRes.headers['cache-control']).toBe('private, no-store');
    expect(envRedirectRes.headers['vary']).toBe('X-AGY-Broker-Relay');

    // Local .deb still streams directly (200), not redirected
    const localDebRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/linux-deb',
    });
    expect(localDebRes.statusCode).toBe(200);
    expect(localDebRes.rawPayload.equals(localDeb)).toBe(true);

    // B. Override with static GitHub Releases officialDownloadDomain:
    const ghReleaseUrl =
      'https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v2.0.0';
    const patchStaticRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { officialDownloadDomain: ghReleaseUrl },
    });
    expect(patchStaticRes.statusCode).toBe(200);

    const ghManifestRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
      headers: {
        'x-agy-broker-relay': 'true',
        'x-agy-relay-secret': relaySecret,
      },
    });
    expect(ghManifestRes.statusCode).toBe(200);
    const ghManifest = SetupManifestResponseSchema.parse(ghManifestRes.json());
    // Working API setupBaseUrl stays on gateway relay, NOT GitHub Releases!
    expect(ghManifest.checksumsUrl).toBe('https://gw.example.test/agy-broker/setup/checksums.txt');
    expect(ghManifest.artifacts.find((a) => a.id === 'binary-linux-amd64')).toMatchObject({
      available: true,
      downloadUrl: 'https://gw.example.test/agy-broker/setup/binary/linux/amd64',
    });
    expect(ghManifest.artifacts.find((a) => a.id === 'macos-pkg')).toMatchObject({
      available: true,
      sizeBytes: null,
      sha256: mirroredPkgSha,
      downloadUrl: `${ghReleaseUrl}/agy-connect-macos-universal.pkg`,
    });

    const ghRedirectRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/macos-pkg',
    });
    expect(ghRedirectRes.statusCode).toBe(302);
    expect(ghRedirectRes.headers.location).toBe(`${ghReleaseUrl}/agy-connect-macos-universal.pkg`);
    expect(ghRedirectRes.headers['cache-control']).toBe('private, no-store');
    expect(ghRedirectRes.headers['vary']).toBe('X-AGY-Broker-Relay');

    // /checksums.txt and /binary/linux/amd64 continue serving from the API
    const sumsRes = await built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt' });
    expect(sumsRes.statusCode).toBe(200);
    expect(sumsRes.body).toContain(`${binSha}  agy-connect-linux-amd64`);
    const binRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/binary/linux/amd64',
    });
    expect(binRes.statusCode).toBe(200);
    expect(binRes.rawPayload.equals(localBin)).toBe(true);

    // C. Bare-domain officialDownloadDomain with NO CLIENT_RELEASE_BASE_URL keeps branded API proxy + 404 for missing pkg
    await built.app.close();
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://gw.example.test',
      controlPlaneHost: 'https://cp.example.test',
      clientDownloadsDir: tmpDir,
      clientReleaseBaseUrl: '',
    });
    await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { officialDownloadDomain: 'https://downloads.ai.gov.example' },
    });
    const bareManifestRes = await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' });
    expect(bareManifestRes.statusCode).toBe(200);
    const bareManifest = SetupManifestResponseSchema.parse(bareManifestRes.json());
    expect(bareManifest.checksumsUrl).toBe(
      'https://downloads.ai.gov.example/api/v1/setup/checksums.txt',
    );
    expect(bareManifest.artifacts.find((a) => a.id === 'binary-linux-amd64')).toMatchObject({
      available: true,
      downloadUrl: 'https://downloads.ai.gov.example/api/v1/setup/binary/linux/amd64',
    });
    expect(bareManifest.artifacts.find((a) => a.id === 'macos-pkg')).toMatchObject({
      available: false,
      sizeBytes: null,
      sha256: null,
      downloadUrl: 'https://downloads.ai.gov.example/api/v1/setup/package/macos-pkg',
    });
    const bareMissingPkg = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/package/macos-pkg',
    });
    expect(bareMissingPkg.statusCode).toBe(404);
    expect(bareMissingPkg.json().code).toBe('PACKAGE_NOT_FOUND');
  });

  it('hardens install.sh, uninstall.sh, and uninstall.ps1 scripts', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://gw.example.test',
      controlPlaneHost: 'https://cp.example.test',
    });

    await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { allowPipeToShellInstallers: true },
    });

    // 1. install.sh must NOT try to npm install non-existent @google/antigravity
    const installShRes = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.sh' });
    expect(installShRes.statusCode).toBe(200);
    expect(installShRes.body).not.toContain('@google/antigravity');
    expect(installShRes.body).not.toContain('npm install -g');
    expect(installShRes.body).toContain(
      "[INFO] 'agy' CLI not detected in PATH. Install Antigravity App or CLI before running prompts.",
    );
    assertValidBash32(installShRes.body);

    // 2. uninstall.sh checks original-config.json / original-config.absent first and removes all state files
    const uninstallShRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/uninstall.sh',
    });
    expect(uninstallShRes.statusCode).toBe(200);
    const unSh = uninstallShRes.body;
    assertValidBash32(unSh);
    expect(unSh).toContain('original-config.json');
    expect(unSh).toContain('original-config.absent');
    expect(unSh.indexOf('original-config.json')).toBeLessThan(unSh.indexOf('config.json.*'));
    expect(unSh.indexOf('original-config.absent')).toBeLessThan(unSh.indexOf('config.json.*'));
    for (const expectedArtifact of [
      'gateway.env',
      'credentials.enc',
      'credentials.*.enc',
      'profiles.json',
      'active_profile',
      'device.json',
      '.local/bin/agy-connect',
    ]) {
      expect(unSh).toContain(expectedArtifact);
    }

    // 3. uninstall.ps1 checks both backup locations, clears AGY_LLM_GATEWAY_HEADERS, and removes DPAPI/encrypted creds
    const uninstallPs1Res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/uninstall.ps1',
    });
    expect(uninstallPs1Res.statusCode).toBe(200);
    const unPs1 = uninstallPs1Res.body;
    expect(unPs1).toContain('.config\\antigravity');
    expect(unPs1).toContain('$env:LOCALAPPDATA');
    expect(unPs1).toContain('original-config.json');
    expect(unPs1).toContain('original-config.absent');
    expect(unPs1.indexOf('original-config.json')).toBeLessThan(unPs1.indexOf('config.json.*'));
    expect(unPs1).toContain('AGY_LLM_GATEWAY_HEADERS');
    for (const expectedArtifact of [
      'gateway.env',
      'credentials.enc',
      'credentials.*.enc',
      'profiles.json',
      'active_profile',
      'device.json',
      'credentials.dpapi',
      'agy-connect.exe',
    ]) {
      expect(unPs1).toContain(expectedArtifact);
    }
  });

  it('hardens macOS and Windows MDM bundles across broker, mtls, and direct_paygo modes', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://gw.example.test',
      controlPlaneHost: 'https://cp.example.test',
      corpCaCertPath: '',
    });

    // Even when officialDownloadDomain is a static GitHub Release path, MDM scripts keep downloading from working API setupBaseUrl
    await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: {
        officialDownloadDomain:
          'https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway/releases/download/v1.1.0',
      },
    });

    // 1. macOS broker bundle: omits gateway.customHeaders, bootstraps & kickstarts console user LaunchAgent non-fatally
    const macBrokerRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=broker',
    });
    expect(macBrokerRes.statusCode).toBe(200);
    const macBroker = macBrokerRes.json() as MdmBundleResponse;
    const macAdmin = JSON.parse(macBroker.adminSettingsJson);
    expect(macAdmin.gateway.enabled).toBe(true);
    expect(macAdmin.gateway.url).toBe('http://127.0.0.1:8787');
    expect(macAdmin.gateway.customHeaders).toBeUndefined();
    expect(macBroker.installScriptContent).toContain('https://cp.example.test/api/v1/setup/binary/darwin/');
    expect(macBroker.installScriptContent).toContain('stat -f%Su /dev/console');
    expect(macBroker.installScriptContent).toContain('launchctl bootout "gui/${CONSOLE_UID}"');
    expect(macBroker.installScriptContent).toContain('launchctl bootstrap "gui/${CONSOLE_UID}"');
    expect(macBroker.installScriptContent).toContain(
      'launchctl kickstart -k "gui/${CONSOLE_UID}/com.antigravity.connect"',
    );
    expect(macBroker.installScriptContent).toContain('|| true');
    assertValidBash32(macBroker.installScriptContent);

    // 2. Windows broker bundle: ProgramFiles\Antigravity, Users:(RX), Machine PATH, install-state.json, upgraded detect script
    const winBrokerRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?mode=broker',
    });
    expect(winBrokerRes.statusCode).toBe(200);
    const winBroker = winBrokerRes.json() as MdmBundleResponse;
    const winBrokerAdmin = JSON.parse(winBroker.adminSettingsJson);
    expect(winBrokerAdmin.gateway.customHeaders).toBeUndefined();
    expect(winBroker.installScriptContent).toContain("Join-Path $env:ProgramFiles 'Antigravity'");
    expect(winBroker.installScriptContent).not.toContain('ProgramData\\Antigravity\\bin');
    expect(winBroker.installScriptContent).toContain("'*S-1-5-32-545:(RX)'");
    expect(winBroker.installScriptContent).toContain(
      "[Environment]::SetEnvironmentVariable('Path', $UpdatedPath, 'Machine')",
    );
    expect(winBroker.installScriptContent).toContain("Join-Path $TargetDir 'install-state.json'");
    expect(winBroker.installScriptContent).toContain("'*S-1-5-32-545:(R)'");
    expect(winBroker.notes.join(' ')).toContain('%ProgramFiles%\\Antigravity\\agy-connect.exe');
    expect(winBroker.notes.join(' ')).not.toContain('ProgramData\\Antigravity\\bin');

    expect(winBroker.detectOrServiceContent).toContain('ConvertFrom-Json');
    expect(winBroker.detectOrServiceContent).toContain('$settings.gateway.enabled -ne $true');
    expect(winBroker.detectOrServiceContent).toContain('127\\.0\\.0\\.1');
    expect(winBroker.detectOrServiceContent).toContain('$env:ProgramFiles');
    expect(winBroker.detectOrServiceContent).toContain('agy-connect.exe');
    expect(winBroker.detectOrServiceContent).toContain("TaskName     = 'AntigravityConnect'");
    expect(winBroker.detectOrServiceContent).toContain('Get-ScheduledTask');

    // 3. Windows mTLS bundle: install-state.json + cert validity check in detect script
    const winMtlsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?mode=mtls',
    });
    expect(winMtlsRes.statusCode).toBe(200);
    const winMtls = winMtlsRes.json() as MdmBundleResponse;
    expect(winMtls.installScriptContent).toContain("Join-Path $TargetDir 'install-state.json'");
    expect(winMtls.detectOrServiceContent).toContain('ConvertFrom-Json');
    expect(winMtls.detectOrServiceContent).toContain('$settings.gateway.enabled -ne $true');
    expect(winMtls.detectOrServiceContent).toContain('clientCertPath');
    expect(winMtls.detectOrServiceContent).toContain('clientKeyPath');
    expect(winMtls.detectOrServiceContent).toContain('X509Certificate2');
    expect(winMtls.detectOrServiceContent).toContain('$cert.NotBefore -le $now -and $cert.NotAfter -gt $now');

    // 4. Windows direct_paygo bundle: install-state.json + licenseType/gcpProjectId check in detect script
    const winPaygoRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?mode=direct_paygo&gcpProjectId=sample-corp-ai-01&gcpLocation=global',
    });
    expect(winPaygoRes.statusCode).toBe(200);
    const winPaygo = winPaygoRes.json() as MdmBundleResponse;
    expect(winPaygo.installScriptContent).toContain("Join-Path $TargetDir 'install-state.json'");
    expect(winPaygo.detectOrServiceContent).toContain('ConvertFrom-Json');
    expect(winPaygo.detectOrServiceContent).toContain('$settings.gateway.enabled -ne $false');
    expect(winPaygo.detectOrServiceContent).toContain("$settings.authControls.licenseType -ne 'paygo'");
    expect(winPaygo.detectOrServiceContent).toContain('$settings.authControls.gcpProjectId');
  });
});
