import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MEMBER_ALLOWANCE_PRESETS,
  type DeveloperAllowanceDefaultsResponse,
  type DeveloperAllowanceOverrideScope,
  type MemberAllowancePreset,
  type UpdateDeveloperAllowanceDefaultsInput,
  type UpdateDeveloperAllowanceDefaultsResponse,
} from '@agy/shared';
import { ArrowRight, Layers, SlidersHorizontal, TriangleAlert, Undo2, Users } from 'lucide-react';
import {
  getDeveloperAllowanceDefaults,
  updateDeveloperAllowanceDefaults,
} from '../../api/budgetLimits';
import {
  cancelPendingDeveloperAllowanceDefaults,
  undoDeveloperAllowanceDefaults,
  type DeveloperAllowanceEffectiveMode,
  type ExtendedDeveloperAllowanceDefaultsResponse,
  type ExtendedUpdateDeveloperAllowanceDefaultsInput,
  type ExtendedUpdateDeveloperAllowanceDefaultsResponse,
} from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Legend, SplitBar, type SplitPart } from '../ui/Bars';
import { Callout } from '../ui/Callout';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { LoadError, Skeleton } from '../ui/Page';
import { formatCapMoney } from './budgetsUtils';

export interface DeveloperDefaultsCardProps {
  /** Only organization admins can edit company-wide defaults. */
  canEdit: boolean;
  /** Increment to refresh live counts after cap changes elsewhere on the page. */
  version?: number;
  /** Optional pre-loaded defaults (useful in tests or SSR previews). */
  initialData?: ExtendedDeveloperAllowanceDefaultsResponse | null;
  /** Called after saving so the page refreshes tree metrics and forecasts. */
  onUpdated?: () => void;
  /** Optional handler to open the policy drawer for a BU/Team override pill. */
  onSelectScopeOverride?: (scope: DeveloperAllowanceOverrideScope) => void;
}

/** Formats the split bar distribution across company default, unit/team defaults, and custom overrides. */
export function buildAllowanceCoverageParts(
  data: DeveloperAllowanceDefaultsResponse,
): SplitPart[] {
  return [
    {
      id: 'company',
      label: 'Company default',
      value: data.inheritingCompanyCount,
      color: 'var(--viz-1)',
      display: pluralize(data.inheritingCompanyCount, 'person', 'people'),
    },
    {
      id: 'scope',
      label: 'Unit / Team defaults',
      value: data.inheritingScopeOverrideCount,
      color: 'var(--blue-3)',
      display: pluralize(data.inheritingScopeOverrideCount, 'person', 'people'),
    },
    {
      id: 'custom',
      label: 'Custom overrides',
      value: data.customOverrideCount,
      color: 'var(--viz-0)',
      display: pluralize(data.customOverrideCount, 'person', 'people'),
    },
  ];
}

/** Concise label for a BU/Team developer default override pill, e.g. `Platform SRE: $50/d`. */
export function formatScopeOverrideSummary(scope: DeveloperAllowanceOverrideScope): string {
  const parts: string[] = [];
  if (scope.dailyUsdLimit !== null && Number.isFinite(scope.dailyUsdLimit)) {
    parts.push(`${formatCapMoney(scope.dailyUsdLimit)}/d`);
  }
  if (!scope.monthlyUncapped && scope.monthlyUsdLimit !== null && Number.isFinite(scope.monthlyUsdLimit) && scope.monthlyUsdLimit > 0) {
    parts.push(`${formatCapMoney(scope.monthlyUsdLimit)}/mo`);
  }
  return parts.length > 0 ? `${scope.scopeName}: ${parts.join(' · ')}` : scope.scopeName;
}

