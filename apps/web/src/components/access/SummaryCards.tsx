import type { AccessSummary } from '@agy/shared';
import { describeKeyExpiry } from '@agy/shared';
import { Clock, Laptop } from 'lucide-react';
import { Link } from '../../router';
import { type RouteInput } from '../../routes';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { ColumnChart, DonutChart, formatCount } from '../viz';
import type { AccessSummaryState } from './useAccessSummary';

const SYSTEMS: Record<string, { label: string; color: string }> = {
  macos: { label: 'macOS', color: 'var(--viz-1)' },
  darwin: { label: 'macOS', color: 'var(--viz-1)' },
  windows: { label: 'Windows', color: 'var(--viz-2)' },
  linux: { label: 'Linux', color: 'var(--viz-3)' },
};

/** Systems with the names and colours people see. Different names for the same system are added up. */
export function systemParts(rows: AccessSummary['devicesByOs']) {
  const parts = new Map<string, { id: string; label: string; color: string; value: number }>();
  for (const row of rows) {
    const known = SYSTEMS[row.os.toLowerCase()] ?? { label: row.os || 'Other', color: 'var(--viz-0)' };
    const part = parts.get(known.label);
    if (part) part.value += row.count;
    else parts.set(known.label, { id: row.os, ...known, value: row.count });
  }
  const order = ['macOS', 'Windows', 'Linux'];
  const rank = (label: string) => (order.indexOf(label) + order.length + 1) % (order.length + 1);
  return [...parts.values()].sort((a, b) => rank(a.label) - rank(b.label));
}

const CONNECT_IDE_ROUTE: RouteInput = {
  page: 'connect',
  params: { connect: 'ide' },
};

export function SystemsCard({
  summary,
  span = 4,
  title = 'Devices',
  height = 190,
  link,
}: {
  summary: AccessSummaryState;
  span?: 3 | 4;
  title?: string;
  height?: number;
  link?: RouteInput;
}) {
  const parts = systemParts(summary.data?.devicesByOs ?? []);
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <Card
      span={span}
      icon={Laptop}
      title={title}
      finding={total > 0 ? `${total.toLocaleString('en-US')} connected` : null}
      testId="access-systems-card"
      action={
        link && total > 0 ? (
          <Link to={link} className={linkClass}>
            View all
          </Link>
        ) : undefined
      }
    >
      {summary.error ? (
        <LoadError what="Devices" detail={summary.error} onRetry={summary.reload} />
      ) : !summary.data ? (
        <Skeleton className="h-[230px] w-full" />
      ) : total === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title="No devices enrolled"
          detail="Devices appear here once users sign in from a client."
          action={
            <Link
              to={CONNECT_IDE_ROUTE}
              data-testid="btn-systems-connect-device"
              className="ledger-btn-secondary"
            >
              Connect a device
            </Link>
          }
        />
      ) : (
        <>
          <DonutChart
            label="Devices by operating system"
            height={height}
            format={formatCount}
            parts={parts.map((p) => ({ ...p, display: formatCount(p.value) }))}
            centre={
              <>
                <b className="block text-title font-semibold text-secondary-ink">{formatCount(total)}</b>
                <span className="text-caption text-muted">{total === 1 ? 'device' : 'devices'}</span>
              </>
            }
          />
          <Legend className="mt-3" items={parts.map((p) => ({ label: p.label, color: p.color, display: formatCount(p.value) }))} />
        </>
      )}
    </Card>
  );
}

export function KeyExpiryCard({
  summary,
  span = 4,
  title = 'Expiring keys',
  height = 240,
  link,
  withTable = true,
}: {
  summary: AccessSummaryState;
  span?: 4 | 8;
  title?: string;
  height?: number;
  link?: RouteInput;
  withTable?: boolean;
}) {
  const weeks = summary.data?.keysByWeek ?? [];
  const forever = summary.data?.keysWithoutExpiry ?? 0;
  const dated = weeks.reduce((n, w) => n + w.count, 0);
  const thisWeek = weeks[0]?.count ?? 0;
  const titles = weeks.map((w, i) => (i === 0 || i === weeks.length - 1 ? w.label : `Week of ${w.label}`));
  return (
    <Card
      span={span}
      icon={Clock}
      tone={thisWeek > 0 ? 'warn' : 'good'}
      title={title}
      finding={summary.data ? describeKeyExpiry(weeks, forever) : null}
      testId="access-key-expiry-card"
      action={
        link && dated + forever > 0 ? (
          <Link to={link} className={linkClass}>
            View all
          </Link>
        ) : undefined
      }
    >
      {summary.error ? (
        <LoadError what="Keys" detail={summary.error} onRetry={summary.reload} />
      ) : !summary.data ? (
        <Skeleton className="h-[240px] w-full" />
      ) : dated === 0 ? (
        <EmptyArt
          size="sm"
          scene="done"
          title={forever > 0 ? 'No expiring keys' : 'No active keys'}
          detail={forever > 0 ? undefined : 'Enrolled devices authenticate with short-lived tokens instead of static keys.'}
        />
      ) : (
        <ColumnChart
          label="Keys by the week they expire"
          height={height}
          x={weeks.map((w) => w.label)}
          titles={titles}
          series={[{ id: 'keys', label: 'Keys', values: weeks.map((w) => w.count), color: 'var(--viz-1)' }]}
          format={formatCount}
          topLabels
          track
          hideAxis
          table={withTable ? { columns: ['Expires', 'Keys'], rows: weeks.map((w, i) => [titles[i], w.count]) } : undefined}
        />
      )}
    </Card>
  );
}
