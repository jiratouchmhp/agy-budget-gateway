import { useCallback, useEffect, useState } from 'react';
import type {
  ConcreteTelemetrySourceId,
  DirectPaygoLocation,
  MdmConfigProfile,
  ModelArmorMode,
  OpsCapabilities,
  OpsSettings,
  TestTelemetrySourceResponse,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  Download,
  KeyRound,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  getHierarchy,
  getMdmConfig,
  getOpsSettings,
  revokePhase1Keys,
  testAlertWebhook,
  testTelemetrySource,
  updateOpsSettings,
} from '../api/client';
import { AntigravityLogo } from '../components/icons/BrandIcons';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { formatDateTime } from '../utils/format';

type MdmPhase = MdmConfigProfile;
type OsTab = 'macos' | 'linux' | 'windows';
type SettingsSubTab = 'guardrails' | 'workstation' | 'telemetry';

const OS_INSTALL_COMMANDS: Record<OsTab, { path: string; command: string }> = {
  macos: {
    path: '/Library/Application Support/Antigravity/admin_settings.json',
    command: `sudo mkdir -p "/Library/Application Support/Antigravity"
sudo install -m 644 -o root -g wheel admin_settings.json \\
  "/Library/Application Support/Antigravity/admin_settings.json"`,
  },
  linux: {
    path: '/etc/antigravity/admin_settings.json',
    command: `sudo install -D -m 644 -o root -g root admin_settings.json \\
  /etc/antigravity/admin_settings.json`,
  },
  windows: {
    path: 'C:\\ProgramData\\Antigravity\\admin_settings.json',
    command: `New-Item -ItemType Directory -Force -Path "C:\\ProgramData\\Antigravity" | Out-Null
Copy-Item .\\admin_settings.json "C:\\ProgramData\\Antigravity\\admin_settings.json" -Force
icacls "C:\\ProgramData\\Antigravity\\admin_settings.json" /inheritance:r /grant:r "BUILTIN\\Administrators:(F)" "BUILTIN\\Users:(R)"`,
  },
};

interface OpsSettingsPageProps {
  capabilities?: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  operatorEmail?: string | null;
  onOpenOnboarding?: () => void;
  onResetOnboarding?: () => Promise<void> | void;
  onRefreshCapabilities?: () => void;
}

