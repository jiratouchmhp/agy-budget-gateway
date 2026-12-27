import type { EffectiveAllowanceSource, MyLimitState, PersonalAllowanceMeta, SharedPoolNotice } from '@agy/shared';
import { CalendarClock, CircleSlash, Clock3, Plus, Sparkles, TriangleAlert } from 'lucide-react';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { formatUsdSubtitle } from '../../utils/format';
import { CapMeter } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import type { Tone } from '../ui/tones';
import { GaugeChart } from '../viz';
import { getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';
import { formatMidnightCountdown, type MyGauge } from './myLimits';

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

/**
 * Daily-first personal strip:
 * - Card 1: Today's allowance gauge (% left, midnight countdown, active daily boost pill)
 * - Card 2: Month-to-date spend (informational FinOps summary — daily avg, cache savings, optional monthly ceiling pill only if explicitly enabled).
 */
export function MyGauges({
  limits,
  allowanceMeta,
  reset,
  activeTopupUsd = 0,
  dailyAvgUsd = null,
  cacheSavingsUsd = null,
  cacheHitRatePct = null,
  sharedPoolNotice = null,
  copy,
  format,
}: {
  limits: readonly MyGauge[];
  allowanceMeta?: PersonalAllowanceMeta;
  reset?: { dateLabel: string; timeZone: string };
  activeTopupUsd?: number;
  dailyAvgUsd?: number | null;
  cacheSavingsUsd?: number | null;
  cacheHitRatePct?: number | null;
  sharedPoolNotice?: SharedPoolNotice | null;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const gc = getPortalDeepDiveCopy(format.locale).gauges;
  const states = { near: tp.statusNearCap, cheaper: tp.statusCheaperModel, stopped: tp.statusStoppedAtCap };

  const day = limits.find((l) => l.id === 'day') ?? limits[0];
  const month = limits.find((l) => l.id === 'month') ?? limits[1];

  const dayUsed = format.money(day.usedUsd);
  const dayCap = day.capUsd === null ? tp.noDailyCap : format.money(day.capUsd);
  const dayRawPct =
    day.capUsd === null
      ? 0
      : day.capUsd <= 0
        ? 100
        : Math.max(day.usedPct, (100 * day.usedUsd) / day.capUsd);
  const dayPct = format.percent(dayRawPct);
  const dayPctShort = dayRawPct > 0 && dayRawPct < 1 ? '<1%' : dayPct;
  const dayLeft = day.capUsd === null ? null : Math.max(0, day.capUsd - day.usedUsd);
  const dayOfCap = day.capUsd === null ? dayCap : fill(tp.ofCap, { used: dayUsed, cap: dayCap });
  const dayLeftText =
    dayLeft === null
      ? null
      : format.locale === 'th'
        ? `${tp.leftLabel} ${format.money(dayLeft)}`
        : `${format.money(dayLeft)} ${tp.leftLabel}`;
  const countdown = reset ? formatMidnightCountdown(reset.timeZone, format.locale) : null;

  const hasMonthlyCeiling = month && month.capUsd !== null && month.capUsd > 0;
  const monthLeft = hasMonthlyCeiling ? Math.max(0, month.capUsd! - month.usedUsd) : null;
  const monthRawPct = hasMonthlyCeiling
    ? Math.max(month.usedPct, (100 * month.usedUsd) / month.capUsd!)
    : 0;
  const monthLeftText =
    monthLeft === null
      ? null
      : format.locale === 'th'
        ? `${tp.leftLabel} ${format.money(monthLeft)}`
        : `${format.money(monthLeft)} ${tp.leftLabel}`;

  const poolScopeLabel =
    sharedPoolNotice?.scope === 'team'
      ? tp.teamShort
      : sharedPoolNotice?.scope === 'bu'
        ? tp.unitShort
        : 'Org';

  return (
    <section
      aria-label={tp.quotaSectionTitle}
      data-testid="portal-quota-strip"
      className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 sm:gap-[18px]"
    >
      {/* Card 1: Today's allowance */}
      <Card
        span={6}
        label={gc.todayTitle}
        testId="portal-gauge-day"
        className="[&>div]:px-4 [&>div]:pb-4 sm:[&>div]:px-5"
      >
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <p className="text-body font-semibold text-secondary-ink">{gc.todayTitle}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {activeTopupUsd > 0 ? (
              <Chip tone="good" icon={Plus}>
                <span data-testid="portal-daily-boost-pill" className="font-mono-tabular">
                  {fill(gc.dailyBoostBadge, { amount: format.money(activeTopupUsd) })}
                </span>
              </Chip>
            ) : null}
            {allowanceMeta ? (
              <Chip
                tone={allowanceMeta.source === 'custom' ? 'warn' : 'plain'}
                title={allowanceMeta.sourceScopeName}
              >
                <span data-testid="portal-allowance-source-chip">
                  {allowanceSourceLabel(allowanceMeta.source, tp)}
                </span>
              </Chip>
            ) : null}
          </div>
        </div>

        <div title={formatUsdSubtitle(day.usedUsd, 2) ?? undefined}>
          <GaugeChart
            height={142}
            label={fill(tp.gaugeAria, { label: gc.todayTitle, pct: dayPct, used: dayUsed, cap: dayCap })}
            value={dayRawPct}
            color={COLOR[day.state]}
            marks={day.capUsd === null ? [] : [{ value: day.cheaperPct, color: 'var(--hot-fill)' }]}
            centre={
              <>
                <span className="block text-display leading-8 font-semibold tracking-[-0.03em] text-secondary-ink">
                  {day.capUsd === null ? dayUsed : dayPctShort}
                </span>
                <span className="block text-caption whitespace-nowrap text-muted">{dayOfCap}</span>
              </>
            }
          />
        </div>

        <div className="mt-2 flex min-h-[24px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-line pt-2.5 text-caption text-muted">
          <div className="flex items-center gap-1.5">
            {day.state !== 'ok' ? (
              <Chip tone={TONE[day.state]}>{states[day.state]}</Chip>
            ) : null}
            {dayLeftText ? (
              <span className="font-mono-tabular font-semibold whitespace-nowrap text-ink">
                {dayLeftText}
              </span>
            ) : (
              <span className="text-muted">{dayCap}</span>
            )}
          </div>

          {reset ? (
            <span
              data-testid="portal-daily-reset-note"
              title={fill(tp.resetsDailyNote, { tz: reset.timeZone })}
              className="inline-flex items-center gap-1 text-caption text-muted"
            >
              <Clock3 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {countdown
                ? fill(gc.resetsInPrefix, { countdown, tz: reset.timeZone })
                : fill(tp.resetsDailyNote, { tz: reset.timeZone })}
            </span>
          ) : null}
        </div>
      </Card>

      {/* Card 2: Month-to-date spend (informational, NOT a quota unless an optional monthly ceiling is explicitly enabled) */}
      {month ? (
        <Card
          span={6}
          label={gc.monthInfoTitle}
          testId="portal-gauge-month"
          className="[&>div]:flex [&>div]:flex-1 [&>div]:flex-col [&>div]:justify-between [&>div]:px-4 [&>div]:pb-4 sm:[&>div]:px-5"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-body font-semibold text-secondary-ink">{gc.monthInfoTitle}</p>
            <div className="flex items-center gap-2">
              {!hasMonthlyCeiling ? (
                <Chip tone="plain">{gc.infoOnlyBadge}</Chip>
              ) : null}
              {reset ? (
                <span
                  data-testid="portal-monthly-reset-note"
                  className="inline-flex items-center gap-1 text-caption text-muted"
                >
                  <CalendarClock className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  {tp.resetsLabel} {reset.dateLabel}
                </span>
              ) : null}
            </div>
          </div>

          <div className="my-auto space-y-3.5 py-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p
                data-testid="portal-month-spend-figure"
                title={formatUsdSubtitle(month.usedUsd, 2) ?? undefined}
                className="font-mono-tabular text-display leading-9 font-semibold tracking-[-0.03em] text-secondary-ink"
              >
                {format.money(month.usedUsd)}
              </p>
              {sharedPoolNotice ? (
                <Chip
                  tone={sharedPoolNotice.state === 'blocked' ? 'bad' : 'warn'}
                  icon={sharedPoolNotice.state === 'blocked' ? CircleSlash : TriangleAlert}
                >
                  {fill(
                    sharedPoolNotice.state === 'blocked'
                      ? gc.sharedPoolBlockedChip
                      : gc.sharedPoolFallbackChip,
                    { scope: poolScopeLabel },
                  )}
                </Chip>
              ) : null}
            </div>

            <dl className="grid grid-cols-2 gap-2.5">
              <div className="rounded-xl border border-line bg-paper/70 px-3 py-2">
                <dt className="text-caption text-muted">{gc.dailyAvgLabel}</dt>
                <dd className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                  {dailyAvgUsd !== null && Number.isFinite(dailyAvgUsd)
                    ? `${format.money(dailyAvgUsd)}/d`
                    : '—'}
                </dd>
              </div>
              <div className="rounded-xl border border-line bg-paper/70 px-3 py-2">
                <dt className="flex items-center gap-1 text-caption text-muted">
                  <Sparkles className="size-3 text-good" strokeWidth={1.75} aria-hidden="true" />
                  {cacheSavingsUsd !== null && cacheSavingsUsd > 0 ? gc.cacheSavingsLabel : gc.cacheHitLabel}
                </dt>
                <dd className="mt-0.5 font-mono-tabular text-body font-semibold text-good">
                  {cacheSavingsUsd !== null && cacheSavingsUsd > 0
                    ? format.money(cacheSavingsUsd)
                    : cacheHitRatePct !== null && Number.isFinite(cacheHitRatePct)
                      ? format.percent(cacheHitRatePct)
                      : '—'}
                </dd>
              </div>
            </dl>

            {hasMonthlyCeiling ? (
              <div
                data-testid="portal-optional-monthly-ceiling"
                className="space-y-1.5 rounded-xl border border-line bg-paper/50 px-3 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
                  <span className="font-medium text-mid">
                    {gc.monthlyCeilingLabel}:{' '}
                    <strong className="font-mono-tabular font-semibold text-ink">
                      {format.money(month.capUsd!)}
                    </strong>
                  </span>
                  <span className="font-mono-tabular font-semibold text-ink">{monthLeftText}</span>
                </div>
                <CapMeter
                  usedPct={monthRawPct}
                  thresholds={{ warn: 70, cheaper: month.cheaperPct }}
                  label={gc.monthlyCeilingLabel}
                />
              </div>
            ) : null}
          </div>

          <div className="mt-2 flex min-h-[24px] flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line pt-2.5 text-caption text-muted">
            {hasMonthlyCeiling && month.state !== 'ok' ? (
              <Chip tone={TONE[month.state]}>{states[month.state]}</Chip>
            ) : null}
            <span className="text-caption text-muted">
              {hasMonthlyCeiling
                ? `${format.percent(monthRawPct)} of optional monthly ceiling used`
                : gc.dailyOnlyNote}
            </span>
          </div>
        </Card>
      ) : null}
    </section>
  );
}
