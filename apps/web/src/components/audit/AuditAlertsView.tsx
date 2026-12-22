import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetAlertEvent,
  FinOpsAnomaly,
  FinOpsAnomalyStatus,
  ModelCatalogEntry,
} from '@agy/shared';
import { RefreshCw, Search, X } from 'lucide-react';
import {
  acknowledgeAllBudgetAlerts,
  acknowledgeBudgetAlert,
  getBudgetAlerts,
  listFinOpsAnomalies,
  updateFinOpsAnomalyStatus,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { useSession } from '../../session';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatScopeLabel,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { BudgetDecisionTag, StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { MenuButton } from '../ui/Menu';
import { EmptyNote, LoadError, Section, Skeleton, linkClass } from '../ui/Page';
import {
  AUDIT_TIME_RANGES,
  buildModelNameMap,
  computeAuditFromIso,
  describeAnomalySpendTime,
  parseAuditTimeRange,
  resolveFriendlyModelName,
} from './auditUtils';

type AlertKindFilter = 'all' | 'budget' | 'spend';
type AlertStatusFilter = 'all' | 'open' | 'closed';

const PAGE_SIZE = 25;

function parseKind(raw: string | undefined): AlertKindFilter {
  if (raw === 'budget' || raw === 'spend') return raw;
  return 'all';
}

function parseStatus(raw: string | undefined): AlertStatusFilter {
  if (raw === 'open' || raw === 'closed') return raw;
  return 'all';
}

function anomalyStatusBadge(status: FinOpsAnomalyStatus): {
  label: string;
  tone: 'alert' | 'cobalt' | 'healthy' | 'neutral';
} {
  switch (status) {
    case 'acked':
      return { label: 'Acknowledged', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False positive', tone: 'neutral' };
    case 'open':
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

function splitScopeDisplay(scopeName: string): { primary: string; email: string | null } {
  const match = /^(.*?)\s*\(([^()]+@[^()]+)\)$/.exec(scopeName.trim());
  if (match) {
    return { primary: match[1].trim() || match[2].trim(), email: match[2].trim() };
  }
  return { primary: scopeName, email: null };
}

export interface AuditAlertsViewProps {
  models: readonly ModelCatalogEntry[];
}

export function AuditAlertsView({ models }: AuditAlertsViewProps) {
  const { route, setParams } = useRoute();
  const { access, refreshInbox } = useSession();
  const { pushToast } = useToast();

  const canAckBudgetAlerts =
    !access.role ||
    access.role === 'org_admin' ||
    access.role === 'bu_admin' ||
    access.role === 'team_manager';
  const canManageAnomalies =
    !access.role ||
    access.role === 'org_admin' ||
    access.role === 'bu_admin' ||
    access.role === 'security_auditor';

  const urlQ = route.params.q ?? '';
  const kindFilter = parseKind(route.params.kind);
  const statusFilter = parseStatus(route.params.status);
  const timeRange = parseAuditTimeRange(route.params.range, '30d');

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);

  const [alerts, setAlerts] = useState<BudgetAlertEvent[]>([]);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertsError, setAlertsError] = useState<string | null>(null);
  const [alertPage, setAlertPage] = useState(1);

  const [anomalies, setAnomalies] = useState<FinOpsAnomaly[]>([]);
  const [anomaliesLoading, setAnomaliesLoading] = useState(true);
  const [anomaliesError, setAnomaliesError] = useState<string | null>(null);
  const [anomalyPage, setAnomalyPage] = useState(1);

  const [checkingSpend, setCheckingSpend] = useState(false);
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [ackingAll, setAckingAll] = useState(false);
  const [updatingAnomalyId, setUpdatingAnomalyId] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const modelNames = useMemo(() => buildModelNameMap(models), [models]);

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  useEffect(() => {
    setAlertPage(1);
    setAnomalyPage(1);
  }, [urlQ, kindFilter, statusFilter, timeRange]);

  // Load budget alerts and spend anomalies once per visit (or manual refresh)
  useEffect(() => {
    const controller = new AbortController();
    setAlertsLoading(true);
    setAlertsError(null);
    setAnomaliesLoading(true);
    setAnomaliesError(null);

    getBudgetAlerts({ limit: 200 })
      .then((res) => {
        if (!controller.signal.aborted) setAlerts(res.alerts);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setAlertsError(err instanceof Error ? err.message : 'Unable to load budget alerts.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAlertsLoading(false);
      });

    listFinOpsAnomalies({ status: 'all', limit: 100 }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setAnomalies(res.anomalies);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setAnomaliesError(
            err instanceof Error ? err.message : 'Unable to load unusual spend history.',
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAnomaliesLoading(false);
      });

    return () => controller.abort();
  }, [reloadTick]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 200);
    },
    [setParams],
  );

  async function handleCheckUnusualSpendNow() {
    setCheckingSpend(true);
    try {
      const res = await listFinOpsAnomalies({ status: 'all', limit: 100, evaluate: true });
      setAnomalies(res.anomalies);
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
      setAlerts((prev) =>
        prev.map((a) => (a.alertId === alert.alertId ? { ...a, acknowledged: true } : a)),
      );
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
      setAlerts((prev) => prev.map((a) => ({ ...a, acknowledged: true })));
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
      setAnomalies((prev) =>
        prev.map((a) => (a.anomalyId === anomaly.anomalyId ? updated : a)),
      );
      pushToast({
        variant: 'success',
        title: `Marked ${anomaly.scopeName} as ${anomalyStatusBadge(nextStatus).label.toLowerCase()}`,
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

  const fromMs = useMemo(() => {
    const iso = computeAuditFromIso(timeRange);
    return iso ? Date.parse(iso) : null;
  }, [timeRange]);

  const filteredAlerts = useMemo(() => {
    const q = urlQ.trim().toLowerCase();
    return alerts.filter((a) => {
      if (statusFilter === 'open' && a.acknowledged) return false;
      if (statusFilter === 'closed' && !a.acknowledged) return false;
      if (fromMs !== null && Number.isFinite(fromMs)) {
        const ts = Date.parse(a.eventTs);
        if (Number.isFinite(ts) && ts < fromMs) return false;
      }
      if (!q) return true;
      return [a.scopeName, a.scopeId, a.requestedModel, a.userEmail ?? '', a.actionTaken]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [alerts, statusFilter, fromMs, urlQ]);

  const filteredAnomalies = useMemo(() => {
    const q = urlQ.trim().toLowerCase();
    return anomalies.filter((a) => {
      const isOpen = a.status === 'open' || a.status === 'acked';
      if (statusFilter === 'open' && !isOpen) return false;
      if (statusFilter === 'closed' && isOpen) return false;
      if (fromMs !== null && Number.isFinite(fromMs)) {
        const ts = Date.parse(a.detectedAt);
        if (Number.isFinite(ts) && ts < fromMs) return false;
      }
      if (!q) return true;
      return [a.scopeName, a.scopeId, a.anomalyType, a.severity, a.status]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [anomalies, statusFilter, fromMs, urlQ]);

  const openBudgetAlertsCount = useMemo(
    () => alerts.filter((a) => !a.acknowledged).length,
    [alerts],
  );

  const pagedAlerts = useMemo(
    () => filteredAlerts.slice((alertPage - 1) * PAGE_SIZE, alertPage * PAGE_SIZE),
    [filteredAlerts, alertPage],
  );
  const pagedAnomalies = useMemo(
    () => filteredAnomalies.slice((anomalyPage - 1) * PAGE_SIZE, anomalyPage * PAGE_SIZE),
    [filteredAnomalies, anomalyPage],
  );

  const showBudget = kindFilter === 'all' || kindFilter === 'budget';
  const showSpend = kindFilter === 'all' || kindFilter === 'spend';

  return (
    <div className="space-y-8" data-testid="audit-alerts-view">
      {/* Intro line + secondary actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-body text-mid">
          Open and closed budget limit alerts and unusual spend detections.{' '}
          <Link to={{ page: 'inbox', params: { kind: 'budget' } }} className={linkClass}>
            Open waiting alerts in Inbox
          </Link>
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            id="btn-run-anomaly-check"
            data-testid="btn-run-anomaly-check"
            disabled={checkingSpend}
            onClick={() => void handleCheckUnusualSpendNow()}
            className="ledger-btn-secondary h-10 sm:h-9"
          >
            <RefreshCw
              className={`size-3.5 ${checkingSpend ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {checkingSpend ? 'Checking…' : 'Check for unusual spend now'}
          </button>
          {canAckBudgetAlerts && openBudgetAlertsCount > 0 ? (
            <button
              type="button"
              data-testid="audit-ack-all-alerts-btn"
              disabled={ackingAll}
              onClick={() => void handleAckAll()}
              className="ledger-btn-secondary h-10 sm:h-9"
            >
              {ackingAll ? 'Saving…' : `Acknowledge all (${openBudgetAlertsCount})`}
            </button>
          ) : null}
        </div>
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label="Time range"
          className="inline-flex h-10 sm:h-9 items-center rounded-lg border border-line bg-well p-0.5"
        >
          {AUDIT_TIME_RANGES.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={timeRange === opt.id}
              onClick={() =>
                setParams({ range: opt.id === '30d' ? undefined : opt.id }, { replace: true })
              }
              className={`rounded-md px-2.5 py-1 text-small font-medium transition-colors ${
                timeRange === opt.id
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-56">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <input
            type="text"
            aria-label="Search alerts by scope, person, or model"
            value={searchInput}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder="Search scope, person, model…"
            className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
          />
          {searchInput ? (
            <button
              type="button"
              aria-label="Clear alert search"
              onClick={() => handleSearchChange('')}
              className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <select
          aria-label="Filter by alert type"
          value={kindFilter}
          onChange={(e) =>
            setParams({ kind: e.target.value === 'all' ? undefined : e.target.value }, { replace: true })
          }
          className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
        >
          <option value="all">All alert types</option>
          <option value="budget">Budget limits</option>
          <option value="spend">Unusual spend</option>
        </select>

        <select
          aria-label="Filter by alert status"
          value={statusFilter}
          onChange={(e) =>
            setParams(
              { status: e.target.value === 'all' ? undefined : e.target.value },
              { replace: true },
            )
          }
          className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
        >
          <option value="all">Open and closed</option>
          <option value="open">Open only</option>
          <option value="closed">Closed only</option>
        </select>
      </div>

      {/* Section 1: Budget limit alerts */}
      {showBudget ? (
        <Section
          title="Budget limit alerts"
          hint="Triggered when a person, team, unit, or organization passes 70%, 85%, 90%, or 100% of its cap."
          testId="gateway-alerts-table"
        >
          {alertsError ? (
            <LoadError
              what="Budget limit alerts"
              detail={alertsError}
              onRetry={() => setReloadTick((t) => t + 1)}
            />
          ) : alertsLoading && alerts.length === 0 ? (
            <Skeleton className="h-56 w-full" />
          ) : filteredAlerts.length === 0 ? (
            <EmptyNote
              title="No budget limit alerts match these filters"
              body="Alerts appear here automatically when spending crosses a configured cap threshold."
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[700px] border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">Time</th>
                      <th scope="col" className="ledger-th">Scope</th>
                      <th scope="col" className="ledger-th text-right">Cap usage</th>
                      <th scope="col" className="ledger-th">Model</th>
                      <th scope="col" className="ledger-th">Action taken</th>
                      <th scope="col" className="ledger-th text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {pagedAlerts.map((alert) => {
                      const scopeDisplay = splitScopeDisplay(alert.scopeName);
                      const subEmail = scopeDisplay.email ?? alert.userEmail;
                      return (
                        <tr
                          key={alert.alertId}
                          data-testid={`alert-row-${alert.alertId}`}
                          className="transition-colors hover:bg-surface-hover"
                        >
                          <td className="px-3 py-2.5 font-mono-tabular text-small text-muted whitespace-nowrap">
                            {formatDateTime(alert.eventTs)}
                          </td>
                          <td className="max-w-[210px] px-3 py-2.5">
                            <p className="font-medium text-ink">{scopeDisplay.primary}</p>
                            <p className="truncate text-caption text-muted" title={subEmail ?? undefined}>
                              {formatScopeLabel(alert.scopeType)}
                              {subEmail ? ` · ${subEmail}` : ''}
                            </p>
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono-tabular text-small whitespace-nowrap">
                            <p className="font-semibold text-ink">
                              {formatDisplayCurrency(alert.spendUsd)}{' '}
                              <span className="font-normal text-muted">
                                / {formatDisplayCurrency(alert.effectiveLimitUsd)}
                              </span>
                            </p>
                            <p className="text-caption text-muted">
                              Passed {alert.thresholdPct}% ({alert.actualPct.toFixed(0)}% used)
                            </p>
                          </td>
                          <td className="max-w-[165px] px-3 py-2.5 text-small text-ink whitespace-nowrap">
                            {resolveFriendlyModelName(alert.requestedModel, modelNames)}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            {alert.actionTaken === 'BLOCK' ? (
                              <BudgetDecisionTag decision="BLOCK" />
                            ) : alert.actionTaken === 'DOWNGRADE' ? (
                              <BudgetDecisionTag decision="DOWNGRADE" />
                            ) : (
                              <StatusTag label="Notified" tone="alert" />
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right whitespace-nowrap">
                            {alert.acknowledged ? (
                              <span className="text-small text-muted">Acknowledged</span>
                            ) : canAckBudgetAlerts ? (
                              <button
                                type="button"
                                data-testid={`ack-alert-${alert.alertId}`}
                                disabled={ackingId === alert.alertId}
                                onClick={() => void handleAckAlert(alert)}
                                className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                              >
                                {ackingId === alert.alertId ? 'Saving…' : 'Acknowledge'}
                              </button>
                            ) : (
                              <span className="text-small text-muted">Open</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredAlerts.length > PAGE_SIZE ? (
                <PaginationBar
                  page={alertPage}
                  pageSize={PAGE_SIZE}
                  total={filteredAlerts.length}
                  totalPages={Math.max(1, Math.ceil(filteredAlerts.length / PAGE_SIZE))}
                  itemLabel="alerts"
                  onPageChange={setAlertPage}
                />
              ) : null}
            </div>
          )}
        </Section>
      ) : null}

      {/* Section 2: Unusual spend detections */}
      {showSpend ? (
        <Section
          title="Unusual spend"
          hint="Daily spend spikes and hourly bursts compared against each scope's recent baseline."
          testId="finops-anomalies-panel"
        >
          {anomaliesError ? (
            <LoadError
              what="Unusual spend"
              detail={anomaliesError}
              onRetry={() => setReloadTick((t) => t + 1)}
            />
          ) : anomaliesLoading && anomalies.length === 0 ? (
            <Skeleton className="h-44 w-full" />
          ) : filteredAnomalies.length === 0 ? (
            <EmptyNote
              title="No unusual spend events match these filters"
              body="Run a spend check above to evaluate recent hourly and daily activity against rolling baselines."
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">When</th>
                      <th scope="col" className="ledger-th">Scope</th>
                      <th scope="col" className="ledger-th">Type</th>
                      <th scope="col" className="ledger-th text-right">Observed vs usual</th>
                      <th scope="col" className="ledger-th">Status</th>
                      <th scope="col" className="ledger-th text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {pagedAnomalies.map((anomaly) => {
                      const badge = anomalyStatusBadge(anomaly.status);
                      const ratio =
                        anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : null;
                      const isBusy = updatingAnomalyId === anomaly.anomalyId;
                      const isOpen = anomaly.status === 'open' || anomaly.status === 'acked';
                      return (
                        <tr
                          key={anomaly.anomalyId}
                          data-testid={`anomaly-row-${anomaly.anomalyId}`}
                          className="transition-colors hover:bg-surface-hover"
                        >
                          <td className="px-3.5 py-3 font-mono-tabular text-small text-muted whitespace-nowrap">
                            {describeAnomalySpendTime(anomaly)}
                          </td>
                          <td className="px-3.5 py-3">
                            <p className="font-medium text-ink">{anomaly.scopeName}</p>
                            <p className="text-small text-muted">
                              {formatScopeLabel(anomaly.scopeType)}
                            </p>
                          </td>
                          <td className="px-3.5 py-3 text-small whitespace-nowrap">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-ink">
                                {anomaly.anomalyType === 'hourly_runaway'
                                  ? 'Hourly burst'
                                  : 'Daily spike'}
                              </span>
                              {anomaly.severity === 'critical' ? (
                                <StatusTag label="High" tone="blocked" />
                              ) : null}
                            </div>
                          </td>
                          <td className="px-3.5 py-3 text-right font-mono-tabular text-small whitespace-nowrap">
                            <span className="font-semibold text-ink">
                              {formatDisplayCurrency(anomaly.observedUsd)}
                            </span>
                            <span className="text-muted">
                              {' '}
                              vs {formatDisplayCurrency(anomaly.baselineUsd)}
                              {ratio !== null ? ` (${ratio.toFixed(1)}×)` : ''}
                            </span>
                          </td>
                          <td className="px-3.5 py-3 whitespace-nowrap">
                            <StatusTag label={badge.label} tone={badge.tone} />
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            {isOpen && canManageAnomalies ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`anomaly-resolve-${anomaly.anomalyId}`}
                                  disabled={isBusy}
                                  onClick={() => void handleUpdateAnomaly(anomaly, 'resolved')}
                                  className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                                >
                                  Resolve
                                </button>
                                <MenuButton
                                  label={`More actions for ${anomaly.scopeName}`}
                                  icon
                                  items={[
                                    ...(anomaly.status === 'open'
                                      ? [
                                          {
                                            id: 'ack',
                                            label: 'Acknowledge',
                                            disabled: isBusy,
                                            onSelect: () =>
                                              void handleUpdateAnomaly(anomaly, 'acked'),
                                          },
                                        ]
                                      : []),
                                    {
                                      id: 'fp',
                                      label: 'Mark false positive',
                                      disabled: isBusy,
                                      onSelect: () =>
                                        void handleUpdateAnomaly(anomaly, 'false_positive'),
                                    },
                                  ]}
                                />
                              </div>
                            ) : isOpen ? (
                              <span className="text-small text-muted">Open</span>
                            ) : (
                              <span className="text-small text-muted">Closed</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredAnomalies.length > PAGE_SIZE ? (
                <PaginationBar
                  page={anomalyPage}
                  pageSize={PAGE_SIZE}
                  total={filteredAnomalies.length}
                  totalPages={Math.max(1, Math.ceil(filteredAnomalies.length / PAGE_SIZE))}
                  itemLabel="events"
                  onPageChange={setAnomalyPage}
                />
              ) : null}
            </div>
          )}
        </Section>
      ) : null}
    </div>
  );
}
