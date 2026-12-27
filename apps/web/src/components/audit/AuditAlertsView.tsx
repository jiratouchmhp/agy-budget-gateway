import { useMemo, useState } from 'react';
import {
  countOf,
  describeRecordDays,
  type AlertsByDaySeries,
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
import { getSeries } from '../../api/series';
import { Link } from '../../router';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { ColumnChart } from '../viz';
import { AlertList, AnomalyList, anomalyStatus } from './AlertLists';
import { AuditTopRow, DateRangeInputs, FilterRow, FilterSelect, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import {
  anomalyDay,
  belongsToSelectedUnit,
  buildModelNameMap,
  customAuditWindow,
  seriesWindowParams,
} from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

const ANOMALY_LIMIT = 100;
const isOpenAnomaly = (a: FinOpsAnomaly) => a.status === 'open' || a.status === 'acked';

export interface AlertsServerChartModel {
  days: string[];
  budgetAlerts: number[];
  anomalies: number[];
  thresholds: Array<{ pct: number; count: number }>;
  totalAlerts: number;
  totalAnomalies: number;
  waitingAlerts: number;
  handledAlerts: number;
  limitsFinding: string | null;
}

/**
 * Projects server-aggregated `alerts_by_day` totals into chart arrays without any client row cap.
 */
export function buildAlertsSummaryFromSeries(
  series: AlertsByDaySeries,
  localAckReduction = 0,
  ackedAll = false,
): AlertsServerChartModel {
  const countByPct = new Map<number, number>();
  for (const row of series.byThreshold) {
    if (row.pct > 0) countByPct.set(row.pct, (countByPct.get(row.pct) ?? 0) + row.count);
  }
  const pctKeys = [...new Set([70, 85, 90, 100, ...countByPct.keys()])].sort((a, b) => a - b);
  const thresholds = pctKeys.map((pct) => ({ pct, count: countByPct.get(pct) ?? 0 }));
  const totalAlerts = series.totalAlerts;
  const waitingAlerts = ackedAll
    ? 0
    : Math.max(0, series.unacknowledgedAlerts - Math.max(0, localAckReduction));
  const handledAlerts = Math.max(0, totalAlerts - waitingAlerts);
  const atCap = thresholds.filter((t) => t.pct >= 100).reduce((sum, t) => sum + t.count, 0);

  let limitsFinding: string | null = null;
  if (totalAlerts > 0) {
    if (atCap === 0) limitsFinding = 'No hard stops triggered.';
    else if (atCap >= totalAlerts) limitsFinding = 'All alerts reached the **100% hard stop**.';
    else {
      limitsFinding = `**${atCap.toLocaleString('en-US')} of ${totalAlerts.toLocaleString('en-US')}** reached the 100% hard stop.`;
    }
  }

  return {
    days: series.days,
    budgetAlerts: series.budgetAlerts,
    anomalies: series.anomalies,
    thresholds,
    totalAlerts,
    totalAnomalies: series.totalAnomalies,
    waitingAlerts,
    handledAlerts,
    limitsFinding,
  };
}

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
  const { access, tree, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('30d');
  const { q, range, day, unitId, timeZone, fromDate, toDate, setFromDate, setToDate, clearDates } = filters;
  const kind = filters.kind === 'budget' || filters.kind === 'spend' ? filters.kind : null;
  const status = filters.status === 'open' || filters.status === 'closed' ? filters.status : null;

  const canViewSeries = access.role !== 'developer';
  const canAckBudgetAlerts =
    !access.role || access.role === 'org_admin' || access.role === 'bu_admin' || access.role === 'team_manager';
  const canManageAnomalies =
    !access.role || access.role === 'org_admin' || access.role === 'bu_admin' || access.role === 'security_auditor';
  const canRunSweep = !access.role || access.role === 'org_admin';

  const [alertPageSize, setAlertPageSize] = useState(25);
  const alertFilterKey = JSON.stringify([q, status, range, day, unitId, fromDate, toDate]);
  const [alertPage, setAlertPage] = usePage(alertFilterKey);

  const effectiveBounds = useMemo(
    () => customAuditWindow(range, day, timeZone, fromDate, toDate),
    [range, day, timeZone, fromDate, toDate],
  );
  const seriesParams = useMemo(
    () => ({
      ...seriesWindowParams(range, fromDate, toDate),
      ...(unitId ? { scopeType: 'bu' as const, scopeId: unitId } : {}),
    }),
    [range, fromDate, toDate, unitId],
  );

  // Server-aggregated daily & threshold counts across the entire period (zero 200-row client truncation).
  const seriesLoad = useLoad(
    canViewSeries && filters.ready
      ? `alerts-series:${JSON.stringify([seriesParams, timeZone])}`
      : null,
    (signal) => getSeries(['alerts_by_day'], seriesParams, signal),
    'The alerts summary could not be read.',
    true,
  );

  const pagedAlertLoad = useLoad(
    filters.ready
      ? `alerts-page:${JSON.stringify([status, q, effectiveBounds.from, effectiveBounds.to, alertPage, alertPageSize])}`
      : null,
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

  // Optimistic updates applied on this page before the reloaded series settles.
  const [acked, setAcked] = useState<ReadonlySet<string> | 'all'>(new Set());
  const [checked, setChecked] = useState<FinOpsAnomaly[] | null>(null);
  const [changed, setChanged] = useState<Record<string, FinOpsAnomaly>>({});

  const [checkingSpend, setCheckingSpend] = useState(false);
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [ackingAll, setAckingAll] = useState(false);
  const [updatingAnomalyId, setUpdatingAnomalyId] = useState<string | null>(null);

  const modelNames = useMemo(() => buildModelNameMap(models), [models]);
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
      seriesLoad.reload();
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
      seriesLoad.reload();
      pagedAlertLoad.reload();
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
      seriesLoad.reload();
      pagedAlertLoad.reload();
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
      seriesLoad.reload();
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

  const periodAnomalies = useMemo(() => {
    const from = Date.parse(effectiveBounds.from ?? '');
    const to = Date.parse(effectiveBounds.to ?? '');
    return anomalies.filter((a) => {
      if (!belongsToSelectedUnit(a.scopeType, a.scopeId, unitId, tree)) return false;
      const ms = Date.parse(a.detectedAt);
      if (Number.isFinite(from) && ms < from) return false;
      if (Number.isFinite(to) && ms > to) return false;
      return true;
    });
  }, [anomalies, effectiveBounds.from, effectiveBounds.to, unitId, tree]);

  const search = q.trim().toLowerCase();
  const matches = (...texts: Array<string | null>) => !search || texts.join(' ').toLowerCase().includes(search);

  const serverPagedAlerts = useMemo(() => {
    const raw = pagedAlertLoad.data?.alerts ?? [];
    return raw
      .filter((a) => belongsToSelectedUnit(a.scopeType, a.scopeId, unitId, tree))
      .map((a) => (acked === 'all' || acked.has(a.alertId) ? { ...a, acknowledged: true } : a));
  }, [pagedAlertLoad.data, acked, unitId, tree]);

  const displayedAlertTotal = pagedAlertLoad.data?.total ?? 0;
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

  const alertsSeries = seriesLoad.data?.alertsByDay ?? null;
  const chartModel = useMemo(
    () =>
      alertsSeries
        ? buildAlertsSummaryFromSeries(
            alertsSeries,
            acked === 'all' ? 0 : acked.size,
            acked === 'all',
          )
        : null,
    [alertsSeries, acked],
  );

  const days = chartModel?.days ?? [];
  const alertsByDay = chartModel?.budgetAlerts ?? [];
  const anomaliesByDay = chartModel?.anomalies ?? [];
  const thresholds = chartModel?.thresholds ?? [
    { pct: 70, count: 0 },
    { pct: 85, count: 0 },
    { pct: 90, count: 0 },
    { pct: 100, count: 0 },
  ];
  const limitWaiting = chartModel?.waitingAlerts ?? 0;
  const limitHandled = chartModel?.handledAlerts ?? 0;
  const inPeriod = chartModel ? chartModel.totalAlerts + chartModel.totalAnomalies : 0;

  const isChartLoading = seriesLoad.loading && !alertsSeries;
  const chartError =
    seriesLoad.error ?? (seriesLoad.data && !alertsSeries ? 'The alerts summary could not be read.' : null);
  const isEmpty =
    !isChartLoading &&
    !chartError &&
    alertsSeries !== null &&
    inPeriod === 0 &&
    displayedAlertTotal === 0 &&
    periodAnomalies.length === 0;
  const openBudgetAlertsCount = limitWaiting;
  const hasAnyFilter = filters.hasFilters || Boolean(fromDate || toDate);

  return (
    <div className="space-y-[18px]" data-testid="audit-alerts-view">
      <AuditTopRow filters={filters}>
        <Link to={{ page: 'inbox', params: { kind: 'budget' } }} className={`${linkClass} text-small`}>
          Pending in Inbox
        </Link>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {kind === 'budget' || shownAnomalies.length === 0 || displayedAlertTotal > serverPagedAlerts.length ? (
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
              disabled={serverPagedAlerts.length === 0 && shownAnomalies.length === 0}
              onClick={() => downloadAlertsCsv(serverPagedAlerts, shownAnomalies)}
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
              {checkingSpend ? 'Scanning…' : 'Run anomaly scan'}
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
              {ackingAll ? 'Saving…' : `Acknowledge all (${openBudgetAlertsCount.toLocaleString('en-US')})`}
            </button>
          ) : null}
        </div>
      </AuditTopRow>

      <Grid>
        {isEmpty ? (
          <Card label="Alerts">
            <EmptyArt
              scene="done"
              title={range === 'all' && !fromDate && !toDate ? 'No alerts yet' : 'No alerts in this period'}
              detail="Budget threshold alerts and spend anomalies appear here."
              action={
                range === 'all' && !fromDate && !toDate ? undefined : (
                  <button
                    type="button"
                    onClick={() => {
                      setFromDate('');
                      setToDate('');
                      filters.clear({ range: 'all' });
                    }}
                    className="ledger-btn-secondary"
                  >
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
              days={isChartLoading ? [] : days}
              series={[
                { id: 'budget', label: 'Budget limits', values: alertsByDay, color: 'var(--hot-fill)' },
                { id: 'spend', label: 'Unusual spend', values: anomaliesByDay, color: 'var(--viz-2)' },
              ]}
              selected={kind}
              onSelect={(id) => filters.set({ kind: id ?? undefined })}
              filters={filters}
              finding={
                chartModel
                  ? describeRecordDays(
                      days,
                      days.map((_, i) => (alertsByDay[i] ?? 0) + (anomaliesByDay[i] ?? 0)),
                      'alert',
                      'alerts',
                    )
                  : null
              }
              info="Covers all alerts across the selected period. Select a category or day to filter the lists below."
              loading={isChartLoading}
              error={chartError}
              onRetry={() => {
                seriesLoad.reload();
                pagedAlertLoad.reload();
                anomalyLoad.reload();
              }}
            />
            <Card
              span={4}
              wide
              icon={Gauge}
              tone="hot"
              title="Thresholds triggered"
              testId="audit-alerts-thresholds-card"
              finding={chartModel?.limitsFinding ?? null}
              info="Budget thresholds crossed when alerts fired. Requests switch to fallback models or are blocked according to your guardrail policy."
            >
              {chartError ? (
                <LoadError what="Alert thresholds" detail={chartError} onRetry={seriesLoad.reload} />
              ) : isChartLoading || !chartModel ? (
                <Skeleton className="h-[228px] w-full" />
              ) : (
                <>
                  <ColumnChart
                    label="Alerts by threshold"
                    height={178}
                    hideAxis
                    track
                    topLabels={(i) => (thresholds[i]?.count ?? 0).toLocaleString('en-US')}
                    x={thresholds.map((t) => `${t.pct}%`)}
                    series={[
                      {
                        id: 'alerts',
                        label: 'Alerts',
                        values: thresholds.map((t) => t.count),
                        color: 'var(--hot-fill)',
                      },
                    ]}
                    format={(v) => v.toLocaleString('en-US')}
                  />
                  <div className="mt-auto pt-4">
                    <SplitBar
                      label="Threshold alerts handled"
                      parts={[
                        {
                          id: 'open',
                          label: 'Pending',
                          value: limitWaiting,
                          color: 'var(--viz-1)',
                          display: limitWaiting.toLocaleString('en-US'),
                        },
                        {
                          id: 'closed',
                          label: 'Handled',
                          value: limitHandled,
                          color: 'var(--viz-0)',
                          display: limitHandled.toLocaleString('en-US'),
                        },
                      ]}
                    />
                    <Legend
                      className="mt-1 -ml-2.5"
                      items={[
                        {
                          id: 'open',
                          label: 'Pending',
                          color: 'var(--viz-1)',
                          display: limitWaiting.toLocaleString('en-US'),
                        },
                        {
                          id: 'closed',
                          label: 'Handled',
                          color: 'var(--viz-0)',
                          display: limitHandled.toLocaleString('en-US'),
                        },
                      ]}
                      selected={status}
                      onSelect={(id) => filters.set({ status: id ?? undefined })}
                    />
                  </div>
                </>
              )}
            </Card>
          </>
        )}
      </Grid>

      {isEmpty && !hasAnyFilter ? null : (
        <FilterRow filters={filters} bare>
          <SearchBox
            value={q}
            onChange={(next) => filters.set({ q: next || undefined })}
            label="Search alerts by scope, user, or model"
            placeholder="Search alerts…"
            className="sm:max-w-[172px]"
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
          <UnitFilter filters={filters} />
          <DateRangeInputs
            fromDate={fromDate}
            toDate={toDate}
            onFromChange={setFromDate}
            onToChange={setToDate}
            onClear={clearDates}
            testIdPrefix="audit-alerts"
            itemName="alerts"
          />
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
            finding={
              pagedAlertLoad.data
                ? `**${countOf(displayedAlertTotal, 'alert', 'alerts')}**${hasAnyFilter ? ' match' : ', newest first'}.`
                : null
            }
            info="Triggered when a user, team, business unit, or organization crosses a threshold configured in Guardrails."
          >
            <AlertList
              load={pagedAlertLoad}
              alerts={serverPagedAlerts}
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
            finding={
              anomalyLoad.data || checked
                ? `**${countOf(shownAnomalies.length, 'event', 'events')}**${hasAnyFilter ? ' match' : ', newest first'}.`
                : null
            }
            info="Hourly or daily spend significantly above the historical baseline for the same user, team, or business unit."
          >
            <AnomalyList
              load={anomalyLoad}
              anomalies={shownAnomalies}
              timeZone={timeZone}
              filterKey={JSON.stringify([q, status, range, day, unitId, fromDate, toDate])}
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
