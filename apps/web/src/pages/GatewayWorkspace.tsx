import React, { useCallback, useEffect, useState } from 'react';
import {
  EXTENSION_PUBLISHER_ID_REGEX,
  type DeploymentProfile,
  type MdmBundleResponse,
  type OpsCapabilities,
  type OpsSettings,
  type PrimaryDistributionChannel,
  type SetupManifestResponse,
  type UserRole,
  type WorkstationOs,
} from '@agy/shared';
import {
  AlertTriangle,
  Building2,
  Check,
  Cloud,
  Copy,
  Download,
  Laptop,
  Package,
  Puzzle,
  Save,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  getHierarchy,
  getMdmBundle,
  getOpsSettings,
  getSetupManifest,
  updateOpsSettings,
} from '../api/client';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import { ModelsPage } from './ModelsPage';
import { OpsSettingsPage } from './OpsSettingsPage';
import { SimulatorPage } from './SimulatorPage';
import { SystemHealthPage } from './SystemHealthPage';

export type GatewayTab = 'models' | 'console' | 'health' | 'ops';
type MdmKitMode = 'broker' | 'mtls' | 'direct_paygo';

interface GatewayWorkspaceProps {
  initialTab?: GatewayTab;
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  operatorEmail?: string | null;
  canViewOps: boolean;
  canUseConsole: boolean;
  onJumpToApprovals: () => void;
  onJumpToAuditErrors?: () => void;
  onJumpToActiveKeys?: () => void;
  onOpenOnboarding?: () => void;
  onResetOnboarding?: () => Promise<void>;
  onRefreshCapabilities?: () => void;
}

