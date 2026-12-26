import { useEffect, useMemo, useState } from 'react';
import {
  describeBudgetLimits,
  peopleByLimit,
  type BudgetLimitRule,
  type BudgetLimitsResponse,
  type DeepDiveGovernanceResponse,
} from '@agy/shared';
import { Gauge, History, Users } from 'lucide-react';
import { updateBudgetLimits } from '../../api/budgetLimits';
import { ApiError } from '../../api/client';
import { getDeepDiveGovernance } from '../../api/deepDive';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency } from '../../utils/format';
import { useUnsavedChangesGuard } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { LoadError, Skeleton } from '../ui/Page';
import { LIMITS, LimitBar, clampLimit, type LimitKey } from './LimitBar';

const inWords = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const same = (a: BudgetLimitRule, b: BudgetLimitRule) => LIMITS.every((l) => a[l.key] === b[l.key]);

export const BACKTEST_DEBOUNCE_MS = 250;

export interface BacktestStripSummary {
  alertUsers: number;
  downgradeUsers: number;
  hardStopUsers: number;
  totalUsers: number;
  downgradedRequests: number;
  wouldBlockRequests: number;
  wouldBlockRequestsPct: number;
  totalRequests: number;
  simulatedSavingsUsd: number;
  baselineSavingsUsd: number;
  savingsDeltaUsd: number;
  liveDowngradeSavingsUsd: number;
}

/** Extracts 30-day historical backtest metrics and live-policy savings delta. */
export function computeBacktestSummary(
  active: DeepDiveGovernanceResponse,
  baseline: DeepDiveGovernanceResponse | null,
  isDirty: boolean,
): BacktestStripSummary | null {
  const bt = active.thresholdBacktest;
  if (!bt) return null;
  const baselineBt = baseline?.thresholdBacktest ?? bt;
  const simulatedSavingsUsd = bt.estimatedSavingsUsd;
  const baselineSavingsUsd = baselineBt.estimatedSavingsUsd;
  return {
    alertUsers: bt.impactedUsersCount,
    downgradeUsers: bt.wouldDowngradeUsersCount ?? 0,
    hardStopUsers: bt.wouldBlockUsersCount ?? 0,
    totalUsers: bt.totalUsersEvaluated,
    downgradedRequests: active.summary.downgradeCount,
    wouldBlockRequests: bt.impactedRequestsCount,
    wouldBlockRequestsPct: bt.impactedRequestsPct,
    totalRequests: bt.totalRequestsEvaluated,
    simulatedSavingsUsd,
    baselineSavingsUsd,
    savingsDeltaUsd: isDirty ? simulatedSavingsUsd - baselineSavingsUsd : 0,
    liveDowngradeSavingsUsd: active.summary.estimatedDowngradeSavingsUsd,
  };
}

function formatSignedDeltaUsd(deltaUsd: number): string {
  if (Math.abs(deltaUsd) < 0.005) return `${formatDisplayCurrency(0)} vs live`;
  const prefix = deltaUsd > 0 ? '+' : '-';
  return `${prefix}${formatDisplayCurrency(Math.abs(deltaUsd))}`;
}

