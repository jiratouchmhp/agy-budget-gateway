import {
  simulateWhatIfScenario,
  type DisplayCurrency,
  type FinOpsEfficiencyResponse,
  type FinOpsRecommendation,
} from '@agy/shared';
import { formatDisplayCurrency } from '../../utils/format';

/**
 * Money formatting helpers following GUIDE.md:
 *  - Summaries: no cents from $100 up; cents below $100 (sub-cent below $0.01).
 *  - Tables: cents below $100; whole units from $100 up.
 *  - Chargeback month total: always includes cents.
 */
export function formatSummaryMoney(
  usd: number | null | undefined,
  currency?: DisplayCurrency,
  rate?: number,
): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const isUsd = !currency || currency === 'USD';
  if (!isUsd) {
    return formatDisplayCurrency(safe, { currency, rate });
  }
  const abs = Math.abs(safe);
  const decimals = abs === 0 || abs >= 100 ? 0 : abs < 0.01 ? 4 : 2;
  return formatDisplayCurrency(safe, { currency, rate, decimals });
}

export function formatTableMoney(
  usd: number | null | undefined,
  currency?: DisplayCurrency,
  rate?: number,
): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const isUsd = !currency || currency === 'USD';
  if (!isUsd) {
    return formatDisplayCurrency(safe, { currency, rate });
  }
  const abs = Math.abs(safe);
  const decimals = abs >= 100 ? 0 : abs > 0 && abs < 0.01 ? 4 : 2;
  return formatDisplayCurrency(safe, { currency, rate, decimals });
}

export function formatExactMoney(
  usd: number | null | undefined,
  currency?: DisplayCurrency,
  rate?: number,
): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const isZeroDec = currency === 'JPY' || currency === 'IDR';
  return formatDisplayCurrency(safe, {
    currency,
    rate,
    decimals: isZeroDec ? 0 : 2,
  });
}

export function formatUnitMoney(
  usd: number | null | undefined,
  currency?: DisplayCurrency,
  rate?: number,
): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const isUsd = !currency || currency === 'USD';
  if (!isUsd) {
    return formatDisplayCurrency(safe, { currency, rate });
  }
  const abs = Math.abs(safe);
  const decimals = abs > 0 && abs < 0.01 ? 4 : abs > 0 && abs < 1 ? 3 : 2;
  return formatDisplayCurrency(safe, { currency, rate, decimals });
}

/** Formats a date as "22 December" in the organization's time zone. */
export function formatHumanDate(isoOrDate: string | null | undefined, timeZone?: string): string {
  if (!isoOrDate) return 'Not set';
  const normalized = isoOrDate.length === 10 ? `${isoOrDate}T00:00:00Z` : isoOrDate;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  try {
    return new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      timeZone: isoOrDate.length === 10 ? 'UTC' : (timeZone || 'UTC'),
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    }).format(d);
  }
}

/** Formats a date and time as "22 Dec, 10:28" in the organization's time zone. */
export function formatHumanDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return 'Not recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    const datePart = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'short',
      timeZone: timeZone || 'UTC',
    }).format(d);
    const timePart = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timeZone || 'UTC',
    }).format(d);
    return `${datePart}, ${timePart}`;
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ', ');
  }
}

/** Returns just the month name ("December") for a `YYYY-MM` billing month. */
export function formatMonthNameOnly(billingMonth: string): string {
  const [y, m] = billingMonth.split('-').map(Number);
  if (!y || !m) return billingMonth;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  });
}

/** Returns "December 2026" for a `YYYY-MM` billing month. */
export function formatMonthAndYear(billingMonth: string): string {
  const [y, m] = billingMonth.split('-').map(Number);
  if (!y || !m) return billingMonth;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Computes the exclusive end date (`YYYY-MM-DD`) of a billing month (`YYYY-MM`)
 * given the organization's `billingCycleStartDay` (1..28, default 1).
 * For example, `2026-12` with start day `1` ends on `2027-01-01` ("1 January").
 */
export function getBillingMonthEndDateKey(
  billingMonth: string,
  billingCycleStartDay = 1,
): string | null {
  const [y, m] = billingMonth.split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  const startDay = Math.max(1, Math.min(28, Math.floor(billingCycleStartDay || 1)));
  // Date.UTC(y, m, startDay) is the startDay of the month AFTER `m` (since JS months are 0-indexed).
  const end = new Date(Date.UTC(y, m, startDay));
  return end.toISOString().slice(0, 10);
}

/** Returns today's calendar date (`YYYY-MM-DD`) in the given IANA timezone. */
export function getTodayDateKeyInTz(timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timeZone || 'UTC',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fall back to UTC below.
  }
  return new Date().toISOString().slice(0, 10);
}

/** Formats a whole-dollar threshold cleanly without trailing `.00` (e.g. "$10", "$15"). */
export function formatWholeMoney(
  usd: number | null | undefined,
  currency?: DisplayCurrency,
  rate?: number,
): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const isUsd = !currency || currency === 'USD';
  if (!isUsd) {
    return formatDisplayCurrency(safe, { currency, rate });
  }
  return formatDisplayCurrency(safe, { currency, rate, decimals: 0 });
}

