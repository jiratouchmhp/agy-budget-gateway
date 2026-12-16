import React, { useCallback, useEffect, useState } from 'react';
import type {
  DeploymentProfile,
  MdmBundleResponse,
  OpsCapabilities,
  OpsSettings,
  UserRole,
  WorkstationOs,
} from '@agy/shared';
import { Check, Download, Laptop, Save, ShieldCheck } from 'lucide-react';
import {
  getHierarchy,
  getMdmBundle,
  getOpsSettings,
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
  const [deploymentProfile, setDeploymentProfile] = useState<DeploymentProfile>(
    capabilities?.deploymentProfile ?? 'enterprise',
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
    const [settingsRes, treeRes] = await Promise.all([
      getOpsSettings().catch(() => null),
      getHierarchy({ includeUsers: false }).catch(() => null),
    ]);
    if (settingsRes) {
      setOpsSettings(settingsRes);
      setDeploymentProfile(settingsRes.deploymentProfile ?? 'enterprise');
      setZeroExposureBrokerEnabled(settingsRes.zeroExposureBrokerEnabled ?? true);
      setMaxDevicesPerUser(String(settingsRes.maxDevicesPerUser ?? 2));
      setBrokerAccessTokenTtlSeconds(String(settingsRes.brokerAccessTokenTtlSeconds ?? 900));
      setEnforceAntigravityClientOnly(Boolean(settingsRes.enforceAntigravityClientOnly));
      setRequireCitizenIdDedup(Boolean(settingsRes.requireCitizenIdDedup));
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
            <div className="ledger-surface flex flex-col justify-between space-y-5 p-5 xl:col-span-6">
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
                      Choose self-serve 1-command onboarding for BYOD/citizens or download packaged
                      MDM scripts for corporate fleets.
                    </p>
                  </div>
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
                      <li>• 1-command installer from My Workspace or ThaID handoff.</li>
                      <li>• Zero admin rights, Keychain/DPoP bound, zero static keys.</li>
                      <li>• Auto-backs up personal config; 1-command clean revert.</li>
                    </ul>
                  </div>

                  <div className="rounded-lg border border-line bg-paper p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        IT-Managed Fleet (MDM)
                      </span>
                      <StatusTag label="ZERO-TOUCH" tone="cobalt" mono />
                    </div>
                    <ul className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-mid">
                      <li>• Root-owned <code className="font-mono-tabular text-ink">admin_settings.json</code> + strict ACLs.</li>
                      <li>• Includes LaunchAgent, Intune detection, or systemd unit.</li>
                      <li>• Locks out consumer login across macOS, Windows &amp; Linux.</li>
                    </ul>
                  </div>
                </div>

                {/* Turnkey MDM Kit Builder Controls */}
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
              </div>

              {/* Last Downloaded Kit Summary & Individual Re-download Links */}
              {lastDownloadedKit ? (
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
