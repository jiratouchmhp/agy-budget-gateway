import type { MyLimitState } from '@agy/shared';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { formatUsdSubtitle } from '../../utils/format';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import type { Tone } from '../ui/tones';
import { GaugeChart } from '../viz';
import type { MyFormat } from './format';
import type { MyGauge } from './myLimits';

const COLOR: Record<MyLimitState, string> = {
  ok: 'var(--viz-1)',
  near: 'var(--warn-fill)',
  cheaper: 'var(--hot-fill)',
  stopped: 'var(--bad-fill)',
};

const TONE: Record<MyLimitState, Tone> = { ok: 'plain', near: 'warn', cheaper: 'hot', stopped: 'bad' };

/** One gauge for each limit a request has to pass. */
export function MyGauges({ limits, copy, format }: { limits: readonly MyGauge[]; copy: PortalCopy; format: MyFormat }) {
  const tp = copy.portal;
  const names = { day: tp.todayLabel, month: tp.thisMonthLabel, team: tp.teamShort, unit: tp.unitShort };
  const states = { near: tp.statusNearCap, cheaper: tp.statusCheaperModel, stopped: tp.statusStoppedAtCap };
  return (
    <section
      aria-label={tp.quotaSectionTitle}
      data-testid="portal-quota-strip"
      className="grid grid-cols-2 gap-3.5 sm:gap-[18px] xl:grid-cols-4"
    >
      {limits.map((limit) => {
        const used = format.money(limit.usedUsd);
        const cap = limit.capUsd === null ? (limit.id === 'day' ? tp.noDailyCap : copy.common.uncapped) : format.money(limit.capUsd);
        const rawPct = limit.capUsd ? Math.max(limit.usedPct, (100 * limit.usedUsd) / limit.capUsd) : 0;
        const pct = format.percent(rawPct);
        const pctShort = rawPct > 0 && rawPct < 1 ? '<1%' : pct;
        const left = limit.capUsd === null ? null : Math.max(0, limit.capUsd - limit.usedUsd);
        const ofCap = limit.capUsd === null ? cap : fill(tp.ofCap, { used, cap });
        return (
          <Card key={limit.id} span={3} label={names[limit.id]} testId={`portal-gauge-${limit.id}`} className="[&>div]:px-3 [&>div]:pb-3.5 sm:[&>div]:px-[18px]">
            <p className="text-center text-small text-mid">{names[limit.id]}</p>
            <div title={formatUsdSubtitle(limit.usedUsd, 2) ?? undefined}>
              <GaugeChart
                height={132}
                label={fill(tp.gaugeAria, { label: names[limit.id], pct, used, cap })}
                value={rawPct}
                color={COLOR[limit.state]}
                marks={limit.capUsd === null ? [] : [{ value: limit.cheaperPct, color: 'var(--hot-fill)' }]}
                centre={
                  <>
                    <span className="block text-display leading-8 font-semibold tracking-[-0.03em] text-secondary-ink">
                      {limit.capUsd === null ? used : pctShort}
                    </span>
                    <span className="block text-caption whitespace-nowrap text-muted">{ofCap}</span>
                  </>
                }
              />
            </div>
            <div className="mt-1.5 flex min-h-[22px] flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-caption text-muted">
              {limit.state !== 'ok' ? (
                <Chip tone={TONE[limit.state]}>{states[limit.state]}</Chip>
              ) : left !== null ? (
                <span className="font-mono-tabular whitespace-nowrap">
                  {format.locale === 'th' ? `${tp.leftLabel} ${format.money(left)}` : `${format.money(left)} ${tp.leftLabel}`}
                </span>
              ) : null}
            </div>
          </Card>
        );
      })}
    </section>
  );
}