/** Formats the dry-run impact line shown before committing a company default update. */
export function describeImpactPreview(
  preview: UpdateDeveloperAllowanceDefaultsResponse,
  resetCustomOverrides: boolean,
): string {
  const updated = `Updates ${pluralize(preview.affectedCount, 'inheriting developer', 'inheriting developers')}`;
  if (resetCustomOverrides) {
    const scopeNote =
      preview.preservedLowerOverrideCount > 0
        ? ` · ${pluralize(preview.preservedLowerOverrideCount, 'developer', 'developers')} keep unit/team defaults`
        : '';
    return `Updates ${pluralize(preview.affectedCount, 'developer', 'developers')} (including custom overrides)${scopeNote}`;
  }
  const customNote =
    preview.preservedCustomCount === 1
      ? '1 custom override stays unchanged'
      : `${preview.preservedCustomCount} custom overrides stay unchanged`;
  const scopeNote =
    preview.preservedLowerOverrideCount > 0
      ? ` · ${pluralize(preview.preservedLowerOverrideCount, 'developer', 'developers')} on unit/team defaults`
      : '';
  return `${updated} · ${customNote}${scopeNote}`;
}

/** Formats the amber warning when lowering the daily default affects people already over it today. */
export function describeAlreadyOverWarning(count: number, dailyUsdLimit: number | null): string {
  const limitLabel = formatCapMoney(dailyUsdLimit ?? 0);
  if (count === 1) {
    return `1 person has already used more than ${limitLabel} today and would stop at once.`;
  }
  return `${count.toLocaleString('en-US')} people have already used more than ${limitLabel} today and would stop at once.`;
}

