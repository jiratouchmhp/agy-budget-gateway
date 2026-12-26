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

const longDate = (dateKey: string): string =>
  new Date(`${dateKey}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

/** Which cost centers are over budget or projected to exceed budget. */
export function describeBudgets(rows: readonly CostCentreOutlook[]): Finding {
  const capped = rows.filter((r): r is CostCentreOutlook & { budgetUsd: number } => r.budgetUsd !== null && r.budgetUsd > 0);
  if (capped.length === 0) return null;
  const over = capped.filter((r) => r.spentUsd > r.budgetUsd);
  const will = capped.filter((r) => r.spentUsd <= r.budgetUsd && r.likelyUsd !== null && r.likelyUsd > r.budgetUsd);
  if (over.length > 0) {
    return over.length === 1
      ? `**${over[0].name}** is over budget.`
      : `**${over.length.toLocaleString('en-US')} cost centers** are over budget.`;
  }
  if (will.length === 1) {
    const when = will[0].runsOutOn ? ` on ${longDate(will[0].runsOutOn)}` : ' by month end';
    return `All within budget today; **${will[0].name}** is projected to exceed budget${when}.`;
  }
  if (will.length > 1) {
    return `All within budget today; **${will.length.toLocaleString('en-US')} cost centers** are projected to exceed budget by month end.`;
  }
  if (capped.length === 1) return `**${capped[0].name}** is within budget.`;
  return 'All cost centers are within budget.';
}

export function describeBillShare(rows: readonly { name: string; usd: number }[]): Finding {
  const positive = rows.filter((r) => r.usd > 0);
  const total = positive.reduce((sum, r) => sum + r.usd, 0);
  if (rows.length < 2 || total <= 0) return null;
  const top = positive.reduce((a, b) => (b.usd > a.usd ? b : a));
  if (positive.length === 1) return `**${top.name}** accounts for 100% of billable spend.`;
  const pct = Math.min(99, wholePercent(top.usd, total) ?? 0);
  return `**${top.name}** accounts for **${pct}%** of billable spend.`;
}

/** Which cost center spends the largest share on non-Google providers, among those with at least 5% of spend. */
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
  if (top.pct < 1) return 'Over 99% of spend is on Google models.';
  return shares.length === 1
    ? `**${Math.round(top.pct)}%** of spend is on non-Google providers.`
    : `**${top.name}** has the highest non-Google share at **${Math.round(top.pct)}%**.`;
}
