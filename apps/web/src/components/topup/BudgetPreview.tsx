import type { ReactNode } from 'react';
import type { BudgetStatus } from '@agy/shared';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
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

/** The budget as a bar: what is used, what is left, and what the extra adds. It grows while you type the amount. */
export function BudgetPreview({
  name,
  budget,
  extraUsd,
  copy,
  money,
}: {
  name: string;
  budget: TopUpBudget;
  extraUsd: number;
  copy: PortalCopy;
  money: (usd: number) => string;
}) {
  const t = copy.topUp;
  const { monthlySpendUsd: used, effectiveLimitUsd: cap, monthlyUncapped, activeTopupUsd = 0, status } = budget;
  const state = status ? STATUS[status] : undefined;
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
  else if (cap !== undefined) facts.push({ label: t.capNow, value: money(cap) }, { label: t.capAfter, value: money(cap + extraUsd) });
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