/** Company-wide cascading per-developer daily and monthly allowance summary + live rollout editor. */
export function DeveloperDefaultsCard({
  canEdit,
  version = 0,
  initialData = null,
  onUpdated,
  onSelectScopeOverride,
}: DeveloperDefaultsCardProps) {
  const { pushToast } = useToast();
  const [data, setData] = useState<ExtendedDeveloperAllowanceDefaultsResponse | null>(initialData);
  const [loading, setLoading] = useState(initialData === null);
  const [error, setError] = useState<string | null>(null);

  // Dialog editor state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dailyInput, setDailyInput] = useState('25');
  const [monthlyInput, setMonthlyInput] = useState('');
  const [monthlyUncapped, setMonthlyUncapped] = useState(true);
  const [resetCustomOverrides, setResetCustomOverrides] = useState(false);
  const [effectiveMode, setEffectiveMode] = useState<DeveloperAllowanceEffectiveMode>('immediate');
  const [preview, setPreview] = useState<ExtendedUpdateDeveloperAllowanceDefaultsResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<{ token: string; summaryText: string } | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [cancelingPending, setCancelingPending] = useState(false);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const previewSeq = useRef(0);

  const loadDefaults = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const res = (await getDeveloperAllowanceDefaults(
          signal,
        )) as ExtendedDeveloperAllowanceDefaultsResponse;
        if (!signal?.aborted) setData(res);
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load developer defaults.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (initialData !== null && version === 0) return;
    const controller = new AbortController();
    void loadDefaults(controller.signal);
    return () => controller.abort();
  }, [initialData, version, loadDefaults]);

  const parsedPayload = useMemo(() => {
    const dailyTrimmed = dailyInput.trim();
    const dailyNum = dailyTrimmed === '' ? null : Number(dailyTrimmed);
    if (dailyNum !== null && (!Number.isFinite(dailyNum) || dailyNum < 0)) {
      return { valid: false as const, message: 'Daily allowance must be $0 or higher, or left blank.' };
    }
    const monthlyNum = monthlyUncapped ? 0 : Number(monthlyInput);
    if (!monthlyUncapped && (monthlyInput.trim() === '' || !Number.isFinite(monthlyNum) || monthlyNum < 0)) {
      return { valid: false as const, message: 'Monthly allowance must be $0 or higher.' };
    }
    return {
      valid: true as const,
      payload: {
        dailyUsdLimit: dailyNum,
        monthlyUsdLimit: monthlyNum,
        monthlyUncapped,
        resetCustomOverrides,
      },
    };
  }, [dailyInput, monthlyInput, monthlyUncapped, resetCustomOverrides]);

  // Debounced live dryRun preview whenever the dialog is open and values are valid.
  useEffect(() => {
    if (!dialogOpen) return;
    if (!parsedPayload.valid) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    setPreviewError(null);
    const timer = window.setTimeout(() => {
      updateDeveloperAllowanceDefaults({ ...parsedPayload.payload, dryRun: true })
        .then((res) => {
          if (previewSeq.current === seq) {
            setPreview(res as ExtendedUpdateDeveloperAllowanceDefaultsResponse);
          }
        })
        .catch((err) => {
          if (previewSeq.current === seq) {
            setPreview(null);
            setPreviewError(err instanceof Error ? err.message : 'Could not preview impact.');
          }
        })
        .finally(() => {
          if (previewSeq.current === seq) {
            setPreviewLoading(false);
          }
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [dialogOpen, parsedPayload]);

  function openEditor(preset?: MemberAllowancePreset) {
    if (!data) return;
    setSaveError(null);
    setPreview(null);
    setPreviewError(null);
    setResetCustomOverrides(false);
    setEffectiveMode('immediate');
    if (preset) {
      setDailyInput(String(preset.dailyUsdLimit));
      setMonthlyInput('');
      setMonthlyUncapped(true);
    } else {
      setDailyInput(data.dailyUsdLimit === null ? '' : String(data.dailyUsdLimit));
      const isUncapped = Boolean(data.monthlyUncapped) || data.monthlyUsdLimit <= 0;
      setMonthlyUncapped(isUncapped);
      setMonthlyInput(isUncapped ? '' : String(data.monthlyUsdLimit));
    }
    setDialogOpen(true);
  }

  async function handleCommit() {
    if (!parsedPayload.valid) {
      setSaveError(parsedPayload.message);
      return;
    }
    setSaving(true);
    setSaveError(null);
    setBannerError(null);
    try {
      const requestBody: ExtendedUpdateDeveloperAllowanceDefaultsInput = {
        ...parsedPayload.payload,
        dryRun: false,
        effectiveMode,
      };
      const updated = (await updateDeveloperAllowanceDefaults(
        requestBody as UpdateDeveloperAllowanceDefaultsInput,
      )) as ExtendedUpdateDeveloperAllowanceDefaultsResponse;
      if (effectiveMode === 'tomorrow' || updated.scheduledForDate) {
        const scheduledDate =
          updated.scheduledForDate ?? updated.pendingDefault?.effectiveDate ?? 'tomorrow';
        const nextDaily =
          updated.pendingDefault !== undefined
            ? updated.pendingDefault?.dailyUsdLimit ?? null
            : parsedPayload.payload.dailyUsdLimit;
        const dailyLabel = nextDaily !== null ? `${formatCapMoney(nextDaily)}/day` : 'no daily cap';
        setData((prev) => ({
          ...(prev ?? updated),
          ...updated,
          pendingDefault:
            updated.pendingDefault ??
            prev?.pendingDefault ?? {
              dailyUsdLimit: parsedPayload.payload.dailyUsdLimit,
              monthlyUsdLimit: parsedPayload.payload.monthlyUsdLimit,
              monthlyUncapped: parsedPayload.payload.monthlyUncapped,
              resetCustomOverrides: parsedPayload.payload.resetCustomOverrides,
              effectiveDate: scheduledDate,
              updatedBy: '',
              setAt: new Date().toISOString(),
            },
        }));
        setUndoState(null);
        setBannerInfo(null);
        setDialogOpen(false);
        pushToast({
          variant: 'success',
          title: 'Default change scheduled',
          description: `Default changes to ${dailyLabel} on ${scheduledDate}.`,
        });
      } else {
        const impactText = describeImpactPreview(updated, parsedPayload.payload.resetCustomOverrides);
        setData({ ...updated, pendingDefault: updated.pendingDefault ?? null });
        setBannerInfo(null);
        setUndoState(
          updated.undoToken ? { token: updated.undoToken, summaryText: impactText } : null,
        );
        setDialogOpen(false);
        pushToast({
          variant: 'success',
          title: 'Company default allowance updated',
          description: impactText,
        });
      }
      onUpdated?.();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not update developer defaults.');
    } finally {
      setSaving(false);
    }
  }

  async function handleUndo() {
    if (!undoState || undoing) return;
    setUndoing(true);
    setBannerError(null);
    try {
      const res = await undoDeveloperAllowanceDefaults(undoState.token);
      const restored = `Restored prior limits for ${pluralize(res.restoredCount, 'person', 'people')}.`;
      const skipped =
        res.skippedChangedCount > 0
          ? ` ${pluralize(res.skippedChangedCount, 'person', 'people')} changed in between and kept the newer limit.`
          : '';
      const message = `${restored}${skipped}`;
      setUndoState(null);
      setBannerInfo(message);
      if (res.summary) {
        setData(res.summary);
      } else {
        setData((prev) =>
          prev
            ? {
                ...prev,
                ...(res.dailyUsdLimit !== undefined ? { dailyUsdLimit: res.dailyUsdLimit } : {}),
                ...(res.monthlyUsdLimit !== undefined ? { monthlyUsdLimit: res.monthlyUsdLimit } : {}),
                ...(res.monthlyUncapped !== undefined ? { monthlyUncapped: res.monthlyUncapped } : {}),
              }
            : prev,
        );
        void loadDefaults();
      }
      pushToast({
        variant: 'success',
        title: 'Default change undone',
        description: message,
      });
      onUpdated?.();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not undo the default change.');
    } finally {
      setUndoing(false);
    }
  }

  async function handleCancelPending() {
    if (!data?.pendingDefault || cancelingPending) return;
    setCancelingPending(true);
    setBannerError(null);
    try {
      const res = await cancelPendingDeveloperAllowanceDefaults();
      setData((prev) => (res.summary ? res.summary : prev ? { ...prev, pendingDefault: null } : prev));
      pushToast({
        variant: 'success',
        title: 'Scheduled default change canceled',
      });
      onUpdated?.();
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Could not cancel the scheduled default change.',
      );
    } finally {
      setCancelingPending(false);
    }
  }

  const activePresetId = useMemo(() => {
    if (!data || data.dailyUsdLimit === null) return null;
    return (
      MEMBER_ALLOWANCE_PRESETS.find((p) => p.dailyUsdLimit === data.dailyUsdLimit)?.id ?? null
    );
  }, [data]);

  const parts = useMemo(() => (data ? buildAllowanceCoverageParts(data) : []), [data]);

  const dailyDisplay =
    data?.dailyUsdLimit !== null && data?.dailyUsdLimit !== undefined
      ? `${formatCapMoney(data.dailyUsdLimit)} / day`
      : 'No daily cap';
  const hasExplicitMonthlyCeiling =
    Boolean(data) && !data!.monthlyUncapped && data!.monthlyUsdLimit > 0;
  const monthlyDisplay = hasExplicitMonthlyCeiling
    ? `${formatCapMoney(data!.monthlyUsdLimit)} / month`
    : null;

  return (
    <>
      <Card
        span={12}
        wide
        icon={Users}
        title="Default developer allowance"
        finding={
          data
            ? `**${data.inheritingCompanyCount} of ${data.totalActiveUsers}** active developers follow the company daily allowance automatically.`
            : undefined
        }
        info="People get a daily allowance that resets at midnight. Business units and teams share monthly budget pools below. Units and teams can override the developer daily default, and custom individual overrides stay intact."
        testId="developer-defaults-card"
        action={
          canEdit && data ? (
            <button
              type="button"
              data-testid="btn-edit-developer-defaults"
              onClick={() => openEditor()}
              className="ledger-btn-primary ledger-btn-sm"
            >
              <SlidersHorizontal className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Edit default
            </button>
          ) : null
        }
      >
        {loading ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-9 w-72" />
            <Skeleton className="h-4 w-full" />
          </div>
        ) : error && !data ? (
          <LoadError what="Developer allowance defaults" detail={error} onRetry={() => void loadDefaults()} />
        ) : data ? (
          <div className="space-y-4">
            {bannerError ? (
              <Callout tone="bad" alert testId="defaults-banner-error">
                <p className="text-small text-bad">{bannerError}</p>
              </Callout>
            ) : null}

            {undoState ? (
              <Callout
                tone="good"
                title="Company default allowance updated"
                testId="defaults-undo-banner"
                action={
                  canEdit ? (
                    <button
                      type="button"
                      data-testid="defaults-undo-btn"
                      disabled={undoing}
                      aria-busy={undoing || undefined}
                      onClick={() => void handleUndo()}
                      className="ledger-btn-secondary ledger-btn-sm shrink-0"
                    >
                      <Undo2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      {undoing ? 'Undoing…' : 'Undo'}
                    </button>
                  ) : null
                }
              >
                <p className="text-small text-mid">{undoState.summaryText}</p>
              </Callout>
            ) : bannerInfo ? (
              <Callout tone="good" testId="defaults-restored-banner">
                <p className="text-small text-ink">{bannerInfo}</p>
              </Callout>
            ) : null}

            {data.pendingDefault ? (
              <Callout
                tone="info"
                testId="defaults-pending-banner"
                action={
                  canEdit ? (
                    <button
                      type="button"
                      data-testid="defaults-cancel-pending-btn"
                      disabled={cancelingPending}
                      aria-busy={cancelingPending || undefined}
                      onClick={() => void handleCancelPending()}
                      className="ledger-btn-secondary ledger-btn-sm shrink-0"
                    >
                      {cancelingPending ? 'Canceling…' : 'Cancel'}
                    </button>
                  ) : null
                }
              >
                <p className="text-small font-medium text-ink">
                  Default changes to{' '}
                  {data.pendingDefault.dailyUsdLimit !== null
                    ? `${formatCapMoney(data.pendingDefault.dailyUsdLimit)}/day`
                    : 'no daily cap'}{' '}
                  on {data.pendingDefault.effectiveDate}.
                </p>
              </Callout>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-caption font-medium text-muted">
                  Company default per developer · resets at midnight
                </p>
                <p
                  data-testid="developer-defaults-headline"
                  className="mt-0.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 font-mono-tabular text-title font-semibold tracking-[-0.025em] text-secondary-ink"
                >
                  <span>{dailyDisplay}</span>
                  {monthlyDisplay ? (
                    <>
                      <span aria-hidden="true" className="text-muted">·</span>
                      <span className="text-lead font-medium text-mid">{monthlyDisplay} ceiling</span>
                    </>
                  ) : null}
                </p>
              </div>

              {canEdit ? (
                <div
                  role="group"
                  aria-label="Developer daily allowance presets"
                  data-testid="developer-defaults-presets"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {MEMBER_ALLOWANCE_PRESETS.map((preset) => {
                    const active = activePresetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`dev-default-preset-${preset.id}`}
                        aria-pressed={active}
                        title={preset.description}
                        onClick={() => openEditor(preset)}
                        className={cn(
                          'inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 text-small transition-colors',
                          active
                            ? 'border-plot bg-accent-subtle font-semibold text-plot'
                            : 'border-line bg-card text-mid hover:border-line-strong hover:bg-well hover:text-ink',
                        )}
                      >
                        <span>{preset.label}</span>
                        <span className="font-mono-tabular text-caption opacity-85">
                          {formatCapMoney(preset.dailyUsdLimit)}/d
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="space-y-2.5 rounded-xl border border-line bg-paper/70 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-small font-medium text-ink">
                  Allowance coverage ({pluralize(data.totalActiveUsers, 'active developer', 'active developers')})
                </p>
                <Link
                  to={{ page: 'budgets', view: 'users' }}
                  data-testid="developer-defaults-people-link"
                  className="inline-flex items-center gap-1 text-small font-medium text-plot underline-offset-2 hover:underline"
                >
                  View user caps
                  <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
              <SplitBar
                height={14}
                label="Developer allowance inheritance breakdown"
                parts={parts}
              />
              <Legend
                items={parts.map((p) => ({
                  id: p.id,
                  label: p.label,
                  color: p.color,
                  display: p.display,
                }))}
              />
            </div>

            {data.scopeOverrides.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 text-caption font-medium text-muted">
                  <Layers className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Unit &amp; team defaults:
                </span>
                {data.scopeOverrides.map((scope) => {
                  const summary = formatScopeOverrideSummary(scope);
                  const hint = `${pluralize(scope.inheritingUserCount, 'inheriting member', 'inheriting members')} of ${scope.activeUserCount} active`;
                  return onSelectScopeOverride ? (
                    <button
                      key={`${scope.scopeType}:${scope.scopeId}`}
                      type="button"
                      data-testid="dev-default-scope-override"
                      title={hint}
                      onClick={() => onSelectScopeOverride(scope)}
                      className="inline-flex min-h-7 items-center rounded-full border border-accent-border bg-accent-subtle px-2.5 font-mono-tabular text-caption font-medium text-plot transition-colors hover:border-plot"
                    >
                      {summary}
                    </button>
                  ) : (
                    <Chip key={`${scope.scopeType}:${scope.scopeId}`} tone="blue" title={hint}>
                      <span data-testid="dev-default-scope-override" className="font-mono-tabular">
                        {summary}
                      </span>
                    </Chip>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>

      {dialogOpen ? (
        <Dialog
          title="Edit company default allowance"
          icon={SlidersHorizontal}
          tone="blue"
          size="md"
          busy={saving}
          testId="developer-defaults-dialog"
          onClose={() => setDialogOpen(false)}
          footer={
            <>
              <button
                type="button"
                disabled={saving}
                onClick={() => setDialogOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-save-developer-defaults"
                disabled={saving || !parsedPayload.valid}
                aria-busy={saving || undefined}
                onClick={() => void handleCommit()}
                className="ledger-btn-primary"
              >
                {saving
                  ? effectiveMode === 'tomorrow'
                    ? 'Scheduling…'
                    : 'Updating…'
                  : effectiveMode === 'tomorrow'
                    ? 'Schedule default'
                    : 'Update default'}
              </button>
            </>
          }
        >
          <div className="space-y-3">
            <p className="text-small text-mid">
              Applies to every developer who inherits the company default and all future hires.
            </p>

            {saveError ? (
              <p
                role="alert"
                className="rounded-lg border border-status-blocked-border bg-bad-soft px-3 py-2 text-small text-bad"
              >
                {saveError}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-1.5">
              {MEMBER_ALLOWANCE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    setDailyInput(String(preset.dailyUsdLimit));
                    setMonthlyInput('');
                    setMonthlyUncapped(true);
                  }}
                  className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-line bg-well px-2.5 text-caption font-medium text-ink transition-colors hover:border-line-strong hover:bg-card"
                >
                  {preset.label}
                  <span className="font-mono-tabular text-muted">
                    {formatCapMoney(preset.dailyUsdLimit)}/d
                  </span>
                </button>
              ))}
            </div>

            <div>
              <label htmlFor="dev-default-daily-input" className="ledger-label">
                Daily allowance (USD)
              </label>
              <input
                id="dev-default-daily-input"
                data-testid="dev-default-daily-input"
                type="number"
                min="0"
                step="1"
                placeholder="25"
                value={dailyInput}
                onChange={(e) => setDailyInput(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Resets every midnight. Business units and teams control shared monthly budget pools.
              </p>
            </div>

            <details
              open={!monthlyUncapped}
              data-testid="dev-default-optional-monthly"
              className="rounded-xl border border-line bg-paper/50 px-3.5 py-2.5"
            >
              <summary className="cursor-pointer select-none text-small font-medium text-mid hover:text-ink">
                Optional monthly personal ceiling
                {!monthlyUncapped && monthlyInput ? (
                  <span className="ml-2 font-mono-tabular text-caption text-plot">
                    (${monthlyInput}/mo)
                  </span>
                ) : (
                  <span className="ml-2 text-caption text-muted">(Off by default)</span>
                )}
              </summary>
              <div className="mt-3 space-y-2.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-small text-ink">
                  <input
                    id="dev-default-monthly-uncapped"
                    data-testid="dev-default-monthly-uncapped"
                    type="checkbox"
                    checked={!monthlyUncapped}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      setMonthlyUncapped(!enabled);
                      if (enabled && !monthlyInput.trim()) setMonthlyInput('200');
                    }}
                    className="rounded border-line accent-plot"
                  />
                  Enforce a separate monthly personal ceiling
                </label>
                {!monthlyUncapped ? (
                  <div>
                    <label htmlFor="dev-default-monthly-input" className="ledger-label">
                      Monthly personal ceiling (USD)
                    </label>
                    <input
                      id="dev-default-monthly-input"
                      data-testid="dev-default-monthly-input"
                      type="number"
                      min="0"
                      step="1"
                      placeholder="200"
                      value={monthlyInput}
                      onChange={(e) => setMonthlyInput(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                ) : null}
              </div>
            </details>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-paper/70 px-3 py-2.5 text-small text-ink">
              <input
                id="dev-default-reset-custom"
                data-testid="dev-default-reset-custom"
                type="checkbox"
                checked={resetCustomOverrides}
                onChange={(e) => setResetCustomOverrides(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 rounded border-line accent-plot"
              />
              <span>
                <span className="block font-medium">Reset custom overrides too</span>
                <span className="block text-caption text-muted">
                  Switches developers with custom individual caps back to following this default.
                </span>
              </span>
            </label>

            <div>
              <span className="ledger-label">When to apply</span>
              <div
                role="radiogroup"
                aria-label="When to apply"
                data-testid="defaults-effective-mode"
                className="grid grid-cols-2 gap-1 rounded-lg bg-well p-0.5"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveMode === 'immediate'}
                  data-testid="defaults-effective-mode-immediate"
                  onClick={() => setEffectiveMode('immediate')}
                  className={cn(
                    'rounded-md py-1.5 text-small font-medium transition-colors',
                    effectiveMode === 'immediate' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                  )}
                >
                  Apply now
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveMode === 'tomorrow'}
                  data-testid="defaults-effective-mode-tomorrow"
                  onClick={() => setEffectiveMode('tomorrow')}
                  className={cn(
                    'rounded-md py-1.5 text-small font-medium transition-colors',
                    effectiveMode === 'tomorrow' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                  )}
                >
                  Start tomorrow
                </button>
              </div>
              <p className="ledger-hint">
                {effectiveMode === 'tomorrow'
                  ? 'Current limits stay in place today. The new default starts at the next daily reset.'
                  : 'Takes effect right away for everyone who follows this default.'}
              </p>
            </div>

            <div
              data-testid="dev-default-impact-preview"
              className="rounded-xl border border-accent-border bg-accent-subtle px-3.5 py-2.5 text-small text-ink"
            >
              {!parsedPayload.valid ? (
                <p className="text-bad">{parsedPayload.message}</p>
              ) : previewLoading && !preview ? (
                <p className="text-mid">Calculating rollout impact…</p>
              ) : previewError ? (
                <p className="text-warn">{previewError}</p>
              ) : preview ? (
                <div className="space-y-2">
                  <p className="font-medium text-ink">
                    {describeImpactPreview(preview, resetCustomOverrides)}
                  </p>
                  {(preview.alreadyOverNewLimitCount ?? 0) > 0 ? (
                    <div
                      role="status"
                      data-testid="defaults-already-over-warning"
                      className="flex items-start gap-2 rounded-lg border border-status-alert-border bg-warn-soft px-3 py-2 text-small text-warn"
                    >
                      <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium">
                          {describeAlreadyOverWarning(
                            preview.alreadyOverNewLimitCount ?? 0,
                            parsedPayload.payload.dailyUsdLimit,
                          )}
                        </p>
                        {preview.sampleAlreadyOverUsers && preview.sampleAlreadyOverUsers.length > 0 ? (
                          <p className="text-caption text-mid">
                            Includes{' '}
                            {preview.sampleAlreadyOverUsers
                              .slice(0, 5)
                              .map((u) => `${u.displayName || u.email} (${formatCapMoney(u.todaySpendUsd)})`)
                              .join(', ')}
                            .
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {preview.sampleUsers && preview.sampleUsers.length > 0 ? (
                    <ul className="space-y-1 border-t border-accent-border/70 pt-2 text-caption text-mid">
                      {preview.sampleUsers.slice(0, 4).map((su) => (
                        <li key={su.userId} className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-ink">{su.displayName}</span>
                          <span className="shrink-0 font-mono-tabular">
                            {su.currentDailyUsd === null ? 'No daily' : `${formatCapMoney(su.currentDailyUsd)}/d`} →{' '}
                            <strong className="font-semibold text-ink">
                              {su.nextDailyUsd === null ? 'No daily' : `${formatCapMoney(su.nextDailyUsd)}/d`}
                            </strong>
                            {!monthlyUncapped ? (
                              <>
                                {' · '}
                                {formatCapMoney(su.currentMonthlyUsd)} →{' '}
                                <strong className="font-semibold text-ink">
                                  {formatCapMoney(su.nextMonthlyUsd)}/mo
                                </strong>
                              </>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}
