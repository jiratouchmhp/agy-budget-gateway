import { CalendarDays, ChartPie, Cpu, Sparkle } from 'lucide-react';
import {
  describeLargestShare,
  describeHomeOutcomes,
  describeSavings,
  describeWeekdayUse,
  type HomeSummaryResponse,
  type OutcomeCounts,
  type SeriesResponse,
} from '@agy/shared';
import { Link } from '../../router';
import { reconcileDisplayParts } from '../finops/finopsFormat';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { BarList } from '../ui/Bars';
import { Card, type CardProps } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { CalendarChart, DonutChart, GaugeChart, formatCount, formatMoney } from '../viz';
import { shortDay } from './days';
import type { Loaded } from './useLoad';

type Span = CardProps['span'];
const MODELS_SHOWN = 5;

export function ModelsCard({ home, span, wide }: { home: HomeSummaryResponse; span: Span; wide?: boolean }) {
  const total = home.spend.totalUsd;
  const shown = home.models.slice(0, home.models.length === MODELS_SHOWN + 1 ? MODELS_SHOWN + 1 : MODELS_SHOWN);
  const rest = home.models.slice(shown.length);
  const share = (usd: number) => {
    const pct = total > 0 ? (100 * usd) / total : 0;
    return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
  };
  const restUsd = rest.reduce((n, m) => n + m.totalUsd, 0);
  return (
    <Card
      span={span}
      wide={wide}
      icon={Cpu}
      title="Models"
      finding={describeLargestShare(home.models.map((m) => ({ name: m.displayName, usd: m.totalUsd })), total)}
      testId="home-models-card"
    >
      {shown.length === 0 ? (
        <EmptyArt size="sm" title="No model used yet" />
      ) : (
        <>
          <BarList
            label="Spend by model"
            items={shown.map((m) => ({
              id: m.modelId,
              label: m.displayName,
              value: m.totalUsd,
              display: formatMoney(m.totalUsd),
              right: share(m.totalUsd),
              icon: <ModelVendorIcon provider={m.provider} size={14} />,
            }))}
          />
          {rest.length > 0 ? (
            <p className="mt-auto flex justify-between gap-3 border-t border-line pt-3 text-small text-mid">
              <span>{rest.length} more models</span>
              <span className="font-mono-tabular">
                <b className="font-semibold text-ink">{formatMoney(restUsd)}</b> {share(restUsd)}
              </span>
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

export function SavingsCard({ home, span, wide }: { home: HomeSummaryResponse; span: Span; wide?: boolean }) {
  const { hitRatePct, targetPct } = home.cache;
  const items = reconcileDisplayParts(
    home.savings.totalMonthlyUsd,
    home.savings.items.map((it) => ({ ...it, usd: it.monthlyUsd })),
  );
  const sparseNoSavings = items.length === 0 && hitRatePct < 1 && home.spend.requestCount < 50;
  return (
    <Card
      span={span}
      wide={wide}
      icon={Sparkle}
      tone="good"
      title="Available savings"
      finding={
        describeSavings(home.savings.totalMonthlyUsd, items.length, formatMoney) ??
        (sparseNoSavings ? 'More usage is needed before savings show up.' : 'All good for now.')
      }
      action={
        <Link to={{ page: 'savings' }} className={linkClass}>
          Review
        </Link>
      }
      info={`The gauge shows how much of the prompts came from the cache, which costs a fraction of the normal price. The mark is the target of ${targetPct}%.`}
      testId="home-savings-card"
    >
      <GaugeChart
        label="Prompts reused from cache"
        value={hitRatePct}
        color="var(--good-fill)"
        marks={targetPct > 0 ? [{ value: targetPct, label: `${targetPct}%`, color: 'var(--good)' }] : []}
        height={156}
        centre={
          <>
            <span className="text-display font-semibold tracking-tight">{hitRatePct > 0 && hitRatePct < 1 ? 'under 1' : Math.round(hitRatePct)}%</span>
            <span className="text-small text-mid">reused from cache</span>
          </>
        }
      />
      {items.length > 0 ? (
        <BarList
          className="mt-3"
          label="Savings a month"
          items={items.map((it) => ({
            id: it.id,
            label: it.label,
            value: it.usd,
            display: formatMoney(it.usd),
            color: 'var(--good-fill)',
          }))}
        />
      ) : null}
    </Card>
  );
}

export function ActivityCard({ home, calendar, span, wide }: { home: HomeSummaryResponse; calendar: Loaded<SeriesResponse>; span: Span; wide?: boolean }) {
  const o = calendar.data?.outcomesByDay;
  const days = o?.keys ?? [];
  const totals = days.map((_, i) => outcomeAt(o!, i));
  const hasAny = totals.some((v) => v > 0);
  const busiest = hasAny ? totals.indexOf(Math.max(...totals)) : -1;
  return (
    <Card
      span={span}
      wide={wide}
      icon={CalendarDays}
      title="Last 90 days"
      finding={hasAny ? describeWeekdayUse(days.slice(0, -1), totals) : null}
      testId="home-activity-card"
    >
      {calendar.error && !calendar.data ? (
        <LoadError what="Activity" detail={calendar.error} onRetry={calendar.reload} />
      ) : !calendar.data ? (
        <Skeleton className="h-[230px] w-full" />
      ) : !hasAny ? (
        <EmptyArt size="sm" title="No activity yet" />
      ) : (
        <div className="flex flex-1 flex-wrap content-between items-center gap-x-8 gap-y-3">
          <div className="max-w-[420px] min-w-0 flex-[1_1_290px]">
            <CalendarChart
              label="Requests by day"
              days={days}
              values={totals}
              height={212}
              table={{
                columns: [
                  { label: 'Day' },
                  { label: 'Requests', align: 'right' },
                ],
                rows: days
                  .map((d, i) => [shortDay(d), formatCount(totals[i])])
                  .filter((_, i) => totals[i] > 0)
                  .reverse(),
              }}
            />
          </div>
          <dl className="flex-[1_1_240px] divide-y divide-line text-small">
            {[
              ['Peak day', `${shortDay(days[busiest])} (${formatCount(totals[busiest])})`],
              ['7-day active', `${formatCount(home.adoption.activeUsers7dCount)} / ${formatCount(home.adoption.provisionedUsersCount)}`],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3 py-2">
                <dt className="text-mid">{label}</dt>
                <dd className="font-mono-tabular font-semibold text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </Card>
  );
}

const OUTCOMES: ReadonlyArray<{ id: keyof OutcomeCounts; label: string; color: string }> = [
  { id: 'answered', label: 'Answered', color: colorFor('kind', 'answered') },
  { id: 'cheaper', label: 'Cheaper model', color: colorFor('kind', 'cheaper') },
  { id: 'stopped', label: 'Stopped', color: colorFor('kind', 'stopped') },
  { id: 'protected', label: 'Blocked for safety', color: colorFor('kind', 'protected') },
  { id: 'failed', label: 'Failed', color: colorFor('kind', 'failed') },
  { id: 'other', label: 'Ended early', color: colorFor('kind', 'outcome_other') },
];

type Outcomes = NonNullable<SeriesResponse['outcomesByDay']>;
const outcomeAt = (o: Outcomes, i: number) => OUTCOMES.reduce((n, { id }) => n + (o[id][i] ?? 0), 0);

export function OutcomesCard({ series, span, wide }: { series: Loaded<SeriesResponse>; span: Span; wide?: boolean }) {
  const o = series.data?.outcomesByDay;
  const counts = Object.fromEntries(OUTCOMES.map(({ id }) => [id, (o?.[id] ?? []).reduce((n, v) => n + v, 0)])) as unknown as OutcomeCounts;
  const total = OUTCOMES.reduce((n, { id }) => n + counts[id], 0);
  const parts = OUTCOMES.filter(({ id }) => counts[id] > 0).map((p) => ({ ...p, value: counts[p.id], display: formatCount(counts[p.id]) }));
  return (
    <Card span={span} wide={wide} icon={ChartPie} title="Request results" finding={describeHomeOutcomes(counts)} testId="home-outcomes-card">
      {series.error && !series.data ? (
        <LoadError what="Requests" detail={series.error} onRetry={series.reload} />
      ) : !series.data ? (
        <Skeleton className="h-[170px] w-full" />
      ) : total === 0 ? (
        <EmptyArt size="sm" title="No requests yet" />
      ) : (
        <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-3">
          <div className="mx-auto w-[150px] shrink-0">
            <DonutChart
              label="Requests by result"
              parts={parts}
              format={formatCount}
              height={150}
              centre={
                <>
                  <span className="text-title font-semibold">{formatCount(total)}</span>
                  <span className="text-caption text-mid">{total === 1 ? 'request' : 'requests'}</span>
                </>
              }
            />
          </div>
          <ul className="min-w-[170px] flex-1 divide-y divide-line">
            {parts.map((p) => (
              <li key={p.id} className="flex items-center gap-2.5 py-2 text-small text-ink">
                <span aria-hidden="true" style={{ background: p.color }} className="size-[9px] shrink-0 rounded-[3px]" />
                <span className="min-w-0">{p.label}</span>
                <span className="ml-auto font-mono-tabular font-semibold">{p.display}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