function triggerTextDownload(filename: string, content: string, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatOsKitTitle(os: WorkstationOs): string {
  switch (os) {
    case 'macos':
      return 'Jamf Pro / macOS';
    case 'windows':
      return 'Microsoft Intune / Windows';
    case 'linux':
      return 'Linux / Ansible';
  }
}

function formatArtifactSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function formatPrimaryChannelLabel(channel: PrimaryDistributionChannel): string {
  switch (channel) {
    case 'ide_extension':
      return 'IDE Extension';
    case 'desktop_installer':
      return 'Desktop Installer';
    case 'browser_workspace':
      return 'Browser Workspace';
    case 'pipe_to_shell':
      return 'Pipe-to-Shell';
  }
}

export function GatewayWorkspace({
  initialTab = 'models',
  capabilities,
  userRole = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  operatorEmail = null,
  canViewOps,
  canUseConsole,
  onJumpToApprovals,
  onJumpToAuditErrors,
  onJumpToActiveKeys,
  onOpenOnboarding,
  onResetOnboarding,
  onRefreshCapabilities,
}: GatewayWorkspaceProps) {
  const { pushToast } = useToast();
  const canViewHealth =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'finops_viewer';
  const canEditBrokerSettings = isOrgAdmin || capabilities?.authMode === 'dev_open';

  const resolveValidTab = (tab: GatewayTab): GatewayTab => {
    if (tab === 'ops' && !canViewOps) return 'models';
    if (tab === 'console' && !canUseConsole) return 'models';
    if (tab === 'health' && !canViewHealth) return 'models';
    return tab;
  };

  const [activeTab, setActiveTab] = useState<GatewayTab>(resolveValidTab(initialTab));

  // Deployment Profile & Zero-Exposure Broker Settings state
  const [opsSettings, setOpsSettings] = useState<OpsSettings | null>(null);
  const [setupManifest, setSetupManifest] = useState<SetupManifestResponse | null>(null);
  const [deploymentProfile, setDeploymentProfile] = useState<DeploymentProfile>(
    capabilities?.deploymentProfile ?? 'enterprise',
  );
  const [allowPhase1StaticKeys, setAllowPhase1StaticKeys] = useState<boolean>(
    capabilities?.allowPhase1StaticKeys ?? true,
  );
  const [zeroExposureBrokerEnabled, setZeroExposureBrokerEnabled] = useState<boolean>(
    capabilities?.zeroExposureBrokerEnabled ?? true,
  );
  const [maxDevicesPerUser, setMaxDevicesPerUser] = useState<string>(
    String(capabilities?.maxDevicesPerUser ?? 2),
  );
  const [brokerAccessTokenTtlSeconds, setBrokerAccessTokenTtlSeconds] = useState<string>(
    String(capabilities?.brokerAccessTokenTtlSeconds ?? 900),
  );
  const [enforceAntigravityClientOnly, setEnforceAntigravityClientOnly] = useState<boolean>(false);
  const [requireCitizenIdDedup, setRequireCitizenIdDedup] = useState<boolean>(false);
  const [savingBrokerSettings, setSavingBrokerSettings] = useState<boolean>(false);

  // Client Distribution Channels state
  const [distIdeExtensionEnabled, setDistIdeExtensionEnabled] = useState<boolean>(
    capabilities?.distIdeExtensionEnabled ?? true,
  );
  const [distDesktopInstallerEnabled, setDistDesktopInstallerEnabled] = useState<boolean>(
    capabilities?.distDesktopInstallerEnabled ?? true,
  );
  const [distMdmKitsEnabled, setDistMdmKitsEnabled] = useState<boolean>(
    capabilities?.distMdmKitsEnabled ?? true,
  );
  const [distBrowserWorkspaceEnabled, setDistBrowserWorkspaceEnabled] = useState<boolean>(
    capabilities?.distBrowserWorkspaceEnabled ?? false,
  );
  const [allowPipeToShellInstallers, setAllowPipeToShellInstallers] = useState<boolean>(
    capabilities?.allowPipeToShellInstallers ?? false,
  );
  const [primaryDistributionChannel, setPrimaryDistributionChannel] =
    useState<PrimaryDistributionChannel>(
      capabilities?.primaryDistributionChannel ?? 'ide_extension',
    );
  const [extensionPublisherId, setExtensionPublisherId] = useState<string>(
    capabilities?.extensionPublisherId ?? 'gov-agy.agy-connect',
  );
  const [extensionMarketplaceUrl, setExtensionMarketplaceUrl] = useState<string>(
    capabilities?.extensionMarketplaceUrl ?? '',
  );
  const [officialDownloadDomain, setOfficialDownloadDomain] = useState<string>(
    capabilities?.officialDownloadDomain ?? '',
  );
  const [hostedCloudIdeUrl, setHostedCloudIdeUrl] = useState<string>(
    capabilities?.hostedCloudIdeUrl ?? '',
  );
  const [savingDistribution, setSavingDistribution] = useState<boolean>(false);
  const [copiedVsixSha, setCopiedVsixSha] = useState<boolean>(false);

  // Turnkey MDM Kit Downloader state
  const [mdmKitMode, setMdmKitMode] = useState<MdmKitMode>('broker');
  const [mdmKitScope, setMdmKitScope] = useState<string>('');
  const [mdmKitGcpProject, setMdmKitGcpProject] = useState<string>(
    capabilities?.gcpProjectId ?? '',
  );
  const [scopeOptions, setScopeOptions] = useState<
    Array<{ value: string; label: string; buId?: string; teamId?: string }>
  >([]);
  const [downloadingOs, setDownloadingOs] = useState<WorkstationOs | null>(null);
  const [lastDownloadedKit, setLastDownloadedKit] = useState<MdmBundleResponse | null>(null);

  useEffect(() => {
    setActiveTab(resolveValidTab(initialTab));
  }, [initialTab, canViewOps, canUseConsole, canViewHealth]);

  useEffect(() => {
    if (capabilities?.gcpProjectId) {
      setMdmKitGcpProject((prev) => prev || capabilities.gcpProjectId || '');
    }
  }, [capabilities?.gcpProjectId]);

  const loadBrokerAndScopes = useCallback(async () => {
    if (!canViewOps) return;
    const [settingsRes, treeRes, manifestRes] = await Promise.all([
      getOpsSettings().catch(() => null),
      getHierarchy({ includeUsers: false }).catch(() => null),
      getSetupManifest().catch(() => null),
    ]);
    if (manifestRes) {
      setSetupManifest(manifestRes);
    }
    if (settingsRes) {
      setOpsSettings(settingsRes);
      setDeploymentProfile(settingsRes.deploymentProfile ?? 'enterprise');
      setAllowPhase1StaticKeys(settingsRes.allowPhase1StaticKeys ?? true);
      setZeroExposureBrokerEnabled(settingsRes.zeroExposureBrokerEnabled ?? true);
      setMaxDevicesPerUser(String(settingsRes.maxDevicesPerUser ?? 2));
      setBrokerAccessTokenTtlSeconds(String(settingsRes.brokerAccessTokenTtlSeconds ?? 900));
      setEnforceAntigravityClientOnly(Boolean(settingsRes.enforceAntigravityClientOnly));
      setRequireCitizenIdDedup(Boolean(settingsRes.requireCitizenIdDedup));
      setDistIdeExtensionEnabled(settingsRes.distIdeExtensionEnabled ?? true);
      setDistDesktopInstallerEnabled(settingsRes.distDesktopInstallerEnabled ?? true);
      setDistMdmKitsEnabled(settingsRes.distMdmKitsEnabled ?? true);
      setDistBrowserWorkspaceEnabled(settingsRes.distBrowserWorkspaceEnabled ?? false);
      setAllowPipeToShellInstallers(settingsRes.allowPipeToShellInstallers ?? false);
      setPrimaryDistributionChannel(settingsRes.primaryDistributionChannel ?? 'ide_extension');
      setExtensionPublisherId(settingsRes.extensionPublisherId ?? 'gov-agy.agy-connect');
      setExtensionMarketplaceUrl(settingsRes.extensionMarketplaceUrl ?? '');
      setOfficialDownloadDomain(settingsRes.officialDownloadDomain ?? '');
      setHostedCloudIdeUrl(settingsRes.hostedCloudIdeUrl ?? '');
    }
    if (treeRes) {
      const opts: Array<{ value: string; label: string; buId?: string; teamId?: string }> = [];
      for (const org of treeRes.organizations) {
        for (const bu of org.businessUnits) {
          opts.push({ value: `bu:${bu.buId}`, label: `BU · ${bu.name}`, buId: bu.buId });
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
      setScopeOptions(opts);
    }
  }, [canViewOps]);

  useEffect(() => {
    if (activeTab === 'ops' && canViewOps) {
      void loadBrokerAndScopes();
    }
  }, [activeTab, canViewOps, loadBrokerAndScopes]);

  const brokerSettingsDirty = Boolean(
    opsSettings &&
      (deploymentProfile !== (opsSettings.deploymentProfile ?? 'enterprise') ||
        zeroExposureBrokerEnabled !== (opsSettings.zeroExposureBrokerEnabled ?? true) ||
        maxDevicesPerUser !== String(opsSettings.maxDevicesPerUser ?? 2) ||
        brokerAccessTokenTtlSeconds !== String(opsSettings.brokerAccessTokenTtlSeconds ?? 900) ||
        enforceAntigravityClientOnly !== Boolean(opsSettings.enforceAntigravityClientOnly) ||
        requireCitizenIdDedup !== Boolean(opsSettings.requireCitizenIdDedup)),
  );

  const distributionDirty = Boolean(
    opsSettings &&
      (deploymentProfile !== (opsSettings.deploymentProfile ?? 'enterprise') ||
        allowPhase1StaticKeys !== (opsSettings.allowPhase1StaticKeys ?? true) ||
        distIdeExtensionEnabled !== (opsSettings.distIdeExtensionEnabled ?? true) ||
        distDesktopInstallerEnabled !== (opsSettings.distDesktopInstallerEnabled ?? true) ||
        distMdmKitsEnabled !== (opsSettings.distMdmKitsEnabled ?? true) ||
        distBrowserWorkspaceEnabled !== (opsSettings.distBrowserWorkspaceEnabled ?? false) ||
        allowPipeToShellInstallers !== (opsSettings.allowPipeToShellInstallers ?? false) ||
        primaryDistributionChannel !==
          (opsSettings.primaryDistributionChannel ?? 'ide_extension') ||
        (extensionPublisherId.trim() || 'gov-agy.agy-connect') !==
          (opsSettings.extensionPublisherId ?? 'gov-agy.agy-connect') ||
        (extensionMarketplaceUrl.trim() || null) !==
          (opsSettings.extensionMarketplaceUrl ?? null) ||
        (officialDownloadDomain.trim() || null) !==
          (opsSettings.officialDownloadDomain ?? null) ||
        (hostedCloudIdeUrl.trim() || null) !== (opsSettings.hostedCloudIdeUrl ?? null)),
  );

  function pickFallbackPrimaryChannel(next: {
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

  function handleTogglePortalChannel(
    channel: PrimaryDistributionChannel,
    nextVal: boolean,
  ) {
    const nextState = {
      ide: channel === 'ide_extension' ? nextVal : distIdeExtensionEnabled,
      desktop: channel === 'desktop_installer' ? nextVal : distDesktopInstallerEnabled,
      browser: channel === 'browser_workspace' ? nextVal : distBrowserWorkspaceEnabled,
      shell: channel === 'pipe_to_shell' ? nextVal : allowPipeToShellInstallers,
    };
    if (channel === 'ide_extension') setDistIdeExtensionEnabled(nextVal);
    if (channel === 'desktop_installer') setDistDesktopInstallerEnabled(nextVal);
    if (channel === 'browser_workspace') setDistBrowserWorkspaceEnabled(nextVal);
    if (channel === 'pipe_to_shell') setAllowPipeToShellInstallers(nextVal);

    if (!nextVal && primaryDistributionChannel === channel) {
      setPrimaryDistributionChannel(pickFallbackPrimaryChannel(nextState));
    }
  }

  function handleApplyCitizenSafePreset() {
    if (!canEditBrokerSettings) return;
    setDeploymentProfile('government_citizen');
    setDistIdeExtensionEnabled(true);
    setDistDesktopInstallerEnabled(true);
    setDistMdmKitsEnabled(false);
    setAllowPipeToShellInstallers(false);
    setPrimaryDistributionChannel('ide_extension');
    setAllowPhase1StaticKeys(false);
    pushToast({
      variant: 'success',
      title: 'Citizen-Safe Preset staged',
      description:
        'Government/Citizen profile, IDE Extension primary, Desktop Installers ON, MDM Kits & Pipe-to-Shell OFF, and Phase 1 static keys disabled. Click Save Distribution Settings to persist.',
    });
  }

  function handleApplyEnterprisePreset() {
    if (!canEditBrokerSettings) return;
    setDeploymentProfile('enterprise');
    setDistIdeExtensionEnabled(true);
    setDistDesktopInstallerEnabled(true);
    setDistMdmKitsEnabled(true);
    setAllowPipeToShellInstallers(false);
    setPrimaryDistributionChannel('ide_extension');
    pushToast({
      variant: 'success',
      title: 'Enterprise Preset staged',
      description:
        'Enterprise profile, IDE Extension primary, Desktop Installers & MDM Kits ON, and Pipe-to-Shell blocked. Click Save Distribution Settings to persist.',
    });
  }

  async function handleSaveDistributionSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!canEditBrokerSettings) return;

    const cleanPublisherId = extensionPublisherId.trim() || 'gov-agy.agy-connect';
    if (!EXTENSION_PUBLISHER_ID_REGEX.test(cleanPublisherId)) {
      pushToast({
        variant: 'error',
        title: 'Invalid Extension Publisher ID',
        description:
          'Publisher ID must match "<publisher>.<extension>" using letters, digits, and hyphens (e.g. gov-agy.agy-connect).',
      });
      return;
    }

    setSavingDistribution(true);
    try {
      const updated = await updateOpsSettings({
        deploymentProfile,
        allowPhase1StaticKeys,
        distIdeExtensionEnabled,
        distDesktopInstallerEnabled,
        distMdmKitsEnabled,
        distBrowserWorkspaceEnabled,
        allowPipeToShellInstallers,
        primaryDistributionChannel,
        extensionPublisherId: cleanPublisherId,
        extensionMarketplaceUrl: extensionMarketplaceUrl.trim() || null,
        officialDownloadDomain: officialDownloadDomain.trim() || null,
        hostedCloudIdeUrl: hostedCloudIdeUrl.trim() || null,
      });
      setOpsSettings(updated);
      setExtensionPublisherId(updated.extensionPublisherId ?? cleanPublisherId);
      setExtensionMarketplaceUrl(updated.extensionMarketplaceUrl ?? '');
      setOfficialDownloadDomain(updated.officialDownloadDomain ?? '');
      setHostedCloudIdeUrl(updated.hostedCloudIdeUrl ?? '');
      const freshManifest = await getSetupManifest().catch(() => null);
      if (freshManifest) {
        setSetupManifest(freshManifest);
      }
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Client distribution channels saved',
        description: `Primary portal channel: ${formatPrimaryChannelLabel(primaryDistributionChannel)}. Pipe-to-shell scripts ${allowPipeToShellInstallers ? 'enabled (dev lab)' : 'blocked (HTTP 403)'}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to save distribution settings',
        description: err instanceof Error ? err.message : 'Unable to update Ops settings',
      });
    } finally {
      setSavingDistribution(false);
    }
  }

  async function handleSaveBrokerSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!canEditBrokerSettings) return;
    setSavingBrokerSettings(true);
    try {
      const parsedMaxDevices = Math.max(1, Math.min(10, Math.round(Number(maxDevicesPerUser) || 2)));
      const parsedTtl = Math.max(
        300,
        Math.min(3600, Math.round(Number(brokerAccessTokenTtlSeconds) || 900)),
      );
      const updated = await updateOpsSettings({
        deploymentProfile,
        zeroExposureBrokerEnabled,
        maxDevicesPerUser: parsedMaxDevices,
        brokerAccessTokenTtlSeconds: parsedTtl,
        enforceAntigravityClientOnly,
        requireCitizenIdDedup,
      });
      setOpsSettings(updated);
      setMaxDevicesPerUser(String(updated.maxDevicesPerUser ?? parsedMaxDevices));
      setBrokerAccessTokenTtlSeconds(String(updated.brokerAccessTokenTtlSeconds ?? parsedTtl));
      const freshManifest = await getSetupManifest().catch(() => null);
      if (freshManifest) {
        setSetupManifest(freshManifest);
      }
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Deployment profile & broker policy saved',
        description: `Profile set to ${deploymentProfile === 'government_citizen' ? 'Government / Citizen Zero-Exposure' : 'Enterprise'} (${parsedMaxDevices} devices/user, ${parsedTtl}s token TTL).`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to save broker settings',
        description: err instanceof Error ? err.message : 'Unable to update Ops settings',
      });
    } finally {
      setSavingBrokerSettings(false);
    }
  }

  async function handleDownloadMdmKit(os: WorkstationOs) {
    setDownloadingOs(os);
    try {
      const selectedScope = scopeOptions.find((o) => o.value === mdmKitScope);
      const bundle = await getMdmBundle(os, {
        mode: mdmKitMode,
        buId: selectedScope?.buId,
        teamId: selectedScope?.teamId,
        ...(mdmKitMode === 'direct_paygo' && mdmKitGcpProject.trim()
          ? { gcpProjectId: mdmKitGcpProject.trim() }
          : {}),
      });
      setLastDownloadedKit(bundle);

      // Trigger clean downloads for installer, detection/service file, and admin_settings.json
      triggerTextDownload(bundle.installScriptFilename, bundle.installScriptContent);
      window.setTimeout(() => {
        triggerTextDownload(
          `admin_settings.${bundle.os}.${bundle.mode}.json`,
          bundle.adminSettingsJson,
          'application/json;charset=utf-8',
        );
      }, 150);
      if (bundle.detectOrServiceFilename && bundle.detectOrServiceContent) {
        const svcName = bundle.detectOrServiceFilename;
        const svcContent = bundle.detectOrServiceContent;
        window.setTimeout(() => {
          triggerTextDownload(svcName, svcContent);
        }, 300);
      }

      pushToast({
        variant: 'success',
        title: `Downloaded ${formatOsKitTitle(os)} MDM Kit`,
        description: `${bundle.installScriptFilename}, admin_settings.${bundle.os}.${bundle.mode}.json${bundle.detectOrServiceFilename ? `, and ${bundle.detectOrServiceFilename}` : ''}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Failed to generate ${formatOsKitTitle(os)} kit`,
        description: err instanceof Error ? err.message : 'Unable to fetch /api/v1/ops/mdm-bundle',
      });
    } finally {
      setDownloadingOs(null);
    }
  }

  const isLiveGateway = capabilities?.liveGatewayConnected === true;

  return (
    <div className="space-y-5" data-testid="gateway-workspace">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            Gateway
          </h1>

          <div
            role="tablist"
            aria-label="Gateway section"
            className="inline-flex rounded-lg bg-well p-0.5 text-[13px]"
          >
            <button
              type="button"
              id="gateway-tab-models"
              role="tab"
              aria-selected={activeTab === 'models'}
              onClick={() => setActiveTab('models')}
              className={cn(
                'rounded-md px-3 py-1 font-medium transition-colors',
                activeTab === 'models'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Models
            </button>
            {canUseConsole ? (
              <button
                type="button"
                id="gateway-tab-console"
                role="tab"
                aria-selected={activeTab === 'console'}
                onClick={() => setActiveTab('console')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'console'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                {isLiveGateway ? 'Test Console' : 'Simulator'}
              </button>
            ) : null}
            {canViewHealth ? (
              <button
                type="button"
                id="gateway-tab-health"
                data-testid="gateway-tab-health"
                role="tab"
                aria-selected={activeTab === 'health'}
                onClick={() => setActiveTab('health')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'health'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                System Health
              </button>
            ) : null}
            {canViewOps ? (
              <button
                type="button"
                id="gateway-tab-ops"
                role="tab"
                aria-selected={activeTab === 'ops'}
                onClick={() => setActiveTab('ops')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'ops'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
              )}
              >
                Guardrails &amp; Settings
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {activeTab === 'models' ? (
        <ModelsPage userRole={userRole} />
      ) : activeTab === 'console' && canUseConsole ? (
        <SimulatorPage capabilities={capabilities} onJumpToTopUps={onJumpToApprovals} />
      ) : activeTab === 'health' && canViewHealth ? (
        <SystemHealthPage
          onJumpToAuditErrors={onJumpToAuditErrors}
          onJumpToActiveKeys={onJumpToActiveKeys}
          onJumpToSettings={canViewOps ? () => setActiveTab('ops') : undefined}
        />
      ) : activeTab === 'ops' && canViewOps ? (
        <div className="space-y-6">
          <OpsSettingsPage
            capabilities={capabilities}
            isOrgAdmin={isOrgAdmin}
            onboardingCompleted={onboardingCompleted}
            operatorEmail={operatorEmail}
            onOpenOnboarding={onOpenOnboarding}
            onResetOnboarding={onResetOnboarding}
            onRefreshCapabilities={onRefreshCapabilities}
          />

          {/* Client Distribution Channels Manager */}
          {(() => {
            const vsixArtifact =
              setupManifest?.artifacts.find(
                (a) => a.kind === 'vsix' || a.id === 'extension-vsix',
              ) ?? null;
            const installerArtifacts = (setupManifest?.artifacts ?? []).filter(
              (a) => a.kind === 'installer',
            );
            const binaryArtifacts = (setupManifest?.artifacts ?? []).filter(
              (a) => a.kind === 'binary',
            );
            const readyBinariesCount = binaryArtifacts.filter((a) => a.available).length;
            const installerPlatformSummary = [
              {
                key: 'macos-pkg',
                label: 'macOS .pkg',
                matches: installerArtifacts.filter((a) => a.id === 'macos-pkg'),
              },
              {
                key: 'windows-msi',
                label: 'Windows .msi',
                matches: installerArtifacts.filter((a) => a.id.endsWith('-msi')),
              },
              {
                key: 'linux-deb',
                label: 'Linux .deb',
                matches: installerArtifacts.filter((a) => a.id.endsWith('-deb')),
              },
              {
                key: 'linux-rpm',
                label: 'Linux .rpm',
                matches: installerArtifacts.filter((a) => a.id.endsWith('-rpm')),
              },
            ].map((group) => {
              const readyItems = group.matches.filter((m) => m.available);
              const firstReady = readyItems[0] ?? null;
              return {
                key: group.key,
                label: group.label,
                available: readyItems.length > 0,
                sizeLabel: firstReady ? formatArtifactSize(firstReady.sizeBytes) : null,
                count: readyItems.length,
              };
            });

            const primaryChannelOptions: Array<{
              id: PrimaryDistributionChannel;
              label: string;
              hint: string;
              enabled: boolean;
            }> = [
              {
                id: 'ide_extension',
                label: 'IDE Extension',
                hint: 'Open VSX / .vsix + 1-click antigravity://',
                enabled: distIdeExtensionEnabled,
              },
              {
                id: 'desktop_installer',
                label: 'Desktop Installer',
                hint: 'Signed .pkg / .msi / .deb / .rpm + agy-connect://',
                enabled: distDesktopInstallerEnabled,
              },
              {
                id: 'browser_workspace',
                label: 'Browser Workspace',
                hint: 'Hosted Cloud IDE (zero local install)',
                enabled: distBrowserWorkspaceEnabled,
              },
              {
                id: 'pipe_to_shell',
                label: 'Pipe-to-Shell',
                hint: 'curl | bash / irm | iex (dev lab only)',
                enabled: allowPipeToShellInstallers,
              },
            ];

            return (
              <form
                onSubmit={handleSaveDistributionSettings}
                data-testid="gateway-distribution-channels-section"
                className="ledger-surface space-y-5 p-5"
              >
                {/* Header & One-Click Presets */}
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Package className="h-4 w-4 text-plot" strokeWidth={1.75} />
                      <h2 className="text-[15px] font-semibold text-ink">
                        Client Distribution Channels
                      </h2>
                      {distributionDirty ? (
                        <StatusTag label="UNSAVED" tone="alert" mono />
                      ) : null}
                      <StatusTag
                        label={
                          allowPipeToShellInstallers ? 'DEV LAB SHELL ON' : 'CITIZEN-SAFE'
                        }
                        tone={allowPipeToShellInstallers ? 'alert' : 'healthy'}
                        mono
                      />
                    </div>
                    <p className="mt-1 text-xs text-mid">
                      Choose which onboarding channels appear in My Workspace and which channel
                      opens first for citizens and developers.
                    </p>
                  </div>

                  {/* Quick One-Click Presets */}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-medium tracking-wide text-muted uppercase">
                      Quick Presets:
                    </span>
                    <button
                      type="button"
                      id="btn-preset-citizen-safe"
                      data-testid="btn-preset-citizen-safe"
                      disabled={!canEditBrokerSettings}
                      onClick={handleApplyCitizenSafePreset}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <ShieldCheck className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
                      Citizen-Safe Preset
                    </button>
                    <button
                      type="button"
                      id="btn-preset-enterprise"
                      data-testid="btn-preset-enterprise"
                      disabled={!canEditBrokerSettings}
                      onClick={handleApplyEnterprisePreset}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <Building2 className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                      Enterprise Preset
                    </button>
                  </div>
                </div>

                {/* Primary Portal Channel Selector */}
                <div className="rounded-lg border border-line bg-paper p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-semibold text-ink">
                        Primary Portal Channel
                      </span>
                      <p className="mt-0.5 text-[11.5px] text-mid">
                        Opens automatically as the default tab in{' '}
                        <strong className="font-medium text-ink">My Workspace</strong> and is
                        advertised to ThaID partner handoff callers.
                      </p>
                    </div>
                    <StatusTag
                      label={`DEFAULT: ${formatPrimaryChannelLabel(primaryDistributionChannel).toUpperCase()}`}
                      tone="cobalt"
                      mono
                    />
                  </div>

                  <div
                    role="radiogroup"
                    aria-label="Primary portal distribution channel"
                    data-testid="primary-distribution-channel-selector"
                    className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
                  >
                    {primaryChannelOptions.map((opt) => {
                      const selected = primaryDistributionChannel === opt.id;
                      const isDisabled = !canEditBrokerSettings || !opt.enabled;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          id={`primary-channel-${opt.id}`}
                          data-testid={`primary-channel-${opt.id}`}
                          role="radio"
                          aria-checked={selected}
                          disabled={isDisabled}
                          title={
                            opt.enabled
                              ? `Set ${opt.label} as the default portal channel`
                              : `Enable ${opt.label} below to make it primary`
                          }
                          onClick={() => setPrimaryDistributionChannel(opt.id)}
                          className={cn(
                            'rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed',
                            selected && opt.enabled
                              ? 'border-plot bg-card shadow-[0_1px_2px_rgb(46_111_255/0.12)]'
                              : opt.enabled
                                ? 'border-line bg-card/70 hover:border-border-strong hover:bg-card'
                                : 'border-line/70 bg-well/60 opacity-60',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-xs font-semibold text-ink">{opt.label}</span>
                            {selected && opt.enabled ? (
                              <Check className="h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={2} />
                            ) : !opt.enabled ? (
                              <span className="font-mono-tabular text-[10px] text-muted">OFF</span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[11px] leading-snug text-muted">{opt.hint}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 5 Interactive Distribution Channel Toggle Cards */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* Channel 1: Antigravity IDE Extension (Open VSX / .vsix) */}
                  <div
                    data-testid="dist-card-ide-extension"
                    className={cn(
                      'flex flex-col justify-between space-y-4 rounded-xl border p-4 transition-colors',
                      distIdeExtensionEnabled
                        ? 'border-line bg-card'
                        : 'border-line bg-paper/75 opacity-80',
                    )}
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5">
                          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-accent-subtle text-plot">
                            <Puzzle className="h-4 w-4" strokeWidth={1.75} />
                          </span>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h3 className="text-[13px] font-semibold text-ink">
                                1. Antigravity IDE Extension (Open VSX / .vsix)
                              </h3>
                              {primaryDistributionChannel === 'ide_extension' &&
                              distIdeExtensionEnabled ? (
                                <StatusTag label="PRIMARY" tone="cobalt" mono />
                              ) : null}
                            </div>
                            <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">
                              Zero-terminal 1-click install &amp; enroll via{' '}
                              <code className="font-mono-tabular text-ink">antigravity://</code>{' '}
                              deep link with status-bar AI Grant switcher.
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          id="toggle-dist-ide-extension"
                          data-testid="toggle-dist-ide-extension"
                          role="switch"
                          aria-checked={distIdeExtensionEnabled}
                          disabled={!canEditBrokerSettings}
                          onClick={() =>
                            handleTogglePortalChannel('ide_extension', !distIdeExtensionEnabled)
                          }
                          className={cn(
                            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                            distIdeExtensionEnabled
                              ? 'border-plot bg-plot'
                              : 'border-border-strong bg-well',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                              distIdeExtensionEnabled ? 'translate-x-4.5' : 'translate-x-0.5',
                            )}
                          />
                        </button>
                      </div>

                      {/* Live VSIX Artifact Status */}
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-[11px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {vsixArtifact?.available ? (
                            <StatusTag
                              label={`agy-connect.vsix READY · ${formatArtifactSize(vsixArtifact.sizeBytes)}`}
                              tone="healthy"
                              mono
                            />
                          ) : (
                            <StatusTag label="agy-connect.vsix NOT BUNDLED" tone="neutral" mono />
                          )}
                          {vsixArtifact?.sha256 ? (
                            <span className="font-mono-tabular text-muted">
                              SHA-256 {vsixArtifact.sha256.slice(0, 12)}…
                            </span>
                          ) : null}
                        </div>
                        {vsixArtifact?.sha256 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const sha = vsixArtifact?.sha256;
                              if (!sha) return;
                              void navigator.clipboard.writeText(sha);
                              setCopiedVsixSha(true);
                              window.setTimeout(() => setCopiedVsixSha(false), 1600);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 font-medium text-mid hover:text-ink"
                          >
                            {copiedVsixSha ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedVsixSha ? 'Copied' : 'Copy SHA'}
                          </button>
                        ) : null}
                      </div>

                      {/* Publisher ID & Marketplace URL */}
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor="ops-ext-publisher-id" className="ledger-label">
                            Extension Publisher ID
                          </label>
                          <input
                            id="ops-ext-publisher-id"
                            data-testid="ops-ext-publisher-id"
                            type="text"
                            disabled={!canEditBrokerSettings || !distIdeExtensionEnabled}
                            placeholder="gov-agy.agy-connect"
                            value={extensionPublisherId}
                            onChange={(e) => setExtensionPublisherId(e.target.value)}
                            className="ledger-input font-mono-tabular text-xs"
                          />
                        </div>
                        <div>
                          <label htmlFor="ops-ext-marketplace-url" className="ledger-label">
                            Open VSX Marketplace URL (Optional)
                          </label>
                          <input
                            id="ops-ext-marketplace-url"
                            data-testid="ops-ext-marketplace-url"
                            type="url"
                            disabled={!canEditBrokerSettings || !distIdeExtensionEnabled}
                            placeholder="https://open-vsx.org/extension/gov-agy/agy-connect"
                            value={extensionMarketplaceUrl}
                            onChange={(e) => setExtensionMarketplaceUrl(e.target.value)}
                            className="ledger-input font-mono-tabular text-xs"
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Channel 2: Signed Desktop Installers */}
                  <div
                    data-testid="dist-card-desktop-installer"
                    className={cn(
                      'flex flex-col justify-between space-y-4 rounded-xl border p-4 transition-colors',
                      distDesktopInstallerEnabled
                        ? 'border-line bg-card'
                        : 'border-line bg-paper/75 opacity-80',
                    )}
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5">
                          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-accent-subtle text-plot">
                            <Download className="h-4 w-4" strokeWidth={1.75} />
                          </span>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h3 className="text-[13px] font-semibold text-ink">
                                2. Signed Desktop Installers (.pkg / .msi / .deb / .rpm)
                              </h3>
                              {primaryDistributionChannel === 'desktop_installer' &&
                              distDesktopInstallerEnabled ? (
                                <StatusTag label="PRIMARY" tone="cobalt" mono />
                              ) : null}
                            </div>
                            <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">
                              Native OS packages registering{' '}
                              <code className="font-mono-tabular text-ink">agy-connect://</code> +
                              winget / Homebrew support for IDE &amp; CLI.
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          id="toggle-dist-desktop-installer"
                          data-testid="toggle-dist-desktop-installer"
                          role="switch"
                          aria-checked={distDesktopInstallerEnabled}
                          disabled={!canEditBrokerSettings}
                          onClick={() =>
                            handleTogglePortalChannel(
                              'desktop_installer',
                              !distDesktopInstallerEnabled,
                            )
                          }
                          className={cn(
                            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                            distDesktopInstallerEnabled
                              ? 'border-plot bg-plot'
                              : 'border-border-strong bg-well',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                              distDesktopInstallerEnabled ? 'translate-x-4.5' : 'translate-x-0.5',
                            )}
                          />
                        </button>
                      </div>

                      {/* Live Package Availability Pills */}
                      <div className="space-y-2 rounded-lg border border-line bg-paper px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {installerPlatformSummary.map((pkg) => (
                            <span
                              key={pkg.key}
                              title={
                                pkg.available
                                  ? `${pkg.label} bundled (${pkg.sizeLabel})`
                                  : `${pkg.label} not bundled in local container (distributed via multi-OS Release CI)`
                              }
                              className={cn(
                                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium',
                                pkg.available
                                  ? 'border-status-healthy-border bg-positive-soft text-positive'
                                  : 'border-line bg-card text-muted',
                              )}
                            >
                              {pkg.available ? (
                                <Check className="h-2.5 w-2.5" strokeWidth={2.25} />
                              ) : null}
                              <span>{pkg.label}</span>
                              {pkg.sizeLabel ? <span>· {pkg.sizeLabel}</span> : null}
                            </span>
                          ))}
                        </div>
                        <p className="font-mono-tabular text-[10.5px] text-muted">
                          Standalone verified binaries bundled: {readyBinariesCount}/
                          {binaryArtifacts.length || 6}
                        </p>
                      </div>

                      <div>
                        <label htmlFor="ops-official-download-domain" className="ledger-label">
                          Official Download Domain (Optional, e.g. .go.th)
                        </label>
                        <input
                          id="ops-official-download-domain"
                          data-testid="ops-official-download-domain"
                          type="url"
                          disabled={!canEditBrokerSettings || !distDesktopInstallerEnabled}
                          placeholder="https://downloads.agency.go.th"
                          value={officialDownloadDomain}
                          onChange={(e) => setOfficialDownloadDomain(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        <p className="ledger-hint">
                          Optional HTTPS base URL used in download manifest links &amp; ThaID
                          handoff responses.
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Channel 3: Enterprise MDM Kits */}
                  <div
                    data-testid="dist-card-mdm-kits"
                    className={cn(
                      'flex flex-col justify-between space-y-3 rounded-xl border p-4 transition-colors',
                      distMdmKitsEnabled
                        ? 'border-line bg-card'
                        : 'border-line bg-paper/75 opacity-80',
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5">
                        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-paper text-ink">
                          <Laptop className="h-4 w-4 text-plot" strokeWidth={1.75} />
                        </span>
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h3 className="text-[13px] font-semibold text-ink">
                              3. Enterprise MDM Kits (Jamf / Intune / Linux)
                            </h3>
                            <StatusTag
                              label={distMdmKitsEnabled ? 'IT FLEET ON' : 'OFF'}
                              tone={distMdmKitsEnabled ? 'healthy' : 'neutral'}
                              mono
                            />
                          </div>
                          <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">
                            Zero-touch fleet deployment bundles (root-owned{' '}
                            <code className="font-mono-tabular text-ink">admin_settings.json</code>,
                            LaunchAgent, Intune detection &amp; systemd units).
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        id="toggle-dist-mdm-kits"
                        data-testid="toggle-dist-mdm-kits"
                        role="switch"
                        aria-checked={distMdmKitsEnabled}
                        disabled={!canEditBrokerSettings}
                        onClick={() => setDistMdmKitsEnabled((v) => !v)}
                        className={cn(
                          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                          distMdmKitsEnabled
                            ? 'border-plot bg-plot'
                            : 'border-border-strong bg-well',
                        )}
                      >
                        <span
                          className={cn(
                            'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                            distMdmKitsEnabled ? 'translate-x-4.5' : 'translate-x-0.5',
                          )}
                        />
                      </button>
                    </div>

                    <p className="rounded-lg border border-line bg-paper px-3 py-2 text-[11.5px] text-mid">
                      {distMdmKitsEnabled
                        ? 'Turnkey Jamf Pro, Microsoft Intune, and Linux/Ansible kit downloads are active in the MDM Rollout panel below.'
                        : 'Disabled for BYOD / citizen programs — the Turnkey MDM Kits builder below is collapsed.'}
                    </p>
                  </div>

                  {/* Channel 4: Browser Cloud Workspace */}
                  <div
                    data-testid="dist-card-browser-workspace"
                    className={cn(
                      'flex flex-col justify-between space-y-3 rounded-xl border p-4 transition-colors',
                      distBrowserWorkspaceEnabled
                        ? 'border-line bg-card'
                        : 'border-line bg-paper/75 opacity-80',
                    )}
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5">
                          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-paper text-ink">
                            <Cloud className="h-4 w-4 text-plot" strokeWidth={1.75} />
                          </span>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h3 className="text-[13px] font-semibold text-ink">
                                4. Browser Cloud Workspace (Zero Local Install)
                              </h3>
                              {primaryDistributionChannel === 'browser_workspace' &&
                              distBrowserWorkspaceEnabled ? (
                                <StatusTag label="PRIMARY" tone="cobalt" mono />
                              ) : null}
                            </div>
                            <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">
                              Launch Cloud Workstations or a hosted Antigravity Hub directly in the
                              browser with zero workstation install or config changes.
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          id="toggle-dist-browser-workspace"
                          data-testid="toggle-dist-browser-workspace"
                          role="switch"
                          aria-checked={distBrowserWorkspaceEnabled}
                          disabled={!canEditBrokerSettings}
                          onClick={() =>
                            handleTogglePortalChannel(
                              'browser_workspace',
                              !distBrowserWorkspaceEnabled,
                            )
                          }
                          className={cn(
                            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                            distBrowserWorkspaceEnabled
                              ? 'border-plot bg-plot'
                              : 'border-border-strong bg-well',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                              distBrowserWorkspaceEnabled ? 'translate-x-4.5' : 'translate-x-0.5',
                            )}
                          />
                        </button>
                      </div>

                      <div>
                        <label htmlFor="ops-hosted-cloud-ide-url" className="ledger-label">
                          Hosted Cloud IDE URL
                        </label>
                        <input
                          id="ops-hosted-cloud-ide-url"
                          data-testid="ops-hosted-cloud-ide-url"
                          type="url"
                          disabled={!canEditBrokerSettings || !distBrowserWorkspaceEnabled}
                          placeholder="https://workstations.agency.go.th"
                          value={hostedCloudIdeUrl}
                          onChange={(e) => setHostedCloudIdeUrl(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        {distBrowserWorkspaceEnabled && !hostedCloudIdeUrl.trim() ? (
                          <p className="mt-1 text-[11px] font-medium text-status-alert">
                            Enter a hosted HTTPS URL for this tab to appear in My Workspace.
                          </p>
                        ) : (
                          <p className="ledger-hint">
                            Must be a public HTTPS URL (e.g. Cloud Workstations or hosted
                            Antigravity Hub).
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Channel 5: Pipe-to-Shell Scripts (Hard Kill Switch) */}
                <div
                  data-testid="dist-card-pipe-to-shell"
                  className={cn(
                    'rounded-xl border p-4 transition-colors',
                    allowPipeToShellInstallers
                      ? 'border-status-alert-border bg-status-alert-bg/35'
                      : 'border-line bg-paper/75',
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <span
                        className={cn(
                          'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border',
                          allowPipeToShellInstallers
                            ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                            : 'border-status-healthy-border bg-positive-soft text-positive',
                        )}
                      >
                        {allowPipeToShellInstallers ? (
                          <ShieldAlert className="h-4 w-4" strokeWidth={1.75} />
                        ) : (
                          <Terminal className="h-4 w-4" strokeWidth={1.75} />
                        )}
                      </span>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[13px] font-semibold text-ink">
                            5. Pipe-to-Shell Scripts (
                            <code className="font-mono-tabular">curl | bash</code> /{' '}
                            <code className="font-mono-tabular">irm | iex</code>)
                          </h3>
                          {allowPipeToShellInstallers ? (
                            <StatusTag label="ENABLED — DEV LAB ONLY" tone="alert" mono />
                          ) : (
                            <StatusTag
                              label="Blocked (HTTP 403) — Citizen-Safe"
                              tone="healthy"
                              mono
                            />
                          )}
                        </div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">
                          {allowPipeToShellInstallers
                            ? 'Shell installer endpoints (/api/v1/setup/install.sh and install.ps1) are active and visible under a Dev Lab tab in My Workspace.'
                            : 'Off by default. /api/v1/setup/install.sh, install.ps1, and uninstall scripts return HTTP 403 and are completely hidden from users and ThaID handoffs.'}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      id="toggle-dist-pipe-to-shell"
                      data-testid="toggle-dist-pipe-to-shell"
                      role="switch"
                      aria-checked={allowPipeToShellInstallers}
                      disabled={!canEditBrokerSettings}
                      onClick={() =>
                        handleTogglePortalChannel('pipe_to_shell', !allowPipeToShellInstallers)
                      }
                      className={cn(
                        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                        allowPipeToShellInstallers
                          ? 'border-status-alert bg-status-alert'
                          : 'border-border-strong bg-well',
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                          allowPipeToShellInstallers ? 'translate-x-4.5' : 'translate-x-0.5',
                        )}
                      />
                    </button>
                  </div>

                  {allowPipeToShellInstallers ? (
                    <div
                      data-testid="pipe-to-shell-clickfix-warning"
                      className="mt-3 flex items-start gap-2 rounded-lg border border-status-alert-border bg-status-alert-bg/75 px-3 py-2.5 text-xs text-status-alert"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                      <p className="leading-relaxed">
                        <strong className="font-semibold">
                          Internal developer labs only — do not distribute to citizens.
                        </strong>{' '}
                        Copy-pasting <code className="font-mono-tabular">curl | bash</code> or{' '}
                        <code className="font-mono-tabular">irm | iex</code> into a terminal mirrors
                        ClickFix social-engineering attacks. Keep this OFF for public and enterprise
                        broad rollouts.
                      </p>
                    </div>
                  ) : null}
                </div>

                {/* Save Footer */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3.5">
                  <span className="font-mono-tabular text-[11px] text-muted">
                    {setupManifest
                      ? `Manifest synced · Gateway ${setupManifest.gatewayUrl}`
                      : 'Loading live setup manifest…'}
                  </span>
                  <button
                    type="submit"
                    id="btn-save-distribution-channels"
                    data-testid="btn-save-distribution-channels"
                    disabled={!canEditBrokerSettings || savingDistribution}
                    className="ledger-btn-primary"
                  >
                    <Save className="h-3.5 w-3.5" strokeWidth={1.75} />
                    {savingDistribution ? 'Saving…' : 'Save Distribution Channels'}
                  </button>
                </div>
              </form>
            );
          })()}

          {/* Workstation Auth & MDM: Deployment Profile, Zero-Exposure Broker & Turnkey MDM Kits */}
          <section
            data-testid="gateway-zero-exposure-mdm-section"
            className="grid grid-cols-1 gap-6 xl:grid-cols-12"
          >
            {/* Left: Deployment Profile & Zero-Exposure Broker Policy */}
            <form
              onSubmit={handleSaveBrokerSettings}
              className="ledger-surface space-y-5 p-5 xl:col-span-6"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3.5">
                <div>
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.75} />
                    <h2 className="text-[14.5px] font-semibold text-ink">
                      Deployment Profile &amp; Zero-Exposure Broker
                    </h2>
                  </div>
                  <p className="mt-0.5 text-xs text-mid">
                    Control workstation authentication posture, ES256 + RFC 9449 DPoP broker token
                    limits, and citizen deduplication guardrails.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {brokerSettingsDirty ? <StatusTag label="UNSAVED" tone="alert" mono /> : null}
                  <StatusTag
                    label={
                      deploymentProfile === 'government_citizen'
                        ? 'GOV / CITIZEN'
                        : 'ENTERPRISE'
                    }
                    tone={deploymentProfile === 'government_citizen' ? 'cobalt' : 'healthy'}
                    mono
                  />
                </div>
              </div>

              {/* Deployment Profile Selector */}
              <div className="space-y-2">
                <span className="ledger-label">Deployment Profile</span>
                <div
                  role="radiogroup"
                  aria-label="Deployment profile"
                  data-testid="deployment-profile-selector"
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                >
                  {(
                    [
                      {
                        id: 'enterprise' as DeploymentProfile,
                        label: 'Enterprise',
                        hint: 'Corporate SSO / IAP, Jamf & Intune mTLS certificates, DPoP broker, and optional pilot keys.',
                      },
                      {
                        id: 'government_citizen' as DeploymentProfile,
                        label: 'Government / Citizen Zero-Exposure',
                        hint: 'Enforces 1-command DPoP enrollment, hides legacy Phase 1 static keys, supports ThaID handoff.',
                      },
                    ] as const
                  ).map((opt) => {
                    const selected = deploymentProfile === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        id={`profile-mode-${opt.id}`}
                        data-testid={`profile-mode-${opt.id}`}
                        disabled={!canEditBrokerSettings}
                        onClick={() => setDeploymentProfile(opt.id)}
                        className={cn(
                          'rounded-lg border p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                          selected
                            ? 'border-plot bg-accent-subtle/60'
                            : 'border-line bg-card hover:bg-surface-hover',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink">{opt.label}</span>
                          {selected ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={2} />
                          ) : null}
                        </div>
                        <p className="mt-1 text-[11.5px] leading-snug text-mid">{opt.hint}</p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Broker & Citizen Guardrail Switches */}
              <div className="divide-y divide-line rounded-lg border border-line">
                <div className="flex items-center justify-between gap-4 p-3.5">
                  <div>
                    <p className="text-xs font-semibold text-ink">
                      Enable Zero-Exposure Broker (ES256 + DPoP)
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-muted">
                      Allows <code className="font-mono-tabular">agy-connect</code> device
                      enrollment and short-lived hardware-bound token rotation.
                    </p>
                  </div>
                  <button
                    type="button"
                    id="toggle-zero-exposure-broker"
                    data-testid="toggle-zero-exposure-broker"
                    role="switch"
                    aria-checked={zeroExposureBrokerEnabled}
                    disabled={!canEditBrokerSettings}
                    onClick={() => setZeroExposureBrokerEnabled((v) => !v)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                      zeroExposureBrokerEnabled
                        ? 'border-plot bg-plot'
                        : 'border-border-strong bg-well',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                        zeroExposureBrokerEnabled ? 'translate-x-4.5' : 'translate-x-0.5',
                      )}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-4 p-3.5">
                  <div>
                    <p className="text-xs font-semibold text-ink">
                      Enforce Antigravity Client Only
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-muted">
                      Blocks arbitrary scripts or third-party clients from reusing broker tokens
                      outside Antigravity / <code className="font-mono-tabular">agy-connect</code>.
                    </p>
                  </div>
                  <button
                    type="button"
                    id="toggle-enforce-antigravity-client"
                    data-testid="toggle-enforce-antigravity-client"
                    role="switch"
                    aria-checked={enforceAntigravityClientOnly}
                    disabled={!canEditBrokerSettings}
                    onClick={() => setEnforceAntigravityClientOnly((v) => !v)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                      enforceAntigravityClientOnly
                        ? 'border-plot bg-plot'
                        : 'border-border-strong bg-well',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                        enforceAntigravityClientOnly ? 'translate-x-4.5' : 'translate-x-0.5',
                      )}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-4 p-3.5">
                  <div>
                    <p className="text-xs font-semibold text-ink">
                      Require Citizen ID Deduplication (1 Citizen = 1 Grant)
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-muted">
                      Enforces HMAC-SHA256 national ID deduplication on OIDC and partner handoff so
                      multiple emails cannot claim duplicate grants.
                    </p>
                  </div>
                  <button
                    type="button"
                    id="toggle-require-citizen-dedup"
                    data-testid="toggle-require-citizen-dedup"
                    role="switch"
                    aria-checked={requireCitizenIdDedup}
                    disabled={!canEditBrokerSettings}
                    onClick={() => setRequireCitizenIdDedup((v) => !v)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
                      requireCitizenIdDedup
                        ? 'border-plot bg-plot'
                        : 'border-border-strong bg-well',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                        requireCitizenIdDedup ? 'translate-x-4.5' : 'translate-x-0.5',
                      )}
                    />
                  </button>
                </div>
              </div>

              {/* Numeric Limits */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="ops-max-devices-per-user" className="ledger-label">
                    Max Enrolled Devices / User
                  </label>
                  <input
                    id="ops-max-devices-per-user"
                    data-testid="ops-max-devices-per-user"
                    type="number"
                    min="1"
                    max="10"
                    disabled={!canEditBrokerSettings}
                    value={maxDevicesPerUser}
                    onChange={(e) => setMaxDevicesPerUser(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Enrolling beyond this cap automatically evicts and revokes the oldest device.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-broker-ttl-seconds" className="ledger-label">
                    Access Token TTL (Seconds)
                  </label>
                  <input
                    id="ops-broker-ttl-seconds"
                    data-testid="ops-broker-ttl-seconds"
                    type="number"
                    min="300"
                    max="3600"
                    step="60"
                    disabled={!canEditBrokerSettings}
                    value={brokerAccessTokenTtlSeconds}
                    onChange={(e) => setBrokerAccessTokenTtlSeconds(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Short-lived ES256 token lifetime (300–3600s; default 900s / 15 min).
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3.5">
                <span className="font-mono-tabular text-[11px] text-muted">
                  {capabilities?.agyConnectBinariesAvailable
                    ? 'agy-connect binaries ready'
                    : 'Prebuilt agy-connect binaries not mounted on server'}
                </span>
                <button
                  type="submit"
                  id="btn-save-broker-profile"
                  data-testid="btn-save-broker-profile"
                  disabled={!canEditBrokerSettings || savingBrokerSettings}
                  className="ledger-btn-primary"
                >
                  <Save className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {savingBrokerSettings ? 'Saving…' : 'Save Profile & Broker Policy'}
                </button>
              </div>
            </form>

            {/* Right: Manual vs. MDM Split Summary + Turnkey MDM Kit Downloads */}
            <div
              data-testid="turnkey-mdm-kits-card"
              className={cn(
                'ledger-surface flex flex-col justify-between space-y-5 p-5 transition-opacity xl:col-span-6',
                !distMdmKitsEnabled && 'opacity-70',
              )}
            >
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3.5">
                  <div>
                    <div className="flex items-center gap-2">
                      <Laptop className="h-4 w-4 text-plot" strokeWidth={1.75} />
                      <h2 className="text-[14.5px] font-semibold text-ink">
                        Manual vs. MDM Rollout &amp; Turnkey Kits
                      </h2>
                    </div>
                    <p className="mt-0.5 text-xs text-mid">
                      Choose zero-terminal self-serve onboarding for BYOD/citizens or download
                      packaged MDM scripts for corporate fleets.
                    </p>
                  </div>
                  {!distMdmKitsEnabled ? (
                    <StatusTag label="MDM KITS OFF" tone="neutral" mono />
                  ) : null}
                </div>

                {/* Concise Manual vs. MDM Split Summary */}
                <div
                  data-testid="manual-vs-mdm-summary"
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                >
                  <div className="rounded-lg border border-line bg-paper p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        Manual / BYOD &amp; Citizens
                      </span>
                      <StatusTag label="SELF-SERVE" tone="neutral" mono />
                    </div>
                    <ul className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-mid">
                      <li>• IDE Extension or signed desktop installer from My Workspace / ThaID.</li>
                      <li>• Zero terminal, Keychain/DPoP bound, zero static API keys.</li>
                      <li>• Auto-backs up personal config; 1-click clean revert.</li>
                    </ul>
                  </div>

                  <div className="rounded-lg border border-line bg-paper p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        IT-Managed Fleet (MDM)
                      </span>
                      <StatusTag
                        label={distMdmKitsEnabled ? 'ZERO-TOUCH' : 'TOGGLED OFF'}
                        tone={distMdmKitsEnabled ? 'cobalt' : 'neutral'}
                        mono
                      />
                    </div>
                    <ul className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-mid">
                      <li>• Root-owned <code className="font-mono-tabular text-ink">admin_settings.json</code> + strict ACLs.</li>
                      <li>• Includes LaunchAgent, Intune detection, or systemd unit.</li>
                      <li>• Locks out consumer login across macOS, Windows &amp; Linux.</li>
                    </ul>
                  </div>
                </div>

                {/* Turnkey MDM Kit Builder Controls (collapsed when MDM channel is toggled OFF) */}
                {!distMdmKitsEnabled ? (
                  <div
                    data-testid="mdm-kits-disabled-notice"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-paper p-4 text-xs"
                  >
                    <p className="max-w-md leading-relaxed text-mid">
                      Enterprise MDM Kits are currently toggled <strong className="text-ink">OFF</strong>{' '}
                      in Client Distribution Channels above. Turn the channel on if you want to
                      build and download Jamf Pro, Intune, or Linux fleet kits.
                    </p>
                    {canEditBrokerSettings ? (
                      <button
                        type="button"
                        onClick={() => setDistMdmKitsEnabled(true)}
                        className="ledger-btn-secondary h-8 px-2.5 text-xs"
                      >
                        Enable MDM Kits
                      </button>
                    ) : null}
                  </div>
                ) : (
                <div
                  data-testid="mdm-kit-downloads"
                  className="space-y-3.5 rounded-lg border border-line bg-paper p-4"
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="mdm-kit-mode" className="ledger-label">
                        Kit Auth Mode
                      </label>
                      <select
                        id="mdm-kit-mode"
                        data-testid="mdm-kit-mode"
                        value={mdmKitMode}
                        onChange={(e) => setMdmKitMode(e.target.value as MdmKitMode)}
                        className="ledger-input text-xs"
                      >
                        <option value="broker">Zero-Exposure Broker (DPoP)</option>
                        <option value="mtls">Corporate mTLS Certificate</option>
                        <option value="direct_paygo">Direct Vertex AI PAYG / WIF</option>
                      </select>
                    </div>

                    <div>
                      <label htmlFor="mdm-kit-scope" className="ledger-label">
                        Model Allowlist Scope (Optional)
                      </label>
                      <select
                        id="mdm-kit-scope"
                        data-testid="mdm-kit-scope"
                        value={mdmKitScope}
                        onChange={(e) => setMdmKitScope(e.target.value)}
                        className="ledger-input text-xs"
                      >
                        <option value="">Organization Default (All Org-Allowed)</option>
                        {scopeOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {mdmKitMode === 'direct_paygo' ? (
                    <div>
                      <label htmlFor="mdm-kit-gcp-project" className="ledger-label">
                        GCP Project ID (Required for Direct PAYG)
                      </label>
                      <input
                        id="mdm-kit-gcp-project"
                        data-testid="mdm-kit-gcp-project"
                        type="text"
                        placeholder="my-gcp-paygo-project"
                        value={mdmKitGcpProject}
                        onChange={(e) => setMdmKitGcpProject(e.target.value)}
                        className="ledger-input font-mono-tabular text-xs"
                      />
                    </div>
                  ) : null}

                  <div className="space-y-1.5 pt-1">
                    <span className="block text-[11px] font-semibold tracking-wider text-muted uppercase">
                      Download MDM Kit
                    </span>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      {(['macos', 'windows', 'linux'] as WorkstationOs[]).map((os) => (
                        <button
                          key={os}
                          type="button"
                          id={`btn-download-mdm-kit-${os}`}
                          data-testid={`btn-download-mdm-kit-${os}`}
                          disabled={downloadingOs !== null}
                          onClick={() => void handleDownloadMdmKit(os)}
                          className="ledger-btn-secondary justify-center px-3 py-2 text-xs"
                        >
                          <Download className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                          {downloadingOs === os ? 'Building…' : formatOsKitTitle(os)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                )}
              </div>

              {/* Last Downloaded Kit Summary & Individual Re-download Links */}
              {distMdmKitsEnabled && lastDownloadedKit ? (
                <div
                  data-testid="mdm-kit-preview"
                  className="space-y-2.5 rounded-lg border border-accent-border bg-accent-subtle/45 p-3.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">
                      Ready: {formatOsKitTitle(lastDownloadedKit.os)} ({lastDownloadedKit.mode})
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          triggerTextDownload(
                            lastDownloadedKit.installScriptFilename,
                            lastDownloadedKit.installScriptContent,
                          )
                        }
                        className="rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium text-ink hover:bg-well"
                      >
                        {lastDownloadedKit.installScriptFilename}
                      </button>
                      {lastDownloadedKit.detectOrServiceFilename &&
                      lastDownloadedKit.detectOrServiceContent ? (
                        <button
                          type="button"
                          onClick={() =>
                            triggerTextDownload(
                              lastDownloadedKit.detectOrServiceFilename!,
                              lastDownloadedKit.detectOrServiceContent!,
                            )
                          }
                          className="rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium text-ink hover:bg-well"
                        >
                          {lastDownloadedKit.detectOrServiceFilename}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() =>
                          triggerTextDownload(
                            `admin_settings.${lastDownloadedKit.os}.${lastDownloadedKit.mode}.json`,
                            lastDownloadedKit.adminSettingsJson,
                            'application/json;charset=utf-8',
                          )
                        }
                        className="rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium text-ink hover:bg-well"
                      >
                        admin_settings.json
                      </button>
                    </div>
                  </div>
                  {lastDownloadedKit.notes.length > 0 ? (
                    <ul className="space-y-1 text-[11.5px] leading-relaxed text-mid">
                      {lastDownloadedKit.notes.map((note, idx) => (
                        <li key={idx}>• {note}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      ) : (
        <ModelsPage userRole={userRole} />
      )}
    </div>
  );
}
