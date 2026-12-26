import { peopleByLimit, type BudgetLimitRule, type BudgetLimitsResponse } from '../budgetLimits.js';
import type { FindingSeries } from '../series.js';
import { countOf, type Finding } from './format.js';

const users = (n: number) => countOf(n, 'user', 'users');

/** Where users stand today against the configured budget thresholds. */
export function describeBudgetLimits(
  data: Pick<BudgetLimitsResponse, 'people' | 'peopleByUsedPct' | 'peopleWithoutCap'>,
  rule: BudgetLimitRule,
): Finding {
  if (data.people === 0) return null;
  if (data.people === data.peopleWithoutCap) return 'No personal budget caps are configured.';
  const { fine, told, cheaper, stopped } = peopleByLimit(data, rule);
  const past = told + cheaper + stopped;
  if (past === 0) {
    return data.people === 1
      ? '1 user is below budget thresholds.'
      : `All **${users(data.people)}** are below budget thresholds.`;
  }
  const free = data.peopleWithoutCap;
  const rest = `${(fine - free).toLocaleString('en-US')} below`;
  return `**${users(past)}** above a budget threshold (${free > 0 ? `${rest}; ${free.toLocaleString('en-US')} uncapped` : rest}).`;
}

/** What prompt protection caught. */
export function describeCaughtFindings({ hiddenCount, blockedCount, days }: FindingSeries): Finding {
  const total = hiddenCount + blockedCount;
  if (total === 0) return null;
  const inDays = `**${countOf(total, 'finding', 'findings')}** in ${countOf(days.length, 'day', 'days')}`;
  if (blockedCount === 0) return `${inDays} — all masked before reaching the model.`;
  if (hiddenCount === 0) return `${inDays} — all blocked.`;
  return `${inDays} (${hiddenCount.toLocaleString('en-US')} masked, ${blockedCount.toLocaleString('en-US')} blocked).`;
}
