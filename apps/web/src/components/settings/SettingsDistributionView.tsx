import { useEffect, useMemo, useState } from 'react';
import {
  EXTENSION_PUBLISHER_ID_REGEX,
  type DeploymentProfile,
  type MdmBundleResponse,
  type OpsSettings,
  type PrimaryDistributionChannel,
  type SetupManifestResponse,
  type WorkstationOs,
} from '@agy/shared';
import { Check, Copy, Download } from 'lucide-react';
import {
  ApiError,
  getMdmBundle,
  getSetupManifest,
  updateOpsSettings,
} from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import {
  ReadOnlySettingRows,
  SettingsSection,
  ToggleSwitch,
  downloadTextFile,
  useUnsavedChangesGuard,
} from './SettingsShared';

type MdmKitMode = 'broker' | 'mtls' | 'direct_paygo';

function formatOsKitTitle(os: WorkstationOs): string {
  switch (os) {
    case 'macos':
      return 'macOS (Jamf Pro)';
    case 'windows':
      return 'Windows (Intune)';
    case 'linux':
      return 'Linux (Ansible)';
  }
}

function formatPrimaryChannelLabel(channel: PrimaryDistributionChannel): string {
  switch (channel) {
    case 'ide_extension':
      return 'IDE extension';
    case 'desktop_installer':
      return 'Desktop installer';
    case 'browser_workspace':
      return 'Browser workspace';
    case 'pipe_to_shell':
      return 'Command-line script';
  }
}

function formatArtifactSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