/** A number field that waits until the person has finished typing, so "8" on the way to "85" moves nothing. */
function LimitField({ id, name, color, value, onCommit }: { id: LimitKey; name: string; color: string; value: number; onCommit: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (text.trim() && Number.isFinite(n)) onCommit(n);
    setText(String(value));
  };
  return (
    <label className="flex items-center gap-2 text-small text-mid">
      <span aria-hidden="true" style={{ background: color }} className="size-[9px] rounded-[3px]" />
      {name}
      <span className="relative">
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          data-testid={`limit-field-${id}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
          className="ledger-input w-[76px] [appearance:textfield] pr-7 font-mono-tabular [&::-webkit-inner-spin-button]:appearance-none"
        />
        <span aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted">
          %
        </span>
      </span>
    </label>
  );
}

export function BudgetLimitsCard({
  data,
  error,
  onRetry,
  onSaved,
  canEdit,
  watchOnly,
  cheaperOn,
  canBacktest = true,
}: {
  data: BudgetLimitsResponse | null;
  error: string | null;
  onRetry: () => void;
  onSaved: (next: BudgetLimitsResponse) => Promise<void> | void;
  canEdit: boolean;
  watchOnly: boolean;
  cheaperOn: boolean;
  canBacktest?: boolean;
}) {
  const { pushToast } = useToast();
  const [draft, setDraft] = useState<BudgetLimitRule | null>(null);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baselineGov, setBaselineGov] = useState<DeepDiveGovernanceResponse | null>(null);
  const [simulatedGov, setSimulatedGov] = useState<DeepDiveGovernanceResponse | null>(null);
  const [backtestLoading, setBacktestLoading] = useState(false);
  const [backtestError, setBacktestError] = useState<string | null>(null);
  const [backtestRetryTick, setBacktestRetryTick] = useState(0);
  useEffect(() => setDraft(data?.rule ?? null), [data?.rule]);

  const rule = draft ?? data?.rule ?? null;
  const dirty = Boolean(data && rule && !same(rule, data.rule));
  useUnsavedChangesGuard(canEdit && dirty);

  // Initial load for current live policy baseline (no debounce)
  const savedRuleKey = data?.rule
    ? `${data.rule.alertPct1}:${data.rule.downgradePct}:${data.rule.hardStopPct}`
    : null;
  useEffect(() => {
    if (!canBacktest || !data?.rule) return;
    const ctrl = new AbortController();
    setBacktestLoading(true);
    setBacktestError(null);
    getDeepDiveGovernance(
      {
        range: '30d',
        alertPct: data.rule.alertPct1,
        downgradePct: data.rule.downgradePct,
        hardStopPct: data.rule.hardStopPct,
      },
      { signal: ctrl.signal },
    )
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setBaselineGov(res);
          setBacktestLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) {
          setBacktestError(err instanceof Error ? err.message : 'Backtest unavailable.');
          setBacktestLoading(false);
        }
      });
    return () => ctrl.abort();
  }, [canBacktest, savedRuleKey, backtestRetryTick]);

  // Debounced 250ms historical backtest whenever the admin drags or edits handles
  const draftRuleKey = rule ? `${rule.alertPct1}:${rule.downgradePct}:${rule.hardStopPct}` : null;
  useEffect(() => {
    if (!canBacktest || !rule || !dirty) {
      setSimulatedGov(null);
      return;
    }
    const ctrl = new AbortController();
    setBacktestLoading(true);
    setBacktestError(null);
    const timer = setTimeout(() => {
      getDeepDiveGovernance(
        {
          range: '30d',
          alertPct: rule.alertPct1,
          downgradePct: rule.downgradePct,
          hardStopPct: rule.hardStopPct,
        },
        { signal: ctrl.signal },
      )
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setSimulatedGov(res);
            setBacktestLoading(false);
          }
        })
        .catch((err: unknown) => {
          if (!ctrl.signal.aborted) {
            setBacktestError(err instanceof Error ? err.message : 'Backtest unavailable.');
            setBacktestLoading(false);
          }
        });
    }, BACKTEST_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [canBacktest, dirty, draftRuleKey, backtestRetryTick]);

  const activeGov = dirty ? (simulatedGov ?? baselineGov) : baselineGov;
  const backtestSummary = useMemo(
    () => (activeGov ? computeBacktestSummary(activeGov, baselineGov, dirty) : null),
    [activeGov, baselineGov, dirty],
  );

  async function save() {
    if (!data || !rule) return;
    setSaving(true);
    try {
      const next = await updateBudgetLimits({ ...rule, expected: data.rule });
      setAsking(false);
      await onSaved(next);
      pushToast({
        variant: 'success',
        title: 'Budget limits saved',
        description: `Applied to ${inWords(next.changed.people, 'user')} and takes effect within 15 seconds.`,
      });
    } catch (err) {
      setAsking(false);
      const stale = err instanceof ApiError && err.status === 409;
      pushToast({
        variant: stale ? 'warning' : 'error',
        title: stale ? 'Budget limits updated by another admin' : 'Could not save budget limits',
        description: stale ? 'Loaded the latest limits to avoid overwriting recent changes.' : err instanceof Error ? err.message : 'Save failed.',
      });
      if (stale) onRetry();
    } finally {
      setSaving(false);
    }
  }

  const counts = data && rule ? peopleByLimit(data, rule) : null;
  const cheaperName = cheaperOn ? 'Auto-downgrade' : 'Auto-downgrade (off)';
  const stopName = watchOnly ? 'Hard stop (off)' : 'Hard stop';

  return (
    <Card
      icon={Gauge}
      title="Budget limits"
      finding={data && rule ? describeBudgetLimits(data, rule) : null}
      testId="budget-limits-card"
      info="Drag a handle, use the arrow keys, or enter a percentage. Segment counts show current users by budget utilization. Changes apply to all business units, teams, and users inheriting default limits; custom overrides are preserved. Default thresholds for new budgets are 70%, 90%, and 100%."
      action={
        <>
          {watchOnly ? <Chip tone="warn">Monitor only</Chip> : null}
          {canEdit && dirty ? (
            <button type="button" onClick={() => data && setDraft(data.rule)} className="ledger-btn-secondary">
              Discard
            </button>
          ) : null}
          {canEdit ? (
            <button
              type="button"
              data-testid="save-budget-limits"
              disabled={!dirty}
              onClick={() => setAsking(true)}
              className="ledger-btn-primary"
            >
              Save
            </button>
          ) : null}
        </>
      }
    >
      {error && !data ? (
        <LoadError what="Budget limits" detail={error} onRetry={onRetry} />
      ) : !data || !rule || !counts ? (
        <Skeleton className={canEdit ? 'h-[176px]' : 'h-[116px]'} />
      ) : (
        <>
          <LimitBar
            rule={rule}
            counts={[counts.fine, counts.told, counts.cheaper, counts.stopped]}
            stopName={stopName}
            cheaperName={cheaperName}
            onChange={canEdit ? (key, value) => setDraft({ ...rule, [key]: value }) : undefined}
          />
          {canBacktest ? (
            <HistoricalBacktestStrip
              rule={rule}
              summary={backtestSummary}
              isDirty={dirty}
              loading={backtestLoading}
              error={backtestError}
              onRetry={() => setBacktestRetryTick((n) => n + 1)}
            />
          ) : null}
          {canEdit ? (
            <div className="mt-4 flex flex-wrap items-center gap-x-7 gap-y-3 border-t border-line pt-3.5">
              {LIMITS.map((l) => (
                <LimitField
                  key={l.key}
                  id={l.key}
                  name={l.name}
                  color={l.color}
                  value={rule[l.key]}
                  onCommit={(n) => setDraft({ ...rule, [l.key]: clampLimit(rule, l.key, n) })}
                />
              ))}
              {data.own.people + data.own.teams + data.own.units > 0 ? (
                <span className="text-small text-muted sm:ml-auto">
                  {inWords(data.own.people + data.own.teams + data.own.units, 'custom budget override')}
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {asking && data && rule ? (
        <LimitsDialog
          data={data}
          rule={rule}
          names={['Under limit', 'Alert', cheaperName, stopName]}
          saving={saving}
          onClose={() => setAsking(false)}
          onSave={() => void save()}
        />
      ) : null}
    </Card>
  );
}

/** Crisp 30-day historical backtest strip shown directly below `LimitBar`. */
export function HistoricalBacktestStrip({
  rule,
  summary,
  isDirty,
  loading,
  error,
  onRetry,
}: {
  rule: BudgetLimitRule;
  summary: BacktestStripSummary | null;
  isDirty: boolean;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid="budget-limits-backtest-strip"
      aria-busy={loading || undefined}
      className={cn(
        'mt-3.5 rounded-xl border border-line bg-paper/70 px-4 py-3 transition-opacity duration-200',
        loading && summary && 'opacity-75',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-caption font-semibold text-mid">
          <History className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
          30-day historical backtest ({rule.alertPct1}% / {rule.downgradePct}% / {rule.hardStopPct}%)
        </span>
        <div className="flex items-center gap-1.5">
          {loading ? (
            <Chip tone="blue">Updating…</Chip>
          ) : isDirty ? (
            <Chip tone="blue">Previewing draft</Chip>
          ) : (
            <Chip tone="plain">Current live policy</Chip>
          )}
        </div>
      </div>

      {error && !summary ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-small text-muted">
          <span>Could not run 30-day backtest ({error}).</span>
          <button type="button" onClick={onRetry} className="font-medium text-plot underline-offset-2 hover:underline">
            Retry
          </button>
        </div>
      ) : !summary ? (
        <Skeleton className="mt-2.5 h-[56px] w-full rounded-lg" />
      ) : summary.totalRequests === 0 && summary.totalUsers === 0 ? (
        <p className="mt-2 text-small text-muted">
          No gateway traffic was recorded in the last 30 days to simulate against these limits.
        </p>
      ) : (
        <div className="mt-2.5 grid grid-cols-1 gap-3 border-t border-line/70 pt-2.5 sm:grid-cols-3">
          {/* 1. Users who would have hit alert / downgrade / hard stop */}
          <div className="min-w-0" data-testid="backtest-users-impact">
            <p className="text-caption text-muted">Users reaching thresholds (30d)</p>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-tabular text-small font-semibold text-ink">
              <span className="inline-flex items-center gap-1.5" title={`Users reaching ${rule.alertPct1}% alert`}>
                <span aria-hidden="true" className="size-2 rounded-full bg-[var(--warn-fill)]" />
                {summary.alertUsers.toLocaleString('en-US')} alert
              </span>
              <span className="inline-flex items-center gap-1.5" title={`Users reaching ${rule.downgradePct}% auto-downgrade`}>
                <span aria-hidden="true" className="size-2 rounded-full bg-[var(--hot-fill)]" />
                {summary.downgradeUsers.toLocaleString('en-US')} downgraded
              </span>
              <span className="inline-flex items-center gap-1.5" title={`Users reaching ${rule.hardStopPct}% hard stop`}>
                <span aria-hidden="true" className="size-2 rounded-full bg-[var(--bad-fill)]" />
                {summary.hardStopUsers.toLocaleString('en-US')} hard-stopped
              </span>
            </div>
            <p className="mt-0.5 text-caption text-muted">
              of {summary.totalUsers.toLocaleString('en-US')} active {summary.totalUsers === 1 ? 'user' : 'users'}
            </p>
          </div>

          {/* 2. Historical requests affected (downgraded vs blocked) */}
          <div className="min-w-0" data-testid="backtest-requests-impact">
            <p className="text-caption text-muted">Historical requests affected</p>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono-tabular text-small">
              <span className="font-semibold text-ink">
                {summary.downgradedRequests.toLocaleString('en-US')}{' '}
                <span className="font-sans font-normal text-mid">downgraded</span>
              </span>
              <span className="font-semibold text-bad">
                {summary.wouldBlockRequests.toLocaleString('en-US')}{' '}
                <span className="font-sans font-normal text-mid">
                  {isDirty ? 'would block' : 'blocked'} ({summary.wouldBlockRequestsPct.toFixed(1)}%)
                </span>
              </span>
            </div>
            {summary.downgradedRequests + summary.wouldBlockRequests > 0 ? (
              <SplitBar
                className="mt-1.5"
                height={6}
                label="Downgraded vs blocked requests"
                parts={[
                  {
                    id: 'downgraded',
                    label: 'Downgraded',
                    value: summary.downgradedRequests,
                    color: 'var(--hot-fill)',
                    display: summary.downgradedRequests.toLocaleString('en-US'),
                  },
                  {
                    id: 'blocked',
                    label: isDirty ? 'Would block' : 'Blocked',
                    value: summary.wouldBlockRequests,
                    color: 'var(--bad-fill)',
                    display: summary.wouldBlockRequests.toLocaleString('en-US'),
                  },
                ]}
              />
            ) : (
              <p className="mt-0.5 text-caption text-muted">
                of {summary.totalRequests.toLocaleString('en-US')} requests evaluated
              </p>
            )}
          </div>

          {/* 3. Estimated monthly savings delta vs current live policy */}
          <div className="min-w-0" data-testid="backtest-savings-delta">
            <p className="text-caption text-muted">Est. 30-day savings vs live policy</p>
            <p
              className={cn(
                'mt-1 font-mono-tabular text-lead font-semibold',
                !isDirty || Math.abs(summary.savingsDeltaUsd) < 0.005
                  ? 'text-secondary-ink'
                  : summary.savingsDeltaUsd > 0
                    ? 'text-good'
                    : 'text-warn',
              )}
            >
              {isDirty
                ? formatSignedDeltaUsd(summary.savingsDeltaUsd)
                : formatDisplayCurrency(summary.simulatedSavingsUsd)}
            </p>
            <p className="mt-0.5 text-caption text-muted">
              {isDirty
                ? `Simulated cap savings: ${formatDisplayCurrency(summary.simulatedSavingsUsd)} (live: ${formatDisplayCurrency(summary.baselineSavingsUsd)})`
                : summary.liveDowngradeSavingsUsd > 0
                  ? `Plus ${formatDisplayCurrency(summary.liveDowngradeSavingsUsd)} saved via fallback models`
                  : 'Matches current live limits'}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Says who is affected before anything is saved. */
function LimitsDialog({
  data,
  rule,
  names,
  saving,
  onClose,
  onSave,
}: {
  data: BudgetLimitsResponse;
  rule: BudgetLimitRule;
  names: readonly string[];
  saving: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const now = Object.values(peopleByLimit(data, data.rule));
  const next = Object.values(peopleByLimit(data, rule));
  const own = data.own.people + data.own.teams + data.own.units;
  const froms = [null, ...LIMITS.map((l) => l.key)] as const;
  const colors = ['var(--viz-1)', ...LIMITS.map((l) => l.color)];
  return (
    <Dialog
      title="Update default budget limits?"
      icon={Users}
      tone={next[2] + next[3] > now[2] + now[3] ? 'warn' : 'blue'}
      size="lg"
      busy={saving}
      onClose={onClose}
      testId="budget-limits-confirm"
      footer={
        <>
          <button type="button" disabled={saving} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" data-testid="confirm-budget-limits" disabled={saving} aria-busy={saving} onClick={onSave} className="ledger-btn-primary">
            {saving ? 'Saving…' : 'Save limits'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        Updates budgets for <b className="font-semibold text-ink">{inWords(data.follow.people, 'user')}</b>,{' '}
        {inWords(data.follow.teams, 'team')}, {inWords(data.follow.units, 'business unit')}, and the organization.
        {own > 0 ? ` ${inWords(own, 'custom budget override')} will remain unchanged.` : ''}
        {data.peopleWithoutCap > 0
          ? ` ${inWords(data.peopleWithoutCap, 'user')} without an individual cap ${data.peopleWithoutCap === 1 ? 'follows' : 'follow'} the team budget.`
          : ''}
      </p>
      <table data-testid="budget-limits-effect" className="mt-4 w-full text-small">
        <thead>
          <tr className="text-left text-muted">
            <th scope="col" className="pb-2 font-medium">Limit tier</th>
            <th scope="col" className="pb-2 text-right font-medium">Threshold</th>
            <th scope="col" className="pb-2 text-right font-medium">Current users</th>
            <th scope="col" className="pb-2 text-right font-medium">Projected users</th>
          </tr>
        </thead>
        <tbody className="font-mono-tabular">
          {names.map((name, i) => {
            const key = froms[i];
            const moved = key !== null && data.rule[key] !== rule[key];
            return (
              <tr key={name} className="border-t border-line">
                <th scope="row" className="py-2.5 text-left font-sans font-medium text-ink">
                  <span className="flex items-center gap-2">
                    <span aria-hidden="true" style={{ background: colors[i] }} className="size-[9px] rounded-[3px]" />
                    {name}
                  </span>
                </th>
                <td className="py-2.5 text-right text-mid">
                  {key === null ? '0%' : moved ? <><s className="text-muted">{data.rule[key]}%</s> <b className="font-semibold text-ink">{rule[key]}%</b></> : `${rule[key]}%`}
                </td>
                <td className="py-2.5 text-right text-mid">{now[i].toLocaleString('en-US')}</td>
                <td className={cn('py-2.5 text-right font-semibold', next[i] === now[i] ? 'text-mid' : 'text-ink')}>
                  {next[i].toLocaleString('en-US')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Dialog>
  );
}
