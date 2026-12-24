/**
 * What happens as a budget fills up: `GET` and `PUT /api/v1/budgets/limits`.
 *
 * The organization's budget holds the rule. Units, teams and people whose budgets carry the same three
 * numbers follow it. A budget with other numbers was set on purpose and keeps its own.
 */
import { z } from 'zod';

export interface BudgetLimitRule {
  /** People are told from here. */
  alertPct1: number;
  /** Requests move to a cheaper model from here. */
  downgradePct: number;
  /** Requests stop here. */
  hardStopPct: number;
}

export interface BudgetLimitCounts {
  units: number;
  teams: number;
  people: number;
}

export interface BudgetLimitsResponse {
  rule: BudgetLimitRule;
  /** Active people, for a unit admin only those of the unit. */
  people: number;
  /** People among them without a cap. No limit applies to them. */
  peopleWithoutCap: number;
  /**
   * How many people with a cap have used which part of it. The index is the whole percentage, 0 to 100, and
   * the last entry collects everyone at the cap or above. It answers "how many are past 80%?" for any limit.
   */
  peopleByUsedPct: number[];
  /** Budgets that follow the rule, without the organization's own. */
  follow: BudgetLimitCounts;
  /** Budgets that keep their own numbers. */
  own: BudgetLimitCounts;
}

export interface UpdateBudgetLimitsResponse extends BudgetLimitsResponse {
  /** Budgets that were changed, without the organization's own. */
  changed: BudgetLimitCounts;
}

const pct = z.number().int().min(1).max(100);
const ruleSchema = z.object({ alertPct1: pct, downgradePct: pct, hardStopPct: pct });

export const UpdateBudgetLimitsSchema = ruleSchema
  .extend({
    /** The rule the person saw. The change is refused when somebody else saved another one since. */
    expected: ruleSchema,
  })
  .refine((v) => v.alertPct1 <= v.downgradePct && v.downgradePct <= v.hardStopPct, {
    message: 'The limits must go up: tell people, cheaper model, stop',
  });
export type UpdateBudgetLimitsInput = z.infer<typeof UpdateBudgetLimitsSchema>;

/** People in each part of the bar for a rule: fine, told, on a cheaper model, stopped. */
export function peopleByLimit(
  { people, peopleByUsedPct }: Pick<BudgetLimitsResponse, 'people' | 'peopleByUsedPct'>,
  rule: BudgetLimitRule,
): { fine: number; told: number; cheaper: number; stopped: number } {
  const from = (min: number, below = Infinity) =>
    peopleByUsedPct.reduce((sum, n, used) => (used >= min && used < below ? sum + n : sum), 0);
  const stopped = from(rule.hardStopPct);
  const cheaper = from(rule.downgradePct, rule.hardStopPct);
  const told = from(rule.alertPct1, rule.downgradePct);
  return { fine: Math.max(0, people - told - cheaper - stopped), told, cheaper, stopped };
}
