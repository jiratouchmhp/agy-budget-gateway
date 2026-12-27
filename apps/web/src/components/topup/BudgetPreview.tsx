import type { ReactNode } from 'react';
import type { BudgetStatus, ScopeType, TopUpTargetPeriod } from '@agy/shared';
import { fill, type PortalCopy, type PortalLocale } from '../../i18n/portalCopy';
import { Legend, SplitBar } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { FactList } from '../ui/Page';
import type { Tone } from '../ui/tones';
import type { TopUpBudget } from './types';

const STATUS: Partial<Record<BudgetStatus, { tone: Tone; word: 'statusStoppedAtCap' | 'statusCheaperModel' | 'statusNearCap' }>> = {
  blocked: { tone: 'bad', word: 'statusStoppedAtCap' },
  downgraded: { tone: 'hot', word: 'statusCheaperModel' },
  alert: { tone: 'warn', word: 'statusNearCap' },
};

/** The budget as a bar: daily allowance for people, monthly pool for teams/units/org. Updates live as you type. */
export function BudgetPreview({
  name,
  scopeType = 'team',
  targetPeriod,
  budget,
  extraUsd,
  copy,
  locale = 'en',
  money,
}: {
  name: string;
  scopeType?: ScopeType;
  targetPeriod?: TopUpTargetPeriod;
  budget: TopUpBudget;
  extraUsd: number;
  copy: PortalCopy;
  locale?: PortalLocale;
  money: (usd: number) => string;
}) {
  const t = copy.topUp;
  const effectivePeriod: TopUpTargetPeriod =
    targetPeriod ?? budget.targetPeriod ?? (scopeType === 'user' ? 'daily' : 'monthly');
  const isDaily = effectivePeriod === 'daily';
  const state = budget.status ? STATUS[budget.status] : undefined;
  const activeTopupUsd = budget.activeTopupUsd ?? 0;

  if (isDaily) {
    const usedToday = budget.dailySpendUsd;
    const dailyCap = budget.dailyLimitUsd;
    const hasDailyCap = typeof dailyCap === 'number' && Number.isFinite(dailyCap) && dailyCap > 0;
    const knownDaily = typeof usedToday === 'number' && hasDailyCap;
    const isTh = locale === 'th';
    const daySuffix = isTh ? '/วัน' : '/d';
    const dayFullSuffix = isTh ? '/วัน' : '/day';

    const labels = isTh
      ? {
          usedToday: 'ใช้ไปวันนี้',
          remainingToday: 'คงเหลือวันนี้',
          boost: 'เพิ่มวงเงินรายวัน',
          currentCap: 'วงเงินรายวันปัจจุบัน',
          newCap: 'วงเงินรายวันใหม่',
          noDailyCap: 'ไม่จำกัดรายวัน',
        }
      : {
          usedToday: "Today's spend",
          remainingToday: 'Remaining today',
          boost: 'Daily boost',
          currentCap: 'Current daily allowance',
          newCap: 'New daily allowance',
          noDailyCap: 'No daily cap',
        };

    const parts = knownDaily
      ? [
          { id: 'used', label: labels.usedToday, value: usedToday, display: money(usedToday), color: 'var(--viz-1)' },
          {
            id: 'left',
            label: labels.remainingToday,
            value: Math.max(0, dailyCap - usedToday),
            display: money(Math.max(0, dailyCap - usedToday)),
            color: 'var(--heat-2)',
          },
          { id: 'extra', label: labels.boost, value: extraUsd, display: `+${money(extraUsd)}${daySuffix}`, color: 'var(--viz-4)' },
        ]
      : [];

    const facts: Array<{ label: ReactNode; value: ReactNode }> = [];
    if (typeof usedToday === 'number') {
      facts.push({ label: labels.usedToday, value: money(usedToday) });
    }
    if (typeof dailyCap === 'number' && Number.isFinite(dailyCap)) {
      facts.push(
        { label: labels.currentCap, value: `${money(dailyCap)}${dayFullSuffix}` },
        {
          label: labels.newCap,
          value: (
            <span className="font-mono-tabular font-semibold text-ink">
              {money(dailyCap)}
              {daySuffix} → {money(dailyCap + extraUsd)}
              {daySuffix}
            </span>
          ),
        },
      );
    } else if (dailyCap === null) {
      facts.push(
        { label: labels.currentCap, value: labels.noDailyCap },
        { label: labels.newCap, value: `+${money(extraUsd)}${dayFullSuffix}` },
      );
    } else if (extraUsd > 0) {
      facts.push({ label: labels.boost, value: `+${money(extraUsd)}${dayFullSuffix}` });
    }

    return (
      <section data-testid="topup-preview" aria-label={name} className="rounded-xl border border-line bg-paper px-4 pt-3.5 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 truncate text-body font-semibold text-ink" title={name}>
            {name}
          </p>
          {state ? <Chip tone={state.tone}>{copy.portal[state.word]}</Chip> : null}
          {activeTopupUsd > 0 ? (
            <Chip tone="good">{fill(t.alreadyExtra, { amount: `${money(activeTopupUsd)}${daySuffix}` })}</Chip>
          ) : null}
        </div>
        {knownDaily ? (
          <div className="mt-3 space-y-2.5">
            <SplitBar height={14} label={name} parts={parts} />
            <Legend items={parts} />
          </div>
        ) : null}
        {facts.length > 0 ? (
          <FactList items={facts} className={knownDaily ? 'mt-3 border-t border-line' : 'mt-1'} />
        ) : null}
      </section>
    );
  }

  const { monthlySpendUsd: used, effectiveLimitUsd: cap, monthlyUncapped } = budget;
  const known = used !== undefined && cap !== undefined && !monthlyUncapped;
  const parts = known
    ? [
        { id: 'used', label: t.used, value: used, display: money(used), color: 'var(--viz-1)' },
        { id: 'left', label: t.left, value: Math.max(0, cap - used), display: money(Math.max(0, cap - used)), color: 'var(--heat-2)' },
        { id: 'extra', label: t.extra, value: extraUsd, display: money(extraUsd), color: 'var(--viz-4)' },
      ]
    : [];
  const facts: Array<{ label: ReactNode; value: ReactNode }> = [];
  if (monthlyUncapped) facts.push({ label: t.capNow, value: t.noCap });
  else if (cap !== undefined) {
    facts.push(
      { label: t.capNow, value: money(cap) },
      {
        label: t.capAfter,
        value: (
          <span className="font-mono-tabular font-semibold text-ink">
            {money(cap)} → {money(cap + extraUsd)}
          </span>
        ),
      },
    );
  }
  if (!known && used !== undefined) facts.unshift({ label: t.used, value: money(used) });

  return (
    <section data-testid="topup-preview" aria-label={name} className="rounded-xl border border-line bg-paper px-4 pt-3.5 pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 truncate text-body font-semibold text-ink" title={name}>
          {name}
        </p>
        {state ? <Chip tone={state.tone}>{copy.portal[state.word]}</Chip> : null}
        {activeTopupUsd > 0 ? <Chip tone="good">{fill(t.alreadyExtra, { amount: money(activeTopupUsd) })}</Chip> : null}
      </div>
      {known ? (
        <div className="mt-3 space-y-2.5">
          <SplitBar height={14} label={name} parts={parts} />
          <Legend items={parts} />
        </div>
      ) : null}
      <FactList items={facts} className={known ? 'mt-3 border-t border-line' : 'mt-1'} />
    </section>
  );
}
