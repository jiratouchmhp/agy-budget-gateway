import { useEffect, useMemo, useRef, useState } from 'react';
import {
  describeHealth,
  isLocalSetup,
  type AlertChannelHealthSummary,
  type HealthTone,
  type UsageTimeRange,
} from '@agy/shared';
import {
  Bell,
  BellRing,
  Check,
  FlaskConical,
  Info,
  Mail,
  MessagesSquare,
  OctagonAlert,
  RefreshCw,
  Slack,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { getOpsHealthSummary, requestJson, type ExtendedOpsHealthSummaryResponse } from '../api/client';
import { getDeepDiveReliability } from '../api/deepDive';
import { getSeries } from '../api/series';
import { ConnectionsCard, KeyWarningsCard } from '../components/health/ConnectionCards';
import { ReliabilityBreakdownCard } from '../components/health/ReliabilityBreakdownCard';
import { AvailabilityBudgetCard, GatewayLatencyStackCard } from '../components/health/ReliabilityDeepDiveCards';
import { RequestPathCard } from '../components/health/RequestPathCard';
import { ServicesCard } from '../components/health/ServicesCard';
import { HoursCard, ResultsCard, resultsFromSeries, resultsFromSummary, totalOf } from '../components/health/TrafficCards';
import { formatComponentDetail, serviceInfo } from '../components/health/healthText';
import { formatHumanDateTime, sanitizePlainText } from '../components/finops/finopsFormat';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { Chip, IconTile } from '../components/ui/Chip';
import { EmptyArt } from '../components/ui/EmptyArt';
import { Segmented } from '../components/ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useLoad } from '../components/ui/useLoad';
import { Link, useRoute } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';

const OUTLOOK_ICON: Record<HealthTone, LucideIcon> = { good: Check, warn: TriangleAlert, bad: OctagonAlert, blue: FlaskConical };

export type HealthWindowId = '1d' | '7d' | '30d';

const HEALTH_WINDOWS: ReadonlyArray<{ id: HealthWindowId; label: string; title: string; phrase: string }> = [
  { id: '1d', label: '24h', title: 'Last 24 hours', phrase: 'last 24 hours' },
  { id: '7d', label: '7d', title: 'Last 7 days', phrase: 'last 7 days' },
  { id: '30d', label: '30d', title: 'Last 30 days', phrase: 'last 30 days' },
];

export const AUTO_REFRESH_MS = 30_000;

export interface AlertChannelsHealthResponse {
  channels: AlertChannelHealthSummary[];
}

export interface UsageRowGapSummary {
  today: number;
  last7Days: number;
  status: 'ok' | 'degraded' | 'unknown';
}

type HealthSummaryWithUsageGap = ExtendedOpsHealthSummaryResponse & {
  usageRowGap?: UsageRowGapSummary;
  bqDroppedRowsToday?: number;
  bqDroppedRows7d?: number;
};

/** Reads the 7-day BigQuery dropped usage row summary when returned by the health endpoint. */
export function resolveUsageRowGap(
  summary: ExtendedOpsHealthSummaryResponse | null | undefined,
): UsageRowGapSummary | null {
  if (!summary) return null;
  const extended = summary as HealthSummaryWithUsageGap;
  if (extended.usageRowGap) {
    const today = Math.max(0, Math.floor(Number(extended.usageRowGap.today) || 0));
    const last7Days = Math.max(0, Math.floor(Number(extended.usageRowGap.last7Days) || 0));
    const status =
      extended.usageRowGap.status === 'unknown'
        ? 'unknown'
        : last7Days > 0
          ? 'degraded'
          : 'ok';
    return { today, last7Days, status };
  }
  if (typeof extended.bqDroppedRows7d === 'number' || typeof extended.bqDroppedRowsToday === 'number') {
    const today = Math.max(0, Math.floor(Number(extended.bqDroppedRowsToday) || 0));
    const last7Days = Math.max(0, Math.floor(Number(extended.bqDroppedRows7d) || 0));
    return { today, last7Days, status: last7Days > 0 ? 'degraded' : 'ok' };
  }
  return null;
}

/** Shows whether any usage rows could not be saved to BigQuery in the last 7 days. */
export function UsageRowGapCard({
  gap,
  canOpenSettings,
}: {
  gap: UsageRowGapSummary | null | undefined;
  canOpenSettings: boolean;
}) {
  if (!gap) return null;

  const formatted7d = gap.last7Days.toLocaleString('en-US');
  const formattedToday = gap.today.toLocaleString('en-US');

  if (gap.status === 'unknown') {
    return (
      <Card
        span={12}
        wide
        icon={Info}
        tone="plain"
        title="Usage recording"
        finding="Could not read the dropped-row counter because the budget cache is not connected."
        info="Checks whether any completed usage rows could not be written to BigQuery during the last 7 days. This counter requires a live budget cache connection."
        testId="health-usage-row-gap-card"
        action={<Chip tone="plain">Unavailable</Chip>}
      />
    );
  }

  if (gap.status === 'ok') {
    return (
      <Card
        span={12}
        wide
        icon={Check}
        tone="good"
        title="Usage recording"
        finding="No usage rows were dropped before saving to BigQuery in the last 7 days."
        info="Checks whether any completed usage rows could not be written to BigQuery during the last 7 days."
        testId="health-usage-row-gap-card"
        action={<Chip tone="good">No gap</Chip>}
      />
    );
  }

  const finding =
    gap.last7Days === 1
      ? '1 usage row could not be saved to BigQuery in the last 7 days. Run the log repair script to restore it.'
      : `${formatted7d} usage rows could not be saved to BigQuery in the last 7 days. Run the log repair script to restore them.`;

  return (
    <Card
      span={12}
      wide
      icon={TriangleAlert}
      tone="warn"
      title="Usage recording gap"
      finding={finding}
      info="Counts usage rows that BigQuery rejected or could not store in the last 7 days. Completed calls remain in the gateway logs so they can be restored."
      testId="health-usage-row-gap-card"
      className="border-warn/30"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone="warn">{gap.today > 0 ? `${formattedToday} today` : `${formatted7d} in 7 days`}</Chip>
          {canOpenSettings ? (
            <Link to={{ page: 'settings', view: 'data' }} className={linkClass}>
              Usage data settings
            </Link>
          ) : null}
        </div>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-warn-soft px-3.5 py-2.5 text-small text-warn">
        <p className="min-w-0 flex-1">
          Run <code className="font-mono text-caption">infra/scripts/backfill_usage_from_logs.py</code> on exported
          gateway logs to restore missing rows.
        </p>
        <span className="font-mono-tabular shrink-0 text-caption font-semibold">
          {`${formattedToday} today · ${formatted7d} in 7 days`}
        </span>
      </div>
    </Card>
  );
}

const ALERT_CHANNEL_ORDER: readonly string[] = ['email', 'slack', 'teams', 'pagerduty'];

const ALERT_CHANNEL_META: Record<string, { label: string; icon: LucideIcon }> = {
  email: { label: 'Email', icon: Mail },
  slack: { label: 'Slack', icon: Slack },
  teams: { label: 'Microsoft Teams', icon: MessagesSquare },
  pagerduty: { label: 'PagerDuty', icon: BellRing },
};

function canonicalChannelKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (key === 'email_smtp' || key === 'email_webhook') return 'email';
  return key;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Normalizes, merges transport aliases (such as SMTP/webhook email), and sorts alert channel summaries. */
export function normalizeAlertChannelHealth(
  channels: readonly AlertChannelHealthSummary[] | null | undefined,
): AlertChannelHealthSummary[] {
  if (!channels || channels.length === 0) return [];
  const merged = new Map<string, AlertChannelHealthSummary>();
  for (const entry of channels) {
    const channel = canonicalChannelKey(entry.channel);
    if (!channel) continue;
    const existing = merged.get(channel);
    if (!existing) {
      merged.set(channel, { ...entry, channel });
      continue;
    }
    const nextSuccessMs = Math.max(parseIsoMs(existing.lastSuccessAt), parseIsoMs(entry.lastSuccessAt));
    const existingFailMs = parseIsoMs(existing.lastFailureAt);
    const incomingFailMs = parseIsoMs(entry.lastFailureAt);
    const nextFailureMs = Math.max(existingFailMs, incomingFailMs);
    const lastSuccessAt =
      parseIsoMs(entry.lastSuccessAt) >= parseIsoMs(existing.lastSuccessAt)
        ? entry.lastSuccessAt
        : existing.lastSuccessAt;
    const lastFailureAt =
      incomingFailMs >= existingFailMs ? entry.lastFailureAt : existing.lastFailureAt;
    const lastError =
      incomingFailMs > existingFailMs
        ? (entry.lastError ?? existing.lastError)
        : (existing.lastError ?? entry.lastError);
    const existingLatestMs = Math.max(parseIsoMs(existing.lastSuccessAt), existingFailMs);
    const incomingLatestMs = Math.max(parseIsoMs(entry.lastSuccessAt), incomingFailMs);
    const lastStatus =
      nextFailureMs === nextSuccessMs && nextFailureMs !== Number.NEGATIVE_INFINITY
        ? (existing.lastStatus === 'failed' || entry.lastStatus === 'failed' ? 'failed' : 'sent')
        : incomingLatestMs > existingLatestMs
          ? entry.lastStatus
          : existing.lastStatus;
    merged.set(channel, {
      channel,
      lastStatus,
      lastSuccessAt: nextSuccessMs === Number.NEGATIVE_INFINITY ? null : lastSuccessAt,
      lastFailureAt: nextFailureMs === Number.NEGATIVE_INFINITY ? null : lastFailureAt,
      lastError,
      recentSuccessCount: existing.recentSuccessCount + entry.recentSuccessCount,
      recentFailureCount: existing.recentFailureCount + entry.recentFailureCount,
    });
  }
  return Array.from(merged.values()).sort((a, b) => {
    const aIdx = ALERT_CHANNEL_ORDER.indexOf(a.channel);
    const bIdx = ALERT_CHANNEL_ORDER.indexOf(b.channel);
    if (aIdx !== -1 || bIdx !== -1) {
      if (aIdx === -1) return 1;
      if (bIdx === -1) return -1;
      return aIdx - bIdx;
    }
    return a.channel.localeCompare(b.channel);
  });
}

/** Per-channel alert delivery health over the last 7 days. Omitted when no channels have deliveries and there is no error. */
export function AlertChannelsCard({
  channels,
  error,
  onRetry,
  timeZone,
  canOpenSettings,
}: {
  channels: readonly AlertChannelHealthSummary[] | null | undefined;
  error?: string | null;
  onRetry?: () => void;
  timeZone: string;
  canOpenSettings: boolean;
}) {
  const rows = useMemo(() => normalizeAlertChannelHealth(channels), [channels]);
  if (rows.length === 0 && !error) return null;

  if (rows.length === 0 && error) {
    return (
      <Card
        span={12}
        wide
        icon={Bell}
        tone="warn"
        title="Alert channels"
        finding="Alert channel delivery status could not be checked."
        info="Shows per-channel delivery results from the last 7 days for email, Slack, Microsoft Teams, and PagerDuty."
        testId="health-alert-channels-card"
        action={
          canOpenSettings ? (
            <Link to={{ page: 'settings', view: 'notifications' }} className={linkClass}>
              Notification settings
            </Link>
          ) : null
        }
      >
        <LoadError what="Alert channel health" detail={error} onRetry={onRetry} />
      </Card>
    );
  }

  const failingCount = rows.filter((r) => r.lastStatus === 'failed').length;
  const recoveredCount = rows.filter((r) => r.lastStatus === 'sent' && r.recentFailureCount > 0).length;
  const finding = error
    ? 'Could not refresh alert channel health. Showing the most recent results.'
    : failingCount > 0
      ? failingCount === 1
        ? '**1** alert channel had a recent delivery failure.'
        : `**${failingCount}** alert channels had recent delivery failures.`
      : recoveredCount > 0
        ? 'All active alert channels are delivering now, with earlier failures recorded.'
        : rows.length === 1
          ? '**1** alert channel is delivering normally.'
          : `**All ${rows.length}** alert channels are delivering normally.`;

  return (
    <Card
      span={12}
      wide
      icon={Bell}
      tone={error || failingCount > 0 || recoveredCount > 0 ? 'warn' : 'good'}
      title="Alert channels"
      finding={finding}
      info="Shows per-channel delivery results from the last 7 days for email, Slack, Microsoft Teams, and PagerDuty. Channels without recent deliveries are omitted."
      testId="health-alert-channels-card"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone="plain">Last 7 days</Chip>
          {canOpenSettings ? (
            <Link to={{ page: 'settings', view: 'notifications' }} className={linkClass}>
              Notification settings
            </Link>
          ) : null}
        </div>
      }
    >
      {error ? (
        <div className="mb-3">
          <LoadError what="Latest alert channel health" detail={error} onRetry={onRetry} />
        </div>
      ) : null}
      <ul className="-my-2.5 divide-y divide-line">
        {rows.map((row) => {
          const meta = ALERT_CHANNEL_META[row.channel] ?? {
            label: sanitizePlainText(row.channel),
            icon: Bell,
          };
          const isFailing = row.lastStatus === 'failed';
          const isRecovered = !isFailing && row.recentFailureCount > 0;
          const statusTone = isFailing ? 'bad' : isRecovered ? 'warn' : 'good';
          const statusLabel = isFailing ? 'Failing' : isRecovered ? 'Recovered' : 'Healthy';
          const timingParts: string[] = [];
          if (isFailing) {
            if (row.lastFailureAt) timingParts.push(`Last failed ${formatHumanDateTime(row.lastFailureAt, timeZone)}`);
            if (row.lastSuccessAt) timingParts.push(`Last sent ${formatHumanDateTime(row.lastSuccessAt, timeZone)}`);
          } else {
            if (row.lastSuccessAt) timingParts.push(`Last sent ${formatHumanDateTime(row.lastSuccessAt, timeZone)}`);
            if (row.lastFailureAt) timingParts.push(`Last failed ${formatHumanDateTime(row.lastFailureAt, timeZone)}`);
          }
          const countText =
            row.recentFailureCount > 0
              ? `${row.recentSuccessCount.toLocaleString('en-US')} sent, ${row.recentFailureCount.toLocaleString('en-US')} failed`
              : `${row.recentSuccessCount.toLocaleString('en-US')} sent`;

          return (
            <li
              key={row.channel}
              data-testid={`health-alert-channel-${row.channel}`}
              data-status={row.lastStatus}
              className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-2.5"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <IconTile icon={meta.icon} tone={isFailing ? 'bad' : isRecovered ? 'warn' : 'blue'} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-body font-semibold text-secondary-ink">{meta.label}</span>
                    <Chip tone={statusTone}>{statusLabel}</Chip>
                  </div>
                  <p className="mt-0.5 text-caption text-muted">
                    <span className="font-mono-tabular">{countText}</span>
                    {timingParts.length > 0 ? ` · ${timingParts.join(' · ')}` : ''}
                  </p>
                  {isFailing && row.lastError ? (
                    <p
                      data-testid={`health-alert-channel-error-${row.channel}`}
                      className="mt-1 break-words text-caption text-bad"
                    >
                      {sanitizePlainText(row.lastError)}
                    </p>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/**
 * Runs `onTick` every `intervalMs` only while the tab is visible, skips ticks while hidden, and
 * fires once (resetting the interval) when the tab returns to `visible`.
 */
export function subscribeVisibleInterval(intervalMs: number, onTick: () => void): () => void {
  let timer: number | undefined;
  const startTimer = () => {
    window.clearInterval(timer);
    timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      onTick();
    }, intervalMs);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      onTick();
      startTimer();
    }
  };
  startTimer();
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

export function parseHealthWindow(raw: string | undefined): HealthWindowId {
  if (raw === '7d' || raw === '30d') return raw;
  return '1d';
}

export function filterHealthComponentsForPosture<T extends { id: string }>(
  components: readonly T[],
  modelGardenMaasOnly: boolean,
): T[] {
  return modelGardenMaasOnly
    ? components.filter((c) => c.id !== 'provider_credentials')
    : [...components];
}

export function SystemHealthPage() {
  const { can, capabilities, role, buId, tree } = useSession();
  const { route, setParams } = useRoute();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const windowId = parseHealthWindow(route.params.range);
  const windowMeta = HEALTH_WINDOWS.find((w) => w.id === windowId) ?? HEALTH_WINDOWS[0];

  // "Run checks" asks the services again once (one-shot ref). Subsequent auto-refresh ticks use the server cache.
  const [round, setRound] = useState(0);
  const forceNextRef = useRef(false);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [autoTick, setAutoTick] = useState(0);

  useEffect(() => {
    if (!autoRefresh) return;
    return subscribeVisibleInterval(AUTO_REFRESH_MS, () => setAutoTick((n) => n + 1));
  }, [autoRefresh]);

  const isUnit = role === 'bu_admin';
  const canLoadReliability = can.canViewSystemHealth && role !== 'developer';
  const canLoadAlertChannels =
    canLoadReliability &&
    (role === null ||
      role === 'org_admin' ||
      role === 'bu_admin' ||
      role === 'finops_viewer' ||
      role === 'security_auditor');
  const canOpenSettings = can.canManageSettingsAndGuardrails || can.canViewSettingsReadOnly;

  const summaryLoad = useLoad(
    canLoadReliability ? `checks:${round}:${autoTick}` : null,
    (signal) => {
      const force = forceNextRef.current;
      forceNextRef.current = false;
      return getOpsHealthSummary(force, { signal });
    },
    'Could not complete health checks.',
    true,
  );
  const outcomesLoad = useLoad(
    canLoadReliability
      ? `outcomes:${windowId}:${round}:${autoTick}:${role ?? 'anon'}:${isUnit ? (buId ?? '') : 'org'}`
      : null,
    (signal) =>
      getSeries(
        [windowId === '1d' ? 'outcomes_by_hour' : 'outcomes_by_day'],
        {
          range: windowId as UsageTimeRange,
          ...(isUnit && buId ? { scopeType: 'bu', scopeId: buId } : {}),
        },
        signal,
      ),
    `Could not load ${windowMeta.phrase} request history.`,
    true,
  );
  const reliabilityLoad = useLoad(
    canLoadReliability
      ? `reliability:${windowId}:${round}:${autoTick}:${role ?? 'anon'}:${isUnit ? (buId ?? '') : 'org'}`
      : null,
    (signal) =>
      getDeepDiveReliability(
        {
          range: windowId as UsageTimeRange,
          sloTargetPct: 99.9,
          ...(isUnit && buId ? { scopeType: 'bu', scopeId: buId } : {}),
        },
        { signal },
      ),
    'Could not load reliability metrics.',
    true,
  );

  const alertChannelsLoad = useLoad<AlertChannelsHealthResponse>(
    canLoadAlertChannels ? `alert-channels:${round}:${autoTick}:${role ?? 'anon'}` : null,
    (signal) =>
      requestJson<AlertChannelsHealthResponse>('/api/v1/ops/alert-channels/health', {
        signal,
      }),
    'Could not load alert channel health.',
    true,
  );

  const summary = summaryLoad.data;
  const usageRowGap = resolveUsageRowGap(summary);
  const alertChannels =
    alertChannelsLoad.data?.channels ??
    (summary as (ExtendedOpsHealthSummaryResponse & { alertChannels?: AlertChannelHealthSummary[] }) | null)
      ?.alertChannels ??
    null;
  const timeZone = tree?.organizations[0]?.policy.resetTimezone || 'UTC';
  const checking = summaryLoad.loading;

  // A business unit admin sees the outcomes and reliability metrics of their own business unit, while checks are for the whole organization.
  const where = isUnit ? ' (business unit)' : '';
  const outcomes =
    windowId === '1d'
      ? (outcomesLoad.data?.outcomesByHour ?? null)
      : (outcomesLoad.data?.outcomesByDay ?? null);
  const outcomesError =
    outcomesLoad.error ??
    (outcomesLoad.data && !outcomes ? `Could not load ${windowMeta.phrase} request history.` : null);
  const overall24h = summary
    ? windowId === '1d' && outcomes && !isUnit
      ? resultsFromSeries(outcomes)
      : resultsFromSummary(summary.slo24h)
    : null;
  const requests24h = overall24h ? totalOf(overall24h) : 0;
  const windowResults = outcomes
    ? resultsFromSeries(outcomes)
    : outcomesError && windowId === '1d'
      ? overall24h
      : null;
  const windowRequests = windowResults
    ? totalOf(windowResults)
    : windowId === '1d'
      ? requests24h
      : (reliabilityLoad.data?.summary.totalRequests ?? 0);
  const showTrafficCharts = windowRequests > 0 || (outcomesLoad.loading && !outcomes);

  const visibleComponents = summary
    ? filterHealthComponentsForPosture(summary.components, modelGardenMaasOnly)
    : [];
  const isLocal = summary ? isLocalSetup(visibleComponents) : false;
  const answer =
    summary && overall24h
      ? describeHealth({
          checks: visibleComponents,
          labelOf: (id) => serviceInfo({ id, label: visibleComponents.find((c) => c.id === id)?.label }).label,
          detailOf: (check) => {
            const comp = visibleComponents.find((c) => c.id === check.id);
            return comp ? formatComponentDetail(comp, timeZone) : check.detail;
          },
          expiredKeys: modelGardenMaasOnly
            ? 0
            : (summary.expiringCredentials ?? []).filter((c) => c.expired).length,
          requests: requests24h,
          failed: overall24h.failed,
          usageRowGap,
        })
      : null;
  const aboutService = answer && visibleComponents.some((c) => c.id === answer.about) ? answer.about : null;
  const openService = (id: string | null) => setParams({ item: id ?? undefined }, { replace: id === null });

  return (
    <div className="space-y-[18px]" data-testid="system-health-page">
      <PageBar
        title="System health"
        note={summary ? `Checked ${formatHumanDateTime(summary.generatedAt, timeZone)}` : undefined}
        actions={
          <>
            <Segmented
              label="Availability time window"
              testId="health-window-switcher"
              value={windowId}
              onChange={(next) => setParams({ range: next === '1d' ? undefined : next }, { replace: true })}
              options={HEALTH_WINDOWS.map((w) => ({ id: w.id, label: w.label, testId: `health-window-${w.id}` }))}
            />
            <button
              type="button"
              aria-pressed={autoRefresh}
              data-testid="health-auto-refresh-toggle"
              onClick={() => setAutoRefresh((v) => !v)}
              className={cn(
                'inline-flex min-h-9 items-center gap-1.5 rounded-[10px] border px-3 text-small font-medium transition-colors',
                autoRefresh
                  ? 'border-plot bg-accent-subtle text-plot'
                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'size-2 rounded-full',
                  autoRefresh ? 'animate-pulse bg-[var(--good-fill)]' : 'bg-line-strong',
                )}
              />
              <RefreshCw className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              Auto-refresh 30s
            </button>
          </>
        }
      />

      {summaryLoad.error ? (
        <LoadError what="System health" detail={summaryLoad.error} onRetry={summaryLoad.reload} />
      ) : !summary || !answer ? (
        <div className="space-y-[18px]" aria-busy="true">
          <Skeleton className="h-12 w-full max-w-xl" />
          <Skeleton className="h-[186px] w-full rounded-2xl" />
          <div className="grid gap-[18px] lg:grid-cols-3">
            <Skeleton className="h-[310px] w-full rounded-2xl" />
            <Skeleton className="h-[310px] w-full rounded-2xl lg:col-span-2" />
          </div>
        </div>
      ) : (
        <>
          <Outlook
            testId="health-summary-statement"
            icon={OUTLOOK_ICON[answer.tone]}
            tone={answer.tone}
            title={answer.title}
            detail={answer.detail}
            action={
              aboutService ? (
                <button type="button" onClick={() => openService(aboutService)} className="ledger-btn-secondary">
                  View remediation
                </button>
              ) : undefined
            }
          />

          <Grid>
            <RequestPathCard
              summary={summary}
              requests={requests24h}
              isLocal={isLocal}
              checking={checking}
              onRunChecks={() => {
                forceNextRef.current = true;
                setRound((n) => n + 1);
              }}
            />
            <KeyWarningsCard summary={summary} timeZone={timeZone} />
            {usageRowGap && usageRowGap.status === 'degraded' && usageRowGap.last7Days > 0 ? (
              <UsageRowGapCard gap={usageRowGap} canOpenSettings={canOpenSettings} />
            ) : null}

            {canLoadReliability ? (
              <>
                <AvailabilityBudgetCard
                  reliability={reliabilityLoad.data}
                  loading={reliabilityLoad.loading}
                  error={reliabilityLoad.error}
                  onRetry={reliabilityLoad.reload}
                  windowLabel={windowMeta.phrase}
                  where={where}
                />
                <GatewayLatencyStackCard
                  reliability={reliabilityLoad.data}
                  loading={reliabilityLoad.loading}
                  error={reliabilityLoad.error}
                  onRetry={reliabilityLoad.reload}
                  windowLabel={windowMeta.phrase}
                  where={where}
                />
              </>
            ) : null}

            {showTrafficCharts ? (
              <>
                <ResultsCard
                  results={windowResults}
                  where={where}
                  windowLabel={windowMeta.phrase}
                  windowChip={windowMeta.label}
                />
                <HoursCard
                  hours={outcomes}
                  timeZone={timeZone}
                  where={where}
                  granularity={windowId === '1d' ? 'hour' : 'day'}
                  windowTitle={windowMeta.title}
                  windowLabel={windowMeta.phrase}
                  error={outcomesError}
                  onRetry={outcomesLoad.reload}
                  canInspect={can.canViewFinopsAndToolAudit}
                />
              </>
            ) : (
              <Card span={7} wide label={windowMeta.title}>
                <EmptyArt scene="chart" title={`No requests in the ${windowMeta.phrase}`} detail="Request outcomes and latency metrics appear here once model traffic is recorded." />
              </Card>
            )}
            <ConnectionsCard summary={summary} span={showTrafficCharts ? 12 : 5} />

            {canLoadReliability ? (
              <ReliabilityBreakdownCard
                reliability={reliabilityLoad.data}
                loading={reliabilityLoad.loading}
                error={reliabilityLoad.error}
                onRetry={reliabilityLoad.reload}
                windowLabel={windowMeta.phrase}
                where={where}
              />
            ) : null}

            <ServicesCard components={visibleComponents} isLocal={isLocal} timeZone={timeZone} openId={route.params.item ?? null} onOpen={openService} />
            {usageRowGap && !(usageRowGap.status === 'degraded' && usageRowGap.last7Days > 0) ? (
              <UsageRowGapCard gap={usageRowGap} canOpenSettings={canOpenSettings} />
            ) : null}
            <AlertChannelsCard
              channels={alertChannels}
              error={alertChannelsLoad.error}
              onRetry={alertChannelsLoad.reload}
              timeZone={timeZone}
              canOpenSettings={canOpenSettings}
            />
          </Grid>
        </>
      )}
    </div>
  );
}
