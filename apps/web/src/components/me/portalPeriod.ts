import type { UsageTimeRange } from '@agy/shared';
import type { PortalLocale } from '../../i18n/portalCopy';
import { getPortalDeepDiveCopy } from './deepDiveCopy';

export type PortalRollingRange = 'mtd' | '7d' | '14d' | '30d';

export interface PortalPeriod {
  /** Exact value sent to `GET /api/v1/portal/me?range=...` (`mtd`, `7d`, `14d`, `30d`, or `YYYY-MM`). */
  portalRange: string;
  /** Value sent as `range` to `GET /api/v1/analytics/usage`. */
  usageRange: UsageTimeRange;
  /** Value sent as `month` to `GET /api/v1/analytics/usage` when viewing a past month. */
  usageMonth: string | undefined;
  /** True only for the open current billing month (`mtd`). */
  isCurrentMonth: boolean;
  /** Human-readable localized label for the picker button and card copy. */
  label: string;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ROLLING_SET = new Set<PortalRollingRange>(['mtd', '7d', '14d', '30d']);

export function isValidPortalMonth(value: string | null | undefined): value is string {
  return Boolean(value && MONTH_RE.test(value.trim()));
}

export function formatPortalMonthLabel(month: string, locale: PortalLocale): string {
  const [y, m] = month.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return dt.toLocaleDateString(locale === 'th' ? 'th-TH' : 'en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function getPortalRangeOptions(locale: PortalLocale): ReadonlyArray<{ id: UsageTimeRange; label: string }> {
  const copy = getPortalDeepDiveCopy(locale).period;
  return [
    { id: 'mtd', label: copy.thisMonth },
    { id: '7d', label: copy.last7d },
    { id: '14d', label: copy.last14d },
    { id: '30d', label: copy.last30d },
  ];
}

/** Past `count` calendar months (excluding the current month), latest first, formatted as `YYYY-MM`. */
export function recentPortalMonths(count = 6, now: Date = new Date()): string[] {
  return Array.from({ length: count }, (_, i) => {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - i, 1));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

/**
 * Resolves URL `?month=` / `?range=` parameters on `/me` into a normalized `PortalPeriod`
 * compatible with both `/api/v1/portal/me` and `/api/v1/analytics/usage`.
 */
export function resolvePortalPeriod(
  params: { range?: string; month?: string },
  locale: PortalLocale,
): PortalPeriod {
  const copy = getPortalDeepDiveCopy(locale).period;
  const rawMonth = params.month?.trim();
  const rawRange = params.range?.trim();

  if (isValidPortalMonth(rawMonth)) {
    return {
      portalRange: rawMonth,
      usageRange: 'mtd',
      usageMonth: rawMonth,
      isCurrentMonth: false,
      label: formatPortalMonthLabel(rawMonth, locale),
    };
  }

  if (isValidPortalMonth(rawRange)) {
    return {
      portalRange: rawRange,
      usageRange: 'mtd',
      usageMonth: rawRange,
      isCurrentMonth: false,
      label: formatPortalMonthLabel(rawRange, locale),
    };
  }

  if (rawRange && ROLLING_SET.has(rawRange as PortalRollingRange) && rawRange !== 'mtd') {
    const rolling = rawRange as Exclude<PortalRollingRange, 'mtd'>;
    const label =
      rolling === '7d' ? copy.last7d : rolling === '14d' ? copy.last14d : copy.last30d;
    return {
      portalRange: rolling,
      usageRange: rolling,
      usageMonth: undefined,
      isCurrentMonth: false,
      label,
    };
  }

  return {
    portalRange: 'mtd',
    usageRange: 'mtd',
    usageMonth: undefined,
    isCurrentMonth: true,
    label: copy.thisMonth,
  };
}

/** Translates a `PeriodPicker` selection back into URL route params (`?month=` / `?range=`). */
export function portalPeriodToRouteParams(next: string): {
  month: string | undefined;
  range: string | undefined;
} {
  const clean = next.trim();
  if (isValidPortalMonth(clean)) {
    return { month: clean, range: undefined };
  }
  if (clean === '7d' || clean === '14d' || clean === '30d') {
    return { month: undefined, range: clean };
  }
  return { month: undefined, range: undefined };
}
