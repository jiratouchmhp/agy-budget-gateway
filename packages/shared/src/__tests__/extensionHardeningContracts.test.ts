import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_OPS_SETTINGS,
  MdmBundleModeSchema,
  MdmBundleResponseSchema,
  OpsSettingsSchema,
  PendingDeviceEnrollmentInfoSchema,
  PendingDeviceEnrollmentResponseSchema,
  SetupManifestResponseSchema,
  type MdmBundleMode,
  type MdmBundleResponse,
  type PendingDeviceEnrollmentInfo,
  type PendingDeviceEnrollmentResponse,
  type SetupManifestResponse,
} from '../index.js';
import { DEFAULT_OPS_SETTINGS as PRICING_DEFAULT_OPS_SETTINGS } from '../pricing.js';

const VALID_SHA256 = 'a'.repeat(64);

const BASE_MANIFEST: SetupManifestResponse = {
  generatedAt: '2026-12-26T18:00:00.000Z',
  deploymentProfile: 'enterprise',
  primaryDistributionChannel: 'ide_extension',
  channels: {
    ideExtension: true,
    desktopInstaller: false,
    mdmKits: true,
    browserWorkspace: false,
    pipeToShell: false,
  },
  extensionPublisherId: 'antigravity-gateway.agy-connect',
  extensionMarketplaceUrl: null,
  officialDownloadDomain: 'https://portal.acme.example',
  hostedCloudIdeUrl: null,
  brokerUrl: 'https://gateway.acme.example',
  gatewayUrl: 'https://gateway.acme.example',
  controlPlaneUrl: 'https://portal.acme.example',
  checksumsUrl: 'https://portal.acme.example/api/v1/setup/checksums.txt',
  artifacts: [
    {
      id: 'extension-vsix',
      kind: 'vsix',
      os: 'all',
      arch: 'universal',
      filename: 'agy-connect.vsix',
      available: true,
      sizeBytes: 128_000,
      sha256: VALID_SHA256,
      downloadUrl: 'https://portal.acme.example/api/v1/setup/extension.vsix',
    },
  ],
};

describe('Hardened Day-0 OpsSettings defaults', () => {
  it('enforces extension-only and zero-static-key defaults on DEFAULT_OPS_SETTINGS', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.allowPhase1StaticKeys, false);
    assert.equal(PRICING_DEFAULT_OPS_SETTINGS.allowPhase1StaticKeys, false);
    assert.equal(DEFAULT_OPS_SETTINGS.distIdeExtensionEnabled, true);
    assert.equal(DEFAULT_OPS_SETTINGS.distDesktopInstallerEnabled, false);
    assert.equal(DEFAULT_OPS_SETTINGS.distBrowserWorkspaceEnabled, false);
    assert.equal(DEFAULT_OPS_SETTINGS.allowPipeToShellInstallers, false);
    assert.equal(DEFAULT_OPS_SETTINGS.primaryDistributionChannel, 'ide_extension');
    assert.equal(DEFAULT_OPS_SETTINGS.brokerRefreshTokenTtlDays, 14);
  });

  it('applies hardened defaults in OpsSettingsSchema when fields are omitted and still parses explicit legacy rows', () => {
    const {
      allowPhase1StaticKeys: _a,
      distIdeExtensionEnabled: _b,
      distDesktopInstallerEnabled: _c,
      distBrowserWorkspaceEnabled: _d,
      allowPipeToShellInstallers: _e,
      primaryDistributionChannel: _f,
      brokerRefreshTokenTtlDays: _g,
      ...baseRow
    } = DEFAULT_OPS_SETTINGS;

    const defaulted = OpsSettingsSchema.parse({
      ...baseRow,
      updatedAt: '2026-12-26T18:00:00.000Z',
    });

    assert.equal(defaulted.allowPhase1StaticKeys, false);
    assert.equal(defaulted.distIdeExtensionEnabled, true);
    assert.equal(defaulted.distDesktopInstallerEnabled, false);
    assert.equal(defaulted.distBrowserWorkspaceEnabled, false);
    assert.equal(defaulted.allowPipeToShellInstallers, false);
    assert.equal(defaulted.primaryDistributionChannel, 'ide_extension');
    assert.equal(defaulted.brokerRefreshTokenTtlDays, 14);

    const explicitLegacy = OpsSettingsSchema.parse({
      ...baseRow,
      allowPhase1StaticKeys: true,
      distDesktopInstallerEnabled: true,
      brokerRefreshTokenTtlDays: 30,
      updatedAt: '2026-12-26T18:00:00.000Z',
    });
    assert.equal(explicitLegacy.allowPhase1StaticKeys, true);
    assert.equal(explicitLegacy.distDesktopInstallerEnabled, true);
    assert.equal(explicitLegacy.brokerRefreshTokenTtlDays, 30);
  });
});

