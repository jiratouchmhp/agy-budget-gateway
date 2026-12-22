import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getRoleCapabilities,
  type ConcreteTelemetrySourceId,
  type DisplayCurrency,
  type EmailTransport,
  type ModelArmorMode,
  type OpsCapabilities,
  type OpsSettings,
  type TenantConfigExport,
  type TestEmailResponse,
  type TestTelemetrySourceResponse,
  type UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  Download,
  FileJson,
  KeyRound,
  Lock,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  ApiError,
  exportTenantConfig,
  getOpsSettings,
  importTenantConfig,
  revokePhase1Keys,
  sendTestEmail,
  testAlertWebhook,
  testTelemetrySource,
  updateOpsSettings,
  type TenantConfigImportResponse,
} from '../api/client';
import { AntigravityLogo } from '../components/icons/BrandIcons';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import {
  formatDateTime,
  formatDisplayCurrency,
  pluralize,
  setActiveDisplayCurrency,
} from '../utils/format';

export type SettingsSubTab = 'guardrails' | 'workstation' | 'distribution' | 'telemetry';

export interface ImpactConfirmationRequest {
  title: string;
  description: string;
  confirmLabel: string;
  tone?: 'alert' | 'danger';
  onConfirm: () => void;
}

const CURRENCY_OPTIONS: Array<{
  code: DisplayCurrency;
  label: string;
  defaultRate: number;
}> = [
  { code: 'USD', label: 'USD ($) — US Dollar (Canonical)', defaultRate: 1 },
  { code: 'THB', label: 'THB (฿) — Thai Baht', defaultRate: 35 },
  { code: 'SGD', label: 'SGD (S$) — Singapore Dollar', defaultRate: 1.34 },
  { code: 'IDR', label: 'IDR (Rp) — Indonesian Rupiah', defaultRate: 15800 },
  { code: 'JPY', label: 'JPY (¥) — Japanese Yen', defaultRate: 150 },
  { code: 'AUD', label: 'AUD (A$) — Australian Dollar', defaultRate: 1.53 },
];

export interface EmbeddedWorkstationState {
  allowPhase1StaticKeys: boolean;
  onChangeAllowPhase1StaticKeys: (next: boolean) => void;
  closeConfirmText: string;
  onChangeCloseConfirmText: (next: string) => void;
}

interface OpsSettingsPageProps {
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  isOrgAdmin?: boolean;
  readOnly?: boolean;
  onboardingCompleted?: boolean;
  operatorEmail?: string | null;
  opsSettings?: OpsSettings | null;
  activeSubTab?: SettingsSubTab;
  embeddedWorkstation?: EmbeddedWorkstationState;
  onSettingsSaved?: (updated: OpsSettings) => void;
  onReloadSettings?: () => Promise<OpsSettings | null> | void;
  onRequestConfirmation?: (req: ImpactConfirmationRequest) => void;
  onOpenOnboarding?: () => void;
  onResetOnboarding?: () => Promise<void> | void;
  onOpenModels?: () => void;
  onRefreshCapabilities?: () => void;
}

/** The saved seat price, or blank until an admin has entered one. The built-in default is not theirs. */
function savedSeatPrice(s: OpsSettings): string {
  const price = s.seatBenchmarkUsdPerUser ?? 0;
  return s.seatPriceConfirmed && price > 0 ? String(price) : '';
}

function describeEmailStatus(
  transport: EmailTransport | undefined,
): { label: string; tone: 'healthy' | 'alert'; hint: string } | null {
  switch (transport) {
    case 'smtp':
      return {
        label: 'Email is set up',
        tone: 'healthy',
        hint: 'Budget alerts go to these addresses through your mail server.',
      };
    case 'webhook':
      return {
        label: 'Email is set up',
        tone: 'healthy',
        hint: 'Budget alerts go to these addresses through your email service.',
      };
    case 'none':
      return {
        label: 'Email is not set up',
        tone: 'alert',
        hint: 'No alert emails are sent. An administrator can add a mail server in the deployment settings.',
      };
    default:
      return null;
  }
}

