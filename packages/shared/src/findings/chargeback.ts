import { wholePercent, type Finding } from './format.js';

export type MonthCloseStep = 'collecting' | 'review' | 'closed';

/** Where a billing month is on its way to finance. `endsOn` is the first day after the month, YYYY-MM-DD. */
export function monthCloseStep(closed: boolean, today: string, endsOn: string | null): MonthCloseStep {
  if (closed) return 'closed';
  return endsOn !== null && today >= endsOn ? 'review' : 'collecting';
}

export interface CostCentreOutlook {
  name: string;
  spentUsd: number;
  /** Null when there is no cap. */
  budgetUsd: number | null;
  /** Null for a finished month, or when there is too little history to say. */
  likelyUsd: number | null;
  /** YYYY-MM-DD when the budget runs out at the current pace. */
  runsOutOn: string | null;
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const inWords = (n: number) => WORDS[n] ?? n.toLocaleString('en-US');

const longDate = (dateKey: string): string =>
  new Date(`${dateKey}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** Who is over the budget, and who is heading there. */
export function describeBudgets(rows: readonly CostCentreOutlook[]): Finding {
  const capped = rows.filter((r): r is CostCentreOutlook & { budgetUsd: number } => r.budgetUsd !== null && r.budgetUsd > 0);
  if (capped.length === 0) return null;
  const over = capped.filter((r) => r.spentUsd > r.budgetUsd);
  const will = capped.filter((r) => r.spentUsd <= r.budgetUsd && r.likelyUsd !== null && r.likelyUsd > r.budgetUsd);
  if (over.length > 0) {
    return over.length === 1 ? `**${over[0].name}** is over budget.` : `**${inWords(over.length)}** are over budget.`;
  }
  if (will.length === 1) {
    const when = will[0].runsOutOn ? ` on ${longDate(will[0].runsOutOn)}` : ' by month end';
    return `Inside budget today. **${will[0].name}** will likely go over${when}.`;
  }
  if (will.length > 1) return `Inside budget today. **${inWords(will.length)}** will likely go over by month end.`;
  if (capped.length === 1) return `**${capped[0].name}** is inside budget.`;
  if (capped.length === 2) return 'Both are inside budget.';
  return `All ${inWords(capped.length).toLowerCase()} are inside budget.`;
}

export function describeBillShare(rows: readonly { name: string; usd: number }[]): Finding {
  const positive = rows.filter((r) => r.usd > 0);
  const total = positive.reduce((sum, r) => sum + r.usd, 0);
  if (rows.length < 2 || total <= 0) return null;
  const top = positive.reduce((a, b) => (b.usd > a.usd ? b : a));
  if (positive.length === 1) return `**${top.name}** carries all of it.`;
  const pct = Math.min(99, wholePercent(top.usd, total) ?? 0);
  return `**${top.name}** carries ${pct}%.`;
}

/** Who spends the largest share outside Google models, among those with at least 5% of the spend. */
export function describeVendorMix(
  rows: readonly { name: string; totalUsd: number; vendors: readonly { provider: string; usd: number }[] }[],
): Finding {
  const total = rows.reduce((sum, r) => sum + r.totalUsd, 0);
  const anyNonGoogle = rows.some((r) => r.vendors.some((v) => v.provider !== 'google' && v.usd > 0));
  const shares = rows
    .filter((r) => r.totalUsd > 0 && r.totalUsd >= total * 0.05)
    .map((r) => ({
      name: r.name,
      pct: (100 * r.vendors.filter((v) => v.provider !== 'google').reduce((sum, v) => sum + v.usd, 0)) / r.totalUsd,
    }));
  if (shares.length === 0) return null;
  const top = shares.reduce((a, b) => (b.pct > a.pct ? b : a));
  if (!anyNonGoogle) return 'All spend is on Google models.';
  if (top.pct < 1) return 'Almost all spend is on Google models.';
  return shares.length === 1
    ? `**${Math.round(top.pct)}%** is spent outside Google.`
    : `**${top.name}** spends the most outside Google: ${Math.round(top.pct)}%.`;
}
