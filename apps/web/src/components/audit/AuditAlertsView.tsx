import { useMemo, useState } from 'react';
import {
  addDaysToDateKey,
  countOf,
  describeLimitsPassed,
  describeRecordDays,
  type BudgetAlertEvent,
  type FinOpsAnomaly,
  type FinOpsAnomalyStatus,
  type ModelCatalogEntry,
} from '@agy/shared';
import { Download, Gauge, RefreshCw, Zap } from 'lucide-react';
import {
  acknowledgeAllBudgetAlerts,
  acknowledgeBudgetAlert,
  buildBudgetAlertsExportCsvUrl,
  getBudgetAlerts,
  listFinOpsAnomalies,
  updateFinOpsAnomalyStatus,
} from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { ColumnChart } from '../viz';
import { AlertList, AnomalyList, anomalyStatus } from './AlertLists';
import { AuditTopRow, FilterRow, FilterSelect } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { RANGE_DAYS, anomalyDay, auditWindow, buildModelNameMap, dayOf, lastDays } from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

const ALERT_LIMIT = 200;
const ANOMALY_LIMIT = 100;
const isOpenAnomaly = (a: FinOpsAnomaly) => a.status === 'open' || a.status === 'acked';

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function downloadAlertsCsv(alerts: readonly BudgetAlertEvent[], anomalies: readonly FinOpsAnomaly[]) {
  const header = [
    'kind',
    'event_ts',
    'scope_type',
    'scope_name',
    'user_email',
    'model',
    'threshold_or_severity',
    'spend_usd',
    'limit_or_baseline_usd',
    'action_or_status',
    'acknowledged',
  ];
  const lines = [header.join(',')];
  for (const a of alerts) {
    lines.push(
      [
        'budget_alert',
        a.eventTs,
        a.scopeType,
        a.scopeName,
        a.userEmail ?? '',
        a.requestedModel,
        `${a.thresholdPct}%`,
        a.spendUsd.toFixed(4),
        a.effectiveLimitUsd.toFixed(4),
        a.actionTaken,
        a.acknowledged ? 'true' : 'false',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  for (const an of anomalies) {
    lines.push(
      [
        'spend_anomaly',
        an.detectedAt,
        an.scopeType,
        an.scopeName,
        '',
        '',
        an.severity,
        an.observedUsd.toFixed(4),
        an.baselineUsd.toFixed(4),
        an.status,
        an.status === 'open' ? 'false' : 'true',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  const blob = new Blob([`${lines.join('\n')}\n`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `agy-audit-alerts-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

export function AuditAlertsView({ models }: { models: readonly ModelCatalogEntry[] }) {
  const { access, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('30d');
  const { q, range, day, timeZone } = filters;
  const kind = filters.kind === 'budget' || filters.kind === 'spend' ? filters.kind : null;
  const status = filters.status === 'open' || filters.status === 'closed' ? filters.status : null;

  const canAckBudgetAlerts =
    !access.role || access.role === 'org_admin' || access.role === 'bu_admin' || access.role === 'team_manager';
  const canManageAnomalies =
    !access.role || access.role === 'org_admin' || access.role === 'bu_admin' || access.role === 'security_auditor';
  const canRunSweep = !access.role || access.role === 'org_admin';

  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [alertPageSize, setAlertPageSize] = useState(25);
  const alertFilterKey = JSON.stringify([q, status, range, day, fromDate, toDate]);
  const [alertPage, setAlertPage] = usePage(alertFilterKey);

  const effectiveBounds = useMemo(() => {
    const base = auditWindow(range, day, timeZone);
    return {
      from: fromDate ? `${fromDate}T00:00:00.000Z` : base.from,
      to: toDate ? `${toDate}T23:59:59.999Z` : base.to,
    };
  }, [range, day, timeZone, fromDate, toDate]);

  const alertLoad = useLoad(
    `alerts:${JSON.stringify([effectiveBounds.from, effectiveBounds.to])}`,
    () =>
      getBudgetAlerts({
        limit: ALERT_LIMIT,
        from: effectiveBounds.from,
        to: effectiveBounds.to,
      }),
    'The budget alerts could not be read.',
  );
  const pagedAlertLoad = useLoad(
    `alerts-page:${JSON.stringify([status, q, effectiveBounds.from, effectiveBounds.to, alertPage, alertPageSize])}`,
    () =>
      getBudgetAlerts({
        page: alertPage,
        pageSize: alertPageSize,
        limit: alertPageSize,
        search: q.trim() || undefined,
        acknowledged: status === 'open' ? false : status === 'closed' ? true : undefined,
        from: effectiveBounds.from,
        to: effectiveBounds.to,
      }),
    'The budget alerts could not be read.',
    true,
  );
  const anomalyLoad = useLoad(
    'anomalies',
    (signal) => listFinOpsAnomalies({ status: 'all', limit: ANOMALY_LIMIT }, { signal }),
    'The unusual spend could not be read.',
  );
  // What was changed on this page since the lists were read.
  const [acked, setAcked] = useState<ReadonlySet<string> | 'all'>(new Set());
  const [checked, setChecked] = useState<FinOpsAnomaly[] | null>(null);
  const [changed, setChanged] = useState<Record<string, FinOpsAnomaly>>({});

  const [checkingSpend, setCheckingSpend] = useState(false);
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [ackingAll, setAckingAll] = useState(false);
  const [updatingAnomalyId, setUpdatingAnomalyId] = useState<string | null>(null);

  const modelNames = useMemo(() => buildModelNameMap(models), [models]);
  const alerts = useMemo(
    () => (alertLoad.data?.alerts ?? []).map((a) => (acked === 'all' || acked.has(a.alertId) ? { ...a, acknowledged: true } : a)),
    [alertLoad.data, acked],
  );
  const anomalies = useMemo(
    () => (checked ?? anomalyLoad.data?.anomalies ?? []).map((a) => changed[a.anomalyId] ?? a),
    [anomalyLoad.data, checked, changed],
  );

  async function handleCheckUnusualSpendNow() {
    setCheckingSpend(true);
    try {
      const res = await listFinOpsAnomalies({ status: 'all', limit: ANOMALY_LIMIT, evaluate: true });
      setChecked(res.anomalies);
      setChanged({});
      const newlyFound = res.newlyDetectedCount ?? res.newlyDetected ?? 0;
      pushToast({
        variant: newlyFound > 0 ? 'warning' : 'success',
        title: 'Unusual spend check complete',
        description:
          newlyFound > 0
            ? `Found ${newlyFound} new unusual spend ${newlyFound === 1 ? 'event' : 'events'}.`
            : 'No new unusual spend detected.',
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not run spend check',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setCheckingSpend(false);
    }
  }

  async function handleAckAlert(alert: BudgetAlertEvent) {
    setAckingId(alert.alertId);
    try {
      await acknowledgeBudgetAlert(alert.alertId);
      setAcked((prev) => (prev === 'all' ? prev : new Set([...prev, alert.alertId])));
      pushToast({
        variant: 'success',
        title: `Acknowledged ${alert.thresholdPct}% alert for ${alert.scopeName}`,
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not acknowledge alert',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setAckingId(null);
    }
  }

  async function handleAckAll() {
    setAckingAll(true);
    try {
      const res = await acknowledgeAllBudgetAlerts();
      setAcked('all');
      pushToast({
        variant: 'success',
        title: `Acknowledged ${res.acknowledgedCount} budget ${res.acknowledgedCount === 1 ? 'alert' : 'alerts'}`,
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not acknowledge alerts',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setAckingAll(false);
    }
  }

  async function handleUpdateAnomaly(anomaly: FinOpsAnomaly, nextStatus: FinOpsAnomalyStatus) {
    setUpdatingAnomalyId(anomaly.anomalyId);
    try {
      const updated = await updateFinOpsAnomalyStatus(anomaly.anomalyId, nextStatus);
      setChanged((prev) => ({ ...prev, [anomaly.anomalyId]: updated }));
      pushToast({
        variant: 'success',
        title: `Marked ${anomaly.scopeName} as ${anomalyStatus(nextStatus).label.toLowerCase()}`,
      });
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update spend alert',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setUpdatingAnomalyId(null);
    }
  }

  // The period first, for the charts. Then the other filters, for the lists.
  const { periodAlerts, periodAnomalies } = useMemo(() => {
    const from = Date.parse(effectiveBounds.from ?? '');
    const to = Date.parse(effectiveBounds.to ?? '');
    const isIn = (iso: string) => {
      const ms = Date.parse(iso);
      if (Number.isFinite(from) && ms < from) return false;
      if (Number.isFinite(to) && ms > to) return false;
      return true;
    };
    return { periodAlerts: alerts.filter((a) => isIn(a.eventTs)), periodAnomalies: anomalies.filter((a) => isIn(a.detectedAt)) };
  }, [alerts, anomalies, effectiveBounds.from, effectiveBounds.to]);

  const search = q.trim().toLowerCase();
  const matches = (...texts: Array<string | null>) => !search || texts.join(' ').toLowerCase().includes(search);
  const shownAlerts = periodAlerts.filter(
    (a) =>
      (!status || a.acknowledged === (status === 'closed')) &&
      (!day || dayOf(a.eventTs, timeZone) === day) &&
      matches(a.scopeName, a.scopeId, a.requestedModel, a.userEmail, a.actionTaken),
  );
  const serverPagedAlerts = useMemo(() => {
    const raw = pagedAlertLoad.data?.alerts ?? [];
    return raw.map((a) => (acked === 'all' || acked.has(a.alertId) ? { ...a, acknowledged: true } : a));
  }, [pagedAlertLoad.data, acked]);
  const useServerAlertPage = Boolean(pagedAlertLoad.data);
  const displayedAlerts = useServerAlertPage
    ? serverPagedAlerts
    : shownAlerts.slice((alertPage - 1) * alertPageSize, alertPage * alertPageSize);
  const displayedAlertTotal = useServerAlertPage ? (pagedAlertLoad.data?.total ?? 0) : shownAlerts.length;
  const displayedAlertPages = Math.max(1, Math.ceil(displayedAlertTotal / alertPageSize));
  const serverAlertsExportHref = useMemo(
    () =>
      buildBudgetAlertsExportCsvUrl({
        search: q.trim() || undefined,
        acknowledged: status === 'open' ? false : status === 'closed' ? true : undefined,
        from: effectiveBounds.from,
        to: effectiveBounds.to,
      }),
    [q, status, effectiveBounds.from, effectiveBounds.to],
  );
  const shownAnomalies = periodAnomalies.filter(
    (a) =>
      (!status || isOpenAnomaly(a) === (status === 'open')) &&
      (!day || anomalyDay(a, timeZone) === day) &&
      matches(a.scopeName, a.scopeId, a.anomalyType, a.severity, a.status),
  );

  // "All time" starts with the oldest record that was read, at most 90 days ago.
  const days = useMemo(() => {
    const all = lastDays(RANGE_DAYS[range], timeZone);
    if (range !== 'all') return all;
    const oldest = [...alerts.map((a) => dayOf(a.eventTs, timeZone)), ...anomalies.map((a) => anomalyDay(a, timeZone))].sort()[0];
    const start = oldest && oldest > all[0] ? all.indexOf(addDaysToDateKey(oldest, -1)) : 0;
    return all.slice(Math.min(Math.max(0, start), all.length - 7));
  }, [range, timeZone, alerts, anomalies]);
  const perDay = (dates: string[]) => days.map((d) => dates.filter((x) => x === d).length);
  const alertsByDay = perDay(periodAlerts.map((a) => dayOf(a.eventTs, timeZone)));
  const anomaliesByDay = perDay(periodAnomalies.map((a) => anomalyDay(a, timeZone)));

  const limits = [...new Set([70, 85, 90, 100, ...periodAlerts.map((a) => a.thresholdPct)])].sort((a, b) => a - b);
  const limitWaiting = periodAlerts.filter((a) => !a.acknowledged).length;
  const limitHandled = periodAlerts.length - limitWaiting;
  const inPeriod = periodAlerts.length + periodAnomalies.length;
  const isLoading = (alertLoad.loading && !alertLoad.data) || (anomalyLoad.loading && !anomalyLoad.data);
  const isEmpty = !isLoading && !alertLoad.error && !anomalyLoad.error && inPeriod === 0;
  const openBudgetAlertsCount = alerts.filter((a) => !a.acknowledged).length;
  const more = (alertLoad.data?.total ?? 0) - (alertLoad.data?.alerts.length ?? 0);

  return (
    <div className="space-y-[18px]" data-testid="audit-alerts-view">
      <AuditTopRow filters={filters}>
        <Link to={{ page: 'inbox', params: { kind: 'budget' } }} className={`${linkClass} text-small`}>
          Waiting in Inbox
        </Link>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {kind === 'budget' || shownAnomalies.length === 0 || displayedAlertTotal > shownAlerts.length ? (
            <a
              href={serverAlertsExportHref}
              download
              data-testid="audit-alerts-export-csv"
              className="ledger-btn-secondary"
            >
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Export CSV
            </a>
          ) : (
            <button
              type="button"
              data-testid="audit-alerts-export-csv"
              disabled={shownAlerts.length === 0 && shownAnomalies.length === 0}
              onClick={() => downloadAlertsCsv(shownAlerts, shownAnomalies)}
              className="ledger-btn-secondary"
            >
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Export CSV
            </button>
          )}
          {canRunSweep ? (
            <button
              type="button"
              id="btn-run-anomaly-check"
              data-testid="btn-run-anomaly-check"
              disabled={checkingSpend}
              onClick={() => void handleCheckUnusualSpendNow()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={`size-3.5 ${checkingSpend ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
              {checkingSpend ? 'Checking…' : 'Check spend now'}
            </button>
          ) : null}
          {canAckBudgetAlerts && openBudgetAlertsCount > 0 ? (
            <button
              type="button"
              data-testid="audit-ack-all-alerts-btn"
              disabled={ackingAll}
              onClick={() => void handleAckAll()}
              className="ledger-btn-secondary"
            >
              {ackingAll ? 'Saving…' : `Acknowledge all (${openBudgetAlertsCount})`}
            </button>
          ) : null}
        </div>
      </AuditTopRow>

      <Grid>
        {isEmpty ? (
          <Card label="Alerts">
            <EmptyArt
              scene="done"
              title={range === 'all' ? 'No alerts yet' : 'No alerts in this period'}
              detail="Budgets that get close to their cap and unusual spend appear here."
              action={
                range === 'all' ? undefined : (
                  <button type="button" onClick={() => filters.clear({ range: 'all' })} className="ledger-btn-secondary">
                    Show all time
                  </button>
                )
              }
            />
          </Card>
        ) : (
          <>
            <DayChartCard
              title="Alerts by day"
              days={isLoading ? [] : days}
              series={[
                { id: 'budget', label: 'Budget limits', values: alertsByDay, color: 'var(--hot-fill)' },
                { id: 'spend', label: 'Unusual spend', values: anomaliesByDay, color: 'var(--viz-2)' },
              ]}
              selected={kind}
              onSelect={(id) => filters.set({ kind: id ?? undefined })}
              filters={filters}
              finding={describeRecordDays(days, days.map((_, i) => alertsByDay[i] + anomaliesByDay[i]), 'alert', 'alerts')}
              info={`Select a color or a day to see only those in the lists. ${more > 0 ? `This page reads the newest ${ALERT_LIMIT} budget alerts. There are ${more} older ones.` : ''}`}
              loading={isLoading}
              error={alertLoad.error && anomalyLoad.error ? alertLoad.error : null}
              onRetry={() => {
                alertLoad.reload();
                anomalyLoad.reload();
              }}
            />
            <Card
              span={4}
              wide
              icon={Gauge}
              tone="hot"
              title="Limits passed"
              finding={describeLimitsPassed(periodAlerts)}
              info="How much of its cap a person, team or unit had used when the alert was sent. At 90% requests move to a cheaper model, and at 100% they stop."
            >
              <ColumnChart
                label="Alerts by limit"
                height={178}
                hideAxis
                track
                topLabels={(i) => String(periodAlerts.filter((a) => a.thresholdPct === limits[i]).length)}
                x={limits.map((l) => `${l}%`)}
                series={[{ id: 'alerts', label: 'Alerts', values: limits.map((l) => periodAlerts.filter((a) => a.thresholdPct === l).length), color: 'var(--hot-fill)' }]}
                format={(v) => String(v)}
              />
              <div className="mt-auto pt-4">
                <SplitBar
                  label="Limit alerts handled"
                  parts={[
                    { id: 'open', label: 'Waiting', value: limitWaiting, color: 'var(--viz-1)', display: String(limitWaiting) },
                    { id: 'closed', label: 'Handled', value: limitHandled, color: 'var(--viz-0)', display: String(limitHandled) },
                  ]}
                />
                <Legend
                  className="mt-1 -ml-2.5"
                  items={[
                    { id: 'open', label: 'Waiting', color: 'var(--viz-1)', display: String(limitWaiting) },
                    { id: 'closed', label: 'Handled', color: 'var(--viz-0)', display: String(limitHandled) },
                  ]}
                  selected={status}
                  onSelect={(id) => filters.set({ status: id ?? undefined })}
                />
              </div>
            </Card>
          </>
        )}

      </Grid>

      {isEmpty && !filters.hasFilters ? null : (
            <FilterRow filters={filters} bare>
              <SearchBox
                value={q}
                onChange={(next) => filters.set({ q: next || undefined })}
                label="Search alerts by scope, person, or model"
                placeholder="Search team, person, model…"
              />
              <FilterSelect
                label="Filter by alert type"
                value={kind ?? ''}
                options={[
                  { value: '', label: 'All alert types' },
                  { value: 'budget', label: 'Budget limits' },
                  { value: 'spend', label: 'Unusual spend' },
                ]}
                onChange={(next) => filters.set({ kind: next })}
              />
              <FilterSelect
                label="Filter by alert status"
                value={status ?? ''}
                options={[
                  { value: '', label: 'Open and closed' },
                  { value: 'open', label: 'Open only' },
                  { value: 'closed', label: 'Closed only' },
                ]}
                onChange={(next) => filters.set({ status: next })}
              />
              <label className="inline-flex items-center gap-1.5 text-caption text-mid">
                <span>From</span>
                <input
                  type="date"
                  aria-label="Filter alerts from date"
                  data-testid="audit-alerts-from-date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="ledger-input h-9 w-auto font-mono-tabular text-small"
                />
              </label>
              <label className="inline-flex items-center gap-1.5 text-caption text-mid">
                <span>To</span>
                <input
                  type="date"
                  aria-label="Filter alerts to date"
                  data-testid="audit-alerts-to-date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="ledger-input h-9 w-auto font-mono-tabular text-small"
                />
              </label>
              {fromDate || toDate ? (
                <button
                  type="button"
                  onClick={() => {
                    setFromDate('');
                    setToDate('');
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Clear dates
                </button>
              ) : null}
            </FilterRow>
      )}

      <Grid>

        {isEmpty || kind === 'spend' ? null : (
          <Card
            flush
            icon={Gauge}
            tone="hot"
            title="Budget limits"
            testId="gateway-alerts-table"
            finding={alertLoad.data ? `**${countOf(displayedAlertTotal, 'alert', 'alerts')}**${filters.hasFilters || fromDate || toDate ? ' match' : ', newest first'}.` : null}
            info="Sent when a person, team, unit or the organization passes one of the limits set in Guardrails."
          >
            <AlertList
              load={useServerAlertPage ? pagedAlertLoad : alertLoad}
              alerts={displayedAlerts}
              modelNames={modelNames}
              timeZone={timeZone}
              filterKey={alertFilterKey}
              serverPagination={{
                page: alertPage,
                pageSize: alertPageSize,
                total: displayedAlertTotal,
                totalPages: displayedAlertPages,
                onPageChange: setAlertPage,
                onPageSizeChange: (size) => {
                  setAlertPageSize(size);
                  setAlertPage(1);
                },
              }}
              canAcknowledge={canAckBudgetAlerts}
              busyId={ackingId}
              onAcknowledge={(alert) => void handleAckAlert(alert)}
            />
          </Card>
        )}

        {isEmpty || kind === 'budget' ? null : (
          <Card
            flush
            icon={Zap}
            title="Unusual spend"
            testId="finops-anomalies-panel"
            finding={anomalyLoad.data || checked ? `**${countOf(shownAnomalies.length, 'event', 'events')}**${filters.hasFilters ? ' match' : ', newest first'}.` : null}
            info="Spend in a day or an hour that is far above what is usual for the same person, team or unit."
          >
            <AnomalyList
              load={anomalyLoad}
              anomalies={shownAnomalies}
              timeZone={timeZone}
              filterKey={JSON.stringify([q, status, range, day])}
              canManage={canManageAnomalies}
              busyId={updatingAnomalyId}
              onUpdate={(anomaly, next) => void handleUpdateAnomaly(anomaly, next)}
            />
          </Card>
        )}
      </Grid>
    </div>
  );
}
