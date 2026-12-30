import { useEffect, useMemo, useState } from 'react';
import type { DisplayCurrency } from '@agy/shared';
import { nextMonthlyReset } from '@agy/shared';
import {
  CalendarClock,
  Check,
  Clock,
  Clock3,
  DollarSign,
  Globe,
  ListChecks,
  Pencil,
  RotateCcw,
  SlidersHorizontal,
  Target,
} from 'lucide-react';
import { getUsageAnalytics } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency } from '../../utils/format';
import { formatHumanDate, getTodayDateKeyInTz } from '../finops/finopsFormat';
import { setupSteps } from '../home/SetupCard';
import { useToast } from '../ToastProvider';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { MenuButton } from '../ui/Menu';
import { SearchableSelect } from '../ui/SearchableSelect';
import { DonutChart, formatCount } from '../viz';
import { ConfigurationFileCard } from './GeneralTools';
import { ConfirmDialog, CopyButton, Field } from './SettingsCard';
import { Invalid, useSettings, useSettingsCard } from './settingsStore';

const CURRENCIES: ReadonlyArray<{ code: DisplayCurrency; name: string; symbol: string; usualRate: number }> = [
  { code: 'USD', name: 'US dollars', symbol: '$', usualRate: 1 },
  { code: 'THB', name: 'Thai baht', symbol: '฿', usualRate: 35 },
  { code: 'SGD', name: 'Singapore dollars', symbol: 'S$', usualRate: 1.34 },
  { code: 'IDR', name: 'Indonesian rupiah', symbol: 'Rp', usualRate: 15800 },
  { code: 'JPY', name: 'Japanese yen', symbol: '¥', usualRate: 150 },
  { code: 'AUD', name: 'Australian dollars', symbol: 'A$', usualRate: 1.53 },
];

const CACHE_MIN = 30;
const CACHE_MAX = 95;

/**
 * Resolves the next display currency and exchange rate when changing the selector.
 * Preserves a custom non-1 rate only when keeping the same non-USD currency; switching to
 * any other currency always resets to that currency's standard rate (preventing e.g. THB 35 -> SGD 35).
 */
export function resolveCurrencySelection(
  current: { currency: string; rate: string },
  nextCode: string,
): { currency: DisplayCurrency; rate: string } {
  const next = CURRENCIES.find((c) => c.code === nextCode) ?? CURRENCIES[0];
  const now = Number(current.rate);
  const keep =
    next.code === current.currency &&
    next.code !== 'USD' &&
    Number.isFinite(now) &&
    now > 0 &&
    now !== 1;
  return { currency: next.code, rate: keep ? current.rate : String(next.usualRate) };
}

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Formats the scheduled billing cycle start day notice for display in Settings. */
export function formatPendingBillingCycleNote(
  pendingDay: number,
  effectiveAt: string | null | undefined,
  timeZone: string,
): string {
  const dayLabel = pendingDay === 1 ? 'Day 1 (calendar month)' : `Day ${pendingDay}`;
  const safeTz = isTimeZone(timeZone) ? timeZone : 'UTC';
  const effectiveDate = effectiveAt ? formatHumanDate(effectiveAt, safeTz) : null;
  if (effectiveDate && effectiveDate !== 'Not set') {
    return `Scheduled: switches to ${dayLabel} on ${effectiveDate}.`;
  }
  return `Scheduled: switches to ${dayLabel} at the next billing period.`;
}

function clampCache(pct: number): number {
  return Math.min(CACHE_MAX, Math.max(CACHE_MIN, pct));
}

const cacheShare = (pct: number) =>
  (100 * (clampCache(pct) - CACHE_MIN)) / (CACHE_MAX - CACHE_MIN);