/**
 * Rewrites legacy internal terms that may still arrive in server-generated recommendation
 * or anomaly strings so nothing internal ever appears on screen.
 */
export function sanitizePlainText(raw: string): string {
  return raw
    .replace(/\bPhase\s*1\b/gi, 'static')
    .replace(/\bPhase\s*2\b/gi, 'secure connection')
    .replace(/\bPlane\s*A\b/gi, 'requests')
    .replace(/\bPlane\s*B\b/gi, 'security findings')
    .replace(/\bPlane\s*C\b/gi, 'admin changes')
    .replace(/\bMTD\b/g, 'this month')
    .replace(/\bEOM\b/g, 'month end')
    .replace(/\bP50\b/g, 'median')
    .replace(/\bP90\b/g, '90th percentile')
    .replace(/\bP10\b/g, '10th percentile')
    .replace(/\bOTLP\b/g, 'client telemetry')
    .replace(/\bRedis\b/gi, 'live limits')
    .replace(/\bDPoP\b/g, 'secure connection')
    .replace(/\bRFC\s+\d+\b/g, 'standard')
    .replace(/\bBU\b/g, 'unit')
    .replace(/\bBUs\b/g, 'units')
    .replace(/\b1\s+requests\b/g, '1 request')
    .replace(/\bprovisioned\b/gi, 'with access')
    .replace(/\btop-ups\b/gi, 'budget increases')
    .replace(/\btop-up\b/gi, 'budget increase')
    .replace(/\bhard[- ]stop\b/gi, 'cap stop')
    .replace(/\bdowngrad(e|ed|es|ing)\b/gi, (_, suffix: string) =>
      suffix === 'ed'
        ? 'moved to a cheaper model'
        : suffix === 'ing'
          ? 'moving to a cheaper model'
          : 'move to a cheaper model',
    );
}

/**
 * Computes combined non-overlapping monthly savings across the triggered recommendations.
 *
 * Uses the simulator's sequential model (model routing -> prompt cache lift on remaining
 * blended rates -> reasoning effort discipline on remaining blended rates) so overlapping
 * levers are never counted twice, then adds any non-overlapping long-context surcharge
 * savings bounded by the monthly baseline.
 */
export function computeCombinedMonthlySavings(
  data: FinOpsEfficiencyResponse,
  activeRecommendations: readonly FinOpsRecommendation[],
): {
  combinedMonthlyUsd: number;
  hasOverlapReduction: boolean;
  naiveSumUsd: number;
} {
  const withSavings = activeRecommendations.filter(
    (r) => typeof r.estimatedMonthlySavingsUsd === 'number' && r.estimatedMonthlySavingsUsd > 0,
  );
  if (withSavings.length === 0) {
    return { combinedMonthlyUsd: 0, hasOverlapReduction: false, naiveSumUsd: 0 };
  }

  const naiveSumUsd = withSavings.reduce((s, r) => s + (r.estimatedMonthlySavingsUsd ?? 0), 0);
  if (withSavings.length === 1) {
    return {
      combinedMonthlyUsd: Number(naiveSumUsd.toFixed(2)),
      hasOverlapReduction: false,
      naiveSumUsd: Number(naiveSumUsd.toFixed(2)),
    };
  }

  const hasRouting = withSavings.some((r) => r.category === 'model_routing');
  const hasCache = withSavings.some((r) => r.category === 'prompt_cache');
  const hasThinking = withSavings.some((r) => r.category === 'thinking_tax');
  const longContextSavings = withSavings
    .filter((r) => r.category === 'long_context')
    .reduce((s, r) => s + (r.estimatedMonthlySavingsUsd ?? 0), 0);

  const defaultTarget =
    data.whatIfBaseline.targetEconomyModels.find((m) => m.modelId === 'gemini-4-hydrogen')
      ?.modelId ??
    data.whatIfBaseline.targetEconomyModels[0]?.modelId ??
    'gemini-4-hydrogen';

  const sim = simulateWhatIfScenario(data.whatIfBaseline, {
    frontierShiftPct: hasRouting ? 40 : 0,
    targetEconomyModelId: defaultTarget,
    targetCacheHitPct: hasCache ? data.thresholds.cacheTargetPct : 0,
    thinkingReductionPct: hasThinking ? 35 : 0,
    simulatedUserMonthlyCapUsd: null,
  });

  // Scale long-context surcharge savings by the remaining non-shifted share so we never double-count.
  const remainingShare =
    sim.baselineMonthlyUsd > 0
      ? Math.max(0, sim.simulatedMonthlyUsd / sim.baselineMonthlyUsd)
      : 1;
  const adjustedLongContext = longContextSavings * remainingShare;

  const rawCombined = sim.monthlySavingsUsd + adjustedLongContext;
  const boundedCombined = Math.min(
    naiveSumUsd,
    sim.baselineMonthlyUsd > 0 ? sim.baselineMonthlyUsd : naiveSumUsd,
    rawCombined > 0 ? rawCombined : naiveSumUsd,
  );
  const combinedMonthlyUsd = Number(boundedCombined.toFixed(2));

  return {
    combinedMonthlyUsd,
    hasOverlapReduction: naiveSumUsd - combinedMonthlyUsd >= 1,
    naiveSumUsd: Number(naiveSumUsd.toFixed(2)),
  };
}
