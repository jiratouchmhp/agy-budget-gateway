import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MdmBundleResponse, User } from '@agy/shared';
import { SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const TEST_SESSION_SECRET = 'pr40-setup-otlp-test-secret-0123456789abcdef';
const TEST_RELAY_SECRET = 'pr40-setup-otlp-relay-secret-0123456789abcdef';
const GATEWAY_HOST = 'https://gw.example.test';
const CONTROL_PLANE_HOST = 'https://portal.example.test';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

function assertValidBash32(script: string): void {
  expect(script).not.toMatch(/\$\{[A-Za-z0-9_]+(?:,,|\^\^)\}/);
  expect(script).not.toMatch(/(^|\s)sed\s+-i(\s|$)/m);
  expect(script).not.toMatch(/\b(?:readarray|mapfile)\b/);
  execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
}

function assertValidPlistXml(plistXml: string): Record<string, unknown> {
  const out = execFileSync(
    'python3',
    [
      '-c',
      'import json, plistlib, sys; data = plistlib.loads(sys.stdin.buffer.read()); print(json.dumps(data))',
    ],
    { input: plistXml, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  );
  return JSON.parse(out) as Record<string, unknown>;
}

async function buildCookieForUser(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

describe('PR40 Track 3: MDM Bundle OTLP Telemetry Provisioning & Static Kit Parity', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function createTestApp(): Promise<{ built: BuiltApp; adminCookie: string }> {
    const built = await buildApp({
      nodeEnv: 'test',
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: TEST_SESSION_SECRET,
      brokerRelaySecret: TEST_RELAY_SECRET,
      gatewayPublicHost: GATEWAY_HOST,
      controlPlaneHost: CONTROL_PLANE_HOST,
      corpCaCertPath: '',
      logLevel: 'silent',
    });
    await built.app.ready();
    cleanups.push(() => built.app.close());

    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const adminCookie = await buildCookieForUser(built, admin);
    return { built, adminCookie };
  }

  async function fetchBundle(
    built: BuiltApp,
    adminCookie: string,
    targetOs: 'macos' | 'windows' | 'linux',
    mode: 'broker' | 'mtls' | 'direct_paygo',
    extraHeaders: Record<string, string> = {},
  ): Promise<MdmBundleResponse> {
    const query =
      mode === 'direct_paygo'
        ? `mode=${mode}&gcpProjectId=example-paygo-project&gcpLocation=global`
        : `mode=${mode}`;
    const res = await built.app.inject({
      method: 'GET',
      url: `/api/v1/ops/mdm-bundle/${targetOs}?${query}`,
      headers: { cookie: adminCookie, ...extraHeaders },
    });
    expect(res.statusCode, `Expected 200 for ${targetOs}/${mode}: ${res.body}`).toBe(200);
    return res.json() as MdmBundleResponse;
  }

  // -------------------------------------------------------------------------
  // 1. All 9 server-generated MDM bundles (macos|windows|linux x broker|mtls|direct_paygo)
  // -------------------------------------------------------------------------
  it('wires OTLP telemetry & preserves invariants across all 3 macOS MDM bundles', async () => {
    const { built, adminCookie } = await createTestApp();

    // 1a. macOS broker
    const macBroker = await fetchBundle(built, adminCookie, 'macos', 'broker', {
      'x-agy-broker-relay': '1',
      'x-agy-relay-secret': TEST_RELAY_SECRET,
    });
    expect(macBroker.os).toBe('macos');
    expect(macBroker.mode).toBe('broker');

    const macBrokerAdmin = JSON.parse(macBroker.adminSettingsJson);
    expect(macBrokerAdmin.gateway.enabled).toBe(true);
    expect(macBrokerAdmin.gateway.url).toBe('http://127.0.0.1:8787');
    expect(macBrokerAdmin.gateway.apiKey).toBe('local-broker-managed');
    expect(macBrokerAdmin.gateway.customHeaders).toBeUndefined();

    expect(macBroker.detectOrServiceContent).toBeTruthy();
    const parsedPlist = assertValidPlistXml(macBroker.detectOrServiceContent ?? '');
    const plistEnv = parsedPlist.EnvironmentVariables as Record<string, string>;
    expect(plistEnv.ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      'http://127.0.0.1:8787/agy-otel',
    );
    expect(plistEnv.ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL).toBe('http/protobuf');
    expect((parsedPlist.KeepAlive as Record<string, unknown>).SuccessfulExit).toBe(false);
    expect(parsedPlist.ThrottleInterval).toBe(30);

    assertValidBash32(macBroker.installScriptContent);
    expect(macBroker.installScriptContent).toContain('/agy-broker/setup/');
    expect(macBroker.installScriptContent).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(macBroker.installScriptContent).toContain(
      "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'",
    );
    expect(macBroker.installScriptContent).toContain(
      "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'",
    );
    expect(macBroker.installScriptContent).toContain(
      "launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT 'http://127.0.0.1:8787/agy-otel'",
    );
    expect(macBroker.installScriptContent).toContain(
      "launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL 'http/protobuf'",
    );

    // 1b. macOS mtls
    const macMtls = await fetchBundle(built, adminCookie, 'macos', 'mtls');
    expect(macMtls.os).toBe('macos');
    expect(macMtls.mode).toBe('mtls');
    const macMtlsAdmin = JSON.parse(macMtls.adminSettingsJson);
    expect(macMtlsAdmin.gateway.enabled).toBe(true);
    expect(macMtlsAdmin.gateway.clientCertPath).toBeTruthy();
    expect(macMtlsAdmin.gateway.clientKeyPath).toBeTruthy();

    assertValidBash32(macMtls.installScriptContent);
    expect(macMtls.installScriptContent).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(macMtls.installScriptContent).toContain(
      `ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${GATEWAY_HOST}/agy-otel'`,
    );
    expect(macMtls.installScriptContent).toContain(
      "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'",
    );
    expect(macMtls.installScriptContent).toContain(
      `launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT '${GATEWAY_HOST}/agy-otel'`,
    );
    expect(macMtls.installScriptContent).not.toContain('127.0.0.1:8787/agy-otel');

    // 1c. macOS direct_paygo
    const macPaygo = await fetchBundle(built, adminCookie, 'macos', 'direct_paygo');
    expect(macPaygo.os).toBe('macos');
    expect(macPaygo.mode).toBe('direct_paygo');
    const macPaygoAdmin = JSON.parse(macPaygo.adminSettingsJson);
    expect(macPaygoAdmin.gateway.enabled).toBe(false);
    expect(macPaygoAdmin.authControls.licenseType).toBe('paygo');
    expect(macPaygoAdmin.authControls.disableConsumerLogin).toBe(true);

    assertValidBash32(macPaygo.installScriptContent);
    expect(macPaygo.installScriptContent).not.toContain('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(macPaygo.installScriptContent).not.toContain('/agy-otel');
  });

  it('wires Machine OTLP env vars & preserves ProgramFiles/ACL invariants across all 3 Windows MDM bundles', async () => {
    const { built, adminCookie } = await createTestApp();

    // 2a. Windows broker
    const winBroker = await fetchBundle(built, adminCookie, 'windows', 'broker', {
      'x-agy-broker-relay': '1',
      'x-agy-relay-secret': TEST_RELAY_SECRET,
    });
    expect(winBroker.os).toBe('windows');
    expect(winBroker.mode).toBe('broker');

    const winBrokerAdmin = JSON.parse(winBroker.adminSettingsJson);
    expect(winBrokerAdmin.gateway.enabled).toBe(true);
    expect(winBrokerAdmin.gateway.url).toBe('http://127.0.0.1:8787');
    expect(winBrokerAdmin.gateway.customHeaders).toBeUndefined();

    expect(winBroker.installScriptContent).toContain('/agy-broker/setup/');
    expect(winBroker.installScriptContent).toContain("Join-Path $env:ProgramFiles 'Antigravity'");
    expect(winBroker.installScriptContent).toContain("'Users:(RX)'");
    expect(winBroker.installScriptContent).toContain(
      "[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:8787/agy-otel', 'Machine')",
    );
    expect(winBroker.installScriptContent).toContain(
      "[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf', 'Machine')",
    );

    // 2b. Windows mtls
    const winMtls = await fetchBundle(built, adminCookie, 'windows', 'mtls');
    expect(winMtls.os).toBe('windows');
    expect(winMtls.mode).toBe('mtls');
    const winMtlsAdmin = JSON.parse(winMtls.adminSettingsJson);
    expect(winMtlsAdmin.gateway.enabled).toBe(true);
    expect(winMtlsAdmin.gateway.clientCertPath).toBeTruthy();
    expect(winMtlsAdmin.gateway.clientKeyPath).toBeTruthy();

    expect(winMtls.installScriptContent).toContain("'Users:(RX)'");
    expect(winMtls.installScriptContent).toContain(
      `[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT', '${GATEWAY_HOST}/agy-otel', 'Machine')`,
    );
    expect(winMtls.installScriptContent).toContain(
      "[Environment]::SetEnvironmentVariable('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf', 'Machine')",
    );
    expect(winMtls.installScriptContent).not.toContain('127.0.0.1:8787/agy-otel');

    // 2c. Windows direct_paygo
    const winPaygo = await fetchBundle(built, adminCookie, 'windows', 'direct_paygo');
    expect(winPaygo.os).toBe('windows');
    expect(winPaygo.mode).toBe('direct_paygo');
    const winPaygoAdmin = JSON.parse(winPaygo.adminSettingsJson);
    expect(winPaygoAdmin.gateway.enabled).toBe(false);
    expect(winPaygoAdmin.authControls.licenseType).toBe('paygo');
    expect(winPaygoAdmin.authControls.disableConsumerLogin).toBe(true);

    expect(winPaygo.installScriptContent).not.toContain('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(winPaygo.installScriptContent).not.toContain('/agy-otel');
  });

  it('wires profile.d, environment.d & systemd Environment= across all 3 Linux MDM bundles', async () => {
    const { built, adminCookie } = await createTestApp();

    // 3a. Linux broker
    const linuxBroker = await fetchBundle(built, adminCookie, 'linux', 'broker', {
      'x-agy-broker-relay': '1',
      'x-agy-relay-secret': TEST_RELAY_SECRET,
    });
    expect(linuxBroker.os).toBe('linux');
    expect(linuxBroker.mode).toBe('broker');

    const linuxBrokerAdmin = JSON.parse(linuxBroker.adminSettingsJson);
    expect(linuxBrokerAdmin.gateway.enabled).toBe(true);
    expect(linuxBrokerAdmin.gateway.url).toBe('http://127.0.0.1:8787');
    expect(linuxBrokerAdmin.gateway.apiKey).toBe('local-broker-managed');
    expect(linuxBrokerAdmin.gateway.customHeaders).toBeUndefined();

    expect(linuxBroker.detectOrServiceContent).toContain(
      'Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel',
    );
    expect(linuxBroker.detectOrServiceContent).toContain(
      'Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    );

    assertValidBash32(linuxBroker.installScriptContent);
    expect(linuxBroker.installScriptContent).toContain('/agy-broker/setup/');
    expect(linuxBroker.installScriptContent).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(linuxBroker.installScriptContent).toContain('/etc/environment.d/60-antigravity-otel.conf');
    expect(linuxBroker.installScriptContent).toContain(
      "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'",
    );
    expect(linuxBroker.installScriptContent).toContain(
      "export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'",
    );
    expect(linuxBroker.installScriptContent).toContain(
      'ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel',
    );
    expect(linuxBroker.installScriptContent).toContain(
      'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    );
    expect(linuxBroker.installScriptContent).toContain('systemctl --global enable agy-connect.service');
    expect(linuxBroker.installScriptContent).toContain('agy-connect-url-handler.desktop');

    // 3b. Linux mtls
    const linuxMtls = await fetchBundle(built, adminCookie, 'linux', 'mtls');
    expect(linuxMtls.os).toBe('linux');
    expect(linuxMtls.mode).toBe('mtls');
    const linuxMtlsAdmin = JSON.parse(linuxMtls.adminSettingsJson);
    expect(linuxMtlsAdmin.gateway.enabled).toBe(true);
    expect(linuxMtlsAdmin.gateway.clientCertPath).toBeTruthy();
    expect(linuxMtlsAdmin.gateway.clientKeyPath).toBeTruthy();

    assertValidBash32(linuxMtls.installScriptContent);
    expect(linuxMtls.installScriptContent).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(linuxMtls.installScriptContent).toContain('/etc/environment.d/60-antigravity-otel.conf');
    expect(linuxMtls.installScriptContent).toContain(
      `export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${GATEWAY_HOST}/agy-otel'`,
    );
    expect(linuxMtls.installScriptContent).toContain(
      `ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${GATEWAY_HOST}/agy-otel`,
    );
    expect(linuxMtls.installScriptContent).toContain(
      'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    );
    expect(linuxMtls.installScriptContent).not.toContain('127.0.0.1:8787/agy-otel');

    // 3c. Linux direct_paygo
    const linuxPaygo = await fetchBundle(built, adminCookie, 'linux', 'direct_paygo');
    expect(linuxPaygo.os).toBe('linux');
    expect(linuxPaygo.mode).toBe('direct_paygo');
    const linuxPaygoAdmin = JSON.parse(linuxPaygo.adminSettingsJson);
    expect(linuxPaygoAdmin.gateway.enabled).toBe(false);
    expect(linuxPaygoAdmin.authControls.licenseType).toBe('paygo');
    expect(linuxPaygoAdmin.authControls.disableConsumerLogin).toBe(true);

    assertValidBash32(linuxPaygo.installScriptContent);
    expect(linuxPaygo.installScriptContent).not.toContain('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(linuxPaygo.installScriptContent).not.toContain('/agy-otel');
  });

  // -------------------------------------------------------------------------
  // 2. Static MDM kits & laptop setup scripts OTLP parity + Bash 3.2 checks
  // -------------------------------------------------------------------------
  it('maintains OTLP parity and Bash 3.2 portability across static MDM kits and setup scripts', () => {
    const plistPath = path.join(REPO_ROOT, 'client/mdm/jamf/com.antigravity.connect.plist');
    const plistData = assertValidPlistXml(fs.readFileSync(plistPath, 'utf8'));
    const plistEnv = plistData.EnvironmentVariables as Record<string, string>;
    expect(plistEnv.ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      'http://127.0.0.1:8787/agy-otel',
    );
    expect(plistEnv.ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL).toBe('http/protobuf');

    const unitText = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/linux/agy-connect.service'),
      'utf8',
    );
    expect(unitText).toContain(
      'Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel',
    );
    expect(unitText).toContain('Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf');

    const jamfSh = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/jamf/build_macos_pkg.sh'),
      'utf8',
    );
    assertValidBash32(jamfSh);
    expect(jamfSh).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(jamfSh).toContain('launchctl setenv ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT');

    const linuxSh = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/linux/install_antigravity_linux.sh'),
      'utf8',
    );
    assertValidBash32(linuxSh);
    expect(linuxSh).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(linuxSh).toContain('/etc/environment.d/60-antigravity-otel.conf');
    expect(linuxSh).toContain('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL');

    const ansibleYml = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/linux/ansible/antigravity_playbook.yml'),
      'utf8',
    );
    expect(ansibleYml).toContain('/etc/profile.d/antigravity-otel.sh');
    expect(ansibleYml).toContain('/etc/environment.d/60-antigravity-otel.conf');
    expect(ansibleYml).toContain('Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=');
    expect(ansibleYml).toContain('Environment=ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf');

    const intunePs1 = fs.readFileSync(
      path.join(REPO_ROOT, 'client/mdm/intune/install_antigravity_intune.ps1'),
      'utf8',
    );
    expect(intunePs1).toContain(
      '[Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", $otelEndpoint, "Machine")',
    );
    expect(intunePs1).toContain(
      '[Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "Machine")',
    );
    expect(intunePs1).toContain('Users:(RX)');

    const unixSetup = fs.readFileSync(
      path.join(REPO_ROOT, 'client/setup/setup_laptop_unix.sh'),
      'utf8',
    );
    assertValidBash32(unixSetup);
    expect(unixSetup).toContain('60-antigravity-gateway.conf');
    expect(unixSetup).toContain("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'");

    const winSetup = fs.readFileSync(
      path.join(REPO_ROOT, 'client/setup/setup_laptop_windows.ps1'),
      'utf8',
    );
    expect(winSetup).toContain(
      '[Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf", "User")',
    );
    expect(winSetup).toContain(
      '[Environment]::SetEnvironmentVariable("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", $otelHeaders, "User")',
    );
  });
});
