import { peopleByLimit, type BudgetLimitRule, type BudgetLimitsResponse } from '../budgetLimits.js';
import type { FindingSeries } from '../series.js';
import { countOf, type Finding } from './format.js';

const people = (n: number) => countOf(n, 'person', 'people');

/** Where people are today, for the limits on screen. */
export function describeBudgetLimits(
  data: Pick<BudgetLimitsResponse, 'people' | 'peopleByUsedPct' | 'peopleWithoutCap'>,
  rule: BudgetLimitRule,
): Finding {
  if (data.people === 0) return null;
  if (data.people === data.peopleWithoutCap) return 'Nobody has a personal cap yet.';
  const { fine, told, cheaper, stopped } = peopleByLimit(data, rule);
  const past = told + cheaper + stopped;
  if (past === 0) return data.people === 1 ? 'The only person so far is below every limit.' : `All **${people(data.people)}** are below every limit.`;
  const free = data.peopleWithoutCap;
  const rest = `${(fine - free).toLocaleString('en-US')} below`;
  return `**${people(past)}** past a limit today, ${free > 0 ? `${rest}, ${free.toLocaleString('en-US')} without a personal cap` : rest}.`;
}

/** What prompt protection caught. */
export function describeCaughtFindings({ hiddenCount, blockedCount, days }: FindingSeries): Finding {
  const total = hiddenCount + blockedCount;
  if (total === 0) return null;
  const inDays = `**${total.toLocaleString('en-US')}** in ${countOf(days.length, 'day', 'days')}.`;
  if (blockedCount === 0) return `${inDays} All were hidden before the model saw them.`;
  if (hiddenCount === 0) return `${inDays} All were blocked.`;
  return `${inDays} ${hiddenCount.toLocaleString('en-US')} hidden before the model saw them, ${blockedCount.toLocaleString('en-US')} blocked.`;
}
