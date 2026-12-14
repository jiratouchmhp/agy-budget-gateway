import { useEffect, useMemo, useState } from 'react';
import type { BudgetPolicy, ModelCatalogEntry, ScopeType } from '@agy/shared';
import { DEFAULT_DOWNGRADE_MAP } from '@agy/shared';
import { ArrowRight, Save } from 'lucide-react';
import { upsertBudgetPolicy } from '../api/client';
import { formatCurrency, formatScopeLabel } from '../utils/format';
import { BudgetBar } from './BudgetBar';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';

export interface PolicyTarget {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  policy: BudgetPolicy;
  monthlySpendUsd: number;
  activeTopupUsd: number;
}

interface PolicyDrawerProps {
  target: PolicyTarget | null;
  models: ModelCatalogEntry[];
  onClose: () => void;
  onSaved: () => void;
}

const TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Asia/Bangkok',
];

export function PolicyDrawer({ target, models, onClose, onSaved }: PolicyDrawerProps) {
  const { pushToast } = useToast();
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('0');
  const [dailyUsdLimit, setDailyUsdLimit] = useState('');
  const [alertPct1, setAlertPct1] = useState('70');
  const [alertPct2, setAlertPct2] = useState('85');
  const [downgradePct, setDowngradePct] = useState('90');
  const [hardStopPct, setHardStopPct] = useState('100');
  const [resetTimezone, setResetTimezone] = useState('UTC');
  const [downgradeMap, setDowngradeMap] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setMonthlyUsdLimit(String(target.policy.monthlyUsdLimit));
    setDailyUsdLimit(
      target.policy.dailyUsdLimit !== null && target.policy.dailyUsdLimit !== undefined
        ? String(target.policy.dailyUsdLimit)
        : '',
    );
    setAlertPct1(String(target.policy.alertPct1));
    setAlertPct2(String(target.policy.alertPct2));
    setDowngradePct(String(target.policy.downgradePct));
    setHardStopPct(String(target.policy.hardStopPct));
    setResetTimezone(target.policy.resetTimezone || 'UTC');
    setDowngradeMap({
      ...DEFAULT_DOWNGRADE_MAP,
      ...(target.policy.downgradeMap ?? {}),
    });
    setFormError(null);
  }, [target]);

  const frontierModels = useMemo(() => {
    const fromCatalog = models.filter((m) => m.tier === 'pro' || m.tier === 'frontier');
    if (fromCatalog.length > 0) return fromCatalog.map((m) => m.modelId);
    return Object.keys(DEFAULT_DOWNGRADE_MAP);
  }, [models]);

  const fallbackOptions = useMemo(() => {
    const flash = models.filter((m) => m.tier === 'flash' || m.tier === 'flash_lite');
    const ids =
      flash.length > 0
        ? flash.map((m) => m.modelId)
        : ['gemini-4-hydrogen', 'claude-haiku-5-5'];
    return Array.from(new Set(ids));
  }, [models]);

  const parsedMonthly = Number(monthlyUsdLimit);
  const previewEffectiveLimit =
    (Number.isFinite(parsedMonthly) && parsedMonthly > 0 ? parsedMonthly : 0) +
    (target?.activeTopupUsd ?? 0);
  const previewPct =
    previewEffectiveLimit > 0
      ? Number((((target?.monthlySpendUsd ?? 0) / previewEffectiveLimit) * 100).toFixed(1))
      : 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    setFormError(null);

    const mLimit = Number(monthlyUsdLimit);
    const dLimit = dailyUsdLimit.trim() === '' ? null : Number(dailyUsdLimit);
    const a1 = Number(alertPct1);
    const a2 = Number(alertPct2);
    const dg = Number(downgradePct);
    const hs = Number(hardStopPct);

    if (!Number.isFinite(mLimit) || mLimit < 0) {
      setFormError('Monthly USD limit must be a non-negative number.');
      return;
    }
    if (dLimit !== null && (!Number.isFinite(dLimit) || dLimit < 0)) {
      setFormError('Daily USD guardrail must be a non-negative number.');
      return;
    }
    if (!(a1 <= a2 && a2 <= dg && dg <= hs)) {
      setFormError('Thresholds must be ordered: Alert 1 ≤ Alert 2 ≤ Downgrade ≤ Hard Stop.');
      return;
    }

    setSaving(true);
    try {
      await upsertBudgetPolicy(target.scopeType, target.scopeId, {
        monthlyUsdLimit: mLimit,
        dailyUsdLimit: dLimit,
        alertPct1: Math.round(a1),
        alertPct2: Math.round(a2),
        downgradePct: Math.round(dg),
        hardStopPct: Math.round(hs),
        downgradeMap,
        resetTimezone,
        updatedBy: 'ops-console@acme-enterprise.internal',
      });
      pushToast({
        variant: 'success',
        title: `Budget policy saved for ${target.scopeName}`,
        description: `Monthly ceiling set to ${formatCurrency(mLimit, 2)}${
          dLimit !== null ? ` · Daily cap ${formatCurrency(dLimit, 2)}` : ''
        }. Synced immediately to gateway enforcement.`,
      });
      onSaved();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save budget policy');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Edit Budget Policy — ${target.scopeName}` : 'Edit Budget Policy'}
      subtitle={
        target
          ? `${formatScopeLabel(target.scopeType)} (${target.scopeId}) · Persists to DB & syncs to Redis`
          : undefined
      }
      testId="policy-drawer"
      footer={
        <>
          <button
            type="button"
            id="policy-cancel-btn"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="policy-editor-form"
            id="policy-save-btn"
            data-testid="policy-save-btn"
            className="ledger-btn-primary"
            disabled={saving}
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving Policy…' : 'Save & Sync Policy'}
          </button>
        </>
      }
    >
      {target ? (
        <form id="policy-editor-form" onSubmit={handleSubmit} className="space-y-6">
          {/* Live Projected Impact Strip */}
          <div className="rounded-lg border border-border bg-surface-subtle/60 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-ink-secondary">
                Projected Monthly Utilization
              </span>
              <span className="font-mono-tabular text-xs font-semibold text-ink-primary">
                {formatCurrency(target.monthlySpendUsd, 2)} / {formatCurrency(previewEffectiveLimit, 2)}{' '}
                ({previewPct.toFixed(1)}%)
              </span>
            </div>
            <div className="mt-2.5">
              <BudgetBar
                utilizationPct={previewPct}
                alertPct1={Number(alertPct1) || 70}
                alertPct2={Number(alertPct2) || 85}
                downgradePct={Number(downgradePct) || 90}
                hardStopPct={Number(hardStopPct) || 100}
                showTicks
                showTickLabels
              />
            </div>
            {target.activeTopupUsd > 0 ? (
              <p className="mt-2 font-mono-tabular text-[11px] text-status-healthy">
                Includes active temporary top-up: +{formatCurrency(target.activeTopupUsd, 2)}
              </p>
            ) : null}
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          {/* Dollar Ceilings */}
          <section className="space-y-4">
            <h3 className="text-xs font-semibold tracking-[0.05em] text-ink-muted uppercase">
              Spending Ceilings
            </h3>
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="policy-monthly-limit" className="ledger-label">
                  Monthly Ceiling (USD)
                </label>
                <input
                  id="policy-monthly-limit"
                  data-testid="policy-monthly-limit"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={monthlyUsdLimit}
                  onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Base recurring ceiling before temporary top-ups.</p>
              </div>

              <div>
                <label htmlFor="policy-daily-limit" className="ledger-label">
                  Daily Loop Cap (USD)
                </label>
                <input
                  id="policy-daily-limit"
                  data-testid="policy-daily-limit"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder={target.scopeType === 'user' ? 'e.g. 25.00' : 'Optional'}
                  value={dailyUsdLimit}
                  onChange={(e) => setDailyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Stops runaway agent loops before draining monthly budget.
                </p>
              </div>
            </div>
          </section>

          {/* Threshold Enforcement Tiers */}
          <section className="space-y-3 border-t border-border pt-5">
            <h3 className="text-xs font-semibold tracking-[0.05em] text-ink-muted uppercase">
              Graduated Enforcement Thresholds (%)
            </h3>
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="policy-alert1" className="ledger-label">
                  Alert 1 (%)
                </label>
                <input
                  id="policy-alert1"
                  type="number"
                  min="1"
                  max="100"
                  value={alertPct1}
                  onChange={(e) => setAlertPct1(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">First threshold alert notification.</p>
              </div>
              <div>
                <label htmlFor="policy-alert2" className="ledger-label">
                  Alert 2 (%)
                </label>
                <input
                  id="policy-alert2"
                  type="number"
                  min="1"
                  max="100"
                  value={alertPct2}
                  onChange={(e) => setAlertPct2(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Escalation warning prior to downgrade.</p>
              </div>
              <div>
                <label
                  htmlFor="policy-downgrade"
                  className="ledger-label text-status-downgraded"
                >
                  Auto-Downgrade (%)
                </label>
                <input
                  id="policy-downgrade"
                  type="number"
                  min="1"
                  max="100"
                  value={downgradePct}
                  onChange={(e) => setDowngradePct(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Routes Pro/Frontier models to economy floor.</p>
              </div>
              <div>
                <label
                  htmlFor="policy-hardstop"
                  className="ledger-label text-status-blocked"
                >
                  Hard Stop (%)
                </label>
                <input
                  id="policy-hardstop"
                  type="number"
                  min="1"
                  max="100"
                  value={hardStopPct}
                  onChange={(e) => setHardStopPct(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Fail-closed HTTP 429 until topped up.</p>
              </div>
            </div>
          </section>

          {/* Auto-Downgrade Model Rewrite Map */}
          <section className="space-y-3 border-t border-border pt-5">
            <div>
              <h3 className="text-xs font-semibold tracking-[0.05em] text-ink-muted uppercase">
                90% Auto-Downgrade Routing Map
              </h3>
              <p className="mt-0.5 text-xs text-ink-muted">
                When utilization crosses {downgradePct || 90}%, frontier model requests are
                transparently rewritten to the configured economy model.
              </p>
            </div>
            <div className="divide-y divide-border rounded-lg border border-border bg-surface">
              {frontierModels.map((sourceModel) => (
                <div
                  key={sourceModel}
                  className="flex items-center justify-between gap-3 px-3 py-2.5"
                >
                  <span className="font-mono-tabular truncate text-xs font-medium text-ink-primary">
                    {sourceModel}
                  </span>
                  <div className="flex items-center gap-2">
                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                    <select
                      aria-label={`Downgrade target for ${sourceModel}`}
                      value={downgradeMap[sourceModel] ?? 'gemini-4-hydrogen'}
                      onChange={(e) =>
                        setDowngradeMap((prev) => ({
                          ...prev,
                          [sourceModel]: e.target.value,
                        }))
                      }
                      className="ledger-input w-44 py-1 text-xs font-mono-tabular"
                    >
                      {fallbackOptions.map((fb) => (
                        <option key={fb} value={fb}>
                          {fb}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Billing Period Timezone */}
          <section className="border-t border-border pt-5">
            <label
              htmlFor="policy-timezone"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              Billing Reset Timezone
            </label>
            <select
              id="policy-timezone"
              value={resetTimezone}
              onChange={(e) => setResetTimezone(e.target.value)}
              className="ledger-input font-mono-tabular"
            >
              {TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </section>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
