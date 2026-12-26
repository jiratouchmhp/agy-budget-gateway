/**
 * Plain-language summary of a billing month's spend against its budget.
 *
 * Pure and shared across web and API so Home, reports, and notifications answer
 * "are we inside budget?" identically, calmly, and without overclaiming.
 *
 * Rules:
 * - Forecasts are rounded so they read as estimates ("near $23,000").
 * - Actual spend is NEVER coarsely rounded (only formatted for display currency).
 * - Never use internal jargon (no MTD, EOM, P10, P50, P90).
 */

import {
  formatDisplayCurrency,
  normalizeDisplayCurrency,
  resolveDisplayExchangeRate,
} from './currency.js';
import { addDaysToDateKey, getBillingMonthBounds } from './finopsEngine.js';
import type { BudgetEnforcementMode, BudgetStatus, DisplayCurrency } from './types.js';

export type MonthSummaryTone = 'good' | 'plain' | 'watch' | 'bad';

export interface MonthSummaryInput {
  /** Billing month key (`YYYY-MM`). */
  billingMonth: string;
  /** Day of the month the billing cycle starts on (1–28, default 1). */
  billingCycleStartDay?: number;
  /** True when viewing a finished past month rather than the current one. */
  isPastMonth?: boolean;
  /** Actual spend recorded for the period, in canonical USD. */
  spentUsd: number;
  /** Effective monthly cap in USD (base + active grants), or null when uncapped. */
  capUsd: number | null;
  /** Explicit uncapped flag on the scope's policy. */
  monthlyUncapped?: boolean;
  /** Policy enforcement mode (`'enforce'` stops/switches requests; `'shadow'` only watches). */
  enforcementMode?: BudgetEnforcementMode;
  /** Live budget status of the scope, if known. */
  budgetStatus?: BudgetStatus;
  /** Percentage of cap where cheaper models start (default 90). */
  downgradePct?: number;
  /** Percentage of cap where requests stop (default 100). */
  hardStopPct?: number;
  /** Day number within the billing period, counting today (1..daysInMonth). */
  daysElapsed: number;
  /** Total days in the billing period (28..31). */
  daysInMonth: number;
  /** Complete days with spend history available for forecasting. Defaults to `Math.max(0, daysElapsed - 1)`. */
  historyDaysWithSpend?: number;
  /** Single month-end forecast (USD), or null if unavailable. */
  projectedEndUsd?: number | null;
  /** Lower bound of likely month-end range (USD). */
  likelyLowUsd?: number | null;
  /** Upper bound of likely month-end range (USD). */
  likelyHighUsd?: number | null;
  /** Projected `YYYY-MM-DD` date when spend reaches the cap, if any. */
  projectedCapDate?: string | null;
  /** Projected `YYYY-MM-DD` date when spend reaches the switch-to-cheaper-model threshold, if any. */
  projectedDowngradeDate?: string | null;
  /** Display currency (default `'USD'`). */
  currency?: DisplayCurrency | string | null;
  /** Units of display currency per 1 USD (default 1). */
  exchangeRateToUsd?: number | null;
}

export interface MonthSummaryResult {
  headline: string;
  subline: string;
  tone: MonthSummaryTone;
  /** Exact formatted actual spend (never coarsely rounded), suitable for highlighting with `data-total-usd`. */
  spentFormatted: string;
  /** Formatted cap amount, or null when uncapped. */
  capFormatted: string | null;
  /** Rounded forecast amount, or null when no forecast is shown. */
  forecastFormatted: string | null;
  /** Rounded likely range `[low, high]`, or null when omitted. */
  likelyRangeFormatted: [string, string] | null;
  /** Human-readable period label (e.g. "December" or "Dec 15–Jan 14"). */
  periodName: string;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const SHORT_MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function parseBillingMonth(billingMonth: string): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(billingMonth.trim());
  if (!match) return { year: 2026, month: 1 };
  const year = Number(match[1]);
  const month = Math.min(12, Math.max(1, Number(match[2])));
  return { year, month };
}

function formatDateDayMonth(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return dateKey;
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const monthName = MONTH_NAMES[monthIdx] ?? match[2];
  return `${monthName} ${day}`;
}

function formatDateShortDayMonth(dateKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return dateKey;
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const monthName = SHORT_MONTH_NAMES[monthIdx] ?? match[2];
  return `${monthName} ${day}`;
}

