import {
  describeFailureHours,
  describeHealthResults,
  describeRequestTime,
  formatMs,
  splitRequestTime,
  workedPercent,
  type OutcomeSeries,
} from '@agy/shared';
import { Activity, ChartPie, Timer } from 'lucide-react';
import type { ExtendedOpsHealthSummaryResponse } from '../../api/client';
import { Link } from '../../router';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { DonutList } from '../ui/DonutList';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { ColumnChart, TrendChart } from '../viz';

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

export function ResultsCard({ results, where }: { results: Results | null; where: string }) {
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
      info="Requests succeeded unless a server error occurred. Policy-enforced budget stops and prompt blocks count toward availability."
      testId="health-kpi-availability"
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

export function HoursCard({
  hours,
  timeZone,
  where,
  error,
  onRetry,
  canInspect,
}: {
  hours: OutcomeSeries | null;
  timeZone: string;
  where: string;
  error: string | null;
  onRetry: () => void;
  canInspect: boolean;
}) {
  const labels = hours?.keys.map((k) => hourLabel(k, timeZone)) ?? [];
  const worked = hours?.keys.map((_, i) => hours.answered[i] + hours.cheaper[i]) ?? [];
  const stopped = hours?.keys.map((_, i) => hours.stopped[i] + hours.protected[i]) ?? [];
  const failed = hours?.failed ?? [];
  const other = hours?.other ?? [];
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
      title={`Last 24 hours${where}`}
      finding={hours ? describeFailureHours(labels, worked.map((w, i) => w + stopped[i] + failed[i] + other[i]), failed) : null}
      info={`Hourly request counts (${timeZone}). The first and latest buckets may reflect partial hours.`}
      action={
        canInspect ? (
          <Link to={{ page: 'costs', view: 'requests' }} className={linkClass}>
            Inspect requests
          </Link>
        ) : null
      }
    >
      {error ? (
        <LoadError what="Hourly request volume" detail={error} onRetry={onRetry} />
      ) : hours ? (
        <ColumnChart
          stacked
          label="Requests by hour"
          height={182}
          x={labels}
          titles={hours.keys.map((k) => formatHumanDateTime(k, timeZone))}
          series={series}
          format={count}
          header={<Legend items={series} />}
          table={{
            columns: ['Hour', ...series.map((s) => s.label)],
            rows: hours.keys.map((k, i) => [formatHumanDateTime(k, timeZone), ...series.map((s) => count(s.values[i]))]),
          }}
        />
      ) : (
        <Skeleton className="h-[222px] w-full" />
      )}
    </Card>
  );
}

function BigTime({ ms, label }: { ms: number | null; label: string }) {
  if (ms === null) return null;
  return (
    <p>
      <span className="block font-mono-tabular text-display leading-9 font-semibold tracking-[-0.03em] text-secondary-ink">{formatMs(ms)}</span>
      <span className="text-small text-muted">{label}</span>
    </p>
  );
}

export function RequestTimeCard({ slo, hours, timeZone }: { slo: Slo; hours: OutcomeSeries | null; timeZone: string }) {
  const parts = splitRequestTime(slo);
  const shown = parts
    ? [
        { id: 'budget', label: 'Budget check', value: parts.budgetMs, color: 'var(--viz-2)', display: formatMs(parts.budgetMs) },
        { id: 'protection', label: 'Prompt protection', value: parts.protectionMs, color: 'var(--viz-3)', display: formatMs(parts.protectionMs) },
        { id: 'model', label: 'Model', value: parts.modelMs, color: 'var(--viz-1)', display: formatMs(parts.modelMs) },
      ].filter((p) => p.value > 0)
    : [];
  // With fewer busy hours there is no line to see, only dots.
  const measured = hours?.p50Ms.filter((v) => v !== null).length ?? 0;
  const labels = hours?.keys.map((k) => hourLabel(k, timeZone)) ?? [];
  return (
    <Card
      span={7}
      wide
      icon={Timer}
      title="Response time"
      finding={describeRequestTime(parts)}
      info="Typical latency is the median across completed requests; gateway check timings are averages. Requests blocked before reaching a model are excluded."
    >
      <div className="my-auto space-y-4">
        {parts ? (
          <div className="space-y-3">
            <SplitBar label="Typical request latency breakdown" height={38} parts={shown} />
            <Legend items={shown} />
          </div>
        ) : null}
        <div className="flex flex-wrap gap-x-8 gap-y-3">
          <BigTime ms={slo.p50LatencyMs} label="Typical" />
          <BigTime ms={slo.p95LatencyMs} label="Slowest 5%" />
          <BigTime ms={slo.p95TtftMs} label="First response (slowest 5%)" />
        </div>
        {hours && measured > 3 ? (
          <TrendChart
            label="Response time by hour"
            height={150}
            x={labels}
            series={[
              { id: 'p50', label: 'Typical', values: hours.p50Ms, color: 'var(--viz-1)' },
              { id: 'p95', label: 'Slowest 5%', values: hours.p95Ms, color: 'var(--viz-0)' },
            ]}
            format={formatMs}
            header={<Legend items={[{ label: 'Typical', color: 'var(--viz-1)' }, { label: 'Slowest 5%', color: 'var(--viz-0)' }]} />}
            table={{
              columns: ['Hour', 'Typical', 'Slowest 5%'],
              rows: hours.keys.flatMap((k, i) =>
                hours.p50Ms[i] === null ? [] : [[formatHumanDateTime(k, timeZone), formatMs(hours.p50Ms[i] ?? 0), formatMs(hours.p95Ms[i] ?? 0)]],
              ),
            }}
          />
        ) : null}
      </div>
    </Card>
  );
}
