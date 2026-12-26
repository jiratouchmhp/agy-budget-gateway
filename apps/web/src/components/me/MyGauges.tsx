import type { EffectiveAllowanceSource, MyLimitState, PersonalAllowanceMeta } from '@agy/shared';
import { CalendarClock, Clock3 } from 'lucide-react';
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

function allowanceSourceLabel(source: EffectiveAllowanceSource, tp: PortalCopy['portal']): string {
  if (source === 'team') return tp.allowanceSourceTeam;
  if (source === 'bu') return tp.allowanceSourceBu;
  if (source === 'custom') return tp.allowanceSourceCustom;
  return tp.allowanceSourceOrg;
}

/** Personal daily and monthly allowance gauges only. */
export function MyGauges({
  limits,
  allowanceMeta,
  reset,
  copy,
  format,
}: {
  limits: readonly MyGauge[];
  allowanceMeta?: PersonalAllowanceMeta;
  reset?: { dateLabel: string; timeZone: string };
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const names = { day: tp.todayLabel, month: tp.thisMonthLabel };
  const states = { near: tp.statusNearCap, cheaper: tp.statusCheaperModel, stopped: tp.statusStoppedAtCap };
  const daysLeftText =
    allowanceMeta && allowanceMeta.daysRemainingInPeriod === 1
      ? tp.daySingular
      : fill(tp.daysPlural, { n: allowanceMeta?.daysRemainingInPeriod ?? 1 });

  return (
    <section
      aria-label={tp.quotaSectionTitle}
      data-testid="portal-quota-strip"
      className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 sm:gap-[18px]"
    >
      {limits.map((limit) => {
        const used = format.money(limit.usedUsd);
        const cap = limit.capUsd === null ? (limit.id === 'day' ? tp.noDailyCap : copy.common.uncapped) : format.money(limit.capUsd);
        const rawPct = limit.capUsd ? Math.max(limit.usedPct, (100 * limit.usedUsd) / limit.capUsd) : 0;
        const pct = format.percent(rawPct);
        const pctShort = rawPct > 0 && rawPct < 1 ? '<1%' : pct;
        const left = limit.capUsd === null ? null : Math.max(0, limit.capUsd - limit.usedUsd);
        const ofCap = limit.capUsd === null ? cap : fill(tp.ofCap, { used, cap });
        const leftText =
          left === null
            ? null
            : format.locale === 'th'
              ? `${tp.leftLabel} ${format.money(left)}`
              : `${format.money(left)} ${tp.leftLabel}`;

        return (
          <Card
            key={limit.id}
            span={6}
            label={names[limit.id]}
            testId={`portal-gauge-${limit.id}`}
            className="[&>div]:px-4 [&>div]:pb-4 sm:[&>div]:px-5"
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <p className="text-body font-semibold text-secondary-ink">{names[limit.id]}</p>
              {limit.id === 'day' && allowanceMeta ? (
                <Chip
                  tone={allowanceMeta.source === 'custom' ? 'warn' : 'plain'}
                  title={allowanceMeta.sourceScopeName}
                >
                  <span data-testid="portal-allowance-source-chip">
                    {allowanceSourceLabel(allowanceMeta.source, tp)}
                  </span>
                </Chip>
              ) : limit.id === 'month' && reset ? (
                <span
                  data-testid="portal-monthly-reset-note"
                  className="inline-flex items-center gap-1 text-caption text-muted"
                >
                  <CalendarClock className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  {tp.resetsLabel} {reset.dateLabel}
                </span>
              ) : null}
            </div>

            <div title={formatUsdSubtitle(limit.usedUsd, 2) ?? undefined}>
              <GaugeChart
                height={142}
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

            <div className="mt-2 flex min-h-[24px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-line pt-2.5 text-caption text-muted">
              <div className="flex items-center gap-1.5">
                {limit.state !== 'ok' ? (
                  <Chip tone={TONE[limit.state]}>{states[limit.state]}</Chip>
                ) : null}
                {leftText ? (
                  <span className="font-mono-tabular font-semibold whitespace-nowrap text-ink">
                    {leftText}
                  </span>
                ) : (
                  <span className="text-muted">{cap}</span>
                )}
              </div>

              {limit.id === 'day' && reset ? (
                <span
                  data-testid="portal-daily-reset-note"
                  className="inline-flex items-center gap-1 text-caption text-muted"
                >
                  <Clock3 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  {fill(tp.resetsDailyNote, { tz: reset.timeZone })}
                </span>
              ) : null}

              {limit.id === 'month' && allowanceMeta?.safeDailyPaceUsd !== null && allowanceMeta?.safeDailyPaceUsd !== undefined ? (
                <span
                  data-testid="portal-safe-daily-pace"
                  className="font-mono-tabular text-caption text-mid"
                >
                  {fill(tp.safeDailyPaceNote, {
                    pace: format.money(allowanceMeta.safeDailyPaceUsd),
                    days: daysLeftText,
                  })}
                </span>
              ) : null}
            </div>
          </Card>
        );
      })}
    </section>
  );
}