function SetupAndEndpointsCard({ requestCount }: { requestCount: number }) {
  const session = useSession();
  const { openSetup, restartSetup, health, capabilities } = session;
  const { settings, canEdit } = useSettings();
  const { pushToast } = useToast();

  const [askingReset, setAskingReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  const urlCard = useSettingsCard('addresses', {
    console: settings.controlPlaneHost,
    gateway: settings.gatewayPublicHost,
  });

  // Guard partial test-mock trees that omit `totals`.
  const safeSession = useMemo(
    () =>
      session.tree && !session.tree.totals
        ? {
            ...session,
            tree: {
              ...session.tree,
              totals: {
                activeUsers: 0,
                totalUsers: 0,
                activeTeams: 0,
                activeBusinessUnits: 0,
              } as never,
            },
          }
        : session,
    [session],
  );
  const steps = useMemo(() => setupSteps(safeSession, requestCount), [safeSession, requestCount]);
  const doneCount = steps.filter((s) => s.done).length;
  const allDone = doneCount === steps.length;

  const consoleHealthy =
    health?.status === 'ok' || health?.dbConnected === true || Boolean(settings.controlPlaneHost);
  const gatewayLive = capabilities.liveGatewayConnected === true;

  async function resetGuide() {
    if (!restartSetup) return;
    setResetting(true);
    try {
      await restartSetup();
      setAskingReset(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not reset setup guide',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setResetting(false);
    }
  }

  return (
    <Card
      span={12}
      wide
      icon={ListChecks}
      tone={allDone ? 'good' : 'blue'}
      testId="ops-setup-wizard-card"
      title="Setup readiness & live endpoints"
      finding={`**${doneCount} of ${steps.length}** setup steps complete`}
      info="Tracks initial workspace onboarding alongside the live Console and AI Gateway endpoints embedded in emails and extension bundles."
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {openSetup ? (
            <button
              type="button"
              id="btn-ops-open-wizard"
              data-testid="btn-ops-open-wizard"
              onClick={openSetup}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Open setup guide
            </button>
          ) : null}
          {restartSetup ? (
            <MenuButton
              label="Setup guide actions"
              icon
              testId="btn-ops-wizard-more"
              items={[
                {
                  id: 'reset-guide',
                  label: 'Reset setup guide',
                  hint: 'Restart onboarding from step 1 without changing data',
                  icon: RotateCcw,
                  danger: true,
                  onSelect: () => setAskingReset(true),
                },
              ]}
            />
          ) : null}
        </div>
      }
    >
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: Real 6-step Setup Readiness Donut + clickable checklist */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center lg:col-span-7">
          <div className="mx-auto w-[96px] shrink-0 sm:mx-0">
            <DonutChart
              label="Setup readiness"
              parts={[
                {
                  id: 'done',
                  label: 'Complete',
                  value: doneCount,
                  color: allDone ? 'var(--good-fill)' : 'var(--viz-1)',
                  display: `${doneCount} of ${steps.length}`,
                },
              ]}
              total={steps.length}
              thickness={10}
              height={96}
              format={formatCount}
              centre={
                <span className="font-mono-tabular text-title font-semibold text-secondary-ink">
                  {doneCount}/{steps.length}
                </span>
              }
            />
          </div>
          <ol className="grid min-w-0 flex-1 grid-cols-1 gap-1.5 sm:grid-cols-2" data-testid="settings-setup-checklist">
            {steps.map((step) => {
              const rowContent = (
                <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line bg-paper px-2 py-1.5 transition-colors hover:border-line-strong">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-4 shrink-0 place-items-center rounded-full',
                      step.done ? 'bg-good-soft text-good' : 'bg-well text-mid',
                    )}
                  >
                    {step.done ? (
                      <Check className="size-2.5" strokeWidth={2.5} />
                    ) : (
                      <Clock3 className="size-2.5" strokeWidth={1.75} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-caption font-medium text-ink" title={step.detail}>
                    {step.title}
                  </span>
                </div>
              );
              return (
                <li key={step.id} data-testid={`settings-setup-step-${step.id}`}>
                  {step.to ? (
                    <Link to={step.to} className="block focus-visible:rounded-lg">
                      {rowContent}
                    </Link>
                  ) : (
                    rowContent
                  )}
                </li>
              );
            })}
          </ol>
        </div>

        {/* Right: Non-truncated Service URLs with live reachability dots, copy, and inline edit */}
        <div className="flex flex-col gap-3 border-t border-line pt-4 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Globe className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              <h3 className="text-small font-semibold text-secondary-ink">Service URLs</h3>
              {urlCard.dirty ? <Chip tone="warn">Unsaved</Chip> : null}
            </div>
            {canEdit && !urlCard.editing ? (
              <button
                type="button"
                data-testid="btn-edit-service-urls"
                onClick={() => urlCard.edit()}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                <Pencil className="size-3" strokeWidth={1.75} aria-hidden="true" />
                Edit URLs
              </button>
            ) : null}
          </div>

          {urlCard.editing ? (
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void urlCard.submit(() => {
                  const controlPlaneHost = urlCard.value.console.trim();
                  const gatewayPublicHost = urlCard.value.gateway.trim();
                  if (!controlPlaneHost || !gatewayPublicHost) {
                    throw new Invalid('Enter both Console and Gateway URLs.');
                  }
                  return { controlPlaneHost, gatewayPublicHost };
                }, 'Service URLs saved');
              }}
              className="anim-fade space-y-3"
            >
              <Field label="Console URL" htmlFor="ops-control-plane-host">
                <input
                  id="ops-control-plane-host"
                  data-testid="ops-control-plane-host"
                  type="url"
                  value={urlCard.value.console}
                  onChange={(e) => urlCard.set({ console: e.target.value })}
                  placeholder="https://ai-console.example.com"
                  className="ledger-input font-code"
                />
              </Field>
              <Field label="Gateway URL" htmlFor="ops-gateway-host">
                <input
                  id="ops-gateway-host"
                  data-testid="ops-gateway-host"
                  type="url"
                  value={urlCard.value.gateway}
                  onChange={(e) => urlCard.set({ gateway: e.target.value })}
                  placeholder="https://ai-gateway.example.com"
                  className="ledger-input font-code"
                />
              </Field>
              {urlCard.error ? (
                <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
                  {urlCard.error}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={!urlCard.dirty || urlCard.saving}
                  aria-busy={urlCard.saving || undefined}
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  {urlCard.saving ? 'Saving…' : 'Save URLs'}
                </button>
                <button
                  type="button"
                  disabled={urlCard.saving}
                  onClick={() => urlCard.cancel()}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-2.5">
              {[
                {
                  id: 'console',
                  label: 'Console URL',
                  value: settings.controlPlaneHost,
                  live: consoleHealthy,
                  statusText: consoleHealthy ? 'Reachable' : 'Not configured',
                },
                {
                  id: 'gateway',
                  label: 'Gateway URL',
                  value: settings.gatewayPublicHost,
                  live: gatewayLive,
                  statusText: !settings.gatewayPublicHost
                    ? 'Not configured'
                    : gatewayLive
                      ? 'Connected'
                      : 'Local mode',
                },
              ].map((ep) => (
                <div
                  key={ep.id}
                  data-testid={`service-url-row-${ep.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full',
                          !ep.value
                            ? 'bg-line-strong'
                            : ep.live
                              ? 'bg-[var(--good-fill)]'
                              : 'bg-[var(--warn-fill)]',
                        )}
                      />
                      <span className="text-caption font-medium text-mid">{ep.label}</span>
                      <span className="text-caption text-muted">· {ep.statusText}</span>
                    </div>
                    <p className="mt-0.5 break-all font-code text-caption font-medium text-ink select-all">
                      {ep.value || 'Not configured'}
                    </p>
                  </div>
                  {ep.value ? (
                    <CopyButton text={ep.value} label="Copy" />
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {askingReset ? (
        <ConfirmDialog
          title="Reset the setup guide?"
          icon={RotateCcw}
          danger
          busy={resetting}
          confirm="Reset and open"
          onConfirm={() => void resetGuide()}
          onClose={() => setAskingReset(false)}
        >
          <p>The guide restarts from step 1. Existing budgets, models, and users remain unchanged.</p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

function WorkspaceDefaultsCard({
  liveCacheHitPct,
}: {
  liveCacheHitPct: number | null;
}) {
  const { settings, canEdit, save } = useSettings();
  const { pushToast } = useToast();
  const [cancelingPending, setCancelingPending] = useState(false);
  const seat =
    settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0
      ? settings.seatBenchmarkUsdPerUser!
      : null;

  const activeBillingDay = settings.billingCycleStartDay ?? 1;
  const pendingBillingDay =
    typeof settings.pendingBillingCycleStartDay === 'number' &&
    settings.pendingBillingCycleStartDay >= 1 &&
    settings.pendingBillingCycleStartDay <= 28 &&
    settings.pendingBillingCycleStartDay !== activeBillingDay
      ? settings.pendingBillingCycleStartDay
      : null;
  const pendingEffectiveAt =
    pendingBillingDay !== null ? (settings.pendingBillingCycleEffectiveAt ?? null) : null;

  const card = useSettingsCard('workspace-defaults', {
    zone: settings.defaultResetTimezone,
    day: String(activeBillingDay),
    currency: (settings.displayCurrency ?? 'USD') as string,
    rate: String(settings.exchangeRateToUsd ?? 1),
    cache: String(clampCache(settings.cacheTargetPct ?? 70)),
    compare: seat !== null,
    price: seat === null ? '' : String(seat),
  });

  const { zone, day, currency, rate, cache, compare, price } = card.value;

  const zoneOptions = useMemo(() => {
    const base = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])];
    const unique = Array.from(new Set(zone && !base.includes(zone) ? [zone, ...base] : base));
    return unique.map((name) => ({
      value: name,
      label: name,
      searchText: name.replace(/[/_]/g, ' '),
    }));
  }, [zone]);

  const chosenCurrency = CURRENCIES.find((c) => c.code === currency) ?? CURRENCIES[0];
  const isUsd = chosenCurrency.code === 'USD';
  const rateNumber = isUsd ? 1 : Number(rate);
  const validRate = Number.isFinite(rateNumber) && rateNumber > 0;

  const effectiveTimeZone = isTimeZone(zone) ? zone : 'UTC';
  const nextResetDate = useMemo(
    () => formatHumanDate(nextMonthlyReset(getTodayDateKeyInTz(effectiveTimeZone), activeBillingDay)),
    [effectiveTimeZone, activeBillingDay],
  );

  const cacheVal = Number(cache);
  const displayCache = Number.isFinite(cacheVal) ? clampCache(Math.round(cacheVal)) : 70;
  const cacheTicks = [30, 50, 70, 85, 95];

  async function handleCancelPendingBillingDay() {
    if (!canEdit || cancelingPending) return;
    setCancelingPending(true);
    try {
      await save({ pendingBillingCycleStartDay: null });
      card.set({ day: String(activeBillingDay) });
      pushToast({ variant: 'success', title: 'Scheduled billing cycle change canceled' });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not cancel scheduled change',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setCancelingPending(false);
    }
  }

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit || !card.dirty || card.saving) return;
    const requestedDay = Number(day) || 1;
    const dayChanged = requestedDay !== activeBillingDay;
    void card.submit(() => {
      const defaultResetTimezone = zone.trim() || 'UTC';
      if (!isTimeZone(defaultResetTimezone)) {
        throw new Invalid('Select a valid IANA time zone (e.g., Asia/Bangkok).');
      }
      if (!validRate) {
        throw new Invalid('Enter an exchange rate above zero.');
      }
      const goal = Number(cache);
      if (cache.trim() === '' || !(goal >= CACHE_MIN && goal <= CACHE_MAX)) {
        throw new Invalid(`Enter a cache target from ${CACHE_MIN}% to ${CACHE_MAX}%.`);
      }
      const amount = Number(price);
      if (compare && !(amount > 0 && amount <= 1000)) {
        throw new Invalid('Enter a seat price from $1 to $1,000, or disable the comparison.');
      }
      return {
        defaultResetTimezone,
        // Omit unchanged billingCycleStartDay so saving other defaults does not clear a scheduled change.
        ...(dayChanged ? { billingCycleStartDay: requestedDay } : {}),
        displayCurrency: chosenCurrency.code,
        exchangeRateToUsd: rateNumber,
        cacheTargetPct: Math.round(goal),
        seatBenchmarkUsdPerUser: compare ? amount : 0,
        seatPriceConfirmed: compare,
      };
    }, dayChanged ? 'Workspace defaults saved. New billing day starts next period.' : 'Workspace defaults saved');
  }

  return (
    <Card
      span={8}
      icon={SlidersHorizontal}
      testId="ops-display-currency-card"
      title="Workspace & FinOps defaults"
      finding="Time zone, billing cycle, display currency, and prompt-cache goal."
      info="All changes save together in one step. Budgets and CSV exports always remain stored in US dollars."
      action={card.dirty ? <Chip tone="warn">Unsaved changes</Chip> : null}
    >
      <form noValidate onSubmit={handleSave} className="flex flex-1 flex-col gap-5">
        {/* Section 1: Time and billing */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-small font-semibold text-secondary-ink">
              <Clock className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Time and billing
            </h3>
            <Chip tone="blue" icon={CalendarClock} data-testid="settings-next-reset-pill">
              Next reset: {nextResetDate}
            </Chip>
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <Field label="Time zone" htmlFor="ops-reset-tz">
              {canEdit ? (
                <SearchableSelect
                  id="ops-reset-tz"
                  testId="ops-reset-tz"
                  ariaLabel="Time zone"
                  value={zone}
                  onChange={(next) => card.set({ zone: next })}
                  options={zoneOptions}
                  placeholder="Select time zone…"
                  searchPlaceholder="Search IANA time zones…"
                />
              ) : (
                <p className="rounded-lg border border-line bg-paper px-3 py-2 font-mono-tabular text-small font-medium text-ink">
                  {settings.defaultResetTimezone}
                </p>
              )}
            </Field>
            <Field
              label="Billing cycle start day"
              htmlFor="ops-billing-cycle-start-day"
              hint="Changes start at the next billing period."
            >
              {canEdit ? (
                <select
                  id="ops-billing-cycle-start-day"
                  data-testid="ops-billing-cycle-start-day"
                  value={day}
                  onChange={(e) => card.set({ day: e.target.value })}
                  className="ledger-input"
                >
                  {Array.from({ length: 28 }, (_, i) => String(i + 1)).map((d) => (
                    <option key={d} value={d}>
                      {d === '1' ? 'Day 1 (calendar month)' : `Day ${d}`}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="rounded-lg border border-line bg-paper px-3 py-2 font-mono-tabular text-small font-medium text-ink">
                  Day {activeBillingDay}
                </p>
              )}
            </Field>
          </div>
          {pendingBillingDay !== null ? (
            <div
              data-testid="settings-pending-billing-cycle"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-accent-subtle/40 px-3 py-2 text-small text-ink"
            >
              <span className="flex items-center gap-2">
                <CalendarClock className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <span>
                  {formatPendingBillingCycleNote(pendingBillingDay, pendingEffectiveAt, effectiveTimeZone)}
                </span>
              </span>
              {canEdit ? (
                <button
                  type="button"
                  data-testid="btn-cancel-pending-billing-cycle"
                  disabled={cancelingPending || card.saving}
                  onClick={() => void handleCancelPendingBillingDay()}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  {cancelingPending ? 'Canceling…' : 'Cancel change'}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Section 2: Currency */}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-small font-semibold text-secondary-ink">
              <DollarSign className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Currency
            </h3>
            <Chip tone="plain" className="font-mono-tabular" data-testid="settings-currency-preview">
              {validRate
                ? `$100 displays as ${formatDisplayCurrency(100, { currency: chosenCurrency.code, rate: rateNumber })}`
                : 'Enter a positive rate'}
            </Chip>
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <Field label="Display currency" htmlFor="ops-display-currency">
              {canEdit ? (
                <select
                  id="ops-display-currency"
                  data-testid="ops-display-currency"
                  value={currency}
                  onChange={(e) => card.set(resolveCurrencySelection(card.value, e.target.value))}
                  className="ledger-input"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {`${c.code} (${c.symbol}) — ${c.name}`}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="rounded-lg border border-line bg-paper px-3 py-2 font-mono-tabular text-small font-medium text-ink">
                  {chosenCurrency.code} ({chosenCurrency.symbol})
                </p>
              )}
            </Field>
            <Field label={`Exchange rate (${chosenCurrency.code} per USD)`} htmlFor="ops-exchange-rate">
              {canEdit ? (
                <input
                  id="ops-exchange-rate"
                  data-testid="ops-exchange-rate"
                  type="number"
                  min="0.0001"
                  max="100000"
                  step="any"
                  disabled={isUsd}
                  value={isUsd ? '1' : rate}
                  onChange={(e) => card.set({ rate: e.target.value })}
                  className="ledger-input font-mono-tabular"
                />
              ) : (
                <p className="rounded-lg border border-line bg-paper px-3 py-2 font-mono-tabular text-small font-medium text-ink">
                  {isUsd ? '1.00' : `${settings.exchangeRateToUsd ?? 1} per USD`}
                </p>
              )}
            </Field>
          </div>
        </div>

        {/* Section 3: Savings goal */}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-small font-semibold text-secondary-ink">
              <Target className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Savings goal
            </h3>
            {liveCacheHitPct !== null ? (
              <Chip
                tone={liveCacheHitPct >= displayCache ? 'good' : 'blue'}
                className="font-mono-tabular"
              >
                Current 30d org rate: {Math.round(liveCacheHitPct)}%
              </Chip>
            ) : null}
          </div>

          <div className="rounded-xl border border-line bg-paper p-3.5">
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor="ops-cache-target" className="text-small font-medium text-ink">
                Prompt cache hit target
              </label>
              <span className="font-mono-tabular text-lead font-semibold text-plot">
                {displayCache}%
              </span>
            </div>

            <div className="relative mt-2.5">
              {canEdit ? (
                <input
                  id="ops-cache-target"
                  data-testid="ops-cache-target"
                  type="range"
                  min={CACHE_MIN}
                  max={CACHE_MAX}
                  step={5}
                  value={displayCache}
                  aria-valuetext={`${displayCache}% cache target`}
                  onChange={(e) => card.set({ cache: e.target.value })}
                  className="block h-6 w-full cursor-pointer accent-plot"
                />
              ) : (
                <div className="flex h-6 items-center">
                  <div className="relative h-2 w-full rounded-full bg-well">
                    <span
                      style={{ width: `${Math.max(2, cacheShare(displayCache))}%` }}
                      className="absolute inset-y-0 left-0 rounded-full bg-[var(--viz-1)]"
                    />
                  </div>
                </div>
              )}

              {liveCacheHitPct !== null ? (
                <span
                  aria-label={`Observed 30-day org cache hit rate ${Math.round(liveCacheHitPct)}%`}
                  title={`Live 30-day org cache hit rate: ${Math.round(liveCacheHitPct)}%`}
                  style={{ left: `${cacheShare(liveCacheHitPct)}%` }}
                  className="pointer-events-none absolute top-0.5 h-5 w-0.5 -translate-x-1/2 rounded-full bg-[var(--good-fill)]"
                />
              ) : null}

              <div aria-hidden="true" className="relative mt-1 h-4 text-caption text-muted">
                {cacheTicks.map((t) => (
                  <span
                    key={t}
                    style={{ left: `${cacheShare(t)}%` }}
                    className={cn(
                      'absolute whitespace-nowrap font-mono-tabular',
                      t === CACHE_MAX ? '-translate-x-full' : t !== CACHE_MIN && '-translate-x-1/2',
                    )}
                  >
                    {t}%
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {canEdit ? (
              <label className="flex min-h-8 cursor-pointer items-center gap-2.5 text-small text-ink">
                <input
                  id="ops-seat-price-confirmed"
                  data-testid="ops-seat-price-confirmed"
                  type="checkbox"
                  checked={compare}
                  onChange={(e) =>
                    card.set({
                      compare: e.target.checked,
                      price: e.target.checked ? price || '30' : seat === null ? '' : String(seat),
                    })
                  }
                  className="size-4 shrink-0 accent-plot"
                />
                Compare usage spend against a fixed seat price
              </label>
            ) : (
              <span className="text-small text-mid">
                Benchmark seat price:{' '}
                <strong className="font-mono-tabular font-semibold text-ink">
                  {seat === null ? 'Not configured' : `${formatDisplayCurrency(seat, { decimals: 2 })} / month`}
                </strong>
              </span>
            )}

            {canEdit && compare ? (
              <div className="flex items-center gap-2">
                <label htmlFor="ops-seat-benchmark" className="text-caption text-mid">
                  USD / user / mo
                </label>
                <input
                  id="ops-seat-benchmark"
                  data-testid="ops-seat-benchmark"
                  type="number"
                  min="1"
                  max="1000"
                  step="any"
                  placeholder="30"
                  value={price}
                  onChange={(e) => card.set({ price: e.target.value })}
                  className="ledger-input w-28 font-mono-tabular"
                />
              </div>
            ) : null}
          </div>
        </div>

        {/* Unified Save footer bar */}
        {canEdit ? (
          <div className="mt-auto space-y-2.5 border-t border-line pt-3.5">
            {card.error ? (
              <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
                {card.error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-caption text-muted">
                {card.dirty
                  ? 'Review your edits and save to apply across the console.'
                  : 'All workspace defaults are saved.'}
              </span>
              <div className="flex items-center gap-2">
                {card.dirty ? (
                  <button
                    type="button"
                    disabled={card.saving}
                    onClick={() => card.cancel()}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    Discard
                  </button>
                ) : null}
                <button
                  type="submit"
                  data-testid="btn-save-workspace-defaults"
                  disabled={!card.dirty || card.saving}
                  aria-busy={card.saving || undefined}
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  {card.saving ? 'Saving…' : 'Save changes'}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

export function SettingsGeneralView({ onImported }: { onImported: () => Promise<void> }) {
  const [requestCount, setRequestCount] = useState(0);
  const [liveCacheHitPct, setLiveCacheHitPct] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    getUsageAnalytics({ range: '30d' })
      .then((res) => {
        if (!active) return;
        setRequestCount(res.summary.requestCount ?? 0);
        if (res.summary.totalInputTokens > 0 && Number.isFinite(res.summary.cacheHitRatePct)) {
          setLiveCacheHitPct(res.summary.cacheHitRatePct);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  return (
    <Grid>
      <SetupAndEndpointsCard requestCount={requestCount} />
      <WorkspaceDefaultsCard liveCacheHitPct={liveCacheHitPct} />
      <ConfigurationFileCard onImported={onImported} />
    </Grid>
  );
}
