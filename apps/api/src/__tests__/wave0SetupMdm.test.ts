import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MdmBundleResponseSchema,
  SetupManifestResponseSchema,
  type User,
  type UserRole,
} from '@agy/shared';
import { setAuthenticatedUser } from '../routes/context.js';
import { clearSetupArtifactHashCache, registerSetupRoutes } from '../routes/setup.js';
import { buildApp, type BuiltApp } from '../server.js';
import {
  clearStampedVsixCache,
  parseZipEntries,
  readZipEntryBuffer,
} from '../services/vsixStamper.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const EXT_ROOT = path.join(REPO_ROOT, 'client', 'agy-connect-vscode');
const BUILD_VSIX_URL = pathToFileURL(path.join(EXT_ROOT, 'scripts', 'build_vsix.mjs')).href;
const RELAY_SECRET = 'wave0-verified-relay-secret-0123456789';

const tempDirs: string[] = [];
let built: BuiltApp | null = null;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function buildBaseVsix(outPath: string): Promise<Buffer> {
  const mod = (await import(BUILD_VSIX_URL)) as {
    buildVsix: (opts: { rootDir: string; outPath: string }) => { outPath: string };
  };
  mod.buildVsix({ rootDir: EXT_ROOT, outPath });
  return fs.readFileSync(outPath);
}