export function SettingsDistributionView({
  settings,
  canEdit,
  onSaved,
  onReload,
}: {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (updated: OpsSettings) => Promise<void>;
  onReload: () => Promise<void>;
}) {
  const { capabilities, tree, role, buId } = useSession();
  const { pushToast } = useToast();

  const [manifest, setManifest] = useState<SetupManifestResponse | null>(null);
  const [deploymentProfile, setDeploymentProfile] = useState<DeploymentProfile>(
    settings.deploymentProfile ?? 'enterprise',
  );
  const [ideEnabled, setIdeEnabled] = useState(settings.distIdeExtensionEnabled ?? true);
  const [desktopEnabled, setDesktopEnabled] = useState(
    settings.distDesktopInstallerEnabled ?? true,
  );
  const [mdmEnabled, setMdmEnabled] = useState(settings.distMdmKitsEnabled ?? true);
  const [browserEnabled, setBrowserEnabled] = useState(
    settings.distBrowserWorkspaceEnabled ?? false,
  );
  const [shellEnabled, setShellEnabled] = useState(settings.allowPipeToShellInstallers ?? false);
  const [primaryChannel, setPrimaryChannel] = useState<PrimaryDistributionChannel>(
    settings.primaryDistributionChannel ?? 'ide_extension',
  );
  const [publisherId, setPublisherId] = useState(
    settings.extensionPublisherId ?? 'gov-agy.agy-connect',
  );
  const [marketplaceUrl, setMarketplaceUrl] = useState(settings.extensionMarketplaceUrl ?? '');
  const [downloadDomain, setDownloadDomain] = useState(settings.officialDownloadDomain ?? '');
  const [cloudIdeUrl, setCloudIdeUrl] = useState(settings.hostedCloudIdeUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [confirmShellDialog, setConfirmShellDialog] = useState(false);
  const [copiedSha, setCopiedSha] = useState(false);

  // MDM kit preview & download
  const [mdmMode, setMdmMode] = useState<MdmKitMode>(
    capabilities.mtlsEnabled ? 'mtls' : 'broker',
  );
  const [mdmScope, setMdmScope] = useState('');
  const [mdmProject, setMdmProject] = useState(capabilities.gcpProjectId ?? '');
  const [downloadingOs, setDownloadingOs] = useState<WorkstationOs | null>(null);
  const [previewingJson, setPreviewingJson] = useState(false);
  const [copiedMdmJson, setCopiedMdmJson] = useState(false);
  const [kitPreview, setKitPreview] = useState<MdmBundleResponse | null>(null);

  useEffect(() => {
    let active = true;
    getSetupManifest()
      .then((m) => {
        if (active) setManifest(m);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setDeploymentProfile(settings.deploymentProfile ?? 'enterprise');
    setIdeEnabled(settings.distIdeExtensionEnabled ?? true);
    setDesktopEnabled(settings.distDesktopInstallerEnabled ?? true);
    setMdmEnabled(settings.distMdmKitsEnabled ?? true);
    setBrowserEnabled(settings.distBrowserWorkspaceEnabled ?? false);
    setShellEnabled(settings.allowPipeToShellInstallers ?? false);
    setPrimaryChannel(settings.primaryDistributionChannel ?? 'ide_extension');
    setPublisherId(settings.extensionPublisherId ?? 'gov-agy.agy-connect');
    setMarketplaceUrl(settings.extensionMarketplaceUrl ?? '');
    setDownloadDomain(settings.officialDownloadDomain ?? '');
    setCloudIdeUrl(settings.hostedCloudIdeUrl ?? '');
  }, [settings]);

  const scopeOptions = useMemo(() => {
    if (!tree) return [];
    const opts: Array<{ value: string; label: string; buId?: string; teamId?: string }> = [];
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        if (role === 'bu_admin' && buId && bu.buId !== buId) continue;
        opts.push({ value: `bu:${bu.buId}`, label: `Unit · ${bu.name}`, buId: bu.buId });
        for (const team of bu.teams) {
          opts.push({
            value: `team:${team.teamId}`,
            label: `Team · ${bu.name} / ${team.name}`,
            buId: bu.buId,
            teamId: team.teamId,
          });
        }
      }
    }
    return opts;
  }, [tree, role, buId]);

  const dirty =
    deploymentProfile !== (settings.deploymentProfile ?? 'enterprise') ||
    ideEnabled !== (settings.distIdeExtensionEnabled ?? true) ||
    desktopEnabled !== (settings.distDesktopInstallerEnabled ?? true) ||
    mdmEnabled !== (settings.distMdmKitsEnabled ?? true) ||
    browserEnabled !== (settings.distBrowserWorkspaceEnabled ?? false) ||
    shellEnabled !== (settings.allowPipeToShellInstallers ?? false) ||
    primaryChannel !== (settings.primaryDistributionChannel ?? 'ide_extension') ||
    (publisherId.trim() || 'gov-agy.agy-connect') !==
      (settings.extensionPublisherId ?? 'gov-agy.agy-connect') ||
    (marketplaceUrl.trim() || null) !== (settings.extensionMarketplaceUrl ?? null) ||
    (downloadDomain.trim() || null) !== (settings.officialDownloadDomain ?? null) ||
    (cloudIdeUrl.trim() || null) !== (settings.hostedCloudIdeUrl ?? null);

  useUnsavedChangesGuard(canEdit && dirty);

  function pickFallbackPrimary(next: {
    ide: boolean;
    desktop: boolean;
    browser: boolean;
    shell: boolean;
  }): PrimaryDistributionChannel {
    if (next.ide) return 'ide_extension';
    if (next.desktop) return 'desktop_installer';
    if (next.browser) return 'browser_workspace';
    if (next.shell) return 'pipe_to_shell';
    return 'ide_extension';
  }

  function applyChannelToggle(channel: PrimaryDistributionChannel, nextVal: boolean) {
    const nextState = {
      ide: channel === 'ide_extension' ? nextVal : ideEnabled,
      desktop: channel === 'desktop_installer' ? nextVal : desktopEnabled,
      browser: channel === 'browser_workspace' ? nextVal : browserEnabled,
      shell: channel === 'pipe_to_shell' ? nextVal : shellEnabled,
    };
    if (channel === 'ide_extension') setIdeEnabled(nextVal);
    if (channel === 'desktop_installer') setDesktopEnabled(nextVal);
    if (channel === 'browser_workspace') setBrowserEnabled(nextVal);
    if (channel === 'pipe_to_shell') setShellEnabled(nextVal);
    if (!nextVal && primaryChannel === channel) {
      setPrimaryChannel(pickFallbackPrimary(nextState));
    }
  }

  function applyCitizenSafePreset() {
    if (!canEdit) return;
    setDeploymentProfile('government_citizen');
    setIdeEnabled(true);
    setDesktopEnabled(true);
    setMdmEnabled(false);
    setShellEnabled(false);
    setPrimaryChannel('ide_extension');
    pushToast({
      variant: 'info',
      title: 'Citizen-safe preset staged',
      description: 'Review and select Save installer channels to apply.',
    });
  }

  function applyEnterprisePreset() {
    if (!canEdit) return;
    setDeploymentProfile('enterprise');
    setIdeEnabled(true);
    setDesktopEnabled(true);
    setMdmEnabled(true);
    setShellEnabled(false);
    setPrimaryChannel('ide_extension');
    pushToast({
      variant: 'info',
      title: 'Enterprise preset staged',
      description: 'Review and select Save installer channels to apply.',
    });
  }

  async function handleSaveChannels() {
    if (!canEdit) return;
    const cleanPub = publisherId.trim() || 'gov-agy.agy-connect';
    if (!EXTENSION_PUBLISHER_ID_REGEX.test(cleanPub)) {
      pushToast({
        variant: 'error',
        title: 'Check the extension publisher ID',
        description: 'Use <publisher>.<extension>, such as gov-agy.agy-connect.',
      });
      return;
    }

    setSaving(true);
    try {
      const updated = await updateOpsSettings({
        deploymentProfile,
        distIdeExtensionEnabled: ideEnabled,
        distDesktopInstallerEnabled: desktopEnabled,
        distMdmKitsEnabled: mdmEnabled,
        distBrowserWorkspaceEnabled: browserEnabled,
        allowPipeToShellInstallers: shellEnabled,
        primaryDistributionChannel: primaryChannel,
        extensionPublisherId: cleanPub,
        extensionMarketplaceUrl: marketplaceUrl.trim() || null,
        officialDownloadDomain: downloadDomain.trim() || null,
        hostedCloudIdeUrl: cloudIdeUrl.trim() || null,
        expectedUpdatedAt: settings.updatedAt,
      });
      await onSaved(updated);
      getSetupManifest().then(setManifest).catch(() => {});
      pushToast({
        variant: 'success',
        title: 'Installer channels saved',
        description: `Default option in My usage: ${formatPrimaryChannelLabel(primaryChannel)}.`,
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        pushToast({
          variant: 'warning',
          title: 'Settings changed elsewhere',
          description: 'Reloaded the latest saved values. Review and save again.',
        });
        await onReload();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save installer settings',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSaving(false);
    }
  }

  async function fetchBundle(os: WorkstationOs): Promise<MdmBundleResponse> {
    const scopeOpt = scopeOptions.find((o) => o.value === mdmScope);
    return getMdmBundle(os, {
      mode: mdmMode,
      buId: scopeOpt?.buId,
      teamId: scopeOpt?.teamId,
      ...(mdmMode === 'direct_paygo' && mdmProject.trim()
        ? { gcpProjectId: mdmProject.trim() }
        : {}),
    });
  }

  async function handlePreviewJson() {
    setPreviewingJson(true);
    try {
      setKitPreview(await fetchBundle(kitPreview?.os ?? 'macos'));
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not generate preview',
        description: err instanceof Error ? err.message : 'Preview request failed.',
      });
    } finally {
      setPreviewingJson(false);
    }
  }

  async function handleDownloadKit(os: WorkstationOs) {
    setDownloadingOs(os);
    try {
      const bundle = await fetchBundle(os);
      setKitPreview(bundle);
      downloadTextFile(bundle.installScriptFilename, bundle.installScriptContent);
      window.setTimeout(() => {
        downloadTextFile(
          `admin_settings.${bundle.os}.${bundle.mode}.json`,
          bundle.adminSettingsJson,
          'application/json;charset=utf-8',
        );
      }, 150);
      if (bundle.detectOrServiceFilename && bundle.detectOrServiceContent) {
        const name = bundle.detectOrServiceFilename;
        const content = bundle.detectOrServiceContent;
        window.setTimeout(() => downloadTextFile(name, content), 300);
      }
      pushToast({
        variant: 'success',
        title: `Downloaded ${formatOsKitTitle(os)} kit`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Could not build ${formatOsKitTitle(os)} kit`,
        description: err instanceof Error ? err.message : 'Download failed.',
      });
    } finally {
      setDownloadingOs(null);
    }
  }

  const vsixArtifact =
    manifest?.artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const installerArtifacts = (manifest?.artifacts ?? []).filter((a) => a.kind === 'installer');
  const readyInstallers = installerArtifacts.filter((a) => a.available);

  const primaryOptions: Array<{
    id: PrimaryDistributionChannel;
    label: string;
    enabled: boolean;
  }> = [
    { id: 'ide_extension', label: 'IDE extension', enabled: ideEnabled },
    { id: 'desktop_installer', label: 'Desktop installer', enabled: desktopEnabled },
    { id: 'browser_workspace', label: 'Browser workspace', enabled: browserEnabled },
    { id: 'pipe_to_shell', label: 'Command-line script', enabled: shellEnabled },
  ];

  return (
    <div className="space-y-8" data-testid="gateway-distribution-channels-section">
      {/* Channels & presets */}
      <SettingsSection
        title="Onboarding channels"
        hint="Choose which installation options people see in My usage and which option opens first."
        canEdit={canEdit}
        dirty={dirty}
        saving={saving}
        saveLabel="Save installer channels"
        onSave={() => void handleSaveChannels()}
        onReset={() => {
          setDeploymentProfile(settings.deploymentProfile ?? 'enterprise');
          setIdeEnabled(settings.distIdeExtensionEnabled ?? true);
          setDesktopEnabled(settings.distDesktopInstallerEnabled ?? true);
          setMdmEnabled(settings.distMdmKitsEnabled ?? true);
          setBrowserEnabled(settings.distBrowserWorkspaceEnabled ?? false);
          setShellEnabled(settings.allowPipeToShellInstallers ?? false);
          setPrimaryChannel(settings.primaryDistributionChannel ?? 'ide_extension');
          setPublisherId(settings.extensionPublisherId ?? 'gov-agy.agy-connect');
          setMarketplaceUrl(settings.extensionMarketplaceUrl ?? '');
          setDownloadDomain(settings.officialDownloadDomain ?? '');
          setCloudIdeUrl(settings.hostedCloudIdeUrl ?? '');
        }}
        extraAction={
          canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                id="btn-preset-citizen-safe"
                data-testid="btn-preset-citizen-safe"
                onClick={applyCitizenSafePreset}
                className="ledger-btn-secondary"
              >
                Citizen-safe preset
              </button>
              <button
                type="button"
                id="btn-preset-enterprise"
                data-testid="btn-preset-enterprise"
                onClick={applyEnterprisePreset}
                className="ledger-btn-secondary"
              >
                Enterprise preset
              </button>
            </div>
          ) : null
        }
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Default channel in My usage',
                value: formatPrimaryChannelLabel(
                  settings.primaryDistributionChannel ?? 'ide_extension',
                ),
              },
              {
                label: 'IDE extension',
                value: settings.distIdeExtensionEnabled ?? true ? 'On' : 'Off',
              },
              {
                label: 'Desktop installer',
                value: settings.distDesktopInstallerEnabled ?? true ? 'On' : 'Off',
              },
              {
                label: 'Managed fleet kits (MDM)',
                value: settings.distMdmKitsEnabled ?? true ? 'On' : 'Off',
              },
              {
                label: 'Browser workspace',
                value: settings.distBrowserWorkspaceEnabled ? 'On' : 'Off',
              },
              {
                label: 'Command-line script',
                value: settings.allowPipeToShellInstallers ? 'On (dev lab)' : 'Blocked',
              },
            ]}
          />
        ) : (
          <div className="space-y-6">
            {/* Primary channel picker */}
            <div>
              <span className="ledger-label whitespace-normal">Default channel in My usage</span>
              <div
                role="radiogroup"
                aria-label="Default channel in My usage"
                data-testid="primary-distribution-channel-selector"
                className="flex flex-wrap gap-2"
              >
                {primaryOptions.map((opt) => {
                  const selected = primaryChannel === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      id={`primary-channel-${opt.id}`}
                      data-testid={`primary-channel-${opt.id}`}
                      role="radio"
                      aria-checked={selected}
                      disabled={!opt.enabled}
                      onClick={() => setPrimaryChannel(opt.id)}
                      className={cn(
                        'rounded-lg border px-3 py-2 text-body font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                        selected && opt.enabled
                          ? 'border-plot bg-accent-subtle text-ink'
                          : 'border-line bg-card text-mid hover:bg-well hover:text-ink',
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Hairline channel rows */}
            <div className="divide-y divide-line border-y border-line">
              {/* 1. IDE extension */}
              <div className="space-y-3 py-4" data-testid="dist-card-ide-extension">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <p className="text-body font-medium text-ink">IDE extension</p>
                    <p className="mt-0.5 text-small text-muted">
                      One-click setup inside Antigravity using Open VSX or a bundled extension file.
                    </p>
                  </div>
                  <ToggleSwitch
                    id="toggle-dist-ide-extension"
                    testId="toggle-dist-ide-extension"
                    label="Enable IDE extension"
                    checked={ideEnabled}
                    onChange={(next) => applyChannelToggle('ide_extension', next)}
                  />
                </div>
                {ideEnabled ? (
                  <div className="space-y-3 pt-1">
                    {vsixArtifact?.available ? (
                      <div className="flex flex-wrap items-center gap-3 text-caption text-mid">
                        <span>
                          Bundled extension ready ({formatArtifactSize(vsixArtifact.sizeBytes)})
                        </span>
                        {vsixArtifact.sha256 ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (!vsixArtifact.sha256) return;
                              void navigator.clipboard.writeText(vsixArtifact.sha256);
                              setCopiedSha(true);
                              window.setTimeout(() => setCopiedSha(false), 1600);
                            }}
                            className="inline-flex items-center gap-1 text-plot hover:underline"
                          >
                            {copiedSha ? (
                              <Check className="size-3.5" aria-hidden="true" />
                            ) : (
                              <Copy className="size-3.5" aria-hidden="true" />
                            )}
                            {copiedSha ? 'Copied checksum' : 'Copy SHA-256'}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="grid max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="ops-ext-publisher-id" className="ledger-label whitespace-normal">
                          Extension publisher ID
                        </label>
                        <input
                          id="ops-ext-publisher-id"
                          data-testid="ops-ext-publisher-id"
                          type="text"
                          value={publisherId}
                          onChange={(e) => setPublisherId(e.target.value)}
                          className="ledger-input font-code"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="ops-ext-marketplace-url"
                          className="ledger-label whitespace-normal"
                        >
                          Open VSX listing URL (optional)
                        </label>
                        <input
                          id="ops-ext-marketplace-url"
                          data-testid="ops-ext-marketplace-url"
                          type="url"
                          placeholder="https://open-vsx.org/extension/…"
                          value={marketplaceUrl}
                          onChange={(e) => setMarketplaceUrl(e.target.value)}
                          className="ledger-input font-code"
                        />
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 2. Desktop installer */}
              <div className="space-y-3 py-4" data-testid="dist-card-desktop-installer">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <p className="text-body font-medium text-ink">Desktop installer</p>
                    <p className="mt-0.5 text-small text-muted">
                      Signed macOS, Windows, and Linux installers with zero terminal steps.
                      {readyInstallers.length > 0
                        ? ` ${readyInstallers.length} packages bundled on this server.`
                        : ''}
                    </p>
                  </div>
                  <ToggleSwitch
                    id="toggle-dist-desktop-installer"
                    testId="toggle-dist-desktop-installer"
                    label="Enable desktop installer"
                    checked={desktopEnabled}
                    onChange={(next) => applyChannelToggle('desktop_installer', next)}
                  />
                </div>
                {desktopEnabled ? (
                  <div className="max-w-lg pt-1">
                    <label
                      htmlFor="ops-official-download-domain"
                      className="ledger-label whitespace-normal"
                    >
                      Official download address (optional)
                    </label>
                    <input
                      id="ops-official-download-domain"
                      data-testid="ops-official-download-domain"
                      type="url"
                      placeholder="https://downloads.example.com"
                      value={downloadDomain}
                      onChange={(e) => setDownloadDomain(e.target.value)}
                      className="ledger-input font-code"
                    />
                  </div>
                ) : null}
              </div>

              {/* 3. MDM kits */}
              <div className="flex items-start justify-between gap-6 py-4" data-testid="dist-card-mdm-kits">
                <div>
                  <p className="text-body font-medium text-ink">Managed fleet kits (MDM)</p>
                  <p className="mt-0.5 text-small text-muted">
                    Enables Jamf Pro, Microsoft Intune, and Linux/Ansible deployment bundles below.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-dist-mdm-kits"
                  testId="toggle-dist-mdm-kits"
                  label="Enable managed fleet kits"
                  checked={mdmEnabled}
                  onChange={setMdmEnabled}
                />
              </div>

              {/* 4. Browser workspace */}
              <div className="space-y-3 py-4" data-testid="dist-card-browser-workspace">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <p className="text-body font-medium text-ink">Browser workspace</p>
                    <p className="mt-0.5 text-small text-muted">
                      Lets people launch a hosted cloud IDE directly in the browser with no local
                      install.
                    </p>
                  </div>
                  <ToggleSwitch
                    id="toggle-dist-browser-workspace"
                    testId="toggle-dist-browser-workspace"
                    label="Enable browser workspace"
                    checked={browserEnabled}
                    onChange={(next) => applyChannelToggle('browser_workspace', next)}
                  />
                </div>
                {browserEnabled ? (
                  <div className="max-w-lg pt-1">
                    <label
                      htmlFor="ops-hosted-cloud-ide-url"
                      className="ledger-label whitespace-normal"
                    >
                      Hosted browser workspace URL
                    </label>
                    <input
                      id="ops-hosted-cloud-ide-url"
                      data-testid="ops-hosted-cloud-ide-url"
                      type="url"
                      placeholder="https://workstations.example.com"
                      value={cloudIdeUrl}
                      onChange={(e) => setCloudIdeUrl(e.target.value)}
                      className="ledger-input font-code"
                    />
                  </div>
                ) : null}
              </div>

              {/* 5. Command-line script */}
              <div className="space-y-3 py-4" data-testid="dist-card-pipe-to-shell">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-body font-medium text-ink">Command-line install script</p>
                      {shellEnabled ? <StatusTag label="Dev lab only" tone="alert" /> : null}
                    </div>
                    <p className="mt-0.5 text-small text-muted">
                      Off by default. Exposes a terminal install command in My usage. Keep off for
                      broad rollouts because pasting shell commands increases social-engineering
                      risk.
                    </p>
                  </div>
                  <ToggleSwitch
                    id="toggle-dist-pipe-to-shell"
                    testId="toggle-dist-pipe-to-shell"
                    label="Enable command-line install script"
                    checked={shellEnabled}
                    onChange={(next) => {
                      if (next && !shellEnabled) setConfirmShellDialog(true);
                      else applyChannelToggle('pipe_to_shell', next);
                    }}
                  />
                </div>
                {shellEnabled ? (
                  <p
                    data-testid="pipe-to-shell-clickfix-warning"
                    className="border-l-2 border-status-alert pl-3 text-small text-status-alert"
                  >
                    Internal developer labs only. Do not share terminal copy-paste commands with
                    citizens or general staff.
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* MDM deployment kits */}
      <SettingsSection
        title="Managed deployment kits (MDM)"
        hint="Preview and download zero-touch packages for IT-managed macOS, Windows, and Linux machines."
        canEdit={false}
        testId="turnkey-mdm-kits-card"
      >
        {!mdmEnabled ? (
          <p data-testid="mdm-kits-disabled-notice" className="text-body text-mid">
            Managed fleet kits are turned off above. Turn them on to generate Jamf Pro, Intune, or
            Linux packages.
          </p>
        ) : (
          <div className="space-y-4" data-testid="mdm-kit-downloads">
            <div className="grid max-w-3xl grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label htmlFor="mdm-kit-mode" className="ledger-label whitespace-normal">
                  Authentication mode
                </label>
                <select
                  id="mdm-kit-mode"
                  data-testid="mdm-kit-mode"
                  value={mdmMode}
                  onChange={(e) => setMdmMode(e.target.value as MdmKitMode)}
                  className="ledger-input"
                >
                  <option value="broker">Secure connection broker</option>
                  <option value="mtls">
                    Device certificate (mTLS){!capabilities.mtlsEnabled ? ' — not active' : ''}
                  </option>
                  <option value="direct_paygo">Direct Vertex AI pay-as-you-go</option>
                </select>
              </div>

              <div>
                <label htmlFor="mdm-kit-scope" className="ledger-label whitespace-normal">
                  Model allowlist scope
                </label>
                <select
                  id="mdm-kit-scope"
                  data-testid="mdm-kit-scope"
                  value={mdmScope}
                  onChange={(e) => setMdmScope(e.target.value)}
                  className="ledger-input"
                >
                  <option value="">Organization default</option>
                  {scopeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {mdmMode === 'direct_paygo' ? (
                <div>
                  <label htmlFor="mdm-kit-gcp-project" className="ledger-label whitespace-normal">
                    Google Cloud project ID
                  </label>
                  <input
                    id="mdm-kit-gcp-project"
                    data-testid="mdm-kit-gcp-project"
                    type="text"
                    placeholder="my-project-id"
                    value={mdmProject}
                    onChange={(e) => setMdmProject(e.target.value)}
                    className="ledger-input font-code"
                  />
                </div>
              ) : (
                <div className="flex items-end">
                  <button
                    type="button"
                    id="btn-preview-mdm-json"
                    data-testid="btn-preview-mdm-json"
                    disabled={previewingJson}
                    onClick={() => void handlePreviewJson()}
                    className="ledger-btn-secondary w-full"
                  >
                    {previewingJson ? 'Generating…' : 'Preview config JSON'}
                  </button>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {(['macos', 'windows', 'linux'] as WorkstationOs[]).map((os) => (
                <button
                  key={os}
                  type="button"
                  id={`btn-download-mdm-kit-${os}`}
                  data-testid={`btn-download-mdm-kit-${os}`}
                  disabled={downloadingOs !== null}
                  onClick={() => void handleDownloadKit(os)}
                  className="ledger-btn-secondary"
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  {downloadingOs === os ? 'Building…' : `Download ${formatOsKitTitle(os)}`}
                </button>
              ))}
            </div>

            {kitPreview ? (
              <div
                data-testid="mdm-kit-preview"
                className="space-y-3 rounded-xl border border-line bg-paper p-4 text-small"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold text-ink">
                    {formatOsKitTitle(kitPreview.os)} configuration preview
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(kitPreview.adminSettingsJson);
                      setCopiedMdmJson(true);
                      window.setTimeout(() => setCopiedMdmJson(false), 1600);
                    }}
                    className="ledger-btn-secondary"
                  >
                    {copiedMdmJson ? (
                      <Check className="size-3.5 text-positive" aria-hidden="true" />
                    ) : (
                      <Copy className="size-3.5" aria-hidden="true" />
                    )}
                    {copiedMdmJson ? 'Copied' : 'Copy JSON'}
                  </button>
                </div>
                <pre
                  data-testid="mdm-json-preview"
                  className="max-h-64 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption leading-relaxed text-ink"
                >
                  {kitPreview.adminSettingsJson}
                </pre>
              </div>
            ) : null}
          </div>
        )}
      </SettingsSection>

      {confirmShellDialog ? (
        <Dialog
          title="Enable command-line install scripts?"
          onClose={() => setConfirmShellDialog(false)}
          testId="impact-confirmation-dialog"
          footer={
            <>
              <button
                type="button"
                onClick={() => setConfirmShellDialog(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-impact-confirm-proceed"
                onClick={() => {
                  setConfirmShellDialog(false);
                  applyChannelToggle('pipe_to_shell', true);
                }}
                className="ledger-btn-danger"
              >
                Enable for dev labs
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This enables terminal install scripts and adds a shell tab in My usage. Keep this off
            for general staff and public rollouts to avoid teaching users to paste shell commands.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
