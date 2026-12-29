import type { Credit, Day, Invoice, Month } from './types.ts';

interface Limits {
  month: Month;
  days: number;
  maxCredits: number;
  /** What section 3 gives when we leave out all usage after `day`. */
  chargeUntil: (day: Day) => number;
  /** Cents this credit already paid on active invoices of `month`. */
  usedThisMonth: (creditId: string) => number;
}

const NEVER = '9999-12-31';

/** What each credit pays. The credits themselves stay as they are. */
export function useCredits(credits: readonly Credit[], limits: Limits): Invoice['creditsUsed'] {
  if (limits.maxCredits <= 0) return [];
  const monthStart = `${limits.month}-01`;
  const monthEnd = `${limits.month}-${String(limits.days).padStart(2, '0')}`;
  const dayBeforeMonth = new Date(Date.parse(monthStart) - 86_400_000).toISOString().slice(0, 10);
  const lateTotal = limits.chargeUntil(dayBeforeMonth);
  let latePaid = 0;
  const unpaid: number[] = [];
  let seen = lateTotal;
  for (let n = 1; n <= limits.days; n += 1) {
    const total = limits.chargeUntil(`${limits.month}-${String(n).padStart(2, '0')}`);
    unpaid.push(total - seen);
    seen = total;
  }

  const inOrder = credits
    .map((credit) => ({ ...credit, until: credit.lastDay ?? NEVER }))
    .sort((a, b) => Number(a.until > b.until) - Number(a.until < b.until));
  const used: Invoice['creditsUsed'] = [];
  let paid = 0;
  for (const credit of inOrder) {
    const monthlyRoom =
      credit.monthlyCapCents === undefined ? Infinity : Math.max(0, credit.monthlyCapCents - limits.usedThisMonth(credit.id));
    let budget = Math.min(credit.remainingCents, limits.maxCredits - paid, monthlyRoom);
    if (budget <= 0) continue;
    let spent = 0;
    if ((!credit.firstDay || credit.firstDay < monthStart) && latePaid < lateTotal) {
      const eligible =
        credit.lastDay !== null && credit.lastDay < monthStart ? limits.chargeUntil(credit.lastDay) : lateTotal;
      const take = Math.min(budget, Math.max(0, eligible - latePaid));
      latePaid += take;
      budget -= take;
      spent += take;
    }
    const start = credit.firstDay && credit.firstDay > monthStart ? credit.firstDay : monthStart;
    const end = credit.lastDay !== null && credit.lastDay < monthEnd ? credit.lastDay : monthEnd;
    if (start <= end && budget > 0) {
      const lastIndex = Number(end.slice(8, 10));
      for (let i = Number(start.slice(8, 10)) - 1; i < lastIndex && budget > 0; i += 1) {
        const take = Math.min(budget, unpaid[i]);
        unpaid[i] -= take;
        budget -= take;
        spent += take;
      }
    }
    if (spent <= 0) continue;
    paid += spent;
    used.push({ creditId: credit.id, cents: spent });
  }
  return used;
}