function triggerJsonDownload(filename: string, payload: unknown) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function OpsSettingsPage({
  capabilities,
  userRole = null,
  isOrgAdmin = false,
  readOnly: readOnlyProp = false,
  onboardingCompleted = true,
  opsSettings: externalSettings,
  activeSubTab = 'guardrails',
  embeddedWorkstation,
  onSettingsSaved,
  onReloadSettings,
  onRequestConfirmation,
  onOpenOnboarding,
  onResetOnboarding,
  onOpenModels,
  onRefreshCapabilities,
}: OpsSettingsPageProps) {
  const { pushToast } = useToast();
  const effectiveRole: UserRole | null =
    userRole ?? (capabilities?.authMode === 'dev_open' ? 'org_admin' : null);
  const roleCaps = effectiveRole ? getRoleCapabilities(effectiveRole) : null;
  const readOnly =
    readOnlyProp ||
    (roleCaps !== null
      ? !roleCaps.canManageSettingsAndGuardrails
      : !isOrgAdmin && capabilities?.authMode !== 'dev_open');
  const isControlled = externalSettings !== undefined;
  const [internalSettings, setInternalSettings] = useState<OpsSettings | null>(null);
  const settings = isControlled ? externalSettings : internalSettings;

  const [loading, setLoading] = useState(!isControlled);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resettingWizard, setResettingWizard] = useState(false);

  // Guardrails & Models form state
  const [modelArmorMode, setModelArmorMode] = useState<ModelArmorMode>('enforce_mask');
  const [modelArmorTemplateId, setModelArmorTemplateId] = useState('');
  const [failClosedOnRedisError, setFailClosedOnRedisError] = useState(true);
  const [autoDowngradeEnabled, setAutoDowngradeEnabled] = useState(true);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState(
    capabilities?.allowManagedVaultApiKeys ?? true,
  );
  const [defaultUserMonthlyUsd, setDefaultUserMonthlyUsd] = useState('200');
  const [defaultUserDailyUsd, setDefaultUserDailyUsd] = useState('25');
  const [defaultResetTimezone, setDefaultResetTimezone] = useState('UTC');
  const [billingCycleStartDay, setBillingCycleStartDay] = useState('1');
  const [gatewayPublicHost, setGatewayPublicHost] = useState('');
  const [controlPlaneHost, setControlPlaneHost] = useState('');
  const [displayCurrency, setDisplayCurrency] = useState<DisplayCurrency>('USD');
  const [exchangeRateToUsd, setExchangeRateToUsd] = useState('1');

  // Workstation Access (Phase 1 static key kill-switch) form state
  const [allowPhase1StaticKeys, setAllowPhase1StaticKeys] = useState(
    capabilities?.allowPhase1StaticKeys ?? true,
  );
  const [confirmRevokePhase1, setConfirmRevokePhase1] = useState(false);
  const [closeConfirmText, setCloseConfirmText] = useState('');
  const [revokingPhase1, setRevokingPhase1] = useState(false);
  const [activePhase1Count, setActivePhase1Count] = useState<number>(
    capabilities?.activePhase1KeyCount ?? 0,
  );
  const [minClientVersion, setMinClientVersion] = useState('');
  const [savingMinClientVersion, setSavingMinClientVersion] = useState(false);

  // Telemetry & Alerts form state
  const [seatPriceUsd, setSeatPriceUsd] = useState('');
  const [cacheTargetPct, setCacheTargetPct] = useState('70');
  const [runawayHourlyUsd, setRunawayHourlyUsd] = useState('15');
  const [runawayHourlyReq, setRunawayHourlyReq] = useState('30');
  const [topupAutoApproveMaxUsd, setTopupAutoApproveMaxUsd] = useState('');
  const [topupBuAdminThresholdUsd, setTopupBuAdminThresholdUsd] = useState('');
  const [topupOrgAdminThresholdUsd, setTopupOrgAdminThresholdUsd] = useState('');
  const [slackWebhookUrl, setSlackWebhookUrl] = useState('');
  const [teamsWebhookUrl, setTeamsWebhookUrl] = useState('');
  const [alertEmailsRaw, setAlertEmailsRaw] = useState('');
  const [bqBillingExportTable, setBqBillingExportTable] = useState('');
  const [bqAgyVertexDirectTable, setBqAgyVertexDirectTable] = useState('');
  const [bqAgyVertexAuditTable, setBqAgyVertexAuditTable] = useState('');
  const [testingWebhook, setTestingWebhook] = useState<'slack' | 'teams' | null>(null);
  const [webhookTestMsg, setWebhookTestMsg] = useState<
    Partial<Record<'slack' | 'teams', { ok: boolean; message: string }>>
  >({});
  const [sendingTestEmail, setSendingTestEmail] = useState(false);
  const [testEmailResult, setTestEmailResult] = useState<Pick<
    TestEmailResponse,
    'ok' | 'message' | 'recipients'
  > | null>(null);
  const [testingSource, setTestingSource] = useState<ConcreteTelemetrySourceId | null>(null);
  const [sourceTestResults, setSourceTestResults] = useState<
    Partial<Record<ConcreteTelemetrySourceId, TestTelemetrySourceResponse>>
  >({});
  const [copiedSinkCmd, setCopiedSinkCmd] = useState(false);

  // Workstream 6C: Tenant Config Export / Import JSON state
  const [exportingConfig, setExportingConfig] = useState(false);
  const [stagedConfig, setStagedConfig] = useState<TenantConfigExport | null>(null);
  const [stagedConfigName, setStagedConfigName] = useState('');
  const [dryRunResult, setDryRunResult] = useState<TenantConfigImportResponse | null>(null);
  const [previewingImport, setPreviewingImport] = useState(false);
  const [applyingImport, setApplyingImport] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);

  const effectiveAllowPhase1StaticKeys = embeddedWorkstation
    ? embeddedWorkstation.allowPhase1StaticKeys
    : allowPhase1StaticKeys;
  const setEffectiveAllowPhase1StaticKeys = embeddedWorkstation
    ? embeddedWorkstation.onChangeAllowPhase1StaticKeys
    : setAllowPhase1StaticKeys;
  const effectiveCloseConfirmText = embeddedWorkstation
    ? embeddedWorkstation.closeConfirmText
    : closeConfirmText;
  const setEffectiveCloseConfirmText = embeddedWorkstation
    ? embeddedWorkstation.onChangeCloseConfirmText
    : setCloseConfirmText;

  const hydrateFromSettings = useCallback((s: OpsSettings) => {
    setModelArmorMode(s.modelArmorMode);
    setModelArmorTemplateId(s.modelArmorTemplateId);
    setFailClosedOnRedisError(s.failClosedOnRedisError);
    setAutoDowngradeEnabled(s.autoDowngradeEnabled);
    setAllowManagedVaultApiKeys(s.allowManagedVaultApiKeys ?? true);
    setAllowPhase1StaticKeys(s.allowPhase1StaticKeys ?? true);
    setDefaultUserMonthlyUsd(String(s.defaultUserMonthlyUsdLimit ?? 200));
    setDefaultUserDailyUsd(
      s.defaultUserDailyUsdLimit !== null && s.defaultUserDailyUsdLimit !== undefined
        ? String(s.defaultUserDailyUsdLimit)
        : '',
    );
    setSeatPriceUsd(savedSeatPrice(s));
    setCacheTargetPct(String(s.cacheTargetPct ?? 70));
    setRunawayHourlyUsd(String(s.runawayHourlyUsdThreshold ?? 15));
    setRunawayHourlyReq(String(s.runawayHourlyReqThreshold ?? 30));
    setTopupAutoApproveMaxUsd(
      s.topupAutoApproveMaxUsd !== null && s.topupAutoApproveMaxUsd !== undefined
        ? String(s.topupAutoApproveMaxUsd)
        : '',
    );
    setTopupBuAdminThresholdUsd(
      s.topupBuAdminThresholdUsd !== null && s.topupBuAdminThresholdUsd !== undefined
        ? String(s.topupBuAdminThresholdUsd)
        : '',
    );
    setTopupOrgAdminThresholdUsd(
      s.topupOrgAdminThresholdUsd !== null && s.topupOrgAdminThresholdUsd !== undefined
        ? String(s.topupOrgAdminThresholdUsd)
        : '',
    );
    setMinClientVersion(s.minClientVersion ?? '');
    setSlackWebhookUrl(s.slackWebhookUrl ?? '');
    setTeamsWebhookUrl(s.teamsWebhookUrl ?? '');
    setAlertEmailsRaw(s.alertEmailRecipients.join(', '));
    setGatewayPublicHost(s.gatewayPublicHost);
    setControlPlaneHost(s.controlPlaneHost);
    setDefaultResetTimezone(s.defaultResetTimezone);
    setBillingCycleStartDay(String(s.billingCycleStartDay ?? 1));
    setDisplayCurrency(s.displayCurrency ?? 'USD');
    setExchangeRateToUsd(String(s.exchangeRateToUsd ?? 1));
    setBqBillingExportTable(s.bqBillingExportTable ?? '');
    setBqAgyVertexDirectTable(s.bqAgyVertexDirectTable ?? '');
    setBqAgyVertexAuditTable(s.bqAgyVertexAuditTable ?? '');
  }, []);

  const loadStandaloneSettings = useCallback(async () => {
    if (isControlled) return;
    setLoading(true);
    setError(null);
    try {
      const s = await getOpsSettings();
      setInternalSettings(s);
      hydrateFromSettings(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Ops settings');
    } finally {
      setLoading(false);
    }
  }, [isControlled, hydrateFromSettings]);

  useEffect(() => {
    if (!isControlled) {
      void loadStandaloneSettings();
    }
  }, [isControlled, loadStandaloneSettings]);

  useEffect(() => {
    if (isControlled && externalSettings) {
      hydrateFromSettings(externalSettings);
    }
  }, [isControlled, externalSettings, hydrateFromSettings]);

  useEffect(() => {
    if (capabilities?.activePhase1KeyCount !== undefined) {
      setActivePhase1Count(capabilities.activePhase1KeyCount);
    }
  }, [capabilities?.activePhase1KeyCount]);

  function applySettingsUpdate(updated: OpsSettings) {
    if (!isControlled) {
      setInternalSettings(updated);
    }
    hydrateFromSettings(updated);
    setActiveDisplayCurrency(updated.displayCurrency, updated.exchangeRateToUsd);
    onSettingsSaved?.(updated);
    onRefreshCapabilities?.();
  }

  async function handleStaleSettingsConflict() {
    pushToast({
      variant: 'warning',
      title: 'Settings changed in another panel',
      description: 'Reloaded the latest saved values so your edits do not overwrite another change. Review and save again.',
    });
    if (onReloadSettings) {
      await onReloadSettings();
    } else {
      await loadStandaloneSettings();
    }
  }

  function requestConfirm(req: ImpactConfirmationRequest) {
    if (onRequestConfirmation) {
      onRequestConfirmation(req);
    } else {
      req.onConfirm();
    }
  }

  function handleCurrencyChange(nextCurrency: DisplayCurrency) {
    setDisplayCurrency(nextCurrency);
    if (nextCurrency === 'USD') {
      setExchangeRateToUsd('1');
      return;
    }
    const currentRate = Number(exchangeRateToUsd);
    const preset = CURRENCY_OPTIONS.find((c) => c.code === nextCurrency);
    if (!Number.isFinite(currentRate) || currentRate <= 0 || currentRate === 1) {
      setExchangeRateToUsd(String(preset?.defaultRate ?? 1));
    }
  }

  function handleModelArmorSelect(nextMode: ModelArmorMode) {
    if (readOnly) return;
    if (nextMode === 'disabled' && modelArmorMode !== 'disabled') {
      requestConfirm({
        title: 'Disable Model Armor & SDP?',
        description:
          'Prompt injection defense and Sensitive Data Protection (PII/secret masking) will be bypassed globally across the gateway until re-enabled.',
        confirmLabel: 'Disable Model Armor',
        tone: 'danger',
        onConfirm: () => setModelArmorMode('disabled'),
      });
      return;
    }
    setModelArmorMode(nextMode);
  }

  function handlePhase1Toggle(nextChecked: boolean) {
    if (readOnly) return;
    if (nextChecked && !effectiveAllowPhase1StaticKeys) {
      requestConfirm({
        title: 'Open Phase 1 Static Virtual Keys?',
        description:
          'Developers will be allowed to mint static virtual keys from My Workspace. Keep Phase 1 disabled for hardened mTLS / Zero-Exposure Broker production.',
        confirmLabel: 'Open Phase 1 Keys',
        tone: 'alert',
        onConfirm: () => setEffectiveAllowPhase1StaticKeys(true),
      });
      return;
    }
    setEffectiveAllowPhase1StaticKeys(nextChecked);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly || !settings) return;

    if (activeSubTab === 'workstation') {
      const closingPhase1WithoutMtls =
        (settings.allowPhase1StaticKeys ?? true) &&
        !effectiveAllowPhase1StaticKeys &&
        capabilities?.mtlsEnabled === false;
      if (closingPhase1WithoutMtls && effectiveCloseConfirmText.trim().toUpperCase() !== 'CLOSE') {
        pushToast({
          variant: 'warning',
          title: 'Type CLOSE to confirm',
          description:
            'mTLS workstation certificate proxy is not enabled yet. Type CLOSE in the confirmation field before closing Phase 1.',
        });
        return;
      }
    }

    setSaving(true);
    try {
      const expectedUpdatedAt = settings.updatedAt;
      let updated: OpsSettings;

      if (activeSubTab === 'workstation') {
        updated = await updateOpsSettings({
          allowPhase1StaticKeys: effectiveAllowPhase1StaticKeys,
          minClientVersion: minClientVersion.trim() || null,
          expectedUpdatedAt,
        });
        setEffectiveCloseConfirmText('');
      } else if (activeSubTab === 'telemetry') {
        const recipients = alertEmailsRaw
          .split(/[,\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const parsedSeatPrice = seatPriceUsd.trim() === '' ? 0 : Number(seatPriceUsd);
        const parsedCacheTarget = Number(cacheTargetPct);
        const parsedRunawayUsd = Number(runawayHourlyUsd);
        const parsedRunawayReq = Number(runawayHourlyReq);
        const parsedTopupAuto =
          topupAutoApproveMaxUsd.trim() !== '' ? Number(topupAutoApproveMaxUsd) : null;
        const parsedTopupBu =
          topupBuAdminThresholdUsd.trim() !== '' ? Number(topupBuAdminThresholdUsd) : null;
        const parsedTopupOrg =
          topupOrgAdminThresholdUsd.trim() !== '' ? Number(topupOrgAdminThresholdUsd) : null;

        if (
          (parsedTopupAuto !== null && (!Number.isFinite(parsedTopupAuto) || parsedTopupAuto < 0)) ||
          (parsedTopupBu !== null && (!Number.isFinite(parsedTopupBu) || parsedTopupBu < 0)) ||
          (parsedTopupOrg !== null && (!Number.isFinite(parsedTopupOrg) || parsedTopupOrg < 0))
        ) {
          pushToast({
            variant: 'error',
            title: 'Invalid top-up approval threshold',
            description: 'Top-up policy ceilings must be non-negative USD values (or blank).',
          });
          setSaving(false);
          return;
        }

        if (!Number.isFinite(parsedSeatPrice) || parsedSeatPrice < 0 || parsedSeatPrice > 1000) {
          pushToast({
            variant: 'error',
            title: 'Check the seat price',
            description: 'Enter an amount from $1 to $1,000, or leave it blank to hide the comparison.',
          });
          setSaving(false);
          return;
        }

        updated = await updateOpsSettings({
          // Only a price an admin typed in counts as confirmed. Blank removes it and hides the comparison.
          seatBenchmarkUsdPerUser: parsedSeatPrice,
          seatPriceConfirmed: parsedSeatPrice > 0,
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
          topupAutoApproveMaxUsd: parsedTopupAuto,
          topupBuAdminThresholdUsd: parsedTopupBu,
          topupOrgAdminThresholdUsd: parsedTopupOrg,
          slackWebhookUrl: slackWebhookUrl.trim() || null,
          teamsWebhookUrl: teamsWebhookUrl.trim() || null,
          alertEmailRecipients: recipients,
          bqBillingExportTable: bqBillingExportTable.trim() || null,
          bqAgyVertexDirectTable: bqAgyVertexDirectTable.trim() || null,
          bqAgyVertexAuditTable: bqAgyVertexAuditTable.trim() || null,
          expectedUpdatedAt,
        });
      } else {
        const parsedDefaultMonthly = Number(defaultUserMonthlyUsd);
        const parsedDefaultDaily =
          defaultUserDailyUsd.trim() !== '' ? Number(defaultUserDailyUsd) : null;
        const parsedExchangeRate =
          displayCurrency === 'USD'
            ? 1
            : Number(exchangeRateToUsd);
        if (!Number.isFinite(parsedExchangeRate) || parsedExchangeRate <= 0) {
          pushToast({
            variant: 'error',
            title: 'Invalid exchange rate',
            description: 'Enter a positive exchange rate (units per 1 USD).',
          });
          setSaving(false);
          return;
        }

        const parsedCycleDay = Math.max(
          1,
          Math.min(28, Math.round(Number(billingCycleStartDay) || 1)),
        );

        updated = await updateOpsSettings({
          modelArmorMode,
          modelArmorTemplateId: modelArmorTemplateId.trim(),
          failClosedOnRedisError,
          autoDowngradeEnabled,
          allowManagedVaultApiKeys,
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
          gatewayPublicHost: gatewayPublicHost.trim(),
          controlPlaneHost: controlPlaneHost.trim(),
          defaultResetTimezone: defaultResetTimezone.trim() || 'UTC',
          billingCycleStartDay: parsedCycleDay,
          displayCurrency,
          exchangeRateToUsd: parsedExchangeRate,
          expectedUpdatedAt,
        });
      }

      applySettingsUpdate(updated);
      pushToast({
        variant: 'success',
        title:
          activeSubTab === 'workstation'
            ? 'Workstation authentication policy saved'
            : activeSubTab === 'telemetry'
              ? 'Telemetry & alert settings saved'
              : 'Guardrails & display settings saved',
        description: 'Takes effect within 15 seconds.',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleStaleSettingsConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Save failed',
          description: err instanceof Error ? err.message : 'Unable to save settings',
        });
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveMinClientVersionInline() {
    if (readOnly || !settings) return;
    setSavingMinClientVersion(true);
    try {
      const updated = await updateOpsSettings({
        minClientVersion: minClientVersion.trim() || null,
        expectedUpdatedAt: settings.updatedAt,
      });
      applySettingsUpdate(updated);
      pushToast({
        variant: 'success',
        title: updated.minClientVersion
          ? `Minimum client version set to v${updated.minClientVersion}`
          : 'Minimum client version check disabled',
        description: 'Synced live to Control Plane & Gateway enforcement settings.',
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        await handleStaleSettingsConflict();
      } else {
        pushToast({
          variant: 'error',
          title: 'Failed to save minimum client version',
          description: err instanceof Error ? err.message : 'Unable to save setting',
        });
      }
    } finally {
      setSavingMinClientVersion(false);
    }
  }

  async function handleTestWebhook(channel: 'slack' | 'teams') {
    if (readOnly) return;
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

  async function handleSendTestEmail() {
    if (readOnly) return;
    setSendingTestEmail(true);
    setTestEmailResult(null);
    try {
      const res = await sendTestEmail();
      setTestEmailResult({ ok: res.ok, message: res.message, recipients: res.recipients ?? [] });
    } catch (err) {
      setTestEmailResult({
        ok: false,
        message: err instanceof Error ? err.message : 'The test email could not be sent.',
        recipients: [],
      });
    } finally {
      setSendingTestEmail(false);
    }
  }

  async function handleRevokeAllPhase1Keys() {
    if (readOnly) return;
    setRevokingPhase1(true);
    try {
      const res = await revokePhase1Keys({ disablePhase1: true });
      setEffectiveAllowPhase1StaticKeys(res.allowPhase1StaticKeys);
      setActivePhase1Count(0);
      setConfirmRevokePhase1(false);
      setEffectiveCloseConfirmText('');
      if (onReloadSettings) {
        await onReloadSettings();
      } else {
        await loadStandaloneSettings();
      }
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Phase 1 static keys closed',
        description: `Revoked ${pluralize(res.revokedCount, 'active Phase 1 key')} and locked Gateway to enterprise workstation authentication.`,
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

  async function handleTestTelemetrySource(
    src: ConcreteTelemetrySourceId,
    tableFqn?: string,
  ) {
    if (readOnly) return;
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

  async function handleExportTenantConfig() {
    if (readOnly) return;
    setExportingConfig(true);
    try {
      const exported = await exportTenantConfig();
      const dateSlug = new Date().toISOString().slice(0, 10);
      triggerJsonDownload(`agy-tenant-config-${dateSlug}.json`, exported);
      pushToast({
        variant: 'success',
        title: 'Tenant configuration exported',
        description: `Downloaded sanitized JSON (${exported.organizations.length} org, ${exported.businessUnits.length} BUs, ${exported.teams.length} teams, ${exported.models.length} models). Secrets and webhooks are omitted.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Unable to export tenant configuration',
      });
    } finally {
      setExportingConfig(false);
    }
  }

  async function handleImportFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    setDryRunResult(null);
    setPreviewingImport(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as TenantConfigExport;
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Selected file is not a valid JSON object');
      }
      setStagedConfig(parsed);
      setStagedConfigName(file.name);
      const preview = await importTenantConfig(parsed, true);
      setDryRunResult(preview);
    } catch (err) {
      setStagedConfig(null);
      setStagedConfigName('');
      setDryRunResult(null);
      const msg = err instanceof Error ? err.message : 'Unable to parse or validate tenant config JSON';
      setImportError(msg);
      pushToast({
        variant: 'error',
        title: 'Config dry-run failed',
        description: msg,
      });
    } finally {
      setPreviewingImport(false);
      if (importFileInputRef.current) {
        importFileInputRef.current.value = '';
      }
    }
  }

  async function handleApplyTenantImport() {
    if (readOnly || !stagedConfig) return;
    setApplyingImport(true);
    setImportError(null);
    try {
      const result = await importTenantConfig(stagedConfig, false);
      setStagedConfig(null);
      setStagedConfigName('');
      setDryRunResult(null);
      if (onReloadSettings) {
        await onReloadSettings();
      } else {
        await loadStandaloneSettings();
      }
      onRefreshCapabilities?.();
      pushToast({
        variant: 'success',
        title: 'Tenant configuration imported',
        description: `Upserted ${result.summary.organizationsUpserted} org, ${result.summary.businessUnitsUpserted} BUs, ${result.summary.teamsUpserted} teams, ${result.summary.policiesUpserted} policies, and ${result.summary.modelsUpserted} models.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to import tenant configuration';
      setImportError(msg);
      pushToast({
        variant: 'error',
        title: 'Import failed',
        description: msg,
      });
    } finally {
      setApplyingImport(false);
    }
  }

  async function handleResetWizardClick() {
    if (!onResetOnboarding || readOnly) return;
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

  if (activeSubTab === 'distribution') {
    return null;
  }

  if (loading && !settings) return <LoadingLedger rows={6} />;
  if (error && !settings) {
    return <ErrorBanner message={error} onRetry={() => void loadStandaloneSettings()} />;
  }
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
    !readOnly &&
    Boolean(onOpenOnboarding) &&
    (isOrgAdmin || capabilities?.authMode === 'dev_open');

  const needsMtlsCloseGate = capabilities?.mtlsEnabled === false;
  const deployedRetentionDays =
    capabilities?.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays;
  const parsedPreviewRate =
    displayCurrency === 'USD'
      ? 1
      : Number.isFinite(Number(exchangeRateToUsd)) && Number(exchangeRateToUsd) > 0
        ? Number(exchangeRateToUsd)
        : 1;

  const minClientVersionDirty = Boolean(
    settings && minClientVersion.trim() !== (settings.minClientVersion ?? ''),
  );

  const alertEmailsDirty = alertEmailsRaw.trim() !== settings.alertEmailRecipients.join(', ');
  const emailStatus = describeEmailStatus(capabilities?.emailTransport);

  const isDirty = Boolean(
    settings &&
      (activeSubTab === 'workstation'
        ? effectiveAllowPhase1StaticKeys !== (settings.allowPhase1StaticKeys ?? true) ||
          minClientVersionDirty
        : activeSubTab === 'telemetry'
          ? seatPriceUsd.trim() !== savedSeatPrice(settings) ||
            cacheTargetPct !== String(settings.cacheTargetPct ?? 70) ||
            runawayHourlyUsd !== String(settings.runawayHourlyUsdThreshold ?? 15) ||
            runawayHourlyReq !== String(settings.runawayHourlyReqThreshold ?? 30) ||
            topupAutoApproveMaxUsd !==
              (settings.topupAutoApproveMaxUsd !== null &&
              settings.topupAutoApproveMaxUsd !== undefined
                ? String(settings.topupAutoApproveMaxUsd)
                : '') ||
            topupBuAdminThresholdUsd !==
              (settings.topupBuAdminThresholdUsd !== null &&
              settings.topupBuAdminThresholdUsd !== undefined
                ? String(settings.topupBuAdminThresholdUsd)
                : '') ||
            topupOrgAdminThresholdUsd !==
              (settings.topupOrgAdminThresholdUsd !== null &&
              settings.topupOrgAdminThresholdUsd !== undefined
                ? String(settings.topupOrgAdminThresholdUsd)
                : '') ||
            slackWebhookUrl.trim() !== (settings.slackWebhookUrl ?? '') ||
            teamsWebhookUrl.trim() !== (settings.teamsWebhookUrl ?? '') ||
            alertEmailsDirty ||
            bqBillingExportTable.trim() !== (settings.bqBillingExportTable ?? '') ||
            bqAgyVertexDirectTable.trim() !== (settings.bqAgyVertexDirectTable ?? '') ||
            bqAgyVertexAuditTable.trim() !== (settings.bqAgyVertexAuditTable ?? '')
          : modelArmorMode !== settings.modelArmorMode ||
            modelArmorTemplateId.trim() !== settings.modelArmorTemplateId ||
            failClosedOnRedisError !== settings.failClosedOnRedisError ||
            autoDowngradeEnabled !== settings.autoDowngradeEnabled ||
            allowManagedVaultApiKeys !== (settings.allowManagedVaultApiKeys ?? true) ||
            defaultUserMonthlyUsd !== String(settings.defaultUserMonthlyUsdLimit ?? 200) ||
            defaultUserDailyUsd !==
              (settings.defaultUserDailyUsdLimit !== null &&
              settings.defaultUserDailyUsdLimit !== undefined
                ? String(settings.defaultUserDailyUsdLimit)
                : '') ||
            gatewayPublicHost.trim() !== settings.gatewayPublicHost ||
            controlPlaneHost.trim() !== settings.controlPlaneHost ||
            defaultResetTimezone !== settings.defaultResetTimezone ||
            billingCycleStartDay !== String(settings.billingCycleStartDay ?? 1) ||
            displayCurrency !== (settings.displayCurrency ?? 'USD') ||
            exchangeRateToUsd !== String(settings.exchangeRateToUsd ?? 1)),
  );

  const sinkProject = capabilities?.gcpProjectId || '<YOUR_GCP_PROJECT_ID>';
  const vertexAuditSinkCommand = `gcloud logging sinks create agy-vertex-payg-direct-sink \\
  bigquery.googleapis.com/projects/${sinkProject}/datasets/ag_finops \\
  --project=${sinkProject} \\
  --use-partitioned-tables \\
  --log-filter='protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.methodName:("GenerateContent" OR "RawPredict") AND NOT protoPayload.authenticationInfo.principalEmail:"agy-gateway-sa"'`;

  const workstationSection = (
    <section
      data-testid="ops-workstation-auth-policy"
      className="ledger-surface space-y-4 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
        <div>
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-accent" />
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Phase 1 Static Keys &amp; mTLS Posture
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-ink-secondary">
            Keep Phase 1 static keys open strictly for pilot testing, then close them before
            production rollout with Zero-Exposure Broker or corporate mTLS certificates.
          </p>
        </div>
        <StatusTag
          label={effectiveAllowPhase1StaticKeys ? 'PHASE 1 · TESTING OPEN' : 'PRODUCTION HARDENED'}
          tone={effectiveAllowPhase1StaticKeys ? 'alert' : 'healthy'}
          mono
        />
      </div>

      <div className="space-y-3">
        <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-paper p-3.5">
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
              When OFF, developers cannot mint static keys in My Workspace and live Phase 1 keys
              are blocked at the Gateway. Zero-Exposure DPoP broker and mTLS certificates remain
              unaffected.
            </p>
          </div>
          <button
            type="button"
            id="ops-allow-phase1-toggle"
            data-testid="ops-allow-phase1-toggle"
            role="switch"
            aria-checked={effectiveAllowPhase1StaticKeys}
            aria-label="Allow Phase 1 Static Virtual Keys"
            disabled={readOnly}
            onClick={() => handlePhase1Toggle(!effectiveAllowPhase1StaticKeys)}
            className={cn(
              'relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 focus-visible:ring-offset-1 disabled:opacity-50',
              effectiveAllowPhase1StaticKeys
                ? 'border-plot bg-plot'
                : 'border-border-strong bg-well',
            )}
          >
            <span
              className={cn(
                'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                effectiveAllowPhase1StaticKeys ? 'translate-x-4.5' : 'translate-x-0.5',
              )}
            />
          </button>
        </div>

        {!readOnly &&
        needsMtlsCloseGate &&
        ((!effectiveAllowPhase1StaticKeys && (settings.allowPhase1StaticKeys ?? true)) ||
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
                  Ensure Zero-Exposure Broker devices are enrolled or mTLS is enabled before
                  closing Phase 1 keys. Type{' '}
                  <code className="font-mono-tabular font-semibold text-ink-primary">CLOSE</code>{' '}
                  below to confirm.
                </p>
              </div>
            </div>
            <label htmlFor="ops-phase1-close-confirm" className="sr-only">
              Type CLOSE to confirm disabling Phase 1 static virtual keys
            </label>
            <input
              id="ops-phase1-close-confirm"
              type="text"
              aria-label="Type CLOSE to confirm disabling Phase 1 static virtual keys"
              placeholder="Type CLOSE to confirm"
              value={effectiveCloseConfirmText}
              onChange={(e) => setEffectiveCloseConfirmText(e.target.value)}
              className="ledger-input max-w-[220px] font-mono-tabular text-xs"
            />
          </div>
        ) : null}

        {/* Minimum Client Version Floor (`minClientVersion`) */}
        <div
          data-testid="ops-min-client-version-card"
          className="space-y-2 rounded-lg border border-border bg-paper p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="ops-min-client-version" className="text-xs font-semibold text-ink-primary">
              Minimum Client Version (<code className="font-mono-tabular">minClientVersion</code>)
            </label>
            {settings.minClientVersion ? (
              <StatusTag label={`≥ v${settings.minClientVersion}`} tone="cobalt" mono />
            ) : (
              <StatusTag label="ANY VERSION" tone="neutral" mono />
            )}
          </div>
          <div className="flex gap-2">
            <input
              id="ops-min-client-version"
              data-testid="ops-min-client-version"
              type="text"
              maxLength={64}
              disabled={readOnly}
              placeholder="e.g. 1.2.0 (leave blank to allow all)"
              value={minClientVersion}
              onChange={(e) => setMinClientVersion(e.target.value)}
              className="ledger-input font-mono-tabular text-xs"
            />
            {embeddedWorkstation && !readOnly && minClientVersionDirty ? (
              <button
                type="button"
                id="btn-save-min-client-version"
                data-testid="btn-save-min-client-version"
                disabled={savingMinClientVersion}
                onClick={() => void handleSaveMinClientVersionInline()}
                className="ledger-btn-primary shrink-0 px-3 text-xs"
              >
                {savingMinClientVersion ? 'Saving…' : 'Save'}
              </button>
            ) : null}
          </div>
          <p className="text-[11px] leading-relaxed text-ink-secondary">
            Enforces a minimum semver for <code className="font-mono-tabular">agy-connect</code>{' '}
            and Antigravity desktop clients. Older clients receive upgrade guidance before renewal.
          </p>
        </div>

        {/* Preline Admin Danger Zone Row: Close Phase 1 & Revoke Keys */}
        <div
          data-testid="ops-phase1-danger-zone"
          className="space-y-3 rounded-xl border border-status-blocked-border bg-status-blocked-bg/20 p-4 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-status-blocked-border/60 pb-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-status-blocked">
              Danger Zone
            </span>
            <span className="font-mono-tabular text-[11px] text-mid">
              Active Phase 1 Keys:{' '}
              <strong className="font-semibold text-ink">{activePhase1Count}</strong>
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 text-status-blocked" aria-hidden="true" />
                <span className="font-semibold text-ink">
                  Close Phase 1 &amp; Revoke Static Keys
                </span>
              </div>
              <div className="flex items-center gap-2 text-[11px] text-mid">
                <ShieldCheck className="h-3.5 w-3.5 text-mid" aria-hidden="true" />
                <span>
                  mTLS Proxy Posture:{' '}
                  <span className="font-mono-tabular font-medium text-ink">
                    {capabilities?.mtlsEnabled
                      ? 'Enabled (ALB TrustConfig)'
                      : 'Not Enabled (Use Zero-Exposure Broker)'}
                  </span>
                </span>
              </div>
            </div>

            {!readOnly ? (
              !confirmRevokePhase1 ? (
                <button
                  type="button"
                  id="btn-revoke-phase1-keys"
                  data-testid="btn-revoke-phase1-keys"
                  aria-label="Close Phase 1 and revoke all active static keys"
                  disabled={
                    revokingPhase1 || (!effectiveAllowPhase1StaticKeys && activePhase1Count === 0)
                  }
                  onClick={() => setConfirmRevokePhase1(true)}
                  className="ledger-btn-danger px-3 py-1.5 text-xs"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Close Phase 1 &amp; Revoke Keys
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={revokingPhase1}
                    onClick={() => {
                      setConfirmRevokePhase1(false);
                      setEffectiveCloseConfirmText('');
                    }}
                    className="ledger-btn-secondary px-2.5 py-1.5 text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    id="btn-confirm-revoke-phase1"
                    data-testid="btn-confirm-revoke-phase1"
                    aria-label="Confirm revoking all Phase 1 static virtual keys"
                    disabled={
                      revokingPhase1 ||
                      (needsMtlsCloseGate &&
                        effectiveCloseConfirmText.trim().toUpperCase() !== 'CLOSE')
                    }
                    onClick={() => void handleRevokeAllPhase1Keys()}
                    className="rounded-lg bg-status-blocked px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {revokingPhase1 ? 'Revoking…' : 'Confirm Revoke All'}
                  </button>
                </div>
              )
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );

  if (activeSubTab === 'workstation' && embeddedWorkstation) {
    return (
      <div className="space-y-5" data-testid="ops-settings-page">
        {workstationSection}
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="ops-settings-page">
      {showWizardCard && activeSubTab === 'guardrails' ? (
        onboardingCompleted ? (
          <section
            data-testid="ops-setup-wizard-card"
            className="preline-card flex flex-wrap items-center justify-between gap-3 bg-card px-4 py-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
              <span className="text-xs font-medium text-ink">
                First-Time Setup:{' '}
                <span className="font-semibold text-positive">Completed</span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                id="btn-ops-open-wizard"
                data-testid="btn-ops-open-wizard"
                aria-label="Open first-time setup wizard"
                onClick={() => onOpenOnboarding?.()}
                className="ledger-btn-secondary h-7 px-2.5 text-xs"
              >
                Open Setup Wizard
              </button>
              {onResetOnboarding ? (
                <button
                  type="button"
                  id="btn-ops-reset-wizard"
                  data-testid="btn-ops-reset-wizard"
                  aria-label="Reset setup wizard status"
                  disabled={resettingWizard}
                  onClick={() => void handleResetWizardClick()}
                  className="ledger-btn-danger h-7 px-2.5 text-xs"
                >
                  <RotateCcw
                    className={`h-3 w-3 ${resettingWizard ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  {resettingWizard ? 'Resetting…' : 'Reset Setup'}
                </button>
              ) : null}
            </div>
          </section>
        ) : (
          <section
            data-testid="ops-setup-wizard-card"
            className="preline-card flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/40 p-4"
          >
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-card text-plot">
                <Sparkles className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[14px] font-semibold text-ink">
                    First-Time Setup Wizard
                  </h2>
                  <StatusTag label="INCOMPLETE" tone="alert" mono />
                </div>
                <p className="mt-0.5 text-xs text-mid">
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
                aria-label="Open first-time setup wizard"
                onClick={() => onOpenOnboarding?.()}
                className="ledger-btn-primary text-xs"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Open Setup Wizard
              </button>
              {onResetOnboarding ? (
                <button
                  type="button"
                  id="btn-ops-reset-wizard"
                  data-testid="btn-ops-reset-wizard"
                  aria-label="Reset and restart first-time setup wizard"
                  disabled={resettingWizard}
                  onClick={() => void handleResetWizardClick()}
                  className="ledger-btn-danger text-xs"
                >
                  <RotateCcw
                    className={`h-3.5 w-3.5 ${resettingWizard ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  {resettingWizard ? 'Resetting…' : 'Reset Setup'}
                </button>
              ) : null}
            </div>
          </section>
        )
      ) : null}

      <form onSubmit={handleSave} className="space-y-5">
        {/* ================================================================ */}
        {/* SUB-TAB 1: GUARDRAILS & MODELS                                   */}
        {/* ================================================================ */}
        {activeSubTab === 'guardrails' ? (
          <>
            {/* Model Armor Guardrail */}
            <section className="ledger-surface space-y-4 p-5">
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
                      role="radio"
                      aria-checked={selected}
                      disabled={readOnly}
                      onClick={() => handleModelArmorSelect(opt.id)}
                      className={`rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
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
                <label htmlFor="ops-armor-template" className="ledger-label">
                  Model Armor Template ID
                </label>
                <input
                  id="ops-armor-template"
                  type="text"
                  required
                  disabled={readOnly}
                  value={modelArmorTemplateId}
                  onChange={(e) => setModelArmorTemplateId(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
            </section>

            {/* Emergency Circuit Breakers */}
            <section className="ledger-surface space-y-4 p-5">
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
                      Reject requests (HTTP 503) if Memorystore Redis cannot confirm budget
                      headroom.
                    </p>
                  </div>
                  <button
                    type="button"
                    id="toggle-fail-closed"
                    data-testid="toggle-fail-closed"
                    role="switch"
                    aria-checked={failClosedOnRedisError}
                    aria-label="Fail-Closed on Redis Outage"
                    disabled={readOnly}
                    onClick={() => setFailClosedOnRedisError((v) => !v)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 focus-visible:ring-offset-1 disabled:opacity-50 ${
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
                      Automatically rewrite Pro &amp; Frontier traffic to Gemini 4 Hydrogen between
                      90% and 100% budget utilization.
                    </p>
                  </div>
                  <button
                    type="button"
                    id="toggle-auto-downgrade"
                    data-testid="toggle-auto-downgrade"
                    role="switch"
                    aria-checked={autoDowngradeEnabled}
                    aria-label="Enable 90% Auto-Downgrade to Gemini 4 Hydrogen"
                    disabled={readOnly}
                    onClick={() => setAutoDowngradeEnabled((v) => !v)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 focus-visible:ring-offset-1 disabled:opacity-50 ${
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

            {/* External Model Credential Vault Policy */}
            <section
              data-testid="ops-external-vault-policy-card"
              className="ledger-surface space-y-4 p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-plot" strokeWidth={1.75} />
                    <h2 className="text-[14.5px] font-semibold text-ink-primary">
                      External Model Credential Vault Policy
                    </h2>
                  </div>
                  <p className="mt-0.5 text-xs text-ink-secondary">
                    Control how third-party external model API keys are stored. Keyless GCP Vertex
                    AI ADC models are unaffected.
                  </p>
                </div>
                <StatusTag
                  label={
                    allowManagedVaultApiKeys ? 'SECRET MANAGER + VAULT' : 'SECRET MANAGER ONLY'
                  }
                  tone={allowManagedVaultApiKeys ? 'cobalt' : 'healthy'}
                  mono
                />
              </div>

              <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-paper p-3.5">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Lock className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
                    <p className="text-xs font-semibold text-ink-primary">
                      Allow Managed Encrypted Vault for External Model API Keys
                    </p>
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-ink-secondary">
                    When <strong className="font-semibold text-ink-primary">OFF</strong>, strictly
                    enforces GCP Secret Manager references (
                    <code className="font-mono-tabular text-ink-primary">agy-ext-*</code>) only and
                    blocks direct API key uploads or{' '}
                    <code className="font-mono-tabular text-ink-primary">LITELLM_SALT_KEY</code>{' '}
                    encrypted vault entries. Control Plane PostgreSQL never stores plaintext API
                    keys in either mode.
                  </p>
                </div>
                <button
                  type="button"
                  id="toggle-allow-managed-vault-api-keys"
                  data-testid="toggle-allow-managed-vault-api-keys"
                  role="switch"
                  aria-checked={allowManagedVaultApiKeys}
                  aria-label="Allow Managed Encrypted Vault for External Model API Keys"
                  disabled={readOnly}
                  onClick={() => setAllowManagedVaultApiKeys((v) => !v)}
                  className={cn(
                    'relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 focus-visible:ring-offset-1 disabled:opacity-50',
                    allowManagedVaultApiKeys
                      ? 'border-plot bg-plot'
                      : 'border-border-strong bg-well',
                  )}
                >
                  <span
                    className={cn(
                      'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                      allowManagedVaultApiKeys ? 'translate-x-4.5' : 'translate-x-0.5',
                    )}
                  />
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-muted">
                <span>
                  {allowManagedVaultApiKeys
                    ? 'Both agy-ext-* Secret Manager references and LiteLLM Encrypted Vault keys are permitted.'
                    : 'Strict mode active: only keyless Vertex AI ADC and agy-ext-* Secret Manager references are allowed.'}
                </span>
                {onOpenModels ? (
                  <button
                    type="button"
                    onClick={onOpenModels}
                    className="font-medium text-plot hover:text-blue-5"
                  >
                    Open Models &amp; Credential Vault →
                  </button>
                ) : null}
              </div>
            </section>

            {/* Defaults, Display Currency & Hosts */}
            <section className="ledger-surface space-y-5 p-5">
              <div className="border-b border-border pb-3">
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Defaults, Display Currency &amp; Hosts
                </h2>
                <p className="mt-0.5 text-xs text-ink-secondary">
                  Default developer quotas, reset timezone, executive display currency (canonical
                  accounting remains USD), and public service URLs.
                </p>
              </div>

              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                <div>
                  <label htmlFor="ops-default-user-monthly" className="ledger-label">
                    Default New-User Monthly Cap (USD)
                  </label>
                  <input
                    id="ops-default-user-monthly"
                    type="number"
                    min="0"
                    step="1"
                    disabled={readOnly}
                    value={defaultUserMonthlyUsd}
                    onChange={(e) => setDefaultUserMonthlyUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Applied to new users created via IdP Sync, IAP JIT, or self-enrollment.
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
                    disabled={readOnly}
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
                  <label htmlFor="ops-reset-tz" className="ledger-label">
                    Org-Wide Budget Reset Timezone
                  </label>
                  <input
                    id="ops-reset-tz"
                    type="text"
                    disabled={readOnly}
                    placeholder="UTC"
                    value={defaultResetTimezone}
                    onChange={(e) => setDefaultResetTimezone(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    IANA timezone (e.g. Asia/Bangkok, UTC) synced live to Redis &amp; BigQuery.
                  </p>
                </div>
                <div>
                  <label htmlFor="ops-billing-cycle-start-day" className="ledger-label">
                    Fiscal Billing Cycle Start Day (1–28)
                  </label>
                  <select
                    id="ops-billing-cycle-start-day"
                    data-testid="ops-billing-cycle-start-day"
                    disabled={readOnly}
                    value={billingCycleStartDay}
                    onChange={(e) => setBillingCycleStartDay(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  >
                    {Array.from({ length: 28 }, (_, idx) => idx + 1).map((day) => (
                      <option key={day} value={String(day)}>
                        {day === 1 ? 'Day 1 (Calendar month)' : `Day ${day} of each month`}
                      </option>
                    ))}
                  </select>
                  <p className="ledger-hint">
                    Custom fiscal billing cycle start day for monthly quota resets and FinOps BvA
                    rollups.
                  </p>
                </div>
              </div>

              {/* Workstream 6B: Display Currency Selector & Exchange Rate */}
              <div
                data-testid="ops-display-currency-card"
                className="grid grid-cols-1 items-start gap-x-5 gap-y-4 rounded-xl border border-line bg-paper p-4 md:grid-cols-3"
              >
                <div>
                  <label htmlFor="ops-display-currency" className="ledger-label">
                    Display Currency
                  </label>
                  <select
                    id="ops-display-currency"
                    data-testid="ops-display-currency"
                    disabled={readOnly}
                    value={displayCurrency}
                    onChange={(e) => handleCurrencyChange(e.target.value as DisplayCurrency)}
                    className="ledger-input text-xs"
                  >
                    {CURRENCY_OPTIONS.map((opt) => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <p className="ledger-hint">
                    Formats executive KPIs &amp; leaderboards in local currency with USD tooltips.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-exchange-rate" className="ledger-label">
                    Exchange Rate ({displayCurrency} per 1 USD)
                  </label>
                  <input
                    id="ops-exchange-rate"
                    data-testid="ops-exchange-rate"
                    type="number"
                    min="0.0001"
                    max="100000"
                    step="any"
                    disabled={readOnly || displayCurrency === 'USD'}
                    value={displayCurrency === 'USD' ? '1' : exchangeRateToUsd}
                    onChange={(e) => setExchangeRateToUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    {displayCurrency === 'USD'
                      ? 'Canonical USD billing currency (rate locked to 1.0).'
                      : `Manual planning rate — canonical caps & FOCUS exports stay in USD.`}
                  </p>
                </div>

                <div className="rounded-lg border border-line bg-card px-3.5 py-2.5">
                  <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                    Live Format Preview
                  </span>
                  <p className="mt-1 font-mono-tabular text-[15px] font-semibold text-ink">
                    {formatDisplayCurrency(100, {
                      currency: displayCurrency,
                      rate: parsedPreviewRate,
                    })}
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                    $100.00 USD · rate {parsedPreviewRate}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                <div>
                  <label htmlFor="ops-gateway-host" className="ledger-label">
                    Gateway Public Host
                  </label>
                  <input
                    id="ops-gateway-host"
                    type="text"
                    disabled={readOnly}
                    placeholder="https://agy-gateway.company.example.com"
                    value={gatewayPublicHost}
                    onChange={(e) => setGatewayPublicHost(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Published in MDM admin_settings.json &amp; Developer Portal.
                  </p>
                </div>
                <div>
                  <label htmlFor="ops-control-plane-host" className="ledger-label">
                    Control Plane Host
                  </label>
                  <input
                    id="ops-control-plane-host"
                    type="text"
                    disabled={readOnly}
                    placeholder="https://ai-portal.company.example.com"
                    value={controlPlaneHost}
                    onChange={(e) => setControlPlaneHost(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Used in HTTP 429 top-up links and alerts.</p>
                </div>
              </div>
            </section>
          </>
        ) : null}

        {/* ================================================================ */}
        {/* SUB-TAB 2: WORKSTATION ACCESS (Phase 1 Kill-Switch & mTLS)       */}
        {/* ================================================================ */}
        {activeSubTab === 'workstation' ? workstationSection : null}

        {/* ================================================================ */}
        {/* SUB-TAB 4: TELEMETRY & ALERTS                                    */}
        {/* ================================================================ */}
        {activeSubTab === 'telemetry' ? (
          <>
            {/* Alert Routing & Deployed SOC Retention */}
            <section className="ledger-surface space-y-4 p-5">
              <div className="border-b border-border pb-3">
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Alerts and record keeping
                </h2>
                <p className="mt-0.5 text-xs text-ink-secondary">
                  Where budget alerts go at 70, 85, 90 and 100% of a cap, and how long prompt records
                  are kept.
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
                      disabled={readOnly}
                      placeholder="https://hooks.slack.com/services/T000/B000/XXX"
                      value={slackWebhookUrl}
                      onChange={(e) => setSlackWebhookUrl(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    {!readOnly ? (
                      <button
                        type="button"
                        id="btn-test-slack-webhook"
                        aria-label="Send test Slack webhook notification"
                        disabled={testingWebhook !== null || !slackWebhookUrl.trim()}
                        onClick={() => void handleTestWebhook('slack')}
                        className="ledger-btn-secondary shrink-0 px-3 text-xs"
                      >
                        {testingWebhook === 'slack' ? 'Sending…' : 'Send Test'}
                      </button>
                    ) : null}
                  </div>
                  {webhookTestMsg.slack ? (
                    <p
                      className={`mt-1 text-[11px] ${webhookTestMsg.slack.ok ? 'text-status-healthy' : 'text-status-blocked'}`}
                    >
                      {webhookTestMsg.slack.message}
                    </p>
                  ) : (
                    <p className="ledger-hint">Must be an https address.</p>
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
                      disabled={readOnly}
                      placeholder="https://outlook.office.com/webhook/..."
                      value={teamsWebhookUrl}
                      onChange={(e) => setTeamsWebhookUrl(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    {!readOnly ? (
                      <button
                        type="button"
                        id="btn-test-teams-webhook"
                        aria-label="Send test Microsoft Teams webhook notification"
                        disabled={testingWebhook !== null || !teamsWebhookUrl.trim()}
                        onClick={() => void handleTestWebhook('teams')}
                        className="ledger-btn-secondary shrink-0 px-3 text-xs"
                      >
                        {testingWebhook === 'teams' ? 'Sending…' : 'Send Test'}
                      </button>
                    ) : null}
                  </div>
                  {webhookTestMsg.teams ? (
                    <p
                      className={`mt-1 text-[11px] ${webhookTestMsg.teams.ok ? 'text-status-healthy' : 'text-status-blocked'}`}
                    >
                      {webhookTestMsg.teams.message}
                    </p>
                  ) : (
                    <p className="ledger-hint">Must be an https address.</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                <div data-testid="ops-email-settings">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="ops-emails" className="ledger-label">
                      Alert email recipients
                    </label>
                    {emailStatus ? (
                      <span className="mb-1.5" data-testid="ops-email-status">
                        <StatusTag label={emailStatus.label} tone={emailStatus.tone} />
                      </span>
                    ) : null}
                  </div>
                  <div className="flex gap-2">
                    <input
                      id="ops-emails"
                      type="text"
                      disabled={readOnly}
                      placeholder="finops-alerts@company.example.com, soc-ai@company.example.com"
                      value={alertEmailsRaw}
                      onChange={(e) => {
                        setAlertEmailsRaw(e.target.value);
                        setTestEmailResult(null);
                      }}
                      className="ledger-input font-mono-tabular"
                    />
                    {!readOnly ? (
                      <button
                        type="button"
                        id="btn-send-test-email"
                        data-testid="btn-send-test-email"
                        disabled={sendingTestEmail || alertEmailsDirty}
                        onClick={() => void handleSendTestEmail()}
                        className="ledger-btn-secondary shrink-0 px-3 text-xs"
                      >
                        {sendingTestEmail ? 'Sending…' : 'Send test email'}
                      </button>
                    ) : null}
                  </div>
                  {testEmailResult ? (
                    <p
                      role="status"
                      data-testid="ops-test-email-result"
                      className={cn(
                        'mt-1 text-[11.5px]',
                        testEmailResult.ok ? 'text-status-healthy' : 'text-status-blocked',
                      )}
                    >
                      {testEmailResult.message}
                      {testEmailResult.ok && testEmailResult.recipients.length > 0
                        ? ` Sent to ${testEmailResult.recipients.join(', ')}.`
                        : ''}
                    </p>
                  ) : (
                    <p className="ledger-hint">
                      {!readOnly && alertEmailsDirty
                        ? 'Save your changes first. The test goes to the saved addresses.'
                        : (emailStatus?.hint ?? 'Separate addresses with commas.')}
                    </p>
                  )}
                </div>

                <div
                  data-testid="ops-deployed-soc-retention"
                  className="rounded-lg border border-line bg-paper px-3.5 py-2.5"
                >
                  <span className="text-xs font-medium text-ink">Prompt records are kept for</span>
                  <p className="mt-1 font-mono-tabular text-[15px] font-semibold text-ink">
                    {deployedRetentionDays} days
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-muted">
                    Set in the deployment settings. It cannot be changed here.
                  </p>
                </div>
              </div>
            </section>

            {/* Top-Up Approval Policy */}
            <section
              data-testid="ops-topup-approval-policy"
              className="ledger-surface space-y-4 p-5"
            >
              <div className="border-b border-border pb-3">
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Top-Up Approval Policy
                </h2>
                <p className="mt-0.5 text-xs text-ink-secondary">
                  Configure automatic low-value approval ceilings and tiered escalation thresholds
                  for BU Admin and Org Admin review. Leave blank to disable a tier.
                </p>
              </div>

              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="ops-topup-auto-approve" className="ledger-label">
                    Auto-Approve Ceiling (USD)
                  </label>
                  <input
                    id="ops-topup-auto-approve"
                    data-testid="ops-topup-auto-approve"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    disabled={readOnly}
                    placeholder="Disabled (blank)"
                    value={topupAutoApproveMaxUsd}
                    onChange={(e) => setTopupAutoApproveMaxUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests at or below this amount auto-approve immediately.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-topup-bu-threshold" className="ledger-label">
                    BU Admin Threshold (USD)
                  </label>
                  <input
                    id="ops-topup-bu-threshold"
                    data-testid="ops-topup-bu-threshold"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    disabled={readOnly}
                    placeholder="e.g. 250"
                    value={topupBuAdminThresholdUsd}
                    onChange={(e) => setTopupBuAdminThresholdUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests above this USD amount escalate to a BU Admin.
                  </p>
                </div>

                <div>
                  <label htmlFor="ops-topup-org-threshold" className="ledger-label">
                    Org Admin Threshold (USD)
                  </label>
                  <input
                    id="ops-topup-org-threshold"
                    data-testid="ops-topup-org-threshold"
                    type="number"
                    min="0"
                    max="500000"
                    step="1"
                    disabled={readOnly}
                    placeholder="e.g. 1000"
                    value={topupOrgAdminThresholdUsd}
                    onChange={(e) => setTopupOrgAdminThresholdUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    Requests above this USD amount require Org Admin sign-off.
                  </p>
                </div>
              </div>
            </section>

            {/* FinOps Efficiency & ROI Thresholds */}
            <section className="ledger-surface space-y-4 p-5">
              <div className="border-b border-border pb-3">
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Savings and unusual use
                </h2>
                <p className="mt-0.5 text-xs text-ink-secondary">
                  The seat price to compare with, the prompt cache target, and the hourly use that
                  counts as unusual for one person.
                </p>
              </div>

              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label htmlFor="ops-seat-benchmark" className="ledger-label">
                    Your seat price (USD a month)
                  </label>
                  <input
                    id="ops-seat-benchmark"
                    data-testid="ops-seat-benchmark"
                    type="number"
                    min="0"
                    max="1000"
                    step="any"
                    disabled={readOnly}
                    placeholder="Not set"
                    value={seatPriceUsd}
                    onChange={(e) => setSeatPriceUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">
                    The comparison counts active people only. Leave blank to hide it.
                  </p>
                </div>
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
                    disabled={readOnly}
                    value={cacheTargetPct}
                    onChange={(e) => setCacheTargetPct(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Quantifies recoverable prompt cache savings.</p>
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
                    disabled={readOnly}
                    value={runawayHourlyUsd}
                    onChange={(e) => setRunawayHourlyUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Single-user 1-hour spend alert threshold.</p>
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
                    disabled={readOnly}
                    value={runawayHourlyReq}
                    onChange={(e) => setRunawayHourlyReq(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Detects unattended high-velocity agent loops.</p>
                </div>
              </div>
            </section>

            {/* BigQuery Billing & 3-Source Vertex AI PAYG Telemetry Connectors */}
            <section className="ledger-surface space-y-4 p-5">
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
                  disabled={readOnly}
                  placeholder="demo-ai-project.billing_export.gcp_billing_export_v1_012345_6789AB_CDEF01"
                  value={bqBillingExportTable}
                  onChange={(e) => setBqBillingExportTable(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Optional — leave blank to display Export Not Configured on Dashboard with zero
                  synthetic data.
                </p>
              </div>

              <div className="space-y-4 rounded-xl border border-border bg-canvas/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AntigravityLogo size={18} />
                    <div>
                      <h3 className="text-[13.5px] font-semibold text-ink-primary">
                        3-Source Antigravity Telemetry (Consumption PAYG · Vertex AI)
                      </h3>
                      <p className="text-[11.5px] text-ink-secondary">
                        Combines Gateway Custom Logs + LiteLLM Native cross-check + Direct Vertex AI
                        PAYG (Cloud Identity / BYOID WIF). Excludes Gateway SA automatically.
                      </p>
                    </div>
                  </div>
                  {!readOnly ? (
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
                  ) : null}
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
                    <label htmlFor="ops-bq-vertex-direct-table" className="ledger-label">
                      Source 3A — Vertex AI PAYG Request-Response BigQuery Table (Primary)
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="ops-bq-vertex-direct-table"
                        data-testid="ops-bq-vertex-direct-table"
                        type="text"
                        disabled={readOnly}
                        placeholder="your-project.ag_finops.vertex_request_response_logging"
                        value={bqAgyVertexDirectTable}
                        onChange={(e) => setBqAgyVertexDirectTable(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      {!readOnly ? (
                        <button
                          type="button"
                          disabled={testingSource !== null || !bqAgyVertexDirectTable.trim()}
                          onClick={() =>
                            void handleTestTelemetrySource(
                              'antigravity_direct',
                              bqAgyVertexDirectTable,
                            )
                          }
                          className="ledger-btn-secondary shrink-0 px-3 text-xs"
                        >
                          {testingSource === 'antigravity_direct' ? 'Testing…' : 'Test'}
                        </button>
                      ) : null}
                    </div>
                    <p className="ledger-hint">
                      Captures exact 4-way token usageMetadata for direct Cloud Identity / WIF
                      Vertex AI PAYG users.
                    </p>
                  </div>

                  <div>
                    <label htmlFor="ops-bq-vertex-audit-table" className="ledger-label">
                      Source 3B — Vertex AI Data Access Audit Sink Table (Optional Fallback)
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="ops-bq-vertex-audit-table"
                        data-testid="ops-bq-vertex-audit-table"
                        type="text"
                        disabled={readOnly}
                        placeholder="your-project.ag_finops.cloudaudit_googleapis_com_data_access"
                        value={bqAgyVertexAuditTable}
                        onChange={(e) => setBqAgyVertexAuditTable(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      {!readOnly ? (
                        <button
                          type="button"
                          disabled={testingSource !== null || !bqAgyVertexAuditTable.trim()}
                          onClick={() =>
                            void handleTestTelemetrySource(
                              'antigravity_direct',
                              bqAgyVertexAuditTable,
                            )
                          }
                          className="ledger-btn-secondary shrink-0 px-3 text-xs"
                        >
                          Test
                        </button>
                      ) : null}
                    </div>
                    <p className="ledger-hint">
                      Reads aiplatform.googleapis.com audit logs to attribute Cloud Identity &amp;
                      WIF subjects when Request-Response logging is off.
                    </p>
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-surface p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-ink-secondary">
                      Quick setup: export Direct Vertex AI PAYG Audit Logs to BigQuery (excludes
                      Gateway SA)
                    </span>
                    <button
                      type="button"
                      aria-label="Copy Vertex AI Direct PAYG BigQuery sink gcloud command"
                      onClick={() => {
                        void navigator.clipboard.writeText(vertexAuditSinkCommand);
                        setCopiedSinkCmd(true);
                        window.setTimeout(() => setCopiedSinkCmd(false), 1800);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover"
                    >
                      {copiedSinkCmd ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3 w-3" aria-hidden="true" />
                      )}
                      {copiedSinkCmd ? 'Copied' : 'Copy gcloud'}
                    </button>
                  </div>
                  <pre className="mt-2 overflow-x-auto rounded-md bg-canvas p-2.5 font-mono-tabular text-[11px] leading-relaxed text-ink-primary">
                    {vertexAuditSinkCommand}
                  </pre>
                </div>
              </div>
            </section>
          </>
        ) : null}

        {/* Save Bar */}
        <div className="ledger-surface flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-[11px] text-ink-muted">
              Last saved {formatDateTime(settings.updatedAt)}
            </span>
            {isDirty && !readOnly ? <StatusTag label="UNSAVED CHANGES" tone="alert" mono /> : null}
          </div>
          {!readOnly ? (
            <button
              type="submit"
              id="btn-save-ops-settings"
              data-testid="btn-save-ops-settings"
              disabled={saving}
              className="ledger-btn-primary"
            >
              <Save className="h-3.5 w-3.5" />
              {saving
                ? 'Saving…'
                : activeSubTab === 'workstation'
                  ? 'Save Workstation Policy'
                  : activeSubTab === 'telemetry'
                    ? 'Save Telemetry & Alerts'
                    : 'Save Guardrails & Defaults'}
            </button>
          ) : (
            <span className="text-xs text-muted">Read-only (Org Admin required)</span>
          )}
        </div>
      </form>

      {/* Workstream 6C: Tenant Config Export / Import JSON (Guardrails & Models sub-tab) */}
      {activeSubTab === 'guardrails' ? (
        <section
          data-testid="ops-tenant-config-portability"
          className="ledger-surface space-y-4 p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
            <div>
              <div className="flex items-center gap-2">
                <FileJson className="h-4 w-4 text-plot" strokeWidth={1.75} />
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Tenant Configuration Export &amp; Import
                </h2>
                <StatusTag label="GITOPS READY" tone="neutral" mono />
              </div>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Export sanitized hierarchy, budget policies, model catalog, guardrails, IdP
                mappings, and partner configs as portable JSON (secrets &amp; webhooks excluded).
                Imports always run a dry-run diff preview first.
              </p>
            </div>

            {!readOnly ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  id="btn-export-tenant-config"
                  data-testid="btn-export-tenant-config"
                  disabled={exportingConfig}
                  onClick={() => void handleExportTenantConfig()}
                  className="ledger-btn-secondary text-xs"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {exportingConfig ? 'Exporting…' : 'Export Config JSON'}
                </button>
                <label
                  htmlFor="input-import-tenant-config"
                  className="ledger-btn-secondary cursor-pointer text-xs"
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {previewingImport ? 'Validating…' : 'Import Config JSON'}
                </label>
                <input
                  ref={importFileInputRef}
                  id="input-import-tenant-config"
                  data-testid="input-import-tenant-config"
                  aria-label="Import tenant configuration JSON"
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void handleImportFileSelected(e)}
                  className="hidden"
                />
              </div>
            ) : (
              <span className="text-xs text-muted">Org Admin required for export/import</span>
            )}
          </div>

          {importError ? (
            <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/50 px-3.5 py-2.5 text-xs text-status-blocked">
              {importError}
            </div>
          ) : null}

          {dryRunResult && stagedConfig ? (
            <div
              data-testid="tenant-config-dryrun-preview"
              className="space-y-3 rounded-xl border border-accent-border bg-accent-subtle/40 p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-ink">
                    Dry-Run Preview: <code className="font-mono-tabular">{stagedConfigName}</code>
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-mid">
                    No database changes have been written yet. Review planned upserts below before
                    applying.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={applyingImport}
                    onClick={() => {
                      setStagedConfig(null);
                      setStagedConfigName('');
                      setDryRunResult(null);
                    }}
                    className="ledger-btn-secondary h-8 px-2.5 text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    id="btn-apply-tenant-import"
                    data-testid="btn-apply-tenant-import"
                    disabled={applyingImport}
                    onClick={() => void handleApplyTenantImport()}
                    className="ledger-btn-primary h-8 px-3 text-xs"
                  >
                    <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                    {applyingImport ? 'Applying…' : 'Apply Import'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {[
                  ['Organizations', dryRunResult.summary.organizationsUpserted],
                  ['Business Units', dryRunResult.summary.businessUnitsUpserted],
                  ['Teams', dryRunResult.summary.teamsUpserted],
                  ['Policies', dryRunResult.summary.policiesUpserted],
                  ['Models', dryRunResult.summary.modelsUpserted],
                ].map(([label, count]) => (
                  <div key={String(label)} className="rounded-lg border border-line bg-card px-3 py-2">
                    <span className="block text-[10.5px] text-muted">{label}</span>
                    <span className="font-mono-tabular text-[14px] font-semibold text-ink">
                      {count}
                    </span>
                  </div>
                ))}
              </div>

              {dryRunResult.diff ? (
                <p className="font-mono-tabular text-[11px] text-mid">
                  Planned creates: <strong className="text-ink">{dryRunResult.diff.creates.length}</strong> ·
                  Planned updates: <strong className="text-ink">{dryRunResult.diff.updates.length}</strong>
                  {dryRunResult.summary.opsSettingsUpdated ? ' · Includes Ops Settings' : ''}
                  {dryRunResult.summary.idpConfigUpdated ? ' · Includes IdP Config' : ''}
                </p>
              ) : null}

              {dryRunResult.warnings.length > 0 ? (
                <ul className="space-y-1 rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-3 py-2 text-[11.5px] text-status-alert">
                  {dryRunResult.warnings.map((w, idx) => (
                    <li key={idx}>• {w}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
