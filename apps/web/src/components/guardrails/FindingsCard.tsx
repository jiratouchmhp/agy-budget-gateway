import { useCallback, useEffect, useState } from 'react';
import { describeCaughtFindings, type FindingSeries } from '@agy/shared';
import { ShieldCheck } from 'lucide-react';
import { getSeries } from '../../api/series';
import { Link, useRoute } from '../../router';
import { kindOf } from '../audit/securityText';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { ColumnChart, formatCount } from '../viz';

const RANGES = [
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: '90d', label: '90d' },
] as const;
type Range = (typeof RANGES)[number]['id'];

const HIDDEN_COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)'];
const BLOCKED_COLORS = ['var(--bad-fill)', 'color-mix(in srgb, var(--bad-fill) 55%, var(--card))'];
const day = (iso: string, month: 'short' | 'long') =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month, day: 'numeric', timeZone: 'UTC' });

/** Each kind of finding once, with a colour. The smallest kinds share one. */
function toSeries({ types, days }: FindingSeries) {
  const hidden = types.filter((t) => !t.blocked);
  const blocked = types.filter((t) => t.blocked);
  const add = (list: typeof types) => days.map((_, i) => list.reduce((sum, t) => sum + (t.values[i] ?? 0), 0));
  const pick = (list: typeof types, colors: string[], rest: { label: string; color: string }) => {
    const kept = list.length > colors.length ? list.slice(0, colors.length - 1) : list;
    const others = list.slice(kept.length);
    return [
      ...kept.map((t, i) => ({ id: `${t.code}:${t.blocked}`, label: kindOf(t.code).label, color: colors[i], values: t.values })),
      ...(others.length > 0 ? [{ id: rest.label, ...rest, values: add(others) }] : []),
    ];
  };
  return [
    ...pick(hidden, HIDDEN_COLORS, { label: 'Other masked data', color: 'var(--viz-0)' }),
    ...pick(blocked, BLOCKED_COLORS, { label: 'Other blocked', color: BLOCKED_COLORS[1] }),
  ];
}

/** What prompt protection caught, day by day. */
export function FindingsCard({ protectionOff }: { protectionOff: boolean }) {
  const { route, setParams } = useRoute();
  const range: Range = RANGES.find((r) => r.id === route.params.range)?.id ?? '7d';
  const [found, setFound] = useState<{ range: Range; data: FindingSeries } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const res = await getSeries(['findings_by_day'], { range }, signal);
        if (!res.findingsByDay) throw new Error('Could not load prompt protection findings.');
        setFound({ range, data: res.findingsByDay });
      } catch (err) {
        if (!signal?.aborted) setError(err instanceof Error ? err.message : 'Please try again.');
      }
    },
    [range],
  );
  useEffect(() => {
    const stop = new AbortController();
    void load(stop.signal);
    return () => stop.abort();
  }, [load]);

  const data = found?.range === range ? found.data : null;
  const series = data ? toSeries(data) : [];
  const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

  return (
    <Card
      span={8}
      wide
      icon={ShieldCheck}
      title="Prompt findings"
      finding={data ? describeCaughtFindings(data) : null}
      info="Each prompt is counted once under its highest-severity finding. Sensitive data was masked before reaching the model; blocked prompts never reached the model."
      testId="findings-by-day-card"
      action={<Segmented options={RANGES} value={range} onChange={(id) => setParams({ range: id === '7d' ? undefined : id })} label="Period" />}
    >
      {error ? (
        <LoadError what="Findings" detail={error} onRetry={() => void load()} />
      ) : !data ? (
        <Skeleton className="h-[290px]" />
      ) : series.length === 0 ? (
        <EmptyArt
          scene={protectionOff ? 'warn' : 'shield'}
          title="No findings recorded"
          detail={protectionOff ? 'Prompt protection is disabled; prompts are not screened.' : 'No secrets or prompt attacks detected in this period.'}
          action={
            <Link to={{ page: 'audit' }} className="ledger-btn-secondary">
              View audit log
            </Link>
          }
        />
      ) : (
        <>
          <ColumnChart
            key={range}
            label="Findings by day"
            height={250}
            stacked
            x={data.days.map((d) => day(d, 'short'))}
            titles={data.days.map((d) => day(d, 'long'))}
            series={series}
            format={formatCount}
            table={{
              columns: ['Day', ...series.map((s) => s.label), 'Total'],
              rows: data.days.map((d, i) => [
                day(d, 'long'),
                ...series.map((s) => formatCount(s.values[i] ?? 0)),
                formatCount(total(series.map((s) => s.values[i] ?? 0))),
              ]),
            }}
            header={<Legend items={series.map((s) => ({ label: s.label, color: s.color, display: formatCount(total(s.values)) }))} />}
          />
          <p className="mt-2 text-small">
            <Link to={{ page: 'audit' }} className={linkClass}>
              All findings
            </Link>
          </p>
        </>
      )}
    </Card>
  );
}