export function OpsSettingsPage({
  capabilities,
  isOrgAdmin = false,
  onboardingCompleted = true,
  onOpenOnboarding,
  onResetOnboarding,
  onRefreshCapabilities,
}: OpsSettingsPageProps) {
  const { pushToast } = useToast();
  const [settings, setSettings] = useState<OpsSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resettingWizard, setResettingWizard] = useState(false);

  // Form controls
  const [modelArmorMode, setModelArmorMode] = useState<ModelArmorMode>('enforce_mask');
  const [modelArmorTemplateId, setModelArmorTemplateId] = useState('');
  const [failClosedOnRedisError, setFailClosedOnRedisError] = useState(true);
  const [autoDowngradeEnabled, setAutoDowngradeEnabled] = useState(true);
  const [allowPhase1StaticKeys, setAllowPhase1StaticKeys] = useState(
    capabilities?.allowPhase1StaticKeys ?? true,
  );
  const [defaultUserMonthlyUsd, setDefaultUserMonthlyUsd] = useState('200');
  const [defaultUserDailyUsd, setDefaultUserDailyUsd] = useState('25');
  const [seatBenchmarkUsd, setSeatBenchmarkUsd] = useState('30');
  const [cacheTargetPct, setCacheTargetPct] = useState('70');
  const [runawayHourlyUsd, setRunawayHourlyUsd] = useState('15');
  const [runawayHourlyReq, setRunawayHourlyReq] = useState('30');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('guardrails');
  const [testingWebhook, setTestingWebhook] = useState<'slack' | 'teams' | null>(null);
  const [webhookTestMsg, setWebhookTestMsg] = useState<
    Partial<Record<'slack' | 'teams', { ok: boolean; message: string }>>
  >({});
  const [showAdvancedPhase2Mdm, setShowAdvancedPhase2Mdm] = useState(false);
  const [confirmRevokePhase1, setConfirmRevokePhase1] = useState(false);
  const [closeConfirmText, setCloseConfirmText] = useState('');
  const [revokingPhase1, setRevokingPhase1] = useState(false);
  const [activePhase1Count, setActivePhase1Count] = useState<number>(
    capabilities?.activePhase1KeyCount ?? 0,
  );
  const [slackWebhookUrl, setSlackWebhookUrl] = useState('');
  const [teamsWebhookUrl, setTeamsWebhookUrl] = useState('');
  const [alertEmailsRaw, setAlertEmailsRaw] = useState('');
  const [promptAuditRetentionDays, setPromptAuditRetentionDays] = useState('90');
  const [gatewayPublicHost, setGatewayPublicHost] = useState('');
  const [controlPlaneHost, setControlPlaneHost] = useState('');
  const [defaultResetTimezone, setDefaultResetTimezone] = useState('UTC');
  const [bqBillingExportTable, setBqBillingExportTable] = useState('');
  const [bqAgyVertexDirectTable, setBqAgyVertexDirectTable] = useState('');
  const [bqAgyVertexAuditTable, setBqAgyVertexAuditTable] = useState('');
  const [testingSource, setTestingSource] = useState<ConcreteTelemetrySourceId | null>(null);
  const [sourceTestResults, setSourceTestResults] = useState<
    Partial<Record<ConcreteTelemetrySourceId, TestTelemetrySourceResponse>>
  >({});
  const [copiedSinkCmd, setCopiedSinkCmd] = useState(false);

  // Live MDM Generator state (default to Enterprise mTLS Certificate for production)
  const [mdmPhase, setMdmPhase] = useState<MdmPhase>('mtls');
  const [mdmScopeSelection, setMdmScopeSelection] = useState<string>('');
  const [mdmRouteWebFetch, setMdmRouteWebFetch] = useState<boolean>(true);
  const [scopeOptions, setScopeOptions] = useState<
    Array<{ value: string; label: string; buId?: string; teamId?: string }>
  >([]);
  const [directProjectId, setDirectProjectId] = useState<string>(capabilities?.gcpProjectId ?? '');
  const [directLocation, setDirectLocation] = useState<DirectPaygoLocation>('global');
  const [directWifProvider, setDirectWifProvider] = useState<string>('');
  const [mdmJson, setMdmJson] = useState<string>('');
  const [loadingMdm, setLoadingMdm] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [osTab, setOsTab] = useState<OsTab>('macos');
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    setMdmRouteWebFetch(mdmPhase === 'mtls');
  }, [mdmPhase]);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((tree) => {
        if (!active) return;
        const opts: Array<{ value: string; label: string; buId?: string; teamId?: string }> = [];
        for (const org of tree.organizations) {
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
      })
      .catch(() => {
        // Optional BU/Team scope selector degrades gracefully
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (capabilities?.activePhase1KeyCount !== undefined) {
      setActivePhase1Count(capabilities.activePhase1KeyCount);
    }
  }, [capabilities?.activePhase1KeyCount]);

  useEffect(() => {
    if (capabilities?.gcpProjectId) {
      setDirectProjectId((prev) => prev || capabilities.gcpProjectId || '');
    }
  }, [capabilities?.gcpProjectId]);

  const loadMdm = useCallback(
    async (
      phase: MdmPhase,
      opts?: {
        os?: OsTab;
        gcpProjectId?: string;
        gcpLocation?: DirectPaygoLocation;
        wifProvider?: string;
      },
    ) => {
      setLoadingMdm(true);
      try {
        const selectedOpt = scopeOptions.find((o) => o.value === mdmScopeSelection);
        const cfg = await getMdmConfig(
          phase,
          phase === 'direct_paygo'
            ? {
                gcpProjectId: opts?.gcpProjectId ?? directProjectId,
                gcpLocation: opts?.gcpLocation ?? directLocation,
                wifProvider: opts?.wifProvider ?? directWifProvider,
              }
            : {
                ...(phase === 'mtls' ? { os: opts?.os ?? osTab } : {}),
                buId: selectedOpt?.buId,
                teamId: selectedOpt?.teamId,
                routeWebFetch: mdmRouteWebFetch,
              },
        );
        setMdmJson(JSON.stringify(cfg, null, 2));
      } catch (err) {
        setMdmJson(`// Failed to load MDM config: ${err instanceof Error ? err.message : 'error'}`);
      } finally {
        setLoadingMdm(false);
      }
    },
    [
      directProjectId,
      directLocation,
      directWifProvider,
      osTab,
      scopeOptions,
      mdmScopeSelection,
      mdmRouteWebFetch,
    ],
  );

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await getOpsSettings();
      setSettings(s);
      setModelArmorMode(s.modelArmorMode);
      setModelArmorTemplateId(s.modelArmorTemplateId);
      setFailClosedOnRedisError(s.failClosedOnRedisError);
      setAutoDowngradeEnabled(s.autoDowngradeEnabled);
      setAllowPhase1StaticKeys(s.allowPhase1StaticKeys ?? true);
      setDefaultUserMonthlyUsd(String(s.defaultUserMonthlyUsdLimit ?? 200));
      setDefaultUserDailyUsd(
        s.defaultUserDailyUsdLimit !== null && s.defaultUserDailyUsdLimit !== undefined
          ? String(s.defaultUserDailyUsdLimit)
          : '',
      );
      setSeatBenchmarkUsd(String(s.seatBenchmarkUsdPerUser ?? 30));
      setCacheTargetPct(String(s.cacheTargetPct ?? 70));
      setRunawayHourlyUsd(String(s.runawayHourlyUsdThreshold ?? 15));
      setRunawayHourlyReq(String(s.runawayHourlyReqThreshold ?? 30));
      setSlackWebhookUrl(s.slackWebhookUrl ?? '');
      setTeamsWebhookUrl(s.teamsWebhookUrl ?? '');
      setAlertEmailsRaw(s.alertEmailRecipients.join(', '));
      setPromptAuditRetentionDays(String(s.promptAuditRetentionDays));
      setGatewayPublicHost(s.gatewayPublicHost);
      setControlPlaneHost(s.controlPlaneHost);
      setDefaultResetTimezone(s.defaultResetTimezone);
      setBqBillingExportTable(s.bqBillingExportTable ?? '');
      setBqAgyVertexDirectTable(s.bqAgyVertexDirectTable ?? '');
      setBqAgyVertexAuditTable(s.bqAgyVertexAuditTable ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Ops settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    void loadMdm(mdmPhase, { os: osTab });
  }, [mdmPhase, osTab, loadMdm]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const closingPhase1WithoutMtls =
      (settings?.allowPhase1StaticKeys ?? true) &&
      !allowPhase1StaticKeys &&
      capabilities?.mtlsEnabled === false;
    if (closingPhase1WithoutMtls && closeConfirmText.trim().toUpperCase() !== 'CLOSE') {
      pushToast({
        variant: 'warning',
        title: 'Type CLOSE to confirm',
        description:
          'mTLS workstation certificate proxy is not enabled yet. Type CLOSE in the confirmation field under Workstation Authentication Policy before closing Phase 1.',
      });
      return;
    }

    setSaving(true);
    try {
      const recipients = alertEmailsRaw
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedDefaultMonthly = Number(defaultUserMonthlyUsd);
      const parsedDefaultDaily =
        defaultUserDailyUsd.trim() !== '' ? Number(defaultUserDailyUsd) : null;
      const parsedSeatBenchmark = Number(seatBenchmarkUsd);
      const parsedCacheTarget = Number(cacheTargetPct);
      const parsedRunawayUsd = Number(runawayHourlyUsd);
      const parsedRunawayReq = Number(runawayHourlyReq);

      const updated = await updateOpsSettings({
        modelArmorMode,
        modelArmorTemplateId: modelArmorTemplateId.trim(),
        failClosedOnRedisError,
        autoDowngradeEnabled,
        allowPhase1StaticKeys,
        defaultUserMonthlyUsdLimit:
          Number.isFinite(parsedDefaultMonthly) && parsedDefaultMonthly >= 0
            ? parsedDefaultMonthly
            : 200,
        defaultUserDailyUsdLimit:
          parsedDefaultDaily !== null &&
          Number.isFinite(parsedDefaultDaily) &&
          parsedDefaultDaily >= 0
            ? parsedDefaultDaily
            : null,
        seatBenchmarkUsdPerUser:
          Number.isFinite(parsedSeatBenchmark) && parsedSeatBenchmark >= 0
            ? Math.min(1000, parsedSeatBenchmark)
            : 30,
        cacheTargetPct:
          Number.isFinite(parsedCacheTarget)
            ? Math.max(10, Math.min(95, Math.round(parsedCacheTarget)))
            : 70,
        runawayHourlyUsdThreshold:
          Number.isFinite(parsedRunawayUsd)
            ? Math.max(1, Math.min(1000, parsedRunawayUsd))
            : 15,
        runawayHourlyReqThreshold:
          Number.isFinite(parsedRunawayReq)
            ? Math.max(5, Math.min(1000, Math.round(parsedRunawayReq)))
            : 30,
        slackWebhookUrl: slackWebhookUrl.trim() || null,
        teamsWebhookUrl: teamsWebhookUrl.trim() || null,
        alertEmailRecipients: recipients,
        promptAuditRetentionDays: Math.max(1, Math.round(Number(promptAuditRetentionDays) || 90)),
        gatewayPublicHost: gatewayPublicHost.trim(),
        controlPlaneHost: controlPlaneHost.trim(),
        defaultResetTimezone,
        bqBillingExportTable: bqBillingExportTable.trim() || null,
        bqAgyVertexDirectTable: bqAgyVertexDirectTable.trim() || null,
        bqAgyVertexAuditTable: bqAgyVertexAuditTable.trim() || null,
      });
      setSettings(updated);
      setAllowPhase1StaticKeys(updated.allowPhase1StaticKeys);
      setCloseConfirmText('');
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Operations & Guardrail settings saved',
        description:
          'Workstation auth policy, Model Armor mode, auto-downgrade, and Redis settings synced live (takes effect within 15 seconds across gateway workers).',
      });
      await loadMdm(mdmPhase, { os: osTab });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Save failed',
        description: err instanceof Error ? err.message : 'Unable to save settings',
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleTestWebhook(channel: 'slack' | 'teams') {
    const rawUrl = (channel === 'slack' ? slackWebhookUrl : teamsWebhookUrl).trim();
    if (!rawUrl) {
      pushToast({
        variant: 'warning',
        title: `Enter a ${channel === 'slack' ? 'Slack' : 'Microsoft Teams'} webhook URL first`,
      });
      return;
    }
    setTestingWebhook(channel);
    try {
      const res = await testAlertWebhook({ channel, webhookUrl: rawUrl });
      setWebhookTestMsg((prev) => ({ ...prev, [channel]: { ok: res.ok, message: res.message } }));
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Webhook verified' : 'Webhook test failed',
        description: res.message,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook test failed';
      setWebhookTestMsg((prev) => ({ ...prev, [channel]: { ok: false, message: msg } }));
      pushToast({ variant: 'error', title: 'Webhook test failed', description: msg });
    } finally {
      setTestingWebhook(null);
    }
  }

  function handleCopyJson() {
    void navigator.clipboard.writeText(mdmJson);
    setCopiedJson(true);
    pushToast({ variant: 'info', title: 'Copied admin_settings.json to clipboard' });
    window.setTimeout(() => setCopiedJson(false), 1800);
  }

  function handleDownloadJson() {
    const blob = new Blob([mdmJson], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `admin_settings.${mdmPhase}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleRevokeAllPhase1Keys() {
    setRevokingPhase1(true);
    try {
      const res = await revokePhase1Keys({ disablePhase1: true });
      setAllowPhase1StaticKeys(res.allowPhase1StaticKeys);
      setActivePhase1Count(0);
      setConfirmRevokePhase1(false);
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Phase 1 static keys closed',
        description: `Revoked ${res.revokedCount} active Phase 1 key(s) and locked Gateway to enterprise workstation authentication.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke Phase 1 keys',
      });
    } finally {
      setRevokingPhase1(false);
    }
  }

  const effectiveGatewayHost = gatewayPublicHost.trim() || 'https://agy-gateway.company.com';
  const mtlsInstallCommands: Record<OsTab, { path: string; command: string }> = {
    macos: {
      path: '/Library/Application Support/Antigravity/admin_settings.json + certs/',
      command: `# 1-command production mTLS workstation setup (zero API key, zero login):
sudo bash client/setup/setup_laptop_unix.sh --mode mtls \\
  --gateway-url "${effectiveGatewayHost}" \\
  --cert ./client.pem --key ./client.key`,
    },
    linux: {
      path: '/etc/antigravity/admin_settings.json + certs/',
      command: `# 1-command production mTLS workstation setup (zero API key, zero login):
sudo bash client/setup/setup_laptop_unix.sh --mode mtls \\
  --gateway-url "${effectiveGatewayHost}" \\
  --cert ./client.pem --key ./client.key`,
    },
    windows: {
      path: 'C:\\ProgramData\\Antigravity\\admin_settings.json + certs\\',
      command: `# Run in Administrator PowerShell (zero API key, zero login):
.\\client\\setup\\setup_laptop_windows.ps1 -Mode mtls \`
  -GatewayUrl "${effectiveGatewayHost}" \`
  -ClientCertPath .\\client.pem -ClientKeyPath .\\client.key`,
    },
  };

  const activeOsInstall =
    mdmPhase === 'mtls' ? mtlsInstallCommands[osTab] : OS_INSTALL_COMMANDS[osTab];

  function handleCopyOsCommand() {
    void navigator.clipboard.writeText(activeOsInstall.command);
    setCopiedCmd(true);
    window.setTimeout(() => setCopiedCmd(false), 1800);
  }

  async function handleTestTelemetrySource(
    src: ConcreteTelemetrySourceId,
    tableFqn?: string,
  ) {
    setTestingSource(src);
    try {
      const res = await testTelemetrySource({
        source: src,
        ...(tableFqn !== undefined ? { tableFqn: tableFqn.trim() || null } : {}),
      });
      setSourceTestResults((prev) => ({ ...prev, [src]: res }));
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? `${src} connection verified` : `${src} check needs attention`,
        description: res.message,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Telemetry test failed',
        description: err instanceof Error ? err.message : 'Unable to probe telemetry source',
      });
    } finally {
      setTestingSource(null);
    }
  }

  const sinkProject = capabilities?.gcpProjectId || '<YOUR_GCP_PROJECT_ID>';
  const vertexAuditSinkCommand = `gcloud logging sinks create agy-vertex-payg-direct-sink \\
  bigquery.googleapis.com/projects/${sinkProject}/datasets/ag_finops \\
  --project=${sinkProject} \\
  --use-partitioned-tables \\
  --log-filter='protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.methodName:("GenerateContent" OR "RawPredict") AND NOT protoPayload.authenticationInfo.principalEmail:"agy-gateway-sa"'`;

  if (loading && !settings) return <LoadingLedger rows={6} />;
  if (error && !settings) return <ErrorBanner message={error} onRetry={() => void loadSettings()} />;
  if (!settings) return null;

  const armorOptions: Array<{ id: ModelArmorMode; label: string; hint: string }> = [
    {
      id: 'enforce_mask',
      label: 'Enforce + SDP Mask',
      hint: 'Redacts PII/secrets inline before upstream inference & SOC storage',
    },
    {
      id: 'observe_only',
      label: 'Observe Only',
      hint: 'Logs findings to SOC audit without modifying request payloads',
    },
    {
      id: 'disabled',
      label: 'Disabled',
      hint: 'Bypass Model Armor inspection (non-production debugging only)',
    },
  ];

  const showWizardCard =
    Boolean(onOpenOnboarding) && (isOrgAdmin || capabilities?.authMode === 'dev_open');

  async function handleResetWizardClick() {
    if (!onResetOnboarding) return;
    setResettingWizard(true);
    try {
      await onResetOnboarding();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Unable to reset onboarding wizard',
        description: err instanceof Error ? err.message : 'Reset request failed',
      });
    } finally {
      setResettingWizard(false);
    }
  }

  const needsMtlsCloseGate = capabilities?.mtlsEnabled === false;
  const isDirty = Boolean(
    settings &&
      (modelArmorMode !== settings.modelArmorMode ||
        modelArmorTemplateId.trim() !== settings.modelArmorTemplateId ||
        failClosedOnRedisError !== settings.failClosedOnRedisError ||
        autoDowngradeEnabled !== settings.autoDowngradeEnabled ||
        allowPhase1StaticKeys !== (settings.allowPhase1StaticKeys ?? true) ||
        defaultUserMonthlyUsd !== String(settings.defaultUserMonthlyUsdLimit ?? 200) ||
        defaultUserDailyUsd !==
          (settings.defaultUserDailyUsdLimit !== null &&
          settings.defaultUserDailyUsdLimit !== undefined
            ? String(settings.defaultUserDailyUsdLimit)
            : '') ||
        seatBenchmarkUsd !== String(settings.seatBenchmarkUsdPerUser ?? 30) ||
        cacheTargetPct !== String(settings.cacheTargetPct ?? 70) ||
        runawayHourlyUsd !== String(settings.runawayHourlyUsdThreshold ?? 15) ||
        runawayHourlyReq !== String(settings.runawayHourlyReqThreshold ?? 30) ||
        slackWebhookUrl.trim() !== (settings.slackWebhookUrl ?? '') ||
        teamsWebhookUrl.trim() !== (settings.teamsWebhookUrl ?? '') ||
        alertEmailsRaw.trim() !== settings.alertEmailRecipients.join(', ') ||
        promptAuditRetentionDays !== String(settings.promptAuditRetentionDays) ||
        gatewayPublicHost.trim() !== settings.gatewayPublicHost ||
        controlPlaneHost.trim() !== settings.controlPlaneHost ||
        defaultResetTimezone !== settings.defaultResetTimezone ||
        bqBillingExportTable.trim() !== (settings.bqBillingExportTable ?? '') ||
        bqAgyVertexDirectTable.trim() !== (settings.bqAgyVertexDirectTable ?? '') ||
        bqAgyVertexAuditTable.trim() !== (settings.bqAgyVertexAuditTable ?? '')),
  );

  return (
    <div className="space-y-5" data-testid="ops-settings-page">
      {/* Clean 3-Section Settings Sub-Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Guardrails and settings sections"
          className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5 text-[12.5px]"
        >
          {(
            [
              ['guardrails', 'Guardrails & ROI'],
              ['workstation', 'Workstation Auth & MDM'],
              ['telemetry', 'Telemetry & Alerts'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              id={`ops-subtab-${id}`}
              role="tab"
              aria-selected={settingsSubTab === id}
              onClick={() => setSettingsSubTab(id)}
              className={`rounded-md px-3 py-1.5 font-medium transition-colors ${
                settingsSubTab === id
                  ? 'bg-surface text-ink-primary shadow-xs'
                  : 'text-ink-secondary hover:text-ink-primary'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {isDirty ? <StatusTag label="UNSAVED CHANGES" tone="alert" mono /> : null}
          <StatusTag label="LIVE REDIS SYNC (15S)" tone="healthy" mono />
        </div>
      </div>

      {showWizardCard && settingsSubTab === 'guardrails' ? (
        <section
          data-testid="ops-setup-wizard-card"
          className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/40 p-4"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-surface text-accent">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[14px] font-semibold text-ink-primary">
                  First-Time Setup Wizard
                </h2>
                <StatusTag
                  label={onboardingCompleted ? 'COMPLETED' : 'INCOMPLETE'}
                  tone={onboardingCompleted ? 'healthy' : 'alert'}
                  mono
                />
              </div>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Re-open the 4-step guided onboarding flow anytime to verify OIDC discovery, edit
                IdP group role mappings, tune starter budget caps, or link BigQuery Cloud Billing.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              id="btn-ops-open-wizard"
              data-testid="btn-ops-open-wizard"
              onClick={() => onOpenOnboarding?.()}
              className="ledger-btn-primary text-xs"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Open Setup Wizard
            </button>
            {onResetOnboarding ? (
              <button
                type="button"
                id="btn-ops-reset-wizard"
                data-testid="btn-ops-reset-wizard"
                disabled={resettingWizard}
                onClick={() => void handleResetWizardClick()}
                className="ledger-btn-secondary text-xs"
              >
                <RotateCcw className={`h-3.5 w-3.5 ${resettingWizard ? 'animate-spin' : ''}`} />
                {resettingWizard ? 'Resetting…' : 'Reset & Restart'}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
      {/* LEFT / MAIN FORM: Guardrails, ROI, Workstation Policy & Telemetry */}
      <form
        onSubmit={handleSave}
        className={`space-y-5 ${settingsSubTab === 'workstation' ? 'xl:col-span-6' : 'xl:col-span-12'}`}
      >
        {/* Workstation Authentication Policy: Enterprise mTLS vs Phase 1 Testing Kill-Switch */}
        <section
          data-testid="ops-workstation-auth-policy"
          className={`ledger-surface space-y-4 p-5 ${settingsSubTab !== 'workstation' ? 'hidden' : ''}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
            <div>
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-accent" />
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Workstation Authentication Policy
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Use corporate mTLS certificates for production rollouts. Keep Phase 1 static keys
                open strictly for pilot testing, then close them before general availability.
              </p>
            </div>
            <StatusTag
              label={allowPhase1StaticKeys ? 'PHASE 1 · TESTING OPEN' : 'PRODUCTION HARDENED'}
              tone={allowPhase1StaticKeys ? 'alert' : 'healthy'}
              mono
            />
          </div>

          <div className="space-y-3">
            <label
              htmlFor="ops-allow-phase1-toggle"
              className="flex cursor-pointer items-start justify-between gap-4 rounded-lg border border-border bg-paper p-3.5"
            >
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-ink-primary">
                    Allow Phase 1 Static Virtual Keys
                  </span>
                  <span className="rounded bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                    Testing / POC Only
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed text-ink-secondary">
                  When OFF, developers cannot mint static keys in the Portal and live Phase 1 keys
                  are immediately blocked at the Gateway. Corporate mTLS certificates, Phase 2
                  loopback SSO, and Admin model probes remain unaffected.
                </p>
              </div>
              <input
                id="ops-allow-phase1-toggle"
                data-testid="ops-allow-phase1-toggle"
                type="checkbox"
                checked={allowPhase1StaticKeys}
                onChange={(e) => setAllowPhase1StaticKeys(e.target.checked)}
                className="mt-1 h-4 w-4 shrink-0 rounded border-border accent-blue-5"
              />
            </label>

            {needsMtlsCloseGate &&
            ((!allowPhase1StaticKeys && (settings.allowPhase1StaticKeys ?? true)) ||
              confirmRevokePhase1) ? (
              <div
                role="alert"
                data-testid="ops-phase1-mtls-gate"
                className="space-y-2 rounded-lg border border-status-alert-border bg-status-alert-bg/60 p-3.5 text-xs text-status-alert"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-semibold">
                      mTLS workstation proxy is not enabled on this deployment yet
                    </p>
                    <p className="mt-0.5 text-ink-secondary">
                      Closing Phase 1 static keys before enabling mTLS ALB client certificates may
                      lock out existing CLI/IDE workstations. Type{' '}
                      <code className="font-mono-tabular font-semibold text-ink-primary">CLOSE</code>{' '}
                      below to confirm.
                    </p>
                  </div>
                </div>
                <input
                  id="ops-phase1-close-confirm"
                  type="text"
                  placeholder="Type CLOSE to confirm"
                  value={closeConfirmText}
                  onChange={(e) => setCloseConfirmText(e.target.value)}
                  className="ledger-input max-w-[220px] font-mono-tabular text-xs"
                />
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface p-3.5 text-xs">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-3.5 w-3.5 text-mid" />
                  <span className="font-medium text-ink-primary">
                    Active Phase 1 Static Keys:{' '}
                    <span className="font-mono-tabular font-semibold">{activePhase1Count}</span>
                  </span>
                </div>
                <p className="text-[11px] text-ink-muted">
                  mTLS Proxy Status:{' '}
                  <span className="font-mono-tabular font-medium text-ink-secondary">
                    {capabilities?.mtlsEnabled ? 'Enabled (ALB TrustConfig)' : 'Not Enabled Yet'}
                  </span>
                </p>
              </div>

              {!confirmRevokePhase1 ? (
                <button
                  type="button"
                  id="btn-revoke-phase1-keys"
                  data-testid="btn-revoke-phase1-keys"
                  disabled={revokingPhase1 || (!allowPhase1StaticKeys && activePhase1Count === 0)}
                  onClick={() => setConfirmRevokePhase1(true)}
                  className="ledger-btn-secondary px-3 py-1.5 text-xs text-status-blocked hover:border-status-blocked-border hover:bg-status-blocked-bg disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Close Phase 1 &amp; Revoke Keys
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={revokingPhase1}
                    onClick={() => {
                      setConfirmRevokePhase1(false);
                      setCloseConfirmText('');
                    }}
                    className="ledger-btn-secondary px-2.5 py-1.5 text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    id="btn-confirm-revoke-phase1"
                    data-testid="btn-confirm-revoke-phase1"
                    disabled={
                      revokingPhase1 ||
                      (needsMtlsCloseGate && closeConfirmText.trim().toUpperCase() !== 'CLOSE')
                    }
                    onClick={() => void handleRevokeAllPhase1Keys()}
                    className="rounded-lg bg-status-blocked px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {revokingPhase1 ? 'Revoking…' : 'Confirm Revoke All'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Model Armor Guardrail */}
        <section className={`ledger-surface space-y-4 p-5 ${settingsSubTab !== 'guardrails' ? 'hidden' : ''}`}>
          <div className="flex items-start justify-between border-b border-border pb-3">
            <div>
              <h2 className="text-[14.5px] font-semibold text-ink-primary">
                Google Cloud Model Armor &amp; SDP
              </h2>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Inline prompt injection defense and Sensitive Data Protection redaction.
              </p>
            </div>
            <StatusTag
              label={
                modelArmorMode === 'enforce_mask'
                  ? 'ENFORCING'
                  : modelArmorMode === 'observe_only'
                    ? 'OBSERVING'
                    : 'OFF'
              }
              tone={
                modelArmorMode === 'enforce_mask'
                  ? 'healthy'
                  : modelArmorMode === 'observe_only'
                    ? 'alert'
                    : 'blocked'
              }
              mono
            />
          </div>

          <div
            role="radiogroup"
            aria-label="Model Armor enforcement mode"
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            {armorOptions.map((opt) => {
              const selected = modelArmorMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  id={`armor-mode-${opt.id}`}
                  data-testid={`armor-mode-${opt.id}`}
                  onClick={() => setModelArmorMode(opt.id)}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    selected
                      ? 'border-accent bg-accent-subtle/60'
                      : 'border-border bg-surface hover:bg-surface-hover'
                  }`}
                >
                  <p className="text-xs font-semibold text-ink-primary">{opt.label}</p>
                  <p className="mt-1 text-[11px] leading-snug text-ink-muted">{opt.hint}</p>
                </button>
              );
            })}
          </div>

          <div>
            <label htmlFor="ops-armor-template" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Model Armor Template ID
            </label>
            <input
              id="ops-armor-template"
              type="text"
              required
              value={modelArmorTemplateId}
              onChange={(e) => setModelArmorTemplateId(e.target.value)}
              className="ledger-input font-mono-tabular text-xs"
            />
          </div>
        </section>

        {/* Emergency Circuit Breakers */}
        <section className={`ledger-surface space-y-4 p-5 ${settingsSubTab !== 'guardrails' ? 'hidden' : ''}`}>
          <div className="border-b border-border pb-3">
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Emergency Circuit Breakers
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Global safety toggles executed atomically across LiteLLM Gateway workers.
            </p>
          </div>

          <div className="divide-y divide-border rounded-lg border border-border">
            <div className="flex items-center justify-between gap-4 p-3.5">
              <div>
                <p className="text-xs font-semibold text-ink-primary">
                  Fail-Closed on Redis Outage
                </p>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">
                  Reject requests (HTTP 503) if Memorystore Redis cannot confirm budget headroom.
                </p>
              </div>
              <button
                type="button"
                id="toggle-fail-closed"
                data-testid="toggle-fail-closed"
                role="switch"
                aria-checked={failClosedOnRedisError}
                onClick={() => setFailClosedOnRedisError((v) => !v)}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  failClosedOnRedisError
                    ? 'border-accent bg-accent'
                    : 'border-border-strong bg-surface-subtle'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                    failClosedOnRedisError ? 'translate-x-4.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 p-3.5">
              <div>
                <p className="text-xs font-semibold text-ink-primary">
                  Enable 90% Auto-Downgrade to Gemini 4 Hydrogen
                </p>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">
                  Automatically rewrite Pro &amp; Frontier traffic (Neon, Carbon, Argon, Opus, Astra) to Gemini 4 Hydrogen between 90% and 100%.
                </p>
              </div>
              <button
                type="button"
                id="toggle-auto-downgrade"
                data-testid="toggle-auto-downgrade"
                role="switch"
                aria-checked={autoDowngradeEnabled}
                onClick={() => setAutoDowngradeEnabled((v) => !v)}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  autoDowngradeEnabled
                    ? 'border-accent bg-accent'
                    : 'border-border-strong bg-surface-subtle'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                    autoDowngradeEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </div>
        </section>

        {/* Defaults, ROI Benchmark & Reset Cycle */}
        <section className={`ledger-surface space-y-4 p-5 ${settingsSubTab !== 'guardrails' ? 'hidden' : ''}`}>
          <div className="border-b border-border pb-3">
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Defaults, ROI Benchmark &amp; Hosts
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Default developer quotas, configurable fixed-seat ROI benchmark, reset timezone, and public service URLs.
            </p>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-3">
            <div>
              <label htmlFor="ops-default-user-monthly" className="ledger-label">
                Default New-User Monthly Cap (USD)
              </label>
              <input
                id="ops-default-user-monthly"
                type="number"
                min="0"
                step="1"
                value={defaultUserMonthlyUsd}
                onChange={(e) => setDefaultUserMonthlyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Applied automatically to new users created via IdP Sync, IAP JIT, or self-enrollment.
              </p>
            </div>
            <div>
              <label htmlFor="ops-default-user-daily" className="ledger-label">
                Default New-User Daily Cap (USD)
              </label>
              <input
                id="ops-default-user-daily"
                type="number"
                min="0"
                step="1"
                placeholder="Optional (e.g. 25)"
                value={defaultUserDailyUsd}
                onChange={(e) => setDefaultUserDailyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Per-day runaway loop breaker assigned to newly provisioned developers.
              </p>
            </div>
            <div>
              <label htmlFor="ops-seat-benchmark" className="ledger-label">
                Fixed-Seat ROI Benchmark (USD / user / mo)
              </label>
              <input
                id="ops-seat-benchmark"
                data-testid="ops-seat-benchmark"
                type="number"
                min="0"
                max="1000"
                step="1"
                value={seatBenchmarkUsd}
                onChange={(e) => setSeatBenchmarkUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Compares PAYG spend against flat per-seat licenses on Dashboard. Set to 0 to hide.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-3">
            <div>
              <label htmlFor="ops-cache-target" className="ledger-label">
                Prompt Cache Target (%)
              </label>
              <input
                id="ops-cache-target"
                data-testid="ops-cache-target"
                type="number"
                min="10"
                max="95"
                step="5"
                value={cacheTargetPct}
                onChange={(e) => setCacheTargetPct(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Target hit rate used to quantify recoverable prompt cache savings in FinOps Efficiency.
              </p>
            </div>
            <div>
              <label htmlFor="ops-runaway-usd" className="ledger-label">
                Runaway Burst Hourly USD ($)
              </label>
              <input
                id="ops-runaway-usd"
                data-testid="ops-runaway-usd"
                type="number"
                min="1"
                max="1000"
                step="1"
                value={runawayHourlyUsd}
                onChange={(e) => setRunawayHourlyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Flags a single engineer spending above this amount in a 1-hour window.
              </p>
            </div>
            <div>
              <label htmlFor="ops-runaway-req" className="ledger-label">
                Runaway Burst Hourly Requests
              </label>
              <input
                id="ops-runaway-req"
                data-testid="ops-runaway-req"
                type="number"
                min="5"
                max="1000"
                step="5"
                value={runawayHourlyReq}
                onChange={(e) => setRunawayHourlyReq(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Flags single-user request velocity bursts indicative of an unattended agent loop.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-3">
            <div>
              <label htmlFor="ops-gateway-host" className="ledger-label">
                Gateway Public Host
              </label>
              <input
                id="ops-gateway-host"
                type="text"
                placeholder="https://agy-gateway.company.example.com"
                value={gatewayPublicHost}
                onChange={(e) => setGatewayPublicHost(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Published in MDM admin_settings.json &amp; Dev Portal.</p>
            </div>
            <div>
              <label htmlFor="ops-control-plane-host" className="ledger-label">
                Control Plane Host
              </label>
              <input
                id="ops-control-plane-host"
                type="text"
                placeholder="https://ai-portal.company.example.com"
                value={controlPlaneHost}
                onChange={(e) => setControlPlaneHost(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Used in HTTP 429 top-up links.</p>
            </div>
            <div>
              <label htmlFor="ops-reset-tz" className="ledger-label">
                Org-Wide Budget Reset Timezone
              </label>
              <input
                id="ops-reset-tz"
                type="text"
                placeholder="UTC"
                value={defaultResetTimezone}
                onChange={(e) => setDefaultResetTimezone(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                IANA timezone (e.g. Asia/Bangkok, UTC) synced live to Redis &amp; BigQuery.
              </p>
            </div>
          </div>
        </section>

        {/* Alert Routing & CMEK Retention */}
        <section className={`ledger-surface space-y-4 p-5 ${settingsSubTab !== 'telemetry' ? 'hidden' : ''}`}>
          <div className="border-b border-border pb-3">
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Alert Routing &amp; Audit Retention
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Live Slack/Teams webhook targets for 70/85/90/100% budget alerts and BigQuery telemetry connectors.
            </p>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
            <div>
              <label htmlFor="ops-slack" className="ledger-label">
                Slack Incoming Webhook
              </label>
              <div className="flex gap-2">
                <input
                  id="ops-slack"
                  type="url"
                  placeholder="https://hooks.slack.com/services/T000/B000/XXX"
                  value={slackWebhookUrl}
                  onChange={(e) => setSlackWebhookUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <button
                  type="button"
                  id="btn-test-slack-webhook"
                  disabled={testingWebhook !== null || !slackWebhookUrl.trim()}
                  onClick={() => void handleTestWebhook('slack')}
                  className="ledger-btn-secondary shrink-0 px-3 text-xs"
                >
                  {testingWebhook === 'slack' ? 'Sending…' : 'Send Test'}
                </button>
              </div>
              {webhookTestMsg.slack ? (
                <p
                  className={`mt-1 text-[11px] ${webhookTestMsg.slack.ok ? 'text-status-healthy' : 'text-status-blocked'}`}
                >
                  {webhookTestMsg.slack.message}
                </p>
              ) : (
                <p className="ledger-hint">HTTPS-only webhook synced live to Gateway Redis alerts.</p>
              )}
            </div>

            <div>
              <label htmlFor="ops-teams" className="ledger-label">
                Microsoft Teams Webhook
              </label>
              <div className="flex gap-2">
                <input
                  id="ops-teams"
                  type="url"
                  placeholder="https://outlook.office.com/webhook/..."
                  value={teamsWebhookUrl}
                  onChange={(e) => setTeamsWebhookUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <button
                  type="button"
                  id="btn-test-teams-webhook"
                  disabled={testingWebhook !== null || !teamsWebhookUrl.trim()}
                  onClick={() => void handleTestWebhook('teams')}
                  className="ledger-btn-secondary shrink-0 px-3 text-xs"
                >
                  {testingWebhook === 'teams' ? 'Sending…' : 'Send Test'}
                </button>
              </div>
              {webhookTestMsg.teams ? (
                <p
                  className={`mt-1 text-[11px] ${webhookTestMsg.teams.ok ? 'text-status-healthy' : 'text-status-blocked'}`}
                >
                  {webhookTestMsg.teams.message}
                </p>
              ) : (
                <p className="ledger-hint">HTTPS-only connector receiving 70/85/90/100% alerts.</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
            <div>
              <label htmlFor="ops-emails" className="ledger-label">
                Alert Email Recipients (Pub/Sub Metadata)
              </label>
              <input
                id="ops-emails"
                type="text"
                placeholder="finops-alerts@company.example.com, soc-ai@company.example.com"
                value={alertEmailsRaw}
                onChange={(e) => setAlertEmailsRaw(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Stored metadata for downstream Pub/Sub email subscribers.
              </p>
            </div>
            <div>
              <label htmlFor="ops-retention" className="ledger-label">
                SOC Retention Target (Days · Terraform BQ TTL)
              </label>
              <input
                id="ops-retention"
                data-testid="ops-retention"
                type="number"
                min="1"
                max="3650"
                value={promptAuditRetentionDays}
                onChange={(e) => setPromptAuditRetentionDays(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Target retention metadata; BigQuery partition expiration is enforced by Terraform.
              </p>
            </div>
          </div>

          <div>
            <label
              htmlFor="ops-bq-billing-table"
              className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-ink-secondary"
            >
              <Database className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
              <span>BigQuery Cloud Billing Export Table</span>
            </label>
            <input
              id="ops-bq-billing-table"
              data-testid="ops-bq-billing-table"
              type="text"
              placeholder="demo-ai-project.billing_export.gcp_billing_export_v1_012345_6789AB_CDEF01"
              value={bqBillingExportTable}
              onChange={(e) => setBqBillingExportTable(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
            <p className="ledger-hint">
              Optional — leave blank to display Export Not Configured on Dashboard with zero synthetic data.
            </p>
          </div>

          {/* 3-Source Vertex AI Consumption PAYG Telemetry Connectors */}
          <div className="space-y-4 rounded-xl border border-border bg-canvas/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AntigravityLogo size={18} />
                <div>
                  <h3 className="text-[13.5px] font-semibold text-ink-primary">
                    3-Source Antigravity Telemetry (Consumption PAYG · Vertex AI)
                  </h3>
                  <p className="text-[11.5px] text-ink-secondary">
                    Combines Gateway Custom Logs + LiteLLM Native cross-check + Direct Vertex AI PAYG (Cloud Identity / BYOID WIF). Excludes Gateway SA automatically to prevent double-counting. No Gemini Enterprise license native models required.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={testingSource !== null}
                  onClick={() => void handleTestTelemetrySource('custom_logs')}
                  className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  {testingSource === 'custom_logs' ? 'Testing…' : 'Test Custom Logs'}
                </button>
                <button
                  type="button"
                  disabled={testingSource !== null}
                  onClick={() => void handleTestTelemetrySource('litellm')}
                  className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  {testingSource === 'litellm' ? 'Testing…' : 'Test LiteLLM'}
                </button>
              </div>
            </div>

            {(['custom_logs', 'litellm', 'antigravity_direct'] as const).some(
              (k) => sourceTestResults[k],
            ) ? (
              <div className="space-y-1.5">
                {(['custom_logs', 'litellm', 'antigravity_direct'] as const).map((k) => {
                  const res = sourceTestResults[k];
                  if (!res) return null;
                  return (
                    <div
                      key={k}
                      className={`rounded-lg border px-3 py-2 text-[11.5px] ${
                        res.ok
                          ? 'border-status-healthy-border bg-status-healthy-bg/60 text-status-healthy'
                          : 'border-status-alert-border bg-status-alert-bg/60 text-status-alert'
                      }`}
                    >
                      <strong className="uppercase">{k}</strong>: {res.message}
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <label
                  htmlFor="ops-bq-vertex-direct-table"
                  className="ledger-label"
                >
                  Source 3A — Vertex AI PAYG Request-Response BigQuery Table (Primary)
                </label>
                <div className="flex gap-2">
                  <input
                    id="ops-bq-vertex-direct-table"
                    data-testid="ops-bq-vertex-direct-table"
                    type="text"
                    placeholder="your-project.ag_finops.vertex_request_response_logging"
                    value={bqAgyVertexDirectTable}
                    onChange={(e) => setBqAgyVertexDirectTable(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <button
                    type="button"
                    disabled={testingSource !== null || !bqAgyVertexDirectTable.trim()}
                    onClick={() =>
                      void handleTestTelemetrySource('antigravity_direct', bqAgyVertexDirectTable)
                    }
                    className="ledger-btn-secondary shrink-0 px-3 text-xs"
                  >
                    {testingSource === 'antigravity_direct' ? 'Testing…' : 'Test'}
                  </button>
                </div>
                <p className="ledger-hint">
                  Captures exact 4-way token usageMetadata (input, cached, output, thinking) for direct Cloud Identity / WIF Vertex AI PAYG users.
                </p>
              </div>

              <div>
                <label
                  htmlFor="ops-bq-vertex-audit-table"
                  className="ledger-label"
                >
                  Source 3B — Vertex AI Data Access Audit Sink Table (Optional Fallback)
                </label>
                <div className="flex gap-2">
                  <input
                    id="ops-bq-vertex-audit-table"
                    data-testid="ops-bq-vertex-audit-table"
                    type="text"
                    placeholder="your-project.ag_finops.cloudaudit_googleapis_com_data_access"
                    value={bqAgyVertexAuditTable}
                    onChange={(e) => setBqAgyVertexAuditTable(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <button
                    type="button"
                    disabled={testingSource !== null || !bqAgyVertexAuditTable.trim()}
                    onClick={() =>
                      void handleTestTelemetrySource('antigravity_direct', bqAgyVertexAuditTable)
                    }
                    className="ledger-btn-secondary shrink-0 px-3 text-xs"
                  >
                    Test
                  </button>
                </div>
                <p className="ledger-hint">
                  Reads aiplatform.googleapis.com audit logs to attribute Cloud Identity emails &amp; WIF workforcePools subjects when Request-Response logging is off.
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-ink-secondary">
                  Quick setup: export Direct Vertex AI PAYG Audit Logs to BigQuery (excludes Gateway SA)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(vertexAuditSinkCommand);
                    setCopiedSinkCmd(true);
                    window.setTimeout(() => setCopiedSinkCmd(false), 1800);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover"
                >
                  {copiedSinkCmd ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copiedSinkCmd ? 'Copied' : 'Copy gcloud'}
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto rounded-md bg-canvas p-2.5 font-mono-tabular text-[11px] leading-relaxed text-ink-primary">
                {vertexAuditSinkCommand}
              </pre>
            </div>
          </div>
        </section>

        {/* Persistent Save Bar (visible across all 3 settings tabs) */}
        <div className="ledger-surface flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-[11px] text-ink-muted">
              Last saved {formatDateTime(settings.updatedAt)}
            </span>
            {isDirty ? <StatusTag label="UNSAVED CHANGES" tone="alert" mono /> : null}
          </div>
          <button
            type="submit"
            id="btn-save-ops-settings"
            data-testid="btn-save-ops-settings"
            disabled={saving}
            className="ledger-btn-primary"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving…' : 'Save Guardrails & Settings'}
          </button>
        </div>
      </form>

      {/* RIGHT COLUMN: Live MDM admin_settings.json Generator (shown in Workstation Auth & MDM tab) */}
      <div className={`space-y-5 xl:col-span-6 ${settingsSubTab !== 'workstation' ? 'hidden' : ''}`}>
        <section className="ledger-surface overflow-hidden" data-testid="mdm-generator-panel">
          <div className="border-b border-border p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-accent" />
                  <h2 className="text-[14.5px] font-semibold text-ink-primary">
                    Live MDM <code className="font-mono-tabular">admin_settings.json</code> Generator
                  </h2>
                </div>
                <p className="mt-0.5 text-xs text-ink-secondary">
                  Schema-validated endpoint configuration reflecting currently enabled Model Garden
                  models.
                </p>
              </div>
              <button
                type="button"
                id="mdm-refresh-btn"
                onClick={() => void loadMdm(mdmPhase)}
                className="ledger-btn-secondary px-2 py-1 text-xs"
              >
                <RefreshCw className={`h-3 w-3 ${loadingMdm ? 'animate-spin' : ''}`} />
                Regenerate
              </button>
            </div>

            {/* mTLS (Production) vs Phase 1 (Testing) vs Phase 2 vs Direct GCP PAYG Switch */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="MDM auth profile"
                className="inline-flex flex-wrap rounded-lg border border-border bg-surface-subtle p-0.5"
              >
                <button
                  type="button"
                  id="mdm-mtls-tab"
                  data-testid="mdm-mtls-tab"
                  role="tab"
                  aria-selected={mdmPhase === 'mtls'}
                  onClick={() => setMdmPhase('mtls')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mdmPhase === 'mtls'
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  mTLS Cert (Production)
                </button>
                <button
                  type="button"
                  id="mdm-phase1-tab"
                  data-testid="mdm-phase1-tab"
                  role="tab"
                  aria-selected={mdmPhase === 'phase1'}
                  onClick={() => setMdmPhase('phase1')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mdmPhase === 'phase1'
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  Phase 1 (Testing Only)
                </button>
                <button
                  type="button"
                  id="mdm-direct-paygo-tab"
                  data-testid="mdm-direct-paygo-tab"
                  role="tab"
                  aria-selected={mdmPhase === 'direct_paygo'}
                  onClick={() => setMdmPhase('direct_paygo')}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mdmPhase === 'direct_paygo'
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  Direct PAYG / WIF
                </button>
                {showAdvancedPhase2Mdm || mdmPhase === 'phase2' ? (
                  <button
                    type="button"
                    id="mdm-phase2-tab"
                    data-testid="mdm-phase2-tab"
                    role="tab"
                    aria-selected={mdmPhase === 'phase2'}
                    onClick={() => setMdmPhase('phase2')}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      mdmPhase === 'phase2'
                        ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    Phase 2 (Loopback)
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setShowAdvancedPhase2Mdm(true);
                      setMdmPhase('phase2');
                    }}
                    className="rounded-md px-2 py-1.5 text-[11px] font-medium text-ink-muted hover:text-ink-primary"
                    title="Show alternative local OIDC loopback helper MDM profile"
                  >
                    + Loopback
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  id="mdm-copy-btn"
                  data-testid="mdm-copy-btn"
                  onClick={handleCopyJson}
                  className="ledger-btn-secondary px-2.5 py-1.5 text-xs"
                >
                  {copiedJson ? <Check className="h-3.5 w-3.5 text-status-healthy" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedJson ? 'Copied' : 'Copy JSON'}
                </button>
                <button
                  type="button"
                  id="mdm-download-btn"
                  data-testid="mdm-download-btn"
                  onClick={handleDownloadJson}
                  className="ledger-btn-primary px-2.5 py-1.5 text-xs"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download .json
                </button>
              </div>
            </div>

            {mdmPhase !== 'direct_paygo' ? (
              <div className="mt-4 grid grid-cols-1 items-end gap-3 rounded-lg border border-border bg-surface-subtle/45 p-3 sm:grid-cols-12">
                <div className="sm:col-span-8">
                  <label htmlFor="mdm-scope-select" className="ledger-label">
                    Target BU / Team Allowlist Scope (Optional)
                  </label>
                  <select
                    id="mdm-scope-select"
                    data-testid="mdm-scope-select"
                    value={mdmScopeSelection}
                    onChange={(e) => setMdmScopeSelection(e.target.value)}
                    className="ledger-input h-8.5 py-1 text-xs"
                  >
                    <option value="">Organization Default (All Org-Allowed Models)</option>
                    {scopeOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-4">
                  <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs">
                    <input
                      id="mdm-route-webfetch"
                      type="checkbox"
                      checked={mdmRouteWebFetch}
                      onChange={(e) => setMdmRouteWebFetch(e.target.checked)}
                      className="rounded border-border accent-plot"
                    />
                    <span className="font-mono-tabular text-[11px] font-medium text-ink-primary">
                      routeWebFetch
                    </span>
                  </label>
                </div>
              </div>
            ) : null}

            {mdmPhase === 'mtls' ? (
              <div
                data-testid="mdm-mtls-info-banner"
                className="mt-4 rounded-lg border border-blue-2 bg-blue-1/35 p-3.5 text-xs text-ink-secondary"
              >
                <strong className="font-semibold text-ink-primary">
                  Recommended for Enterprise Production:
                </strong>{' '}
                Authenticates workstations using device-bound corporate X.509 client certificates
                (<code className="font-mono-tabular">clientCertPath</code> +{' '}
                <code className="font-mono-tabular">clientKeyPath</code>). Zero personal API keys,
                zero Google sign-in, and full 5-scope budget + Model Armor enforcement mapped from
                certificate SAN email.
              </div>
            ) : mdmPhase === 'phase1' && !allowPhase1StaticKeys ? (
              <div className="mt-4 rounded-lg border border-status-alert-border bg-status-alert-bg/50 p-3 text-xs text-ink-secondary">
                <strong className="font-semibold text-ink-primary">
                  Phase 1 static keys are currently closed.
                </strong>{' '}
                Re-enable &ldquo;Allow Phase 1 Static Virtual Keys&rdquo; on the left only for
                temporary pilot testing, or switch to the <strong>mTLS Cert (Production)</strong>{' '}
                tab above.
              </div>
            ) : null}

            {mdmPhase === 'direct_paygo' ? (
              <div
                data-testid="mdm-direct-paygo-panel"
                className="mt-4 space-y-3 rounded-lg border border-status-alert-border bg-status-alert-bg/55 p-3.5 text-xs"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" />
                  <p className="leading-relaxed text-ink-secondary">
                    <strong className="font-semibold text-ink-primary">
                      Direct GCP Pay-As-You-Go (No Gateway Proxy):
                    </strong>{' '}
                    Locks Antigravity&apos;s built-in Google Cloud / BYOID WIF login directly to{' '}
                    <code className="font-mono-tabular">licenseType: &quot;paygo&quot;</code> so
                    developers never select the wrong tenant or Subscription. Traffic{' '}
                    <strong className="font-semibold text-ink-primary">
                      bypasses real-time Gateway USD caps, 90% auto-downgrade, and inline Model
                      Armor SDP
                    </strong>
                    ; use only for hybrid cohorts (e.g., Antigravity Web or unmanaged direct WIF
                    sandboxes).
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                  <div className="sm:col-span-5">
                    <label htmlFor="mdm-direct-project" className="ledger-label">
                      GCP Project ID (PAYG)
                    </label>
                    <input
                      id="mdm-direct-project"
                      data-testid="mdm-direct-project"
                      type="text"
                      placeholder="my-gcp-paygo-project"
                      value={directProjectId}
                      onChange={(e) => setDirectProjectId(e.target.value)}
                      className="ledger-input font-mono-tabular text-xs"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label htmlFor="mdm-direct-location" className="ledger-label">
                      Location
                    </label>
                    <select
                      id="mdm-direct-location"
                      data-testid="mdm-direct-location"
                      value={directLocation}
                      onChange={(e) => setDirectLocation(e.target.value as DirectPaygoLocation)}
                      className="ledger-input font-mono-tabular text-xs"
                    >
                      <option value="global">global</option>
                      <option value="us">us</option>
                      <option value="eu">eu</option>
                    </select>
                  </div>
                  <div className="sm:col-span-4">
                    <label htmlFor="mdm-direct-wif" className="ledger-label">
                      BYOID / WIF Provider (Optional)
                    </label>
                    <input
                      id="mdm-direct-wif"
                      data-testid="mdm-direct-wif"
                      type="text"
                      placeholder="locations/global/workforcePools/.../providers/..."
                      value={directWifProvider}
                      onChange={(e) => setDirectWifProvider(e.target.value)}
                      className="ledger-input font-mono-tabular text-xs"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-ink-muted">
                  Leave WIF Provider blank for Standard Google Cloud / Workspace / Cloud Identity
                  accounts (<strong>Continue with Google Cloud</strong>). Paste your Workforce
                  Identity Federation resource name to hard-lock BYOID (Okta / Entra ID) SSO and
                  prevent wrong-tenant routing.
                </p>
              </div>
            ) : null}
          </div>

          <pre
            data-testid="mdm-json-preview"
            className="max-h-[380px] overflow-auto bg-paper p-4 font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary"
          >
            {loadingMdm ? 'Generating schema-compliant JSON…' : mdmJson}
          </pre>
        </section>

        {/* OS 1-Command Workstation Install */}
        <section className="ledger-surface overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-ink-primary">
                {mdmPhase === 'mtls'
                  ? '1-Command mTLS Workstation Install'
                  : 'MDM Endpoint Install (chmod 0644)'}
              </span>
              <div className="inline-flex rounded-md border border-border bg-surface-subtle p-0.5">
                {(['macos', 'linux', 'windows'] as OsTab[]).map((os) => (
                  <button
                    key={os}
                    type="button"
                    id={`mdm-os-${os}`}
                    onClick={() => setOsTab(os)}
                    className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      osTab === os
                        ? 'bg-surface text-ink-primary shadow-xs'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    {os === 'macos' ? 'macOS' : os === 'linux' ? 'Linux' : 'Windows'}
                  </button>
                ))}
              </div>
            </div>
            <button
              type="button"
              id="mdm-copy-cmd"
              onClick={handleCopyOsCommand}
              className="ledger-btn-secondary px-2 py-1 text-[11px]"
            >
              {copiedCmd ? <Check className="h-3 w-3 text-status-healthy" /> : <Copy className="h-3 w-3" />}
              {copiedCmd ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="bg-paper p-4">
            <p className="mb-2 font-mono-tabular text-[11px] text-ink-muted">
              Target: {activeOsInstall.path}
            </p>
            <pre className="overflow-x-auto font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary">
              {activeOsInstall.command}
            </pre>
            {mdmPhase !== 'direct_paygo' ? (
              <div className="mt-4 grid grid-cols-1 items-end gap-3 rounded-lg border border-border bg-surface-subtle/45 p-3 sm:grid-cols-12">
                <div className="sm:col-span-8">
                  <label htmlFor="mdm-scope-select" className="ledger-label">
                    Target BU / Team Allowlist Scope (Optional)
                  </label>
                  <select
                    id="mdm-scope-select"
                    data-testid="mdm-scope-select"
                    value={mdmScopeSelection}
                    onChange={(e) => setMdmScopeSelection(e.target.value)}
                    className="ledger-input h-8.5 py-1 text-xs"
                  >
                    <option value="">Organization Default (All Org-Allowed Models)</option>
                    {scopeOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-4">
                  <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs">
                    <input
                      id="mdm-route-webfetch"
                      type="checkbox"
                      checked={mdmRouteWebFetch}
                      onChange={(e) => setMdmRouteWebFetch(e.target.checked)}
                      className="rounded border-border accent-plot"
                    />
                    <span className="font-mono-tabular text-[11px] font-medium text-ink-primary">
                      routeWebFetch
                    </span>
                  </label>
                </div>
              </div>
            ) : null}

            {mdmPhase === 'mtls' ? (
              <p className="mt-2.5 text-[11px] text-ink-muted">
                Need a quick test certificate before connecting ADCS/Jamf/Intune? Run{' '}
                <code className="font-mono-tabular text-ink-secondary">
                  bash scripts/generate-dev-mtls-cert.sh --email &lt;user@corp.com&gt;
                </code>
                .
              </p>
            ) : null}
          </div>
        </section>
      </div>
      </div>
    </div>
  );
}