function describePeriod(
  billingMonth: string,
  billingCycleStartDay: number,
): {
  /** Standalone period name: "December" or "Dec 15–Jan 14". */
  shortName: string;
  /** Used mid-sentence after "finish" / "in" / "for": "December" or "the Dec 15–Jan 14 billing cycle". */
  inSentence: string;
  /** Capitalized for sentence starts: "December" or "The Dec 15–Jan 14 billing cycle". */
  atStart: string;
  /** Unit word: "month" or "billing cycle". */
  noun: 'month' | 'billing cycle';
} {
  const startDay = Math.min(28, Math.max(1, Math.floor(billingCycleStartDay || 1)));
  if (startDay === 1) {
    const { month } = parseBillingMonth(billingMonth);
    const name = MONTH_NAMES[month - 1] ?? billingMonth;
    return {
      shortName: name,
      inSentence: name,
      atStart: name,
      noun: 'month',
    };
  }
  const { startDate, nextStartDate } = getBillingMonthBounds(billingMonth, startDay);
  const endDate = addDaysToDateKey(nextStartDate, -1);
  const span = `${formatDateShortDayMonth(startDate)}–${formatDateShortDayMonth(endDate)}`;
  return {
    shortName: span,
    inSentence: `the ${span} billing cycle`,
    atStart: `The ${span} billing cycle`,
    noun: 'billing cycle',
  };
}

/**
 * Rounds a forecast value in display-currency units so estimates read calmly ("near $23,000").
 * Never used for actual spend.
 */
function roundForecastDisplayUnits(displayValue: number): number {
  const abs = Math.abs(displayValue);
  if (abs < 10) return displayValue;
  let step: number;
  if (abs >= 100_000) step = 5_000;
  else if (abs >= 10_000) step = 500;
  else if (abs >= 1_000) step = 100;
  else if (abs >= 100) step = 10;
  else step = 1;
  return Math.round(displayValue / step) * step;
}

function formatActualMoney(
  usd: number,
  currency: DisplayCurrency,
  rate: number,
): string {
  return formatDisplayCurrency(usd, {
    currency,
    exchangeRateToUsd: rate,
    summary: true,
  });
}

function formatRoundedForecastMoney(
  usd: number,
  currency: DisplayCurrency,
  rate: number,
): string {
  const safeUsd = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  const displayUnits = safeUsd * rate;
  const roundedUnits = roundForecastDisplayUnits(displayUnits);
  const roundedUsd = rate > 0 ? roundedUnits / rate : safeUsd;
  return formatDisplayCurrency(roundedUsd, {
    currency,
    exchangeRateToUsd: rate,
    summary: true,
  });
}