function readStampedDefaults(vsixBuf: Buffer): Record<string, unknown> {
  const entry = parseZipEntries(vsixBuf).find((e) => e.name === 'extension/defaults.json');
  expect(entry).toBeDefined();
  return JSON.parse(readZipEntryBuffer(entry!).toString('utf8')) as Record<string, unknown>;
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
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 0: Setup relay auth, manifest gating, and MDM stopgap', () => {
  it('ignores spoofed X-AGY-Broker-Relay on VSIX, checksums, and manifest, and sets private no-store + Vary headers', async () => {
    const downloadsDir = makeTempDir('agy-w0-relay-');
    const vsixPath = path.join(downloadsDir, 'agy-connect.vsix');
    await buildBaseVsix(vsixPath);

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      trustIapHeaders: false,
      brokerRelaySecret: RELAY_SECRET,
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gateway.acme.dev',
      clientDownloadsDir: downloadsDir,
    });

    // Dynamic checksums fallback path (no static checksums.txt yet)
    const [directVsix, spoofVsix, relayVsix, directSums, spoofSums, relaySums, spoofManifest] =
      await Promise.all([
        built.app.inject({ method: 'GET', url: '/api/v1/setup/extension.vsix' }),
        built.app.inject({
          method: 'GET',
          url: '/api/v1/setup/extension.vsix',
          headers: { 'x-agy-broker-relay': 'true' },
        }),
        built.app.inject({
          method: 'GET',
          url: '/api/v1/setup/extension.vsix',
          headers: { 'x-agy-broker-relay': 'true', 'x-agy-relay-secret': RELAY_SECRET },
        }),
        built.app.inject({ method: 'GET', url: '/api/v1/setup/checksums.txt' }),
        built.app.inject({
          method: 'GET',
          url: '/api/v1/setup/checksums.txt',
          headers: { 'x-agy-broker-relay': 'true' },
        }),
        built.app.inject({
          method: 'GET',
          url: '/api/v1/setup/checksums.txt',
          headers: { 'x-agy-broker-relay': 'true', 'x-agy-relay-secret': RELAY_SECRET },
        }),
        built.app.inject({
          method: 'GET',
          url: '/api/v1/setup/manifest',
          headers: { 'x-agy-broker-relay': 'true' },
        }),
      ]);

    for (const res of [
      directVsix,
      spoofVsix,
      relayVsix,
      directSums,
      spoofSums,
      relaySums,
      spoofManifest,
    ]) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const varyTokens = String(res.headers.vary ?? '')
        .split(',')
        .map((token) => token.trim().toLowerCase());
      expect(varyTokens).toContain('x-agy-broker-relay');
    }

    const directSha = sha256Hex(directVsix.rawPayload);
    const spoofSha = sha256Hex(spoofVsix.rawPayload);
    const relaySha = sha256Hex(relayVsix.rawPayload);

    expect(spoofSha).toBe(directSha);
    expect(relaySha).not.toBe(directSha);
    expect(readStampedDefaults(directVsix.rawPayload).defaultBrokerUrl).toBe(
      'https://portal.acme.dev/api/v1/broker',
    );
    expect(readStampedDefaults(spoofVsix.rawPayload).defaultBrokerUrl).toBe(
      'https://portal.acme.dev/api/v1/broker',
    );
    expect(readStampedDefaults(relayVsix.rawPayload).defaultBrokerUrl).toBe(
      'https://gateway.acme.dev/agy-broker',
    );

    expect(directSums.body).toContain(`${directSha}  agy-connect.vsix`);
    expect(spoofSums.body).toContain(`${directSha}  agy-connect.vsix`);
    expect(spoofSums.body).not.toContain(relaySha);
    expect(relaySums.body).toContain(`${relaySha}  agy-connect.vsix`);

    // Wrong secret is also ignored
    const wrongSecretVsix = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/extension.vsix',
      headers: { 'x-agy-broker-relay': 'true', 'x-agy-relay-secret': 'wrong-secret' },
    });
    expect(wrongSecretVsix.statusCode).toBe(200);
    expect(sha256Hex(wrongSecretVsix.rawPayload)).toBe(directSha);

    const parsedSpoofManifest = SetupManifestResponseSchema.parse(spoofManifest.json());
    expect(parsedSpoofManifest.brokerUrl).toBe('https://portal.acme.dev/api/v1/broker');
    expect(parsedSpoofManifest.vsixSha256).toBe(directSha);

    // Static checksums.txt path also returns private, no-store + Vary
    fs.writeFileSync(path.join(downloadsDir, 'checksums.txt'), `${'0'.repeat(64)}  agy-connect.vsix\n`);
    const staticSums = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/checksums.txt',
      headers: { 'x-agy-broker-relay': 'true' },
    });
    expect(staticSums.statusCode).toBe(200);
    expect(staticSums.headers['cache-control']).toBe('private, no-store');
    expect(
      String(staticSums.headers.vary ?? '')
        .split(',')
        .map((token) => token.trim().toLowerCase()),
    ).toContain('x-agy-broker-relay');
    expect(staticSums.body).toContain(`${directSha}  agy-connect.vsix`);
  });

  it('enforces explicit handler-level RBAC on GET /api/v1/ops/mdm-bundle/:os', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'self_serve',
      seedMode: 'none',
      sessionSecret: 'wave0-mdm-rbac-secret-0123456789abcdef',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gateway.acme.dev',
    });

    const org = await built.services.repo.createOrganization({ name: 'Acme' });
    const bu = await built.services.repo.createBusinessUnit({ orgId: org.orgId, name: 'Eng' });
    const team = await built.services.repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Core',
      managerEmail: 'mgr@acme.dev',
    });

    const usersByRole = new Map<UserRole, User>();
    for (const role of [
      'org_admin',
      'bu_admin',
      'team_manager',
      'developer',
      'security_auditor',
      'finops_viewer',
    ] as const) {
      usersByRole.set(
        role,
        await built.services.repo.createUser({
          email: `${role}@acme.dev`,
          displayName: role,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: team.teamId,
          role,
        }),
      );
    }

    // Mount registerSetupRoutes directly without server.ts global RBAC hook to verify defense-in-depth
    const standalone = Fastify();
    standalone.addHook('onRequest', async (req) => {
      const roleHeader = req.headers['x-test-role'];
      if (typeof roleHeader === 'string' && usersByRole.has(roleHeader as UserRole)) {
        setAuthenticatedUser(req, usersByRole.get(roleHeader as UserRole)!);
      }
    });
    registerSetupRoutes(standalone, built.services);
    await standalone.ready();
    try {
      const unauth = await standalone.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-bundle/macos',
      });
      expect(unauth.statusCode).toBe(401);

      for (const denied of ['developer', 'security_auditor', 'finops_viewer'] as const) {
        const res = await standalone.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-bundle/macos',
          headers: { 'x-test-role': denied },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('FORBIDDEN_ROLE');
      }

      for (const allowed of ['org_admin', 'bu_admin', 'team_manager'] as const) {
        const res = await standalone.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-bundle/macos',
          headers: { 'x-test-role': allowed },
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers.vary).toBe('X-AGY-Broker-Relay');
      }
    } finally {
      await standalone.close();
    }
  });

  it('never advertises external manifest installers with missing SHA-256 or mismatched version', async () => {
    const downloadsDir = makeTempDir('agy-w0-manifest-');
    const pkgSha = 'b'.repeat(64);
    fs.writeFileSync(
      path.join(downloadsDir, 'checksums.txt'),
      `${pkgSha}  agy-connect-macos-universal.pkg\n`,
      'utf8',
    );

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gateway.acme.dev',
      clientDownloadsDir: downloadsDir,
      clientLatestVersion: '1.9.0',
      clientReleaseBaseUrl: 'https://releases.acme.dev/download/v1.1.0',
    });

    // 1. Version mismatch (v1.1.0 vs 1.9.0): even checksummed package is unavailable
    const mismatchManifest = SetupManifestResponseSchema.parse(
      (await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' })).json(),
    );
    expect(mismatchManifest.artifacts.find((a) => a.id === 'macos-pkg')).toMatchObject({
      available: false,
      sizeBytes: null,
      sha256: null,
      downloadUrl: 'https://portal.acme.dev/api/v1/setup/package/macos-pkg',
    });
    expect(mismatchManifest.artifacts.find((a) => a.id === 'windows-msi')).toMatchObject({
      available: false,
      sizeBytes: null,
      sha256: null,
      downloadUrl: 'https://portal.acme.dev/api/v1/setup/package/windows-msi',
    });

    // 2. Prerelease suffix mismatch (v1.9.0-rc.1 vs 1.9.0): unavailable
    await built.services.repo.upsertOpsSettings({
      officialDownloadDomain: 'https://releases.acme.dev/download/v1.9.0-rc.1',
    });
    const prereleaseManifest = SetupManifestResponseSchema.parse(
      (await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' })).json(),
    );
    expect(prereleaseManifest.artifacts.find((a) => a.id === 'macos-pkg')?.available).toBe(false);

    // 3. Matching version (v1.9.0): only entries with checksums are available
    await built.services.repo.upsertOpsSettings({
      officialDownloadDomain: 'https://releases.acme.dev/download/v1.9.0',
    });
    const matchedManifest = SetupManifestResponseSchema.parse(
      (await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' })).json(),
    );
    expect(matchedManifest.artifacts.find((a) => a.id === 'macos-pkg')).toMatchObject({
      available: true,
      sizeBytes: null,
      sha256: pkgSha,
      downloadUrl: 'https://releases.acme.dev/download/v1.9.0/agy-connect-macos-universal.pkg',
    });
    expect(matchedManifest.artifacts.find((a) => a.id === 'windows-msi')).toMatchObject({
      available: false,
      sizeBytes: null,
      sha256: null,
      downloadUrl: 'https://portal.acme.dev/api/v1/setup/package/windows-msi',
    });

    // 4. Unversioned release URL (no /vX.Y.Z): only entries with checksums are available
    await built.services.repo.upsertOpsSettings({
      officialDownloadDomain: 'https://releases.acme.dev/stable/current',
    });
    const unversionedManifest = SetupManifestResponseSchema.parse(
      (await built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' })).json(),
    );
    expect(unversionedManifest.artifacts.find((a) => a.id === 'macos-pkg')?.available).toBe(true);
    expect(unversionedManifest.artifacts.find((a) => a.id === 'windows-msi')?.available).toBe(
      false,
    );
  });

  it('hardens MDM install scripts (chmod 0755, positional su args, no service install, bash -n) and preserves existing managed policies', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      controlPlaneHost: 'https://portal.acme.dev',
      gatewayPublicHost: 'https://gateway.acme.dev',
    });

    for (const targetOs of ['macos', 'linux', 'windows'] as const) {
      for (const mode of ['extension_only', 'extension_and_agent'] as const) {
        const res = await built.app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=${mode}&includeToolPolicies=true`,
        });
        expect(res.statusCode, res.body).toBe(200);
        const bundle = MdmBundleResponseSchema.parse(res.json());
        const script = bundle.installScriptContent;

        expect(script).not.toContain('service install');
        expect(bundle.notes.join(' ')).not.toContain('service install');
        if (mode === 'extension_and_agent') {
          expect(script).toContain(
            'Background service setup runs when the user completes agy-connect login.',
          );
        }

        const claude = JSON.parse(
          bundle.managedToolPolicies!.find((p) => p.tool === 'claude-code')!.content,
        ) as Record<string, unknown>;
        expect(claude.allowManagedMcpServersOnly).toBeUndefined();
        expect(claude.allowedMcpServers).toBeUndefined();
        const deny = (claude.permissions as { deny: string[] }).deny;
        expect(deny).toContain('Read(~/.gemini/config/config.json)');
        expect(deny).toContain('Read(~/.config/antigravity/gateway.env)');
        expect(deny).toContain('Read(~/.config/antigravity/credentials.enc)');
        expect(deny).toContain('Read(~/.ssh/**)');

        const codex = bundle.managedToolPolicies!.find((p) => p.tool === 'codex')!.content;
        expect(codex).toContain('"~/.gemini/config/config.json"');
        expect(codex).toContain('"~/.config/antigravity/gateway.env"');
        expect(codex).toContain('"~/.config/antigravity/credentials.enc"');

        if (targetOs === 'macos') {
          assertValidBash32(script);
          expect(script).toContain('TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"\nchmod 0755 "${TMP_DIR}"');
          expect(script).toContain(
            'launchctl asuser "${CONSOLE_UID}" sudo -H -u "${CONSOLE_USER}" -- "$cli_bin" --install-extension "${VSIX_PATH}" --force',
          );
          expect(script).not.toContain('su - "${CONSOLE_USER}" -s');
          expect(script).toContain('if [ "${INSTALLED_COUNT}" -eq 0 ]; then');
          expect(script).toContain(
            '[WARN] Existing file preserved; review and merge /Library/Application Support/ClaudeCode/managed-settings.json.agy-recommended manually.',
          );
          expect(script).toContain(
            '[WARN] Existing file preserved; review and merge /etc/codex/requirements.toml.agy-recommended manually.',
          );
        } else if (targetOs === 'linux') {
          assertValidBash32(script);
          expect(script).toContain('TMP_DIR="$(mktemp -d /tmp/agy-ext-mdm.XXXXXX)"\nchmod 0755 "${TMP_DIR}"');
          expect(script).toContain(
            'runuser -u "${TARGET_USER}" -- "${CLI_BIN}" --install-extension "${VSIX_PATH}" --force',
          );
          expect(script).toContain(
            `su -s /bin/sh -c 'exec "$1" --install-extension "$2" --force' - "\${TARGET_USER}" -- _ "\${CLI_BIN}" "\${VSIX_PATH}"`,
          );
          expect(script).toContain('if [ "${INSTALLED_COUNT}" -eq 0 ]; then');
          expect(script).toContain(
            '[WARN] Existing file preserved; review and merge /etc/claude-code/managed-settings.json.agy-recommended manually.',
          );
          expect(script).toContain(
            '[WARN] Existing file preserved; review and merge /etc/codex/requirements.toml.agy-recommended manually.',
          );
        } else {
          expect(script).toContain('.agy-recommended');
          expect(script).toContain('[WARN] Existing file preserved; review and merge');
          const snippetStart = script.indexOf('# Optional managed tool lock-down policies');
          const snippet = script.slice(snippetStart);
          const icaclsCount = (snippet.match(/& icacls /g) ?? []).length;
          const exitCodeChecks = (snippet.match(/if \(\$LASTEXITCODE -ne 0\)/g) ?? []).length;
          expect(icaclsCount).toBe(4);
          expect(exitCodeChecks).toBe(icaclsCount);
        }
      }
    }

    // Execute the extracted Linux managed-policy snippet against an isolated temp root
    const linuxRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=extension_only&includeToolPolicies=true',
    });
    const linuxBundle = MdmBundleResponseSchema.parse(linuxRes.json());
    const marker = '# Optional managed tool lock-down policies (Claude Code and OpenAI Codex, Linux)';
    const rawSnippet = linuxBundle.installScriptContent.slice(
      linuxBundle.installScriptContent.indexOf(marker),
    );
    const sandbox = makeTempDir('agy-w0-policy-exec-');
    const claudeDir = path.join(sandbox, 'etc', 'claude-code');
    const codexDir = path.join(sandbox, 'etc', 'codex');
    const claudeTarget = path.join(claudeDir, 'managed-settings.json');
    const codexTarget = path.join(codexDir, 'requirements.toml');
    const rewrittenSnippet = rawSnippet
      .replaceAll('/etc/claude-code', claudeDir)
      .replaceAll('/etc/codex', codexDir);

    const runSnippet = () =>
      execFileSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `TMP_DIR="$(mktemp -d)"\ntrap 'rm -rf "$TMP_DIR"' EXIT\ninstall() { while [ "\${1#-}" != "$1" ]; do shift 2; done; cp "$1" "$2"; }\n${rewrittenSnippet}`,
        ],
        { encoding: 'utf8' },
      );

    // Fresh machine writes target files directly
    const freshOut = runSnippet();
    expect(freshOut).not.toContain('[WARN]');
    expect(fs.readFileSync(claudeTarget, 'utf8')).toBe(
      linuxBundle.managedToolPolicies!.find((p) => p.tool === 'claude-code')!.content,
    );
    expect(fs.readFileSync(codexTarget, 'utf8')).toBe(
      linuxBundle.managedToolPolicies!.find((p) => p.tool === 'codex')!.content,
    );
    expect(fs.existsSync(`${claudeTarget}.agy-recommended`)).toBe(false);
    expect(fs.existsSync(`${codexTarget}.agy-recommended`)).toBe(false);

    // Existing files are preserved and .agy-recommended is written alongside them
    fs.writeFileSync(claudeTarget, '{"custom":true}\n', 'utf8');
    fs.writeFileSync(codexTarget, '# custom codex policy\n', 'utf8');
    const existingOut = runSnippet();
    expect(existingOut).toContain(
      `[WARN] Existing file preserved; review and merge ${claudeTarget}.agy-recommended manually.`,
    );
    expect(existingOut).toContain(
      `[WARN] Existing file preserved; review and merge ${codexTarget}.agy-recommended manually.`,
    );
    expect(fs.readFileSync(claudeTarget, 'utf8')).toBe('{"custom":true}\n');
    expect(fs.readFileSync(codexTarget, 'utf8')).toBe('# custom codex policy\n');
    expect(fs.readFileSync(`${claudeTarget}.agy-recommended`, 'utf8')).toBe(
      linuxBundle.managedToolPolicies!.find((p) => p.tool === 'claude-code')!.content,
    );
    expect(fs.readFileSync(`${codexTarget}.agy-recommended`, 'utf8')).toBe(
      linuxBundle.managedToolPolicies!.find((p) => p.tool === 'codex')!.content,
    );
  });
});
