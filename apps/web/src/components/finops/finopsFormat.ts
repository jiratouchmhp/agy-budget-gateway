import {
  computeCombinedMonthlySavings as computeSharedCombinedMonthlySavings,
  type DisplayCurrency,
  type FinOpsEfficiencyResponse,
  type FinOpsRecommendation,
  type SavingsPart,
} from '@agy/shared';
import { formatDisplayCurrency, getActiveDisplayCurrency } from '../../utils/format';

/** An amount that always shows cents, for the total of a statement. */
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

export type { SavingsPart };

/**
 * Adjusts the final part's USD amount by at most 1 display unit when all shown parts round
 * to whole units, so the formatted part labels always sum to the formatted headline total.
 */
export function reconcileDisplayParts<T extends { usd: number }>(
  totalUsd: number,
  parts: readonly T[],
): T[] {
  if (parts.length < 2) return [...parts];
  const { rate } = getActiveDisplayCurrency();
  const totalShown = totalUsd * rate;
  if (totalShown < 99.995) return [...parts];
  if (!parts.every((p) => p.usd * rate >= 99.995)) return [...parts];
  const totalWhole = Math.round(totalShown);
  const headWhole = parts.slice(0, -1).reduce((s, p) => s + Math.round(p.usd * rate), 0);
  const lastWhole = Math.max(0, totalWhole - headWhole);
  const next = [...parts];
  next[next.length - 1] = { ...next[next.length - 1], usd: lastWhole / rate };
  return next;
}

/**
 * Computes combined non-overlapping monthly savings across the triggered recommendations,
 * delegating directly to the shared engine so `/home` and `/savings` always agree.
 */
export function computeCombinedMonthlySavings(
  data: FinOpsEfficiencyResponse,
  activeRecommendations: readonly FinOpsRecommendation[],
): {
  combinedMonthlyUsd: number;
  hasOverlapReduction: boolean;
  naiveSumUsd: number;
  /** The same total by kind of change, for charts. The parts add up to `combinedMonthlyUsd`. */
  parts: SavingsPart[];
} {
  const result = computeSharedCombinedMonthlySavings(
    {
      whatIfBaseline: data.whatIfBaseline,
      cacheTargetPct: data.thresholds.cacheTargetPct,
    },
    activeRecommendations,
  );
  return {
    ...result,
    parts: reconcileDisplayParts(result.combinedMonthlyUsd, result.parts),
  };
}