describe('SetupManifestResponseSchema auto-update fields', () => {
  it('accepts auto-update metadata fields and remains backward-compatible when omitted', () => {
    const minimal = SetupManifestResponseSchema.parse(BASE_MANIFEST);
    assert.equal(minimal.channels.terminalAgent, undefined);
    assert.equal(minimal.extensionVersion, undefined);
    assert.equal(minimal.extensionBuildHash, undefined);
    assert.equal(minimal.minClientVersion, undefined);
    assert.equal(minimal.vsixSha256, undefined);
    assert.equal(minimal.autoUpdateSupported, undefined);

    const enriched: SetupManifestResponse = SetupManifestResponseSchema.parse({
      ...BASE_MANIFEST,
      extensionVersion: '1.4.2',
      extensionBuildHash: 'b4c9e1f0a2d3',
      minClientVersion: '1.4.0',
      vsixSha256: VALID_SHA256,
      autoUpdateSupported: true,
    });
    assert.equal(enriched.extensionVersion, '1.4.2');
    assert.equal(enriched.extensionBuildHash, 'b4c9e1f0a2d3');
    assert.equal(enriched.minClientVersion, '1.4.0');
    assert.equal(enriched.vsixSha256, VALID_SHA256);
    assert.equal(enriched.autoUpdateSupported, true);

    const nullableFields = SetupManifestResponseSchema.parse({
      ...BASE_MANIFEST,
      extensionVersion: '1.4.2',
      extensionBuildHash: null,
      minClientVersion: null,
      vsixSha256: null,
      autoUpdateSupported: false,
    });
    assert.equal(nullableFields.extensionBuildHash, null);
    assert.equal(nullableFields.minClientVersion, null);
    assert.equal(nullableFields.vsixSha256, null);
    assert.equal(nullableFields.autoUpdateSupported, false);
  });

  it('rejects invalid vsixSha256 digests', () => {
    for (const badHash of ['not-a-hash', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
      assert.equal(
        SetupManifestResponseSchema.safeParse({
          ...BASE_MANIFEST,
          vsixSha256: badHash,
        }).success,
        false,
        `Expected vsixSha256='${badHash}' to be rejected`,
      );
    }
  });
});

describe('MdmBundleModeSchema & MdmBundleResponseSchema', () => {
  it('accepts extension_only alongside broker, mtls, and direct_paygo', () => {
    const validModes: MdmBundleMode[] = [
      'extension_only',
      'extension_and_agent',
      'broker',
      'mtls',
      'direct_paygo',
    ];
    for (const mode of validModes) {
      assert.equal(MdmBundleModeSchema.parse(mode), mode);
    }

    const bundle: MdmBundleResponse = MdmBundleResponseSchema.parse({
      os: 'macos',
      mode: 'extension_only',
      generatedAt: '2026-12-26T18:00:00.000Z',
      adminSettingsJson: '{"agyConnect.requirePinnedHost":true}',
      installScriptFilename: 'install-agy-extension.sh',
      installScriptContent: '#!/usr/bin/env bash\nset -euo pipefail\n',
      notes: ['Installs stamped .vsix and managed pinned-host policy JSON.'],
    });
    assert.equal(bundle.mode, 'extension_only');
    assert.equal(bundle.managedToolPolicies, undefined);

    const withPolicies = MdmBundleResponseSchema.parse({
      ...bundle,
      managedToolPolicies: [
        {
          tool: 'claude-code',
          filename: 'managed-settings.json',
          targetPath: '/Library/Application Support/ClaudeCode/managed-settings.json',
          content: '{}\n',
          format: 'json',
        },
        {
          tool: 'codex',
          filename: 'requirements.toml',
          targetPath: '/etc/codex/requirements.toml',
          content: 'allowed_approval_policies = ["on-request"]\n',
          format: 'toml',
        },
      ],
    });
    assert.equal(withPolicies.managedToolPolicies?.length, 2);

    assert.equal(MdmBundleModeSchema.safeParse('pipe_to_shell').success, false);
    assert.equal(MdmBundleModeSchema.safeParse('legacy_static').success, false);
  });
});

describe('PendingDeviceEnrollmentInfoSchema anti-phishing IP mismatch fields', () => {
  it('supports approverIpPrefix and ipPrefixMismatch while remaining backward-compatible', () => {
    const legacyPending: PendingDeviceEnrollmentInfo = PendingDeviceEnrollmentInfoSchema.parse({
      enrollmentId: 'enr-123456',
      deviceName: 'workstation-01',
      os: 'macos',
      arch: 'arm64',
      clientVersion: '1.4.2',
      requestIpPrefix: '203.0.113.0/24',
      createdAt: '2026-12-26T17:58:00.000Z',
      expiresAt: '2026-12-26T18:08:00.000Z',
    });
    assert.equal(legacyPending.approverIpPrefix, undefined);
    assert.equal(legacyPending.ipPrefixMismatch, undefined);

    const mismatched: PendingDeviceEnrollmentResponse =
      PendingDeviceEnrollmentResponseSchema.parse({
        ...legacyPending,
        approverIpPrefix: '198.51.100.0/24',
        ipPrefixMismatch: true,
      });
    assert.equal(mismatched.approverIpPrefix, '198.51.100.0/24');
    assert.equal(mismatched.ipPrefixMismatch, true);

    const unknownApprover = PendingDeviceEnrollmentResponseSchema.parse({
      ...legacyPending,
      approverIpPrefix: null,
      ipPrefixMismatch: false,
    });
    assert.equal(unknownApprover.approverIpPrefix, null);
    assert.equal(unknownApprover.ipPrefixMismatch, false);
  });
});
