import React, { useEffect, useRef, useState } from 'react';
import type { DisplayCurrency, OpsSettings, TenantConfigExport } from '@agy/shared';
import { Download, RotateCcw, Upload } from 'lucide-react';
import {
  ApiError,
  exportTenantConfig,
  importTenantConfig,
  updateOpsSettings,
  type TenantConfigImportResponse,
} from '../../api/client';
import { useSession } from '../../session';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import {
  ReadOnlySettingRows,
  SettingsSection,
  downloadTextFile,
  useUnsavedChangesGuard,
} from './SettingsShared';

const CURRENCY_OPTIONS: Array<{
  code: DisplayCurrency;
  label: string;
  defaultRate: number;
}> = [
  { code: 'USD', label: 'USD ($) — US Dollar', defaultRate: 1 },
  { code: 'THB', label: 'THB (฿) — Thai Baht', defaultRate: 35 },
  { code: 'SGD', label: 'SGD (S$) — Singapore Dollar', defaultRate: 1.34 },
  { code: 'IDR', label: 'IDR (Rp) — Indonesian Rupiah', defaultRate: 15800 },
  { code: 'JPY', label: 'JPY (¥) — Japanese Yen', defaultRate: 150 },
  { code: 'AUD', label: 'AUD (A$) — Australian Dollar', defaultRate: 1.53 },
];

