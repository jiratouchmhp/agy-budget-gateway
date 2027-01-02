import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MdmBundleResponseSchema, SetupManifestResponseSchema } from '@agy/shared';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { clearSetupArtifactHashCache } from '../routes/setup.js';
import { buildApp, type BuiltApp } from '../server.js';
import { clearStampedVsixCache, parseZipEntries } from '../services/vsixStamper.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const EXT_ROOT = path.join(REPO_ROOT, 'client', 'agy-connect-vscode');
const BUILD_VSIX_URL = pathToFileURL(path.join(EXT_ROOT, 'scripts', 'build_vsix.mjs')).href;
const RELAY_SECRET = 'wave3-clients-mdm-relay-secret-0123456789';

const tempDirs: string[] = [];
let built: BuiltApp | null = null;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertValidBash32(script: string): void {
  expect(script).not.toMatch(/\$\{[A-Za-z0-9_]+(?:,,|\^\^)\}/);
  expect(script).not.toMatch(/(^|\s)sed\s+-i(\s|$)/m);
  expect(script).not.toMatch(/\b(?:readarray|mapfile)\b/);
  execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
}

afterEach(async () => {
  if (built) {
    await built.app.close();
    built = null;
  }
  clearStampedVsixCache();
  clearSetupArtifactHashCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Wave 3 (W3-C): Immutable VSIX, MDM Kits, Packaging, Static MDM, Workflows & Retirement', () => {
  it('CLI-01 & CLI-29: bumps defaults to 2.0.0, upgrades Dockerfile Go to 1.25, serves immutable VSIX + verbatim SHA256SUMS + Ed25519 signature', async () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('2.0.0');
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'apps/api/Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/FROM golang:1\.25-alpine(?:@sha256:[0-9a-f]{64})? AS agy-connect-builder/);
    expect(dockerfile).not.toContain('golang:1.24');
    expect(dockerfile.match(/ARG AGY_CONNECT_VERSION=2\.0\.0/g)).toHaveLength(2);

    const downloadsDir = makeTempDir('agy-w3-immutable-');
    const vsixPath = path.join(downloadsDir, 'agy-connect.vsix');
    const mod = (await import(BUILD_VSIX_URL)) as {
      buildVsix: (opts: { rootDir: string; outPath: string }) => void;
    };
    mod.buildVsix({ rootDir: EXT_ROOT, outPath: vsixPath });
    const rawVsix = fs.readFileSync(vsixPath);
    const vsixSha = sha256Hex(rawVsix);

    // Deliberately include CRLF and trailing comment/extra lines to prove verbatim byte serving
    const rawSums = Buffer.from(`${vsixSha}  agy-connect.vsix\r\n`, 'utf8');
    fs.writeFileSync(path.join(downloadsDir, 'SHA256SUMS'), rawSums);

    // Sign SHA256SUMS with an ephemeral Ed25519 keypair (zero committed key material)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const sigRaw = crypto.sign(null, rawSums, privateKey);
    const sigPayload = Buffer.from(`${sigRaw.toString('base64')}\n`, 'utf8');
    fs.writeFileSync(path.join(downloadsDir, 'SHA256SUMS.sig'), sigPayload);

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      brokerRelaySecret: RELAY_SECRET,
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gw.acme.dev',
      clientDownloadsDir: downloadsDir,
    });

    const [org] = await built.services.repo.listOrganizations();
    await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/hierarchy/orgs/${org!.orgId}`,
      payload: { name: 'Renamed Corp Holdings' },
    });

    const [vsixDirect, vsixRelay, sumsRes, sigRes, sumsSigRes, manifestRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/setup/extension.vsix' }),
      built.app.inject({
        method: 'GET',
        url: '/api/v1/setup/extension.vsix',
        headers: { 'x-agy-broker-relay': '1', 'x-agy-relay-secret': RELAY_SECRET },
      }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt.sig' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/SHA256SUMS.sig' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' }),
    ]);

    expect(vsixDirect.statusCode).toBe(200);
    expect(vsixDirect.rawPayload.equals(rawVsix)).toBe(true);
    expect(vsixRelay.rawPayload.equals(rawVsix)).toBe(true);
    expect(parseZipEntries(vsixDirect.rawPayload).some((e) => e.name === 'extension/defaults.json')).toBe(
      false,
    );

    expect(sumsRes.statusCode).toBe(200);
    expect(sumsRes.rawPayload.equals(rawSums)).toBe(true);
    expect(sigRes.statusCode).toBe(200);
    expect(sigRes.rawPayload.equals(sigPayload)).toBe(true);
    expect(sumsSigRes.statusCode).toBe(200);
    expect(sumsSigRes.rawPayload.equals(sigPayload)).toBe(true);

    // End-to-end Ed25519 signature verification against served verbatim bytes
    const decodedSig = Buffer.from(sigRes.rawPayload.toString('utf8').trim(), 'base64');
    expect(crypto.verify(null, sumsRes.rawPayload, publicKey, decodedSig)).toBe(true);

    const manifest = SetupManifestResponseSchema.parse(manifestRes.json());
    expect(manifest.vsixSha256).toBe(vsixSha);
    expect(manifestRes.json().latestVersion).toBe('2.0.0');
    expect(manifestRes.json().checksumsSigUrl).toBe(
      'https://portal.acme.dev/api/v1/setup/checksums.txt.sig',
    );
  });

  it('CLI-05: wires user-context Windows VSIX kit, service install, and real extension detection scripts across all 3 OSes', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gw.acme.dev',
    });

    for (const targetOs of ['macos', 'windows', 'linux'] as const) {
      for (const mode of ['extension_only', 'extension_and_agent'] as const) {
        const res = await built.app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=${mode}`,
        });
        expect(res.statusCode, res.body).toBe(200);
        const raw = res.json() as Record<string, unknown>;
        const bundle = MdmBundleResponseSchema.parse(raw);

        const managedCfg = JSON.parse(bundle.adminSettingsJson) as Record<string, unknown>;
        expect(managedCfg['agyConnect.autoUpdate']).toBe('notify');
        expect(managedCfg['agyConnect.requirePinnedHost']).toBe(true);

        const detect = bundle.detectOrServiceContent ?? '';
        expect(detect).toContain('.vscode');
        expect(detect).toContain('.antigravity');
        expect(detect).toContain('--list-extensions');

        if (targetOs === 'macos' || targetOs === 'linux') {
          assertValidBash32(bundle.installScriptContent);
          assertValidBash32(detect);
          expect(bundle.installScriptContent).toContain("--proto '=https' --tlsv1.2");
        }

        if (targetOs === 'windows') {
          expect(bundle.installScriptContent).toContain(
            '[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12',
          );
          expect(bundle.installScriptContent).toContain('Assert-NotReparsePoint');
          expect(bundle.installScriptContent).toContain('*S-1-5-18');
          expect(bundle.installScriptContent).toContain('*S-1-5-32-544');
          expect(bundle.installScriptContent).toContain('*S-1-5-32-545');
          expect(bundle.installScriptContent).not.toMatch(/icacls[^\n]*'(?:SYSTEM|Administrators|Users):/);
          expect(bundle.installScriptContent).toContain('Active Setup');
          expect(bundle.installScriptContent).toContain("-Name 'StubPath' -Type ExpandString");
          expect(bundle.installScriptContent).toContain("S-1-5-18");

          const userFilename = String(raw.userInstallScriptFilename ?? '');
          const userScript = String(raw.userInstallScriptContent ?? '');
          expect(userFilename).toContain('user.ps1');
          expect(userScript).toContain("if ($CurrentSid -eq 'S-1-5-18')");
          expect(userScript).toContain('--install-extension');
          expect(userScript).toContain(
            '[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12',
          );
          if (mode === 'extension_and_agent') {
            expect(userScript).toContain('service install');
          } else {
            expect(userScript).not.toContain('service install');
          }
        }
      }
    }

    // Execute the Linux detection script in an isolated sandbox HOME
    const linuxRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=extension_only',
    });
    const linuxBundle = MdmBundleResponseSchema.parse(linuxRes.json());
    const sandbox = makeTempDir('agy-w3-detect-');
    const policyFile = path.join(sandbox, 'managed_extension_settings.json');
    const fakeHome = path.join(sandbox, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(policyFile, linuxBundle.adminSettingsJson, 'utf8');

    const detectScript = (linuxBundle.detectOrServiceContent ?? '').replaceAll(
      '/etc/antigravity/managed_extension_settings.json',
      policyFile,
    );

    // Fails when only managed_extension_settings.json exists (extension absent)
    expect(() =>
      execFileSync('bash', ['-s'], {
        input: detectScript,
        env: { PATH: '/usr/bin:/bin', HOME: fakeHome },
        stdio: 'pipe',
      }),
    ).toThrow();

    // Succeeds once extension directory exists for the user
    fs.mkdirSync(
      path.join(fakeHome, '.vscode', 'extensions', 'antigravity-gateway.agy-connect-2.0.0'),
      { recursive: true },
    );
    const okOut = execFileSync('bash', ['-s'], {
      input: detectScript,
      env: { PATH: '/usr/bin:/bin', HOME: fakeHome },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(okOut).toContain('mode=extension_only');
  });

  it('CLI-06: populates Claude Code allowedMcpServers from org/BU/team policy and omits allowManagedMcpServersOnly when unconfigured', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gw.acme.dev',
    });

    const [org] = await built.services.repo.listOrganizations();
    const bu = await built.services.repo.createBusinessUnit({ orgId: org!.orgId, name: 'Platform' });
    const team = await built.services.repo.createTeam({
      orgId: org!.orgId,
      buId: bu.buId,
      name: 'Core',
      managerEmail: 'mgr@acme.dev',
    });

    // Unconfigured org policy -> omits both allowManagedMcpServersOnly and allowedMcpServers
    const uncfgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?mode=extension_only&includeToolPolicies=true',
    });
    const uncfgClaude = JSON.parse(
      uncfgRes.json().managedToolPolicies.find((p: { tool: string }) => p.tool === 'claude-code')
        .content,
    ) as Record<string, unknown>;
    expect(uncfgClaude.allowManagedMcpServersOnly).toBeUndefined();
    expect(uncfgClaude.allowedMcpServers).toBeUndefined();
    expect((uncfgClaude.permissions as { deny: string[] }).deny).toContain(
      'Read(%LOCALAPPDATA%\\Antigravity\\**)',
    );

    // Org policy sets ['github', 'jira', 'postgres']; BU narrows to ['github', 'jira']
    await built.services.repo.upsertBudgetPolicy('org', org!.orgId, {
      monthlyUsdLimit: 1000,
      allowedMcpServers: ['postgres', 'github', 'jira'],
    });
    await built.services.repo.upsertBudgetPolicy('bu', bu.buId, {
      monthlyUsdLimit: 500,
      allowedMcpServers: ['jira', 'github'],
    });

    const orgRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=extension_only&includeToolPolicies=true',
    });
    const orgClaude = JSON.parse(
      orgRes.json().managedToolPolicies.find((p: { tool: string }) => p.tool === 'claude-code')
        .content,
    ) as Record<string, unknown>;
    expect(orgClaude.allowManagedMcpServersOnly).toBe(true);
    expect(orgClaude.allowedMcpServers).toEqual([
      { serverName: 'github' },
      { serverName: 'jira' },
      { serverName: 'postgres' },
    ]);

    const teamRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/ops/mdm-bundle/linux?mode=broker&includeToolPolicies=true&teamId=${encodeURIComponent(team.teamId)}`,
    });
    const teamClaude = JSON.parse(
      teamRes.json().managedToolPolicies.find((p: { tool: string }) => p.tool === 'claude-code')
        .content,
    ) as Record<string, unknown>;
    expect(teamClaude.allowManagedMcpServersOnly).toBe(true);
    expect(teamClaude.allowedMcpServers).toEqual([
      { serverName: 'github' },
      { serverName: 'jira' },
    ]);
  });

  it('CLI-07, CLI-12, CLI-16, CLI-18, CLI-27, CLI-28, CLI-31, CLI-32: hardens static MDM, packaging, retirement, and CI/release workflows', () => {
    // Retired legacy scripts/helpers
    expect(fs.existsSync(path.join(REPO_ROOT, 'client/loopback_helper'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'client/setup/setup_laptop_unix.sh'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'client/setup/setup_laptop_windows.ps1'))).toBe(false);

    // Intune static kit: SIDs, TLS 1.2 -bor, https-only default, no BUILTIN\Users on client.key, WaitForExit
    const intuneInstall = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/intune/install_antigravity_intune.ps1'),
      'utf8',
    );
    expect(intuneInstall).toContain('[string]$Version = "2.0.0"');
    expect(intuneInstall).not.toContain('Antigravity Enterprise Budget Gateway');
    expect(intuneInstall).not.toContain('$exportArgs["KeyReadPrincipal"] = "BUILTIN\\Users"');
    expect(intuneInstall).toContain(
      '[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12',
    );
    expect(intuneInstall).toContain('*S-1-5-18:(F)');
    expect(intuneInstall).toContain('*S-1-5-32-544:(F)');
    expect(intuneInstall).toContain('*S-1-5-32-545:(RX)');
    expect(intuneInstall).toContain('WaitForExit');
    expect(intuneInstall).toContain('^https://');
    expect(intuneInstall).toContain('-AllowInsecureLocalhost');

    const scepExport = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/intune/export_windows_scep_cert.ps1'),
      'utf8',
    );
    expect(scepExport).toContain('GetNameInfo');
    expect(scepExport).toContain('*S-1-5-18:(F)');
    expect(scepExport).toContain('Refusing to grant broad read access');
    expect(scepExport).toContain('if ($LASTEXITCODE -ne 0)');

    // Jamf static kit: codesign on staged binary, https-only + --proto '=https' --tlsv1.2, /etc/zshrc
    const jamfPkg = fs.readFileSync(path.join(REPO_ROOT, 'client/mdm/jamf/build_macos_pkg.sh'), 'utf8');
    assertValidBash32(jamfPkg);
    expect(jamfPkg).toContain('PKG_VERSION="2.0.0"');
    expect(jamfPkg).toContain('codesign --force --options runtime --timestamp');
    expect(jamfPkg).toContain("--proto '=https' --tlsv1.2");
    expect(jamfPkg).not.toContain('/etc/profile.d/');
    expect(jamfPkg).toContain('/etc/zshrc');
    expect(jamfPkg).not.toContain('Antigravity Enterprise Budget Gateway');

    const jamfReadme = fs.readFileSync(path.join(REPO_ROOT, 'client/mdm/jamf/README.md'), 'utf8');
    expect(jamfReadme).toContain('launchctl asuser "${CONSOLE_UID}" sudo -Hu "${CONSOLE_USER}"');

    // Linux static kit & Ansible playbook
    const linuxSh = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/linux/install_antigravity_linux.sh'),
      'utf8',
    );
    assertValidBash32(linuxSh);
    expect(linuxSh).toContain("--proto '=https' --tlsv1.2");
    expect(linuxSh).toContain('python3 is required');
    expect(linuxSh).not.toContain('setup_laptop_unix.sh');

    const playbook = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/linux/ansible/antigravity_playbook.yml'),
      'utf8',
    );
    expect(playbook).toContain('agy_otel_endpoint | quote');
    expect(playbook).toContain('ca_path:');
    expect(playbook).toContain("match('^https://')");
    expect(playbook).not.toContain('Antigravity Enterprise Budget Gateway');

    // Packaging
    const buildMsi = fs.readFileSync(path.join(REPO_ROOT, 'packaging/windows/build_msi.ps1'), 'utf8');
    expect(buildMsi).toContain('https://timestamp.digicert.com');
    expect(buildMsi).not.toContain('http://timestamp.digicert.com');
    expect(buildMsi).not.toContain("'/p'");
    expect(buildMsi).toContain("'/sha1'");
    expect(buildMsi).toContain('Import-PfxCertificate');
    expect(buildMsi).toContain('perMachine');
    expect(buildMsi).toContain('WixToolset.Util.wixext');

    const wxs = fs.readFileSync(path.join(REPO_ROOT, 'packaging/windows/agy-connect.wxs'), 'utf8');
    expect(wxs).toContain('util:CloseApplication');
    expect(wxs).toContain('perMachine');
    expect(wxs).not.toMatch(/<\?define[^\n]*&quot;/);
    execFileSync('python3', [
      '-c',
      'import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])',
      path.join(REPO_ROOT, 'packaging/windows/agy-connect.wxs'),
    ]);

    const macUninstall = fs.readFileSync(path.join(REPO_ROOT, 'packaging/macos/uninstall.sh'), 'utf8');
    assertValidBash32(macUninstall);
    expect(macUninstall).toContain('launchctl asuser');
    expect(macUninstall).toContain('sudo -Hu');

    const preremove = fs.readFileSync(path.join(REPO_ROOT, 'packaging/linux/preremove.sh'), 'utf8');
    assertValidBash32(preremove);
    expect(preremove).not.toContain('"HOME=\\"${target_home}\\"');
    expect(preremove).toContain('REVERTED_USERS');

    const winget = fs.readFileSync(
      path.join(REPO_ROOT, 'packaging/winget/Antigravity.AgyConnect.yaml'),
      'utf8',
    );
    expect(winget.toLowerCase()).not.toContain('hardware-backed');
    expect(winget).toContain('AI Enterprise Gateway');

    const brew = fs.readFileSync(path.join(REPO_ROOT, 'packaging/homebrew/agy-connect.rb'), 'utf8');
    expect(brew).not.toContain('agency portal');
    expect(brew).toContain('organization portal');

    const nfpm = fs.readFileSync(path.join(REPO_ROOT, 'packaging/linux/nfpm.yaml'), 'utf8');
    expect(nfpm).toContain('VERSION=2.0.0');
    expect(nfpm).not.toContain('example.org');

    const linuxPkgBuilder = fs.readFileSync(
      path.join(REPO_ROOT, 'packaging/linux/build_linux_pkgs.mjs'),
      'utf8',
    );
    expect(linuxPkgBuilder).toContain("version: '2.0.0'");
    expect(linuxPkgBuilder).toContain('tryBuildWithNfpm');
    expect(linuxPkgBuilder).not.toContain('example.org');

    const phase2Json = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/admin_settings.phase2.json'),
      'utf8',
    );
    expect(phase2Json).not.toContain('agy-auth-helper');

    // Workflows: valid YAML, Go 1.25, 40-char SHA-pinned uses:
    const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const relYml = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/release-client.yml'),
      'utf8',
    );
    expect(ciYml).not.toContain('go-version: "1.24"');
    expect(ciYml).toContain('go-version: "1.25"');
    expect(ciYml).not.toContain('loopback_helper');
    expect(relYml).not.toContain('go-version: "1.24"');
    expect(relYml).toContain('go-version: "1.25"');
    expect(relYml).toContain('require_signing');
    expect(relYml).toContain('AGY_UPDATE_SIGNING_PRIVATE_KEY_B64');
    expect(relYml).toContain('AGY_UPDATE_SIGNING_PUBLIC_KEY_B64');
    expect(relYml).toContain('main.PinnedUpdateSigningPublicKeyB64');
    expect(relYml).toContain('SHA256SUMS.cosign.sig');
    expect(relYml).toContain('Sign standalone macOS binaries');

    for (const [name, content] of [
      ['ci.yml', ciYml],
      ['release-client.yml', relYml],
    ]) {
      for (const match of content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
        const ref = match[1]!;
        if (ref.startsWith('./')) continue;
        expect(ref, `${name} uses unpinned action ${ref}`).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it('W3-Fix-C: gates hosted installer --allow-insecure-localhost strictly to loopback + explicit opt-in', async () => {
    // 1. HTTPS endpoints never emit --allow-insecure-localhost
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gw.acme.dev',
    });
    await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { allowPipeToShellInstallers: true },
    });
    const httpsSh = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.sh' });
    const httpsPs1 = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.ps1' });
    expect(httpsSh.statusCode).toBe(200);
    expect(httpsPs1.statusCode).toBe(200);
    assertValidBash32(httpsSh.body);
    expect(httpsSh.body).not.toContain('--allow-insecure-localhost');
    expect(httpsSh.body).not.toContain('AGY_ALLOW_INSECURE_LOCALHOST');
    expect(httpsPs1.body).not.toContain('--allow-insecure-localhost');
    expect(httpsPs1.body).not.toContain('AGY_ALLOW_INSECURE_LOCALHOST');
    await built.app.close();
    built = null;

    // 2. Non-loopback HTTP endpoints never emit --allow-insecure-localhost
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'http://127.0.0.1:8081',
      gatewayPublicHost: 'http://127.0.0.1.evil.example',
    });
    await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      payload: { allowPipeToShellInstallers: true },
    });
    const badHttpSh = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.sh' });
    const badHttpPs1 = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.ps1' });
    expect(badHttpSh.body).not.toContain('--allow-insecure-localhost');
    expect(badHttpPs1.body).not.toContain('--allow-insecure-localhost');
    await built.app.close();
    built = null;

    // 3. Loopback HTTP emits opt-in guard for AGY_ALLOW_INSECURE_LOCALHOST=1 or --allow-insecure-localhost
    for (const host of ['http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080']) {
      built = await buildApp({
        sqlitePath: ':memory:',
        authMode: 'dev_open',
        seedMode: 'bootstrap',
        controlPlaneHost: host,
        gatewayPublicHost: host,
      });
      await built.app.inject({
        method: 'PATCH',
        url: '/api/v1/ops/settings',
        payload: { allowPipeToShellInstallers: true },
      });
      const loopSh = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.sh' });
      const loopPs1 = await built.app.inject({ method: 'GET', url: '/api/v1/setup/install.ps1' });
      assertValidBash32(loopSh.body);
      expect(loopSh.body).toContain('AGY_ALLOW_INSECURE_LOCALHOST');
      expect(loopSh.body).toContain('LOGIN_ARGS+=(--allow-insecure-localhost)');
      expect(loopPs1.body).toContain("$env:AGY_ALLOW_INSECURE_LOCALHOST -eq '1'");
      expect(loopPs1.body).toContain("$LoginArgs += '--allow-insecure-localhost'");
      await built.app.close();
      built = null;
    }

    // 4. Static checks for Dockerfile build-arg, mTLS sample, and workflow hardening
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'apps/api/Dockerfile'), 'utf8');
    expect(dockerfile.match(/ARG AGY_UPDATE_SIGNING_PUBLIC_KEY_B64=""/g)).toHaveLength(2);
    expect(dockerfile).toContain(
      '-X main.PinnedUpdateSigningPublicKeyB64=${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}',
    );
    expect(dockerfile).toContain(
      'AGY_UPDATE_SIGNING_PUBLIC_KEY_B64="${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}"',
    );

    const mtlsSample = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'client/mdm/admin_settings.mtls.json'), 'utf8'),
    ) as { gateway: { routeWebFetch?: boolean; apiKey?: string } };
    expect(mtlsSample.gateway.routeWebFetch).toBe(true);
    expect(mtlsSample.gateway.apiKey).toBe('mtls-workstation-managed');

    const distE2e = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/distribution-e2e.yml'),
      'utf8',
    );
    expect(distE2e).not.toContain('go-version: "1.24"');
    expect(distE2e).not.toContain('1.1.0');
  });
});