export function describeMonth(input: MonthSummaryInput): MonthSummaryResult {
  const currency = normalizeDisplayCurrency(input.currency);
  const rate = resolveDisplayExchangeRate(currency, input.exchangeRateToUsd);
  const startDay = Math.min(28, Math.max(1, Math.floor(input.billingCycleStartDay ?? 1)));
  const period = describePeriod(input.billingMonth, startDay);

  const spent = Number.isFinite(input.spentUsd) ? Math.max(0, input.spentUsd) : 0;
  const isUncapped =
    Boolean(input.monthlyUncapped) ||
    input.capUsd === null ||
    input.capUsd === undefined ||
    !Number.isFinite(input.capUsd);
  const cap = isUncapped ? null : Math.max(0, input.capUsd!);
  const isZeroCap = cap !== null && cap === 0;
  const isShadow = input.enforcementMode === 'shadow';
  const downgradePct = input.downgradePct ?? 90;
  const hardStopPct = input.hardStopPct ?? 100;

  const daysInMonth = Math.max(1, Math.floor(input.daysInMonth || 30));
  const daysElapsed = Math.max(1, Math.min(daysInMonth, Math.floor(input.daysElapsed || 1)));
  const historyDays =
    input.historyDaysWithSpend !== undefined
      ? Math.max(0, Math.floor(input.historyDaysWithSpend))
      : Math.max(0, daysElapsed - 1);

  const spentFmt = formatActualMoney(spent, currency, rate);
  const capFmt = cap !== null ? formatActualMoney(cap, currency, rate) : null;

  const isPast = Boolean(input.isPastMonth);
  const isLastDay = !isPast && daysElapsed >= daysInMonth;
  const isTooEarly = !isPast && !isLastDay && (daysElapsed <= 2 || historyDays < 2);

  const projected =
    input.projectedEndUsd !== null &&
    input.projectedEndUsd !== undefined &&
    Number.isFinite(input.projectedEndUsd)
      ? Math.max(spent, input.projectedEndUsd)
      : null;
  const likelyLow =
    input.likelyLowUsd !== null &&
    input.likelyLowUsd !== undefined &&
    Number.isFinite(input.likelyLowUsd)
      ? Math.max(spent, input.likelyLowUsd)
      : null;
  const likelyHigh =
    input.likelyHighUsd !== null &&
    input.likelyHighUsd !== undefined &&
    Number.isFinite(input.likelyHighUsd)
      ? Math.max(projected ?? spent, input.likelyHighUsd)
      : null;

  const buildPaceClause = (): {
    clause: string;
    forecastFormatted: string;
    likelyRangeFormatted: [string, string] | null;
  } => {
    const forecastFormatted = formatRoundedForecastMoney(projected!, currency, rate);
    let likelyRangeFormatted: [string, string] | null = null;
    if (likelyLow !== null && likelyHigh !== null) {
      const lowFmt = formatRoundedForecastMoney(likelyLow, currency, rate);
      const highFmt = formatRoundedForecastMoney(likelyHigh, currency, rate);
      if (lowFmt !== highFmt) {
        likelyRangeFormatted = [lowFmt, highFmt];
      }
    }
    const clause = likelyRangeFormatted
      ? `At the current pace, projected spend is ${forecastFormatted} (likely range: ${likelyRangeFormatted[0]}–${likelyRangeFormatted[1]}).`
      : `At the current pace, projected spend is ${forecastFormatted}.`;
    return { clause, forecastFormatted, likelyRangeFormatted };
  };

  const make = (
    headline: string,
    subline: string,
    tone: MonthSummaryTone,
    forecastFormatted: string | null = null,
    likelyRangeFormatted: [string, string] | null = null,
  ): MonthSummaryResult => ({
    headline,
    subline,
    tone,
    spentFormatted: spentFmt,
    capFormatted: capFmt,
    forecastFormatted,
    likelyRangeFormatted,
    periodName: period.shortName,
  });

  // 1. Finished past month
  if (isPast) {
    if (spent <= 0) {
      if (isUncapped) {
        return make(
          `No spend in ${period.inSentence}`,
          `${spentFmt} spent with no monthly cap set.`,
          'plain',
        );
      }
      return make(
        `No spend in ${period.inSentence}`,
        `${spentFmt} spent of ${capFmt}.`,
        'plain',
      );
    }
    if (isUncapped) {
      return make(
        `${period.atStart} finished at ${spentFmt}`,
        `No monthly cap was set.`,
        'plain',
      );
    }
    const shadowNote = isShadow ? ' Enforcement was in monitor-only mode.' : '';
    if (isZeroCap) {
      return make(
        `${period.atStart} finished ${spentFmt} over budget`,
        `${spentFmt} spent against a ${capFmt} cap.${shadowNote}`,
        'bad',
      );
    }
    const diff = cap! - spent;
    if (diff > 0.005) {
      const underFmt = formatActualMoney(diff, currency, rate);
      return make(
        `${period.atStart} finished ${underFmt} under budget`,
        `${spentFmt} spent of ${capFmt}.${shadowNote}`,
        'good',
      );
    }
    if (diff < -0.005) {
      const overFmt = formatActualMoney(Math.abs(diff), currency, rate);
      return make(
        `${period.atStart} finished ${overFmt} over budget`,
        `${spentFmt} spent of ${capFmt}.${shadowNote}`,
        'bad',
      );
    }
    return make(
      `${period.atStart} finished on budget`,
      `${spentFmt} spent of ${capFmt}.${shadowNote}`,
      'good',
    );
  }

  // 2. Zero cap (current month)
  if (isZeroCap) {
    if (isShadow) {
      if (spent > 0) {
        return make(
          `${period.atStart} spend exceeds its ${capFmt} cap (monitor only)`,
          `${spentFmt} spent against a ${capFmt} cap. Requests continue because enforcement is in monitor-only mode.`,
          'watch',
        );
      }
      return make(
        `No spend yet in ${period.inSentence}`,
        `${spentFmt} spent against a ${capFmt} cap. Enforcement is in monitor-only mode.`,
        'plain',
      );
    }
    if (spent > 0) {
      return make(
        `New requests are blocked — ${period.inSentence} has a ${capFmt} cap`,
        `${spentFmt} spent against a ${capFmt} cap. Raise the cap above ${capFmt} to allow new requests.`,
        'bad',
      );
    }
    return make(
      `${period.atStart} budget is paused (${capFmt} cap)`,
      `${spentFmt} spent of ${capFmt}. New requests are blocked until the monthly cap is raised above ${capFmt}.`,
      'watch',
    );
  }

  // 3. No spend yet (current month)
  if (spent <= 0) {
    if (isUncapped) {
      return make(
        `No spend yet in ${period.inSentence}`,
        `${spentFmt} spent with no monthly cap set.`,
        'plain',
      );
    }
    if (isShadow) {
      return make(
        `No spend yet in ${period.inSentence}`,
        `${spentFmt} spent of ${capFmt}. Enforcement is in monitor-only mode, so requests will not be blocked.`,
        'plain',
      );
    }
    return make(
      `No spend yet in ${period.inSentence}`,
      `${spentFmt} spent of ${capFmt}. A forecast will appear once usage starts.`,
      'plain',
    );
  }

  // 4. Uncapped (current month, spend > 0)
  if (isUncapped) {
    if (isLastDay) {
      return make(
        `No monthly cap is set for ${period.inSentence}`,
        `${spentFmt} spent on the final day.`,
        'plain',
      );
    }
    if (isTooEarly || projected === null) {
      return make(
        `No monthly cap is set for ${period.inSentence}`,
        `${spentFmt} spent on day ${daysElapsed} of ${daysInMonth}. Forecasts appear after 2 full days of usage.`,
        'plain',
      );
    }
    const pace = buildPaceClause();
    return make(
      `No monthly cap is set for ${period.inSentence}`,
      `${spentFmt} spent so far. ${pace.clause}`,
      'plain',
      pace.forecastFormatted,
      pace.likelyRangeFormatted,
    );
  }

  // 5. Shadow mode (current month, cap > 0, spend > 0)
  if (isShadow) {
    if (spent >= cap!) {
      const over = spent - cap!;
      const overNote = over > 0.005 ? ` (${formatActualMoney(over, currency, rate)} over)` : '';
      return make(
        `${period.atStart} spend exceeds its cap (monitor only)`,
        `${spentFmt} spent of ${capFmt}${overNote}. Requests continue because limits are monitored, not enforced.`,
        'watch',
      );
    }
    if (isLastDay) {
      return make(
        `${period.atStart} ends today under budget (monitor only)`,
        `${spentFmt} spent of ${capFmt}. Enforcement is in monitor-only mode.`,
        'plain',
      );
    }
    if (isTooEarly || projected === null) {
      return make(
        `Too early to forecast ${period.inSentence} (monitor only)`,
        `${spentFmt} spent of ${capFmt} (day ${daysElapsed} of ${daysInMonth}). Forecasts appear after 2 full days of usage.`,
        'plain',
      );
    }
    const pace = buildPaceClause();
    if (projected > cap!) {
      return make(
        `${period.atStart} is projected to exceed its cap (monitor only)`,
        `${spentFmt} spent of ${capFmt}. ${pace.clause} Enforcement is in monitor-only mode.`,
        'watch',
        pace.forecastFormatted,
        pace.likelyRangeFormatted,
      );
    }
    return make(
      `On track to finish ${period.inSentence} under budget (monitor only)`,
      `${spentFmt} spent of ${capFmt}. ${pace.clause} Enforcement is in monitor-only mode.`,
      'plain',
      pace.forecastFormatted,
      pace.likelyRangeFormatted,
    );
  }

  // Resolve enforced status from explicit status or utilization ratio
  const utilPct = cap! > 0 ? (spent / cap!) * 100 : 100;
  const effectiveStatus: BudgetStatus =
    input.budgetStatus ??
    (utilPct >= hardStopPct
      ? 'blocked'
      : utilPct >= downgradePct
        ? 'downgraded'
        : 'healthy');

  // 6. Cap reached / blocked at 100% / cap set below what was already spent
  if (effectiveStatus === 'blocked' || spent >= cap!) {
    const over = spent - cap!;
    if (over > 0.005) {
      const overFmt = formatActualMoney(over, currency, rate);
      return make(
        `${period.atStart} budget cap reached — new requests are blocked`,
        `${spentFmt} spent against a ${capFmt} cap (${overFmt} over). Raise the cap to resume requests.`,
        'bad',
      );
    }
    return make(
      `${period.atStart} budget cap reached — new requests are blocked`,
      `${spentFmt} spent of ${capFmt}. Raise the cap to resume requests.`,
      'bad',
    );
  }

  // 7. Fallback models already active (downgraded)
  if (effectiveStatus === 'downgraded') {
    if (isLastDay) {
      return make(
        `Fallback models active for ${period.inSentence}`,
        `${spentFmt} spent of ${capFmt} on the final day. Requests are routed to lower-cost fallback models to stay within budget.`,
        'watch',
      );
    }
    if (input.projectedCapDate) {
      const pace = projected !== null ? buildPaceClause() : null;
      return make(
        `Fallback models active for ${period.inSentence}`,
        `${spentFmt} spent of ${capFmt}. At the current pace, spend is projected to reach the cap on ${formatDateDayMonth(input.projectedCapDate)}.`,
        'watch',
        pace?.forecastFormatted ?? null,
        pace?.likelyRangeFormatted ?? null,
      );
    }
    if (!isTooEarly && projected !== null) {
      const pace = buildPaceClause();
      return make(
        `Fallback models active for ${period.inSentence}`,
        `${spentFmt} spent of ${capFmt}. ${pace.clause}`,
        'watch',
        pace.forecastFormatted,
        pace.likelyRangeFormatted,
      );
    }
    return make(
      `Fallback models active for ${period.inSentence}`,
      `${spentFmt} spent of ${capFmt}. Requests are routed to lower-cost fallback models as spend nears the cap.`,
      'watch',
    );
  }

  // 8. Last day of the month (under cap, not downgraded/blocked)
  if (isLastDay) {
    const remaining = Math.max(0, cap! - spent);
    const remainingFmt = formatActualMoney(remaining, currency, rate);
    if (projected !== null && projected > cap!) {
      const pace = buildPaceClause();
      return make(
        `${period.atStart} ends today and may finish over budget`,
        `${spentFmt} spent of ${capFmt} on the final day. ${pace.clause}`,
        'watch',
        pace.forecastFormatted,
        pace.likelyRangeFormatted,
      );
    }
    return make(
      `${period.atStart} ends today under budget`,
      `${spentFmt} spent of ${capFmt} (${remainingFmt} remaining) on the final day.`,
      'good',
    );
  }

  // 9. Too early to forecast (day 1-2 or insufficient complete history)
  if (isTooEarly || projected === null) {
    return make(
      `Too early to forecast ${period.inSentence}`,
      `${spentFmt} spent of ${capFmt} (day ${daysElapsed} of ${daysInMonth}). Forecasts appear after 2 full days of usage.`,
      'plain',
    );
  }

  const pace = buildPaceClause();

  // 10. Projected to exceed budget
  if (projected > cap!) {
    const headline = input.projectedCapDate
      ? `Projected to exceed ${period.inSentence} budget on ${formatDateDayMonth(input.projectedCapDate)}`
      : `Projected to exceed ${period.inSentence} budget`;
    return make(
      headline,
      `${spentFmt} spent of ${capFmt}. ${pace.clause}`,
      'bad',
      pace.forecastFormatted,
      pace.likelyRangeFormatted,
    );
  }

  // 11. Likely range crosses the cap (may go over)
  if (likelyHigh !== null && likelyHigh > cap!) {
    return make(
      `${period.atStart} may finish over budget`,
      `${spentFmt} spent of ${capFmt}. ${pace.clause}`,
      'watch',
      pace.forecastFormatted,
      pace.likelyRangeFormatted,
    );
  }

  // 12. On track under budget
  return make(
    `On track to finish ${period.inSentence} under budget`,
    `${spentFmt} spent of ${capFmt}. ${pace.clause}`,
    'good',
    pace.forecastFormatted,
    pace.likelyRangeFormatted,
  );
}
