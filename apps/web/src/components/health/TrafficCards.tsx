import {
  countOf,
  describeFailureHours,
  describeHealthResults,
  workedPercent,
  type OutcomeSeries,
} from '@agy/shared';
import { Activity, ChartPie } from 'lucide-react';
import type { ExtendedOpsHealthSummaryResponse } from '../../api/client';
import { Link } from '../../router';
import { formatShortDate } from '../../utils/format';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { colorFor } from '../ui/colors';
import { DonutList } from '../ui/DonutList';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { ColumnChart } from '../viz';

type Slo = ExtendedOpsHealthSummaryResponse['slo24h'];
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const count = (v: number) => v.toLocaleString('en-US');

export interface Results {
  answered: number;
  cheaper: number;
  stopped: number;
  protected: number;
  failed: number;
  other: number;
}

export const totalOf = (r: Results) => r.answered + r.cheaper + r.stopped + r.protected + r.failed + r.other;

export function resultsFromSeries(o: OutcomeSeries): Results {
  return { answered: sum(o.answered), cheaper: sum(o.cheaper), stopped: sum(o.stopped), protected: sum(o.protected), failed: sum(o.failed), other: sum(o.other) };
}

/** The same split from the summary, for when the hours could not be read. */
export function resultsFromSummary(slo: Slo): Results {
  const cheaper = Math.min(slo.downgradeCount, slo.successCount);
  const known = {
    answered: slo.successCount - cheaper,
    cheaper,
    stopped: slo.budgetBlock429Count + slo.policyBlock403Count,
    protected: slo.modelArmorBlock400Count,
    failed: slo.error5xxCount,
    other: 0,
  };
  return { ...known, other: Math.max(0, slo.totalRequests - totalOf(known)) };
}

export function ResultsCard({
  results,
  where,
  windowLabel = 'last 24 hours',
  windowChip = '24h',
}: {
  results: Results | null;
  where: string;
  windowLabel?: string;
  windowChip?: string;
}) {
  const lists = results
    ? { answered: [results.answered], cheaper: [results.cheaper], stopped: [results.stopped], protected: [results.protected], failed: [results.failed], other: [results.other] }
    : null;
  return (
    <Card
      span={4}
      wide
      icon={ChartPie}
      title={`Request results${where}`}
      finding={lists ? describeHealthResults(lists) : null}
      info={`Requests succeeded unless a server error occurred over ${windowLabel}. Policy-enforced budget stops and prompt blocks count toward availability.`}
      testId="health-kpi-availability"
      action={<Chip tone="plain">{windowChip}</Chip>}
    >
      {results ? (
        <DonutList
          label="Requests by result"
          parts={[
            { id: 'answered', label: 'Completed', value: results.answered, color: colorFor('kind', 'answered') },
            { id: 'cheaper', label: 'Downgraded', value: results.cheaper, color: colorFor('kind', 'cheaper') },
            { id: 'stopped', label: 'Blocked (limit)', value: results.stopped, color: colorFor('kind', 'stopped') },
            { id: 'protected', label: 'Blocked by Model Armor', value: results.protected, color: colorFor('kind', 'protected') },
            { id: 'failed', label: 'Failed', value: results.failed, color: colorFor('kind', 'failed') },
            { id: 'other', label: 'Other', value: results.other, color: colorFor('kind', 'outcome_other') },
          ]}
          centre={
            <>
              <b className="font-mono-tabular text-title leading-6 font-semibold">{workedPercent(totalOf(results), results.failed)}</b>
              <span className="text-caption text-muted">availability</span>
            </>
          }
        />
      ) : (
        <Skeleton className="h-[222px] w-full" />
      )}
    </Card>
  );
}

const hourLabel = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone }).format(new Date(iso));

function describeFailureDays(labels: readonly string[], totals: readonly number[], failed: readonly number[]): string | null {
  const total = sum(totals);
  if (total === 0) return null;
  const bad = sum(failed);
  const badDays = failed.filter((v) => v > 0).length;
  if (bad > 0) {
    return badDays === 1
      ? `**${countOf(bad, 'failure', 'failures')}** recorded on ${labels[failed.findIndex((v) => v > 0)]}.`
      : `**${countOf(bad, 'failure', 'failures')}** across ${countOf(badDays, 'day', 'days')}.`;
  }
  const peak = Math.max(...totals);
  const peakIdx = totals.indexOf(peak);
  return peakIdx >= 0 ? `Peak traffic on **${labels[peakIdx]}** (${count(peak)} requests).` : null;
}

export function HoursCard({
  hours,
  timeZone,
  where,
  granularity = 'hour',
  windowTitle = 'Last 24 hours',
  windowLabel = 'last 24 hours',
  error,
  onRetry,
  canInspect,
}: {
  hours: OutcomeSeries | null;
  timeZone: string;
  where: string;
  granularity?: 'hour' | 'day';
  windowTitle?: string;
  windowLabel?: string;
  error: string | null;
  onRetry: () => void;
  canInspect: boolean;
}) {
  const isDaily = granularity === 'day';
  const labels = hours?.keys.map((k) => (isDaily ? formatShortDate(k) : hourLabel(k, timeZone))) ?? [];
  const titles = hours?.keys.map((k) => (isDaily ? formatShortDate(k) : formatHumanDateTime(k, timeZone))) ?? [];
  const worked = hours?.keys.map((_, i) => hours.answered[i] + hours.cheaper[i]) ?? [];
  const stopped = hours?.keys.map((_, i) => hours.stopped[i] + hours.protected[i]) ?? [];
  const failed = hours?.failed ?? [];
  const other = hours?.other ?? [];
  const totals = worked.map((w, i) => w + stopped[i] + failed[i] + other[i]);
  const series = [
    { id: 'worked', label: 'Completed', values: worked, color: 'var(--viz-1)' },
    { id: 'stopped', label: 'Policy-stopped', values: stopped, color: 'var(--warn-fill)' },
    { id: 'failed', label: 'Failed', values: failed, color: 'var(--bad-fill)' },
    ...(sum(other) > 0 ? [{ id: 'other', label: 'Other', values: other, color: 'var(--viz-0)' }] : []),
  ];
  return (
    <Card
      span={8}
      wide
      icon={Activity}
      title={`${windowTitle}${where}`}
      finding={hours ? (isDaily ? describeFailureDays(labels, totals, failed) : describeFailureHours(labels, totals, failed)) : null}
      info={
        isDaily
          ? `Daily request counts over ${windowLabel} (${timeZone}).`
          : `Hourly request counts (${timeZone}). The first and latest buckets may reflect partial hours.`
      }
      testId="health-traffic-volume-card"
      action={
        canInspect ? (
          <Link to={{ page: 'costs', view: 'requests' }} className={linkClass}>
            Inspect requests
          </Link>
        ) : null
      }
    >
      {error ? (
        <LoadError what={isDaily ? 'Daily request volume' : 'Hourly request volume'} detail={error} onRetry={onRetry} />
      ) : hours ? (
        <ColumnChart
          stacked
          label={isDaily ? 'Requests by day' : 'Requests by hour'}
          height={182}
          x={labels}
          titles={titles}
          series={series}
          format={count}
          header={<Legend items={series} />}
          table={{
            columns: [isDaily ? 'Day' : 'Hour', ...series.map((s) => s.label)],
            rows: titles.map((title, i) => [title, ...series.map((s) => count(s.values[i]))]),
          }}
        />
      ) : (
        <Skeleton className="h-[222px] w-full" />
      )}
    </Card>
  );
}
