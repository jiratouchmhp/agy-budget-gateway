import type { ReactNode } from 'react';
import type { BudgetAlertEvent, FinOpsAnomaly, FinOpsAnomalyStatus } from '@agy/shared';
import { Ban, Bell, Building2, Shuffle, User, Users, type LucideIcon } from 'lucide-react';
import { formatDisplayCurrency } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { CapMeter } from '../ui/Bars';
import { IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { MenuButton } from '../ui/Menu';
import { LoadError } from '../ui/Page';
import type { Tone } from '../ui/tones';
import type { Loaded } from '../ui/useLoad';
import { BadgedFace, Timeline, TimelineRow, TimelineSkeleton } from './Timeline';
import { anomalyDay, dayOf, resolveFriendlyModelName, splitScopeName } from './auditUtils';
import { usePage } from './useAuditFilters';

const PAGE_SIZE = 25;
const smallButton = 'ledger-btn-secondary ledger-btn-sm max-sm:min-h-10';

const ACTIONS: Record<BudgetAlertEvent['actionTaken'], { label: string; tone: 'blocked' | 'downgraded' | 'alert'; icon: LucideIcon; badge: Tone }> = {
  BLOCK: { label: 'Blocked', tone: 'blocked', icon: Ban, badge: 'bad' },
  DOWNGRADE: { label: 'Fallback model', tone: 'downgraded', icon: Shuffle, badge: 'hot' },
  NOTIFY: { label: 'Notified', tone: 'alert', icon: Bell, badge: 'warn' },
};

export function anomalyStatus(status: FinOpsAnomalyStatus): { label: string; tone: 'alert' | 'cobalt' | 'healthy' | 'neutral' } {
  switch (status) {
    case 'acked':
      return { label: 'Acknowledged', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False positive', tone: 'neutral' };
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

/** A face for a person, an icon for a team, a unit or the organization. */
function ScopeLead({ scopeType, name, icon, tone }: { scopeType: string; name: string; icon: LucideIcon; tone: Tone }) {
  if (scopeType.startsWith('user')) return <BadgedFace name={name} icon={icon} tone={tone} />;
  return (
    <span className="flex w-[42px] items-center">
      <IconTile icon={scopeType.startsWith('team') ? Users : scopeType.startsWith('bu') || scopeType.startsWith('org') ? Building2 : User} tone={tone} />
    </span>
  );
}

export interface ServerPaginationProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
}

/** The part both lists share: loading, errors, nothing found and pages. */
function ListFrame<T>({
  load,
  what,
  items,
  filterKey,
  itemLabel,
  serverPagination,
  children,
}: {
  load: Loaded<unknown>;
  what: string;
  items: readonly T[];
  filterKey: string;
  itemLabel: string;
  serverPagination?: ServerPaginationProps;
  children: (page: readonly T[]) => ReactNode;
}) {
  const [page, setPage] = usePage(filterKey);
  if (load.error) {
    return (
      <div className="px-[18px] pb-[18px]">
        <LoadError what={what} detail={load.error} onRetry={load.reload} />
      </div>
    );
  }
  if (!load.data) return <TimelineSkeleton rows={4} />;
  if (items.length === 0) return <EmptyArt size="sm" scene="done" title="No events match these filters" className="border-t border-line" />;
  if (serverPagination) {
    return (
      <>
        {children(items)}
        {serverPagination.total > serverPagination.pageSize || serverPagination.page > 1 ? (
          <PaginationBar
            page={serverPagination.page}
            pageSize={serverPagination.pageSize}
            total={serverPagination.total}
            totalPages={serverPagination.totalPages}
            itemLabel={itemLabel}
            onPageChange={serverPagination.onPageChange}
            onPageSizeChange={serverPagination.onPageSizeChange}
          />
        ) : null}
      </>
    );
  }
  return (
    <>
      {children(items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE))}
      {items.length > PAGE_SIZE ? (
        <PaginationBar page={page} pageSize={PAGE_SIZE} total={items.length} totalPages={Math.ceil(items.length / PAGE_SIZE)} itemLabel={itemLabel} onPageChange={setPage} />
      ) : null}
    </>
  );
}

export function AlertList({
  load,
  alerts,
  modelNames,
  timeZone,
  filterKey,
  serverPagination,
  canAcknowledge,
  busyId,
  onAcknowledge,
}: {
  load: Loaded<unknown>;
  alerts: readonly BudgetAlertEvent[];
  modelNames: ReadonlyMap<string, string>;
  timeZone: string;
  filterKey: string;
  serverPagination?: ServerPaginationProps;
  canAcknowledge: boolean;
  busyId: string | null;
  onAcknowledge: (alert: BudgetAlertEvent) => void;
}) {
  return (
    <ListFrame
      load={load}
      what="Budget alerts"
      items={alerts}
      filterKey={filterKey}
      itemLabel="alerts"
      serverPagination={serverPagination}
    >
      {(page) => (
        <Timeline label="Budget alerts" items={page} dayFor={(a) => dayOf(a.eventTs, timeZone)} timeZone={timeZone}>
          {(alert) => {
            const { name, email } = splitScopeName(alert.scopeName);
            const action = ACTIONS[alert.actionTaken] ?? ACTIONS.NOTIFY;
            const cap = alert.scopeType === 'user_daily' ? 'daily cap' : 'monthly cap';
            return (
              <TimelineRow
                key={alert.alertId}
                testId={`alert-row-${alert.alertId}`}
                lead={<ScopeLead scopeType={alert.scopeType} name={name} icon={action.icon} tone={action.badge} />}
                title={
                  <span title={email ?? alert.userEmail ?? undefined}>
                    {name} {alert.thresholdPct >= 100 ? `reached the ${cap}` : `passed ${alert.thresholdPct}% of the ${cap}`}
                  </span>
                }
                sub={`${formatDisplayCurrency(alert.spendUsd)} of ${formatDisplayCurrency(alert.effectiveLimitUsd)} · ${resolveFriendlyModelName(alert.requestedModel, modelNames)}`}
                aside={
                  <>
                    <span className="flex w-[150px] items-center gap-2">
                      <CapMeter usedPct={alert.actualPct} label={name} />
                      <span className="w-9 shrink-0 text-right font-mono-tabular text-caption font-semibold text-ink">{Math.round(alert.actualPct)}%</span>
                    </span>
                    <span className="md:w-[116px]">
                      <StatusTag label={action.label} tone={action.tone} />
                    </span>
                  </>
                }
                at={alert.eventTs}
                timeZone={timeZone}
                action={
                  alert.acknowledged ? (
                    <span className="text-small text-muted">Acknowledged</span>
                  ) : canAcknowledge ? (
                    <button
                      type="button"
                      data-testid={`ack-alert-${alert.alertId}`}
                      disabled={busyId === alert.alertId}
                      onClick={() => onAcknowledge(alert)}
                      className={smallButton}
                    >
                      {busyId === alert.alertId ? 'Saving…' : 'Acknowledge'}
                    </button>
                  ) : (
                    <span className="text-small text-muted">Open</span>
                  )
                }
              />
            );
          }}
        </Timeline>
      )}
    </ListFrame>
  );
}

/** Two bars on one scale: what was spent and what is usual. */
function AgainstUsual({ observed, usual }: { observed: number; usual: number }) {
  const full = Math.max(observed, usual, 0.000001);
  return (
    <span
      role="img"
      aria-label={`Spent ${formatDisplayCurrency(observed)}, baseline ${formatDisplayCurrency(usual)}`}
      title={`Spent ${formatDisplayCurrency(observed)}, baseline ${formatDisplayCurrency(usual)}`}
      className="flex w-[150px] flex-col gap-[3px]"
    >
      <span className="anim-grow-x h-[7px] rounded-full bg-[var(--viz-2)]" style={{ width: `${Math.max(2, (100 * observed) / full)}%` }} />
      <span className="anim-grow-x h-[7px] rounded-full bg-[var(--viz-0)]" style={{ width: `${Math.max(2, (100 * usual) / full)}%` }} />
    </span>
  );
}

export function AnomalyList({
  load,
  anomalies,
  timeZone,
  filterKey,
  serverPagination,
  canManage,
  busyId,
  onUpdate,
}: {
  load: Loaded<unknown>;
  anomalies: readonly FinOpsAnomaly[];
  timeZone: string;
  filterKey: string;
  serverPagination?: ServerPaginationProps;
  canManage: boolean;
  busyId: string | null;
  onUpdate: (anomaly: FinOpsAnomaly, next: FinOpsAnomalyStatus) => void;
}) {
  return (
    <ListFrame
      load={load}
      what="Unusual spend"
      items={anomalies}
      filterKey={filterKey}
      itemLabel="events"
      serverPagination={serverPagination}
    >
      {(page) => (
        <Timeline label="Unusual spend" items={page} dayFor={(a) => anomalyDay(a, timeZone)} timeZone={timeZone}>
          {(anomaly) => {
            const { name } = splitScopeName(anomaly.scopeName);
            const status = anomalyStatus(anomaly.status);
            const times = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : null;
            const isOpen = anomaly.status === 'open' || anomaly.status === 'acked';
            const isBusy = busyId === anomaly.anomalyId;
            return (
              <TimelineRow
                key={anomaly.anomalyId}
                testId={`anomaly-row-${anomaly.anomalyId}`}
                lead={<ScopeLead scopeType={anomaly.scopeType} name={name} icon={Bell} tone={anomaly.severity === 'critical' ? 'bad' : 'warn'} />}
                title={`${name} spent ${formatDisplayCurrency(anomaly.observedUsd)} in ${anomaly.anomalyType === 'hourly_runaway' ? 'an hour' : 'a day'}`}
                sub={
                  anomaly.baselineUsd > 0
                    ? `Baseline ${formatDisplayCurrency(anomaly.baselineUsd)}${times ? ` (${times.toFixed(1)}× normal)` : ''}`
                    : 'No prior baseline'
                }
                aside={
                  <>
                    <AgainstUsual observed={anomaly.observedUsd} usual={anomaly.baselineUsd} />
                    <span className="flex gap-1.5 md:w-[116px]">
                      <StatusTag label={status.label} tone={status.tone} />
                      {anomaly.severity === 'critical' ? <StatusTag label="High" tone="blocked" /> : null}
                    </span>
                  </>
                }
                // A daily spike belongs to a day. Only a burst has a time.
                at={anomaly.anomalyType === 'hourly_runaway' ? anomaly.detectedAt : null}
                timeZone={timeZone}
                action={
                  isOpen && canManage ? (
                    <>
                      <button type="button" data-testid={`anomaly-resolve-${anomaly.anomalyId}`} disabled={isBusy} onClick={() => onUpdate(anomaly, 'resolved')} className={smallButton}>
                        Resolve
                      </button>
                      <MenuButton
                        label={`More actions for ${name}`}
                        icon
                        items={[
                          ...(anomaly.status === 'open'
                            ? [{ id: 'ack', label: 'Acknowledge', disabled: isBusy, onSelect: () => onUpdate(anomaly, 'acked') }]
                            : []),
                          { id: 'fp', label: 'Mark false positive', disabled: isBusy, onSelect: () => onUpdate(anomaly, 'false_positive') },
                        ]}
                      />
                    </>
                  ) : (
                    <span className="text-small text-muted">{isOpen ? 'Open' : 'Closed'}</span>
                  )
                }
              />
            );
          }}
        </Timeline>
      )}
    </ListFrame>
  );
}
