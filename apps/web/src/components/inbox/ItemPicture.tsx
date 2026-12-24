import type { InboxItemDetail, InboxPicture } from '@agy/shared';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { ColumnChart, DonutChart, formatCount, formatMoney } from '../viz';
import { BudgetGauge, ParentRoom } from './BudgetPicture';

const day = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Facts the drawing already shows. The rest is listed under it. */
const DRAWN: Record<InboxPicture['type'], readonly string[]> = {
  budget: ['Monthly cap', 'Spent this month', 'Likely at month end'],
  people: ['People affected', 'Stopped at the cap', 'Moved to a cheaper model', 'Past early warning'],
  spike: ['Observed', 'Usual baseline', 'Difference'],
  findings: ['Occurrences (last 7 days)'],
  progress: ['Progress', 'Remaining'],
};

export function factsLeftToTell(detail: InboxItemDetail) {
  const drawn = detail.picture ? DRAWN[detail.picture.type] : [];
  return detail.facts.filter((f) => !drawn.includes(f.label) && f.value !== detail.item.detail);
}

function Titled({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1.5 text-small text-mid">{title}</figcaption>
      {children}
    </figure>
  );
}

function Drawing({ picture }: { picture: InboxPicture }) {
  switch (picture.type) {
    case 'budget':
      return <BudgetGauge picture={picture} />;
    case 'people': {
      const parts = [
        { id: 'stopped', label: 'Stopped', value: picture.stopped, color: 'var(--bad-fill)' },
        { id: 'cheaper', label: 'Cheaper model', value: picture.cheaper, color: 'var(--hot-fill)' },
        { id: 'warned', label: 'Early warning', value: picture.warned, color: 'var(--warn-fill)' },
      ]
        .filter((p) => p.value > 0)
        .map((p) => ({ ...p, display: formatCount(p.value) }));
      return (
        <div className="space-y-2.5">
          <SplitBar label="People by effect" parts={parts} height={16} />
          <Legend items={parts} />
        </div>
      );
    }
    case 'spike':
      return (
        <Titled title={picture.perHour ? 'That hour against a usual one' : 'That day against a usual one'}>
          <div className="h-2" />
          <BarList
            label="Compared with the usual amount"
            items={[
              { id: 'now', label: picture.perHour ? 'That hour' : 'That day', value: picture.observedUsd, display: formatMoney(picture.observedUsd), color: 'var(--hot-fill)' },
              { id: 'usual', label: 'Usual', value: picture.usualUsd, display: formatMoney(picture.usualUsd), color: 'var(--viz-0)' },
            ]}
          />
        </Titled>
      );
    case 'findings': {
      const blocked = picture.days.some((d) => d.blocked > 0);
      const masked = picture.days.some((d) => d.masked > 0);
      const series = [
        ...(masked ? [{ id: 'masked', label: 'Masked', values: picture.days.map((d) => d.masked), color: 'var(--viz-1)' }] : []),
        ...(blocked ? [{ id: 'blocked', label: 'Blocked', values: picture.days.map((d) => d.blocked), color: 'var(--bad-fill)' }] : []),
      ];
      return (
        <Titled title="Prompts by day, last 7 days">
          <ColumnChart label="Prompts by day" x={picture.days.map((d) => day(d.date))} series={series} stacked track format={formatCount} height={164} />
          <Legend className="mt-2" items={series} />
        </Titled>
      );
    }
    case 'progress':
      return (
        <Titled title="People reviewed">
          <DonutChart
            label="People reviewed"
            parts={[{ id: 'done', label: 'Reviewed', value: picture.done, color: 'var(--good-fill)', display: formatCount(picture.done) }]}
            total={picture.total}
            height={150}
            format={formatCount}
            centre={
              <>
                <span className="text-title font-semibold">
                  {formatCount(picture.done)}/{formatCount(picture.total)}
                </span>
                <span className="text-caption text-mid">reviewed</span>
              </>
            }
          />
        </Titled>
      );
  }
}

/** The drawing for this kind of item, its last 14 days, and the budget above it. */
export function ItemPicture({ detail }: { detail: InboxItemDetail }) {
  const { picture, daily } = detail;
  const spent = daily.some((d) => d.usd > 0);
  if (!picture && !spent) return null;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-12 lg:max-xl:grid-cols-1">
        {picture ? (
          <div className={spent ? 'min-w-0 sm:col-span-5 lg:max-xl:col-span-1' : 'min-w-0 sm:col-span-12 lg:max-xl:col-span-1'}>
            <Drawing picture={picture} />
          </div>
        ) : null}
        {spent ? (
          <div className={picture ? 'min-w-0 sm:col-span-7 lg:max-xl:col-span-1' : 'min-w-0 sm:col-span-12 lg:max-xl:col-span-1'}>
            <Titled title="Last 14 days">
              <ColumnChart
                label="Daily spend, last 14 days"
                x={daily.map((d) => day(d.date))}
                series={[{ id: 'spend', label: 'Spend', values: daily.map((d) => d.usd), color: 'var(--viz-1)' }]}
                height={188}
              />
            </Titled>
          </div>
        ) : null}
      </div>
      {picture?.type === 'budget' ? <ParentRoom picture={picture} /> : null}
    </div>
  );
}
