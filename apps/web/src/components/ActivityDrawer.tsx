import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AdminAuditEvent, BudgetAlertEvent } from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  CheckCircle2,
  History,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Users,
  Wallet,
} from 'lucide-react';
import { getAdminAuditLogs, getBudgetAlerts } from '../api/client';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDateTime,
  formatPercent,
  formatRelativeTime,
  formatRoleLabel,
  formatScopeLabel,
  formatSpendPrecise,
} from '../utils/format';
import { PrelineEmptyState } from './preline/PrelinePrimitives';
import { SlideOverDrawer } from './SlideOverDrawer';

type ActivityFilter = 'all' | 'alerts' | 'admin';

interface TimelineEntry {
  id: string;
  kind: 'alert' | 'admin';
  ts: string;
  tsMs: number;
  alert?: BudgetAlertEvent;
  audit?: AdminAuditEvent;
}

export interface ActivityDrawerProps {
  open: boolean;
  onClose: () => void;
  canViewAdminAudit?: boolean;
  onOpenFullAudit: (plane?: 'finops' | 'alerts' | 'admin') => void;
}

function formatActionTitle(action: string): string {
  return action
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getAuditIcon(action: string, targetType: string) {
  const combined = `${action} ${targetType}`.toLowerCase();
  if (combined.includes('key') || combined.includes('device') || combined.includes('token')) {
    return KeyRound;
  }
  if (combined.includes('budget') || combined.includes('topup') || combined.includes('cap')) {
    return Wallet;
  }
  if (combined.includes('user') || combined.includes('idp') || combined.includes('identity') || combined.includes('group')) {
    return Users;
  }
  if (combined.includes('model') || combined.includes('setting') || combined.includes('ops')) {
    return SlidersHorizontal;
  }
  return History;
}

/**
 * Preline Admin `#hs-pro-dnam` right slide-over Activity Timeline drawer.
 * Fetches live Gateway Budget Alerts and Control Plane Admin Audit events
 * when opened and merges them into a single chronological vertical timeline.
 */
export function ActivityDrawer({
  open,
  onClose,
  canViewAdminAudit = true,
  onOpenFullAudit,
}: ActivityDrawerProps) {
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [alerts, setAlerts] = useState<BudgetAlertEvent[]>([]);
  const [audits, setAudits] = useState<AdminAuditEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadFeed = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [alertsResult, adminResult] = await Promise.allSettled([
        getBudgetAlerts({ limit: 15 }),
        canViewAdminAudit
          ? getAdminAuditLogs({ limit: 15, page: 1 })
          : Promise.resolve({ events: [] as AdminAuditEvent[], total: 0, page: 1, limit: 15 }),
      ]);

      let anySucceeded = false;
      if (alertsResult.status === 'fulfilled') {
        setAlerts(alertsResult.value.alerts);
        anySucceeded = true;
      } else {
        setAlerts([]);
      }

      if (adminResult.status === 'fulfilled') {
        setAudits(adminResult.value.events);
        anySucceeded = true;
      } else {
        setAudits([]);
      }

      if (!anySucceeded) {
        const firstErr =
          alertsResult.status === 'rejected'
            ? alertsResult.reason
            : adminResult.status === 'rejected'
              ? adminResult.reason
              : null;
        setError(
          firstErr instanceof Error ? firstErr.message : 'Unable to load recent activity.',
        );
      }
    } finally {
      setLoading(false);
    }
  }, [canViewAdminAudit]);

  useEffect(() => {
    if (!open) return;
    void loadFeed();
  }, [open, loadFeed]);

  const timeline = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];

    if (filter === 'all' || filter === 'alerts') {
      for (const alert of alerts) {
        const parsed = Date.parse(alert.eventTs);
        entries.push({
          id: `alert-${alert.alertId}`,
          kind: 'alert',
          ts: alert.eventTs,
          tsMs: Number.isNaN(parsed) ? 0 : parsed,
          alert,
        });
      }
    }

    if (canViewAdminAudit && (filter === 'all' || filter === 'admin')) {
      for (const audit of audits) {
        const parsed = Date.parse(audit.eventTs);
        entries.push({
          id: `admin-${audit.auditId}`,
          kind: 'admin',
          ts: audit.eventTs,
          tsMs: Number.isNaN(parsed) ? 0 : parsed,
          audit,
        });
      }
    }

    return entries.sort((a, b) => b.tsMs - a.tsMs).slice(0, 25);
  }, [alerts, audits, filter, canViewAdminAudit]);

  const unacknowledgedCount = useMemo(
    () => alerts.filter((a) => !a.acknowledged).length,
    [alerts],
  );

  const filterOptions: Array<{ id: ActivityFilter; label: string; count?: number }> = [
    { id: 'all', label: 'All', count: alerts.length + (canViewAdminAudit ? audits.length : 0) },
    { id: 'alerts', label: 'Gateway Alerts', count: alerts.length },
    ...(canViewAdminAudit
      ? [{ id: 'admin' as const, label: 'Admin Audit', count: audits.length }]
      : []),
  ];

  const handleOpenAudit = () => {
    const targetPlane =
      filter === 'alerts' ? 'alerts' : filter === 'admin' ? 'admin' : 'finops';
    onClose();
    onOpenFullAudit(targetPlane);
  };

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      title="Activity Feed"
      subtitle="Live gateway alerts and administrative changes"
      widthClass="max-w-md"
      testId="activity-drawer"
      footer={
        <button
          type="button"
          onClick={handleOpenAudit}
          data-testid="activity-drawer-open-audit"
          className="ledger-btn-primary w-full justify-center"
        >
          <span>Open full Audit &amp; Traces</span>
          <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      }
    >
      {/* Filter & Refresh Toolbar */}
      <div className="mb-5 flex items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Filter activity events"
          className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-well p-0.5 whitespace-nowrap no-scrollbar"
        >
          {filterOptions.map((opt) => {
            const active = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(opt.id)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  active
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                <span>{opt.label}</span>
                {opt.count !== undefined && opt.count > 0 ? (
                  <span className="font-mono-tabular text-[10.5px] text-muted">{opt.count}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => void loadFeed()}
          disabled={loading}
          aria-label="Refresh recent activity"
          title="Refresh recent activity"
          className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          <RefreshCw
            className={cn('size-3.5', loading && 'animate-spin')}
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </button>
      </div>

      {/* Unacknowledged Alert Summary Strip */}
      {unacknowledgedCount > 0 && !loading ? (
        <div className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-3 py-2 text-xs">
          <span className="flex items-center gap-1.5 font-medium text-status-alert">
            <BellRing className="size-3.5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
            <span>
              {unacknowledgedCount} unacknowledged{' '}
              {unacknowledgedCount === 1 ? 'gateway alert' : 'gateway alerts'}
            </span>
          </span>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenFullAudit('alerts');
            }}
            className="shrink-0 font-semibold text-status-alert underline-offset-2 hover:underline"
          >
            Inspect
          </button>
        </div>
      ) : null}

      {/* Timeline Content */}
      {loading && timeline.length === 0 ? (
        <div className="space-y-4" aria-label="Loading activity">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="flex gap-3">
              <div className="size-8 shrink-0 animate-pulse rounded-full bg-well" />
              <div className="flex-1 space-y-2 pt-1">
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-well" />
                <div className="h-3 w-full animate-pulse rounded bg-well/80" />
                <div className="h-2.5 w-1/3 animate-pulse rounded bg-well/70" />
              </div>
            </div>
          ))}
        </div>
      ) : error && timeline.length === 0 ? (
        <div className="rounded-xl border border-status-blocked-border bg-status-blocked-bg/40 p-4 text-center">
          <p className="text-xs font-medium text-status-blocked">{error}</p>
          <button
            type="button"
            onClick={() => void loadFeed()}
            className="ledger-btn-secondary mt-3 text-xs"
          >
            Try again
          </button>
        </div>
      ) : timeline.length === 0 ? (
        <PrelineEmptyState
          title="No recent activity"
          description="Budget threshold alerts and control plane administrative changes will stream into this timeline."
          className="py-8"
        />
      ) : (
        <ol className="relative" aria-label="Chronological activity timeline">
          {timeline.map((entry, idx) => {
            const isLast = idx === timeline.length - 1;

            if (entry.kind === 'alert' && entry.alert) {
              const alert = entry.alert;
              const isBlock = alert.actionTaken === 'BLOCK';
              const isDowngrade = alert.actionTaken === 'DOWNGRADE';
              const Icon = isBlock ? ShieldAlert : isDowngrade ? AlertTriangle : BellRing;
              const iconRingClass = isBlock
                ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                : isDowngrade
                  ? 'border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded'
                  : 'border-status-alert-border bg-status-alert-bg text-status-alert';
              const actionBadgeClass = isBlock
                ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                : isDowngrade
                  ? 'border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded'
                  : 'border-status-alert-border bg-status-alert-bg text-status-alert';

              return (
                <li key={entry.id} className="relative flex gap-3 pb-5 last:pb-0">
                  {!isLast ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-8 bottom-0 left-4 w-px -translate-x-1/2 bg-line"
                    />
                  ) : null}

                  <span
                    className={cn(
                      'relative z-10 grid size-8 shrink-0 place-items-center rounded-full border',
                      iconRingClass,
                    )}
                  >
                    <Icon className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                  </span>

                  <div className="min-w-0 flex-1 pt-0.5">
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-[13px] font-semibold text-ink">
                        {alert.scopeName}
                      </p>
                      <time
                        dateTime={alert.eventTs}
                        title={formatDateTime(alert.eventTs)}
                        className="shrink-0 font-mono-tabular text-[11px] text-muted"
                      >
                        {formatRelativeTime(alert.eventTs)}
                      </time>
                    </div>

                    <p className="mt-0.5 text-xs leading-relaxed text-mid">
                      {formatScopeLabel(alert.scopeType)} reached{' '}
                      <span className="font-mono-tabular font-semibold text-ink">
                        {formatPercent(alert.actualPct, 0)}
                      </span>{' '}
                      ({formatSpendPrecise(alert.spendUsd)} /{' '}
                      {formatCurrency(alert.effectiveLimitUsd, 0)}) on{' '}
                      <span className="font-mono-tabular text-ink">{alert.requestedModel}</span>.
                    </p>

                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-none',
                          actionBadgeClass,
                        )}
                      >
                        {alert.actionTaken}
                      </span>
                      {alert.userEmail ? (
                        <span className="truncate rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[10.5px] text-mid">
                          {alert.userEmail}
                        </span>
                      ) : null}
                      {alert.acknowledged ? (
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-positive">
                          <CheckCircle2 className="size-3" strokeWidth={2} aria-hidden="true" />
                          <span>Ack</span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            }

            const audit = entry.audit;
            if (!audit) return null;
            const AuditIcon = getAuditIcon(audit.action, audit.targetType);

            return (
              <li key={entry.id} className="relative flex gap-3 pb-5 last:pb-0">
                {!isLast ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-8 bottom-0 left-4 w-px -translate-x-1/2 bg-line"
                  />
                ) : null}

                <span className="relative z-10 grid size-8 shrink-0 place-items-center rounded-full border border-line bg-well text-mid">
                  <AuditIcon className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                </span>

                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="flex items-start justify-between gap-2">
                    <p className="truncate text-[13px] font-semibold text-ink">
                      {formatActionTitle(audit.action)}
                    </p>
                    <time
                      dateTime={audit.eventTs}
                      title={formatDateTime(audit.eventTs)}
                      className="shrink-0 font-mono-tabular text-[11px] text-muted"
                    >
                      {formatRelativeTime(audit.eventTs)}
                    </time>
                  </div>

                  {audit.summary ? (
                    <p className="mt-0.5 text-xs leading-relaxed text-mid">{audit.summary}</p>
                  ) : null}

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="truncate rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[10.5px] text-mid">
                      {audit.actorEmail}
                    </span>
                    {audit.actorRole ? (
                      <span className="rounded-full bg-accent-subtle px-2 py-0.5 text-[10.5px] font-medium text-plot">
                        {formatRoleLabel(audit.actorRole)}
                      </span>
                    ) : null}
                    {audit.targetType ? (
                      <span className="truncate rounded-full border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] text-muted">
                        {audit.targetType}
                      </span>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </SlideOverDrawer>
  );
}