export function SettingsGeneralView({
  settings,
  canEdit,
  onSaved,
  onReload,
  onImported,
}: {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (updated: OpsSettings) => Promise<void>;
  onReload: () => Promise<void>;
  onImported: () => Promise<void>;
}) {
  const { setupFinished, openSetup, restartSetup } = useSession();
  const { pushToast } = useToast();

  // Section 1: Time zone & billing cycle
  const [timezone, setTimezone] = useState(settings.defaultResetTimezone);
  const [billingDay, setBillingDay] = useState(String(settings.billingCycleStartDay ?? 1));
  const [savingTime, setSavingTime] = useState(false);

  // Section 2: Display currency
  const [currency, setCurrency] = useState<DisplayCurrency>(settings.displayCurrency ?? 'USD');
  const [exchangeRate, setExchangeRate] = useState(String(settings.exchangeRateToUsd ?? 1));
  const [savingCurrency, setSavingCurrency] = useState(false);

  // Section 3: Default new-person budgets
  const [defaultMonthly, setDefaultMonthly] = useState(
    String(settings.defaultUserMonthlyUsdLimit ?? 200),
  );
  const [defaultDaily, setDefaultDaily] = useState(
    settings.defaultUserDailyUsdLimit !== null && settings.defaultUserDailyUsdLimit !== undefined
      ? String(settings.defaultUserDailyUsdLimit)
      : '',
  );
  const [savingDefaults, setSavingDefaults] = useState(false);

  // Section 4: Savings benchmarks (cache target + seat price comparison)
  const [cacheTargetPct, setCacheTargetPct] = useState(String(settings.cacheTargetPct ?? 70));
  const [seatPriceConfirmed, setSeatPriceConfirmed] = useState(
    Boolean(settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0),
  );
  const [seatPriceUsd, setSeatPriceUsd] = useState(
    settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0
      ? String(settings.seatBenchmarkUsdPerUser)
      : '',
  );
  const [savingBenchmarks, setSavingBenchmarks] = useState(false);

  // Section 5: Public addresses
  const [controlPlaneHost, setControlPlaneHost] = useState(settings.controlPlaneHost);
  const [gatewayPublicHost, setGatewayPublicHost] = useState(settings.gatewayPublicHost);
  const [savingHosts, setSavingHosts] = useState(false);

  // Setup wizard reset
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [resettingWizard, setResettingWizard] = useState(false);

  // Export / Import
  const [exporting, setExporting] = useState(false);
  const [stagedConfig, setStagedConfig] = useState<TenantConfigExport | null>(null);
  const [stagedFileName, setStagedFileName] = useState('');
  const [dryRunResult, setDryRunResult] = useState<TenantConfigImportResponse | null>(null);
  const [previewingImport, setPreviewingImport] = useState(false);
  const [applyingImport, setApplyingImport] = useState(false);
  const [confirmApplyImport, setConfirmApplyImport] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTimezone(settings.defaultResetTimezone);
    setBillingDay(String(settings.billingCycleStartDay ?? 1));
    setCurrency(settings.displayCurrency ?? 'USD');
    setExchangeRate(String(settings.exchangeRateToUsd ?? 1));
    setDefaultMonthly(String(settings.defaultUserMonthlyUsdLimit ?? 200));
    setDefaultDaily(
      settings.defaultUserDailyUsdLimit !== null && settings.defaultUserDailyUsdLimit !== undefined
        ? String(settings.defaultUserDailyUsdLimit)
        : '',
    );
    setCacheTargetPct(String(settings.cacheTargetPct ?? 70));
    const confirmed = Boolean(
      settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0,
    );
    setSeatPriceConfirmed(confirmed);
    setSeatPriceUsd(confirmed ? String(settings.seatBenchmarkUsdPerUser) : '');
    setControlPlaneHost(settings.controlPlaneHost);
    setGatewayPublicHost(settings.gatewayPublicHost);
  }, [settings]);

  const timeDirty =
    timezone.trim() !== settings.defaultResetTimezone ||
    billingDay !== String(settings.billingCycleStartDay ?? 1);
  const currencyDirty =
    currency !== (settings.displayCurrency ?? 'USD') ||
    exchangeRate !== String(settings.exchangeRateToUsd ?? 1);
  const defaultsDirty =
    defaultMonthly !== String(settings.defaultUserMonthlyUsdLimit ?? 200) ||
    defaultDaily !==
      (settings.defaultUserDailyUsdLimit !== null && settings.defaultUserDailyUsdLimit !== undefined
        ? String(settings.defaultUserDailyUsdLimit)
        : '');
  const savedConfirmed = Boolean(
    settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0,
  );
  const benchmarksDirty =
    cacheTargetPct !== String(settings.cacheTargetPct ?? 70) ||
    seatPriceConfirmed !== savedConfirmed ||
    (seatPriceConfirmed &&
      seatPriceUsd.trim() !== (savedConfirmed ? String(settings.seatBenchmarkUsdPerUser) : ''));
  const hostsDirty =
    controlPlaneHost.trim() !== settings.controlPlaneHost ||
    gatewayPublicHost.trim() !== settings.gatewayPublicHost;

  useUnsavedChangesGuard(
    canEdit && (timeDirty || currencyDirty || defaultsDirty || benchmarksDirty || hostsDirty),
  );

  async function savePatch(
    patch: Parameters<typeof updateOpsSettings>[0],
    successTitle: string,
    setBusy: (b: boolean) => void,
  ) {
    if (!canEdit) return;
    setBusy(true);
    try {
      const updated = await updateOpsSettings({
        ...patch,
        expectedUpdatedAt: settings.updatedAt,
      });
      await onSaved(updated);
      pushToast({ variant: 'success', title: successTitle });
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
          title: 'Could not save settings',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setBusy(false);
    }
  }

  function handleCurrencyChange(next: DisplayCurrency) {
    setCurrency(next);
    if (next === 'USD') {
      setExchangeRate('1');
      return;
    }
    const current = Number(exchangeRate);
    const preset = CURRENCY_OPTIONS.find((c) => c.code === next);
    if (!Number.isFinite(current) || current <= 0 || current === 1) {
      setExchangeRate(String(preset?.defaultRate ?? 1));
    }
  }

  async function handleSaveCurrency() {
    const rate = currency === 'USD' ? 1 : Number(exchangeRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      pushToast({
        variant: 'error',
        title: 'Enter a positive exchange rate',
      });
      return;
    }
    await savePatch(
      { displayCurrency: currency, exchangeRateToUsd: rate },
      `Display currency set to ${currency}`,
      setSavingCurrency,
    );
  }

  async function handleSaveDefaults() {
    const monthly = Number(defaultMonthly);
    const daily = defaultDaily.trim() !== '' ? Number(defaultDaily) : null;
    if (!Number.isFinite(monthly) || monthly < 0 || (daily !== null && (!Number.isFinite(daily) || daily < 0))) {
      pushToast({ variant: 'error', title: 'Enter non-negative default caps' });
      return;
    }
    await savePatch(
      { defaultUserMonthlyUsdLimit: monthly, defaultUserDailyUsdLimit: daily },
      'Default budgets for new people saved',
      setSavingDefaults,
    );
  }

  async function handleSaveBenchmarks() {
    const cacheNum = Number(cacheTargetPct);
    const seatNum = seatPriceConfirmed ? Number(seatPriceUsd) : 0;
    if (seatPriceConfirmed && (!Number.isFinite(seatNum) || seatNum <= 0 || seatNum > 1000)) {
      pushToast({
        variant: 'error',
        title: 'Enter your monthly seat price',
        description: 'Enter a price between $1 and $1,000 per active person, or uncheck the comparison.',
      });
      return;
    }
    await savePatch(
      {
        cacheTargetPct: Number.isFinite(cacheNum)
          ? Math.max(10, Math.min(95, Math.round(cacheNum)))
          : 70,
        seatBenchmarkUsdPerUser: seatPriceConfirmed ? seatNum : 0,
        seatPriceConfirmed,
      },
      'Savings benchmarks saved',
      setSavingBenchmarks,
    );
  }

  async function handleExportConfig() {
    if (!canEdit) return;
    setExporting(true);
    try {
      const exported = await exportTenantConfig();
      const dateSlug = new Date().toISOString().slice(0, 10);
      downloadTextFile(
        `agy-config-${dateSlug}.json`,
        JSON.stringify(exported, null, 2),
        'application/json;charset=utf-8',
      );
      pushToast({
        variant: 'success',
        title: 'Configuration exported',
        description: 'Secrets and webhook addresses are omitted from the export.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Could not export configuration.',
      });
    } finally {
      setExporting(false);
    }
  }

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    setDryRunResult(null);
    setPreviewingImport(true);
    try {
      const parsed = JSON.parse(await file.text()) as TenantConfigExport;
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Selected file is not valid JSON.');
      }
      setStagedConfig(parsed);
      setStagedFileName(file.name);
      const preview = await importTenantConfig(parsed, true);
      setDryRunResult(preview);
    } catch (err) {
      setStagedConfig(null);
      setStagedFileName('');
      setDryRunResult(null);
      const msg = err instanceof Error ? err.message : 'Could not validate configuration file.';
      setImportError(msg);
      pushToast({ variant: 'error', title: 'Dry-run check failed', description: msg });
    } finally {
      setPreviewingImport(false);
      if (importInputRef.current) importInputRef.current.value = '';
    }
  }

  async function handleApplyImport() {
    if (!canEdit || !stagedConfig) return;
    setApplyingImport(true);
    setImportError(null);
    try {
      const res = await importTenantConfig(stagedConfig, false);
      setConfirmApplyImport(false);
      setStagedConfig(null);
      setStagedFileName('');
      setDryRunResult(null);
      await onImported();
      pushToast({
        variant: 'success',
        title: 'Configuration imported',
        description: `Updated ${pluralize(res.summary.teamsUpserted, 'team')}, ${pluralize(res.summary.policiesUpserted, 'policy', 'policies')}, and ${pluralize(res.summary.modelsUpserted, 'model')}.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Import failed.';
      setImportError(msg);
      pushToast({ variant: 'error', title: 'Import failed', description: msg });
    } finally {
      setApplyingImport(false);
    }
  }

  const parsedPreviewRate =
    currency === 'USD'
      ? 1
      : Number.isFinite(Number(exchangeRate)) && Number(exchangeRate) > 0
        ? Number(exchangeRate)
        : 1;

  return (
    <div className="space-y-8">
      {/* 1. Time zone and billing month */}
      <SettingsSection
        title="Time zone and billing cycle"
        hint="Sets when daily and monthly budgets reset and how billing periods align with your calendar."
        canEdit={canEdit}
        dirty={timeDirty}
        saving={savingTime}
        saveLabel="Save schedule"
        onSave={() =>
          void savePatch(
            {
              defaultResetTimezone: timezone.trim() || 'UTC',
              billingCycleStartDay: Math.max(1, Math.min(28, Math.round(Number(billingDay) || 1))),
            },
            'Time zone and billing cycle saved',
            setSavingTime,
          )
        }
        onReset={() => {
          setTimezone(settings.defaultResetTimezone);
          setBillingDay(String(settings.billingCycleStartDay ?? 1));
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Time zone',
                hint: 'Used for budget resets and displayed dates.',
                value: settings.defaultResetTimezone,
              },
              {
                label: 'Billing month start day',
                hint: 'Day of each month when monthly caps and chargeback reset.',
                value:
                  (settings.billingCycleStartDay ?? 1) === 1
                    ? 'Day 1 (calendar month)'
                    : `Day ${settings.billingCycleStartDay} of each month`,
              },
            ]}
          />
        ) : (
          <div className="grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="ops-reset-tz" className="ledger-label whitespace-normal">
                Time zone
              </label>
              <input
                id="ops-reset-tz"
                type="text"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder="UTC"
                className="ledger-input font-code"
              />
              <p className="ledger-hint">IANA time zone, such as UTC or Asia/Bangkok.</p>
            </div>
            <div>
              <label htmlFor="ops-billing-cycle-start-day" className="ledger-label whitespace-normal">
                Billing month start day (1–28)
              </label>
              <select
                id="ops-billing-cycle-start-day"
                data-testid="ops-billing-cycle-start-day"
                value={billingDay}
                onChange={(e) => setBillingDay(e.target.value)}
                className="ledger-input"
              >
                {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                  <option key={day} value={String(day)}>
                    {day === 1 ? 'Day 1 (calendar month)' : `Day ${day} of each month`}
                  </option>
                ))}
              </select>
              <p className="ledger-hint">
                Applies to monthly cap resets, Chargeback, and My usage.
              </p>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 2. Display currency */}
      <SettingsSection
        title="Display currency"
        hint="Shows spend totals in your local currency across the console. Budget caps and FOCUS exports stay in USD."
        canEdit={canEdit}
        dirty={currencyDirty}
        saving={savingCurrency}
        saveLabel="Save currency"
        onSave={() => void handleSaveCurrency()}
        onReset={() => {
          setCurrency(settings.displayCurrency ?? 'USD');
          setExchangeRate(String(settings.exchangeRateToUsd ?? 1));
        }}
        testId="ops-display-currency-card"
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Display currency',
                value: settings.displayCurrency ?? 'USD',
              },
              {
                label: 'Exchange rate',
                value:
                  (settings.displayCurrency ?? 'USD') === 'USD'
                    ? '1 USD = 1 USD'
                    : `1 USD = ${settings.exchangeRateToUsd ?? 1} ${settings.displayCurrency}`,
              },
            ]}
          />
        ) : (
          <div className="grid max-w-3xl grid-cols-1 gap-5 sm:grid-cols-3">
            <div>
              <label htmlFor="ops-display-currency" className="ledger-label whitespace-normal">
                Currency
              </label>
              <select
                id="ops-display-currency"
                data-testid="ops-display-currency"
                value={currency}
                onChange={(e) => handleCurrencyChange(e.target.value as DisplayCurrency)}
                className="ledger-input"
              >
                {CURRENCY_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="ops-exchange-rate" className="ledger-label whitespace-normal">
                Rate ({currency} per 1 USD)
              </label>
              <input
                id="ops-exchange-rate"
                data-testid="ops-exchange-rate"
                type="number"
                min="0.0001"
                max="100000"
                step="any"
                disabled={currency === 'USD'}
                value={currency === 'USD' ? '1' : exchangeRate}
                onChange={(e) => setExchangeRate(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div className="self-end pb-1">
              <p className="text-caption text-muted">Preview of $100 USD</p>
              <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-ink">
                {formatDisplayCurrency(100, { currency, rate: parsedPreviewRate })}
              </p>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 3. Default new-person caps */}
      <SettingsSection
        title="Default budgets for new people"
        hint="Assigned automatically when a new person joins via directory sync or self-enrollment."
        canEdit={canEdit}
        dirty={defaultsDirty}
        saving={savingDefaults}
        saveLabel="Save defaults"
        onSave={() => void handleSaveDefaults()}
        onReset={() => {
          setDefaultMonthly(String(settings.defaultUserMonthlyUsdLimit ?? 200));
          setDefaultDaily(
            settings.defaultUserDailyUsdLimit !== null &&
              settings.defaultUserDailyUsdLimit !== undefined
              ? String(settings.defaultUserDailyUsdLimit)
              : '',
          );
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Default monthly cap',
                value: formatDisplayCurrency(settings.defaultUserMonthlyUsdLimit ?? 200, {
                  decimals: 0,
                }),
              },
              {
                label: 'Default daily cap',
                value:
                  settings.defaultUserDailyUsdLimit !== null &&
                  settings.defaultUserDailyUsdLimit !== undefined
                    ? formatDisplayCurrency(settings.defaultUserDailyUsdLimit, { decimals: 0 })
                    : 'No daily cap',
              },
            ]}
          />
        ) : (
          <div className="grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="ops-default-user-monthly" className="ledger-label whitespace-normal">
                Monthly cap (USD)
              </label>
              <input
                id="ops-default-user-monthly"
                type="number"
                min="0"
                step="1"
                value={defaultMonthly}
                onChange={(e) => setDefaultMonthly(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Applies to newly added people; existing caps stay unchanged.</p>
            </div>
            <div>
              <label htmlFor="ops-default-user-daily" className="ledger-label whitespace-normal">
                Daily cap (USD, optional)
              </label>
              <input
                id="ops-default-user-daily"
                type="number"
                min="0"
                step="1"
                placeholder="No daily cap"
                value={defaultDaily}
                onChange={(e) => setDefaultDaily(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Optional daily limit to slow down unexpected usage bursts.</p>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 4. Savings benchmarks */}
      <SettingsSection
        title="Savings benchmarks"
        hint="Used on Savings and Adoption and value to estimate prompt cache upside and compare pay-as-you-go spend against seat licenses."
        canEdit={canEdit}
        dirty={benchmarksDirty}
        saving={savingBenchmarks}
        saveLabel="Save benchmarks"
        onSave={() => void handleSaveBenchmarks()}
        onReset={() => {
          setCacheTargetPct(String(settings.cacheTargetPct ?? 70));
          setSeatPriceConfirmed(savedConfirmed);
          setSeatPriceUsd(savedConfirmed ? String(settings.seatBenchmarkUsdPerUser) : '');
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Prompt cache target',
                hint: 'Target cache hit rate used for savings estimates.',
                value: `${settings.cacheTargetPct ?? 70}%`,
              },
              {
                label: 'Seat price comparison',
                hint: 'Shown on Adoption and value only once confirmed by an administrator.',
                value: savedConfirmed
                  ? `${formatDisplayCurrency(settings.seatBenchmarkUsdPerUser ?? 0, { decimals: 2 })} per active person / month`
                  : 'Hidden (not confirmed)',
              },
            ]}
          />
        ) : (
          <div className="space-y-4">
            <div className="max-w-xs">
              <label htmlFor="ops-cache-target" className="ledger-label whitespace-normal">
                Prompt cache target (%)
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
              <p className="ledger-hint">Estimates additional savings if more prompts hit the cache.</p>
            </div>

            <div className="space-y-3 border-t border-line pt-4">
              <label className="flex cursor-pointer items-start gap-2.5 text-body text-ink">
                <input
                  id="ops-seat-price-confirmed"
                  data-testid="ops-seat-price-confirmed"
                  type="checkbox"
                  checked={seatPriceConfirmed}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setSeatPriceConfirmed(checked);
                    if (checked && !seatPriceUsd) setSeatPriceUsd('30');
                  }}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span>
                  <strong className="font-medium">Compare against a fixed monthly seat price</strong>
                  <span className="mt-0.5 block text-small text-muted">
                    Seat savings appear on Adoption and value only when you confirm your
                    organization&apos;s real seat price, and count active people only.
                  </span>
                </span>
              </label>

              {seatPriceConfirmed ? (
                <div className="max-w-xs pl-6">
                  <label htmlFor="ops-seat-benchmark" className="ledger-label whitespace-normal">
                    Seat price (USD per person / month)
                  </label>
                  <input
                    id="ops-seat-benchmark"
                    data-testid="ops-seat-benchmark"
                    type="number"
                    min="1"
                    max="1000"
                    step="any"
                    placeholder="e.g. 30"
                    value={seatPriceUsd}
                    onChange={(e) => setSeatPriceUsd(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              ) : null}
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 5. Public addresses */}
      <SettingsSection
        title="Public addresses"
        hint="Web addresses embedded in alert emails, limit notices, and workstation setup files."
        canEdit={canEdit}
        dirty={hostsDirty}
        saving={savingHosts}
        saveLabel="Save addresses"
        onSave={() =>
          void savePatch(
            {
              controlPlaneHost: controlPlaneHost.trim(),
              gatewayPublicHost: gatewayPublicHost.trim(),
            },
            'Public addresses saved',
            setSavingHosts,
          )
        }
        onReset={() => {
          setControlPlaneHost(settings.controlPlaneHost);
          setGatewayPublicHost(settings.gatewayPublicHost);
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'Console address',
                value: settings.controlPlaneHost ? (
                  <span className="font-code">{settings.controlPlaneHost}</span>
                ) : (
                  'Not set'
                ),
              },
              {
                label: 'Gateway address',
                value: settings.gatewayPublicHost ? (
                  <span className="font-code">{settings.gatewayPublicHost}</span>
                ) : (
                  'Not set'
                ),
              },
            ]}
          />
        ) : (
          <div className="grid max-w-3xl grid-cols-1 gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="ops-control-plane-host" className="ledger-label whitespace-normal">
                Console public address
              </label>
              <input
                id="ops-control-plane-host"
                type="url"
                value={controlPlaneHost}
                onChange={(e) => setControlPlaneHost(e.target.value)}
                placeholder="https://ai-console.example.com"
                className="ledger-input font-code"
              />
              <p className="ledger-hint">Used for links in alert emails and budget limit notices.</p>
            </div>
            <div>
              <label htmlFor="ops-gateway-host" className="ledger-label whitespace-normal">
                Gateway public address
              </label>
              <input
                id="ops-gateway-host"
                type="url"
                value={gatewayPublicHost}
                onChange={(e) => setGatewayPublicHost(e.target.value)}
                placeholder="https://ai-gateway.example.com"
                className="ledger-input font-code"
              />
              <p className="ledger-hint">Written into workstation setup kits and My usage.</p>
            </div>
          </div>
        )}
      </SettingsSection>

      {/* 6. Setup wizard */}
      {canEdit && openSetup ? (
        <SettingsSection
          title="Setup wizard"
          hint={
            setupFinished
              ? 'First-time setup is complete. Re-open it anytime to review sign-in, starter caps, or billing links.'
              : 'First-time setup has not been completed yet.'
          }
          canEdit={false}
          testId="ops-setup-wizard-card"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              id="btn-ops-open-wizard"
              data-testid="btn-ops-open-wizard"
              onClick={openSetup}
              className="ledger-btn-secondary"
            >
              Open setup wizard
            </button>
            {restartSetup ? (
              <button
                type="button"
                id="btn-ops-reset-wizard"
                data-testid="btn-ops-reset-wizard"
                onClick={() => setResetDialogOpen(true)}
                className="ledger-btn-secondary text-status-blocked"
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                Reset setup
              </button>
            ) : null}
          </div>
        </SettingsSection>
      ) : null}

      {/* 7. Configuration export and import */}
      {canEdit ? (
        <SettingsSection
          title="Configuration export and import"
          hint="Download your units, teams, budgets, models, and guardrails as JSON (without secrets or webhooks), or preview an import before applying it."
          canEdit={false}
          testId="ops-tenant-config-portability"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              id="btn-export-tenant-config"
              data-testid="btn-export-tenant-config"
              disabled={exporting}
              onClick={() => void handleExportConfig()}
              className="ledger-btn-secondary"
            >
              <Download className="size-3.5" aria-hidden="true" />
              {exporting ? 'Exporting…' : 'Export configuration JSON'}
            </button>
            <label
              htmlFor="input-import-tenant-config"
              className="ledger-btn-secondary cursor-pointer"
            >
              <Upload className="size-3.5" aria-hidden="true" />
              {previewingImport ? 'Checking file…' : 'Import configuration JSON'}
            </label>
            <input
              ref={importInputRef}
              id="input-import-tenant-config"
              data-testid="input-import-tenant-config"
              type="file"
              accept=".json,application/json"
              onChange={(e) => void handleImportFile(e)}
              className="sr-only"
            />
          </div>

          {importError ? (
            <p role="alert" className="text-body text-status-blocked">
              {importError}
            </p>
          ) : null}

          {dryRunResult && stagedConfig ? (
            <div
              data-testid="tenant-config-dryrun-preview"
              className="space-y-3 rounded-xl border border-line bg-paper p-4 text-small"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-ink">
                    Dry-run preview: <span className="font-code">{stagedFileName}</span>
                  </p>
                  <p className="mt-0.5 text-muted">
                    Nothing has been changed yet. Review what will be added or updated.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setStagedConfig(null);
                      setDryRunResult(null);
                      setStagedFileName('');
                    }}
                    className="ledger-btn-secondary"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    data-testid="btn-apply-tenant-import"
                    onClick={() => setConfirmApplyImport(true)}
                    className="ledger-btn-secondary border-plot text-plot"
                  >
                    Apply import
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 font-mono-tabular sm:grid-cols-5">
                <div>
                  <span className="block text-caption text-muted">Organizations</span>
                  <span className="font-semibold text-ink">
                    {dryRunResult.summary.organizationsUpserted}
                  </span>
                </div>
                <div>
                  <span className="block text-caption text-muted">Units</span>
                  <span className="font-semibold text-ink">
                    {dryRunResult.summary.businessUnitsUpserted}
                  </span>
                </div>
                <div>
                  <span className="block text-caption text-muted">Teams</span>
                  <span className="font-semibold text-ink">
                    {dryRunResult.summary.teamsUpserted}
                  </span>
                </div>
                <div>
                  <span className="block text-caption text-muted">Policies</span>
                  <span className="font-semibold text-ink">
                    {dryRunResult.summary.policiesUpserted}
                  </span>
                </div>
                <div>
                  <span className="block text-caption text-muted">Models</span>
                  <span className="font-semibold text-ink">
                    {dryRunResult.summary.modelsUpserted}
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </SettingsSection>
      ) : null}

      {resetDialogOpen ? (
        <Dialog
          title="Reset setup wizard?"
          busy={resettingWizard}
          onClose={() => setResetDialogOpen(false)}
          footer={
            <>
              <button
                type="button"
                disabled={resettingWizard}
                onClick={() => setResetDialogOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={resettingWizard}
                onClick={async () => {
                  if (!restartSetup) return;
                  setResettingWizard(true);
                  try {
                    await restartSetup();
                    setResetDialogOpen(false);
                  } catch (err) {
                    pushToast({
                      variant: 'error',
                      title: 'Could not reset setup wizard',
                      description: err instanceof Error ? err.message : 'Request failed.',
                    });
                  } finally {
                    setResettingWizard(false);
                  }
                }}
                className="ledger-btn-danger"
              >
                {resettingWizard ? 'Resetting…' : 'Reset and open wizard'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This clears the setup-completed status and opens the guided setup wizard. Your saved
            budgets, models, and users are not deleted.
          </p>
        </Dialog>
      ) : null}

      {confirmApplyImport && dryRunResult ? (
        <Dialog
          title="Apply configuration import?"
          busy={applyingImport}
          onClose={() => setConfirmApplyImport(false)}
          footer={
            <>
              <button
                type="button"
                disabled={applyingImport}
                onClick={() => setConfirmApplyImport(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={applyingImport}
                onClick={() => void handleApplyImport()}
                className="ledger-btn-secondary border-plot text-plot"
              >
                {applyingImport ? 'Applying…' : 'Apply configuration'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Applies <span className="font-code text-ink">{stagedFileName}</span>, updating{' '}
            {pluralize(dryRunResult.summary.teamsUpserted, 'team')},{' '}
            {pluralize(dryRunResult.summary.policiesUpserted, 'policy', 'policies')}, and{' '}
            {pluralize(dryRunResult.summary.modelsUpserted, 'model')}.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
