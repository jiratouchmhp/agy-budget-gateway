/**
 * Pure, deterministic cascading per-developer allowance resolver, presets,
 * downgrade sentinel, and safe daily pace math.
 *
 * Shared across the Control Plane API (`@agy/api`), Web Console (`@agy/web`),
 * and Redis/DB allowance synchronization services.
 */

/**
 * Sentinel stored in `model_catalog.downgrade_target_model_id` (and synced to Redis)
 * to explicitly disable budget auto-downgrade for a model (distinct from `null`/`""`,
 * which means "follow the global default downgrade target").
 */
export const NO_DOWNGRADE_SENTINEL = '__none__' as const;

export type AllowanceSource = 'inherited' | 'custom';

export type EffectiveAllowanceSource = 'org' | 'bu' | 'team' | 'custom';

export interface MemberAllowancePreset {
  id: 'conservative' | 'standard' | 'power';
  label: string;
  description: string;
  dailyUsdLimit: number;
  monthlyUsdLimit: number;
}

export const MEMBER_ALLOWANCE_PRESETS: readonly MemberAllowancePreset[] = [
  {
    id: 'conservative',
    label: 'Conservative',
    description: 'Light daily coding and reviews',
    dailyUsdLimit: 10,
    monthlyUsdLimit: 100,
  },
  {
    id: 'standard',
    label: 'Standard',
    description: 'Everyday engineering work',
    dailyUsdLimit: 25,
    monthlyUsdLimit: 200,
  },
  {
    id: 'power',
    label: 'Power',
    description: 'Heavy multi-file agent sessions',
    dailyUsdLimit: 50,
    monthlyUsdLimit: 400,
  },
] as const;

export const DEFAULT_MEMBER_DAILY_USD_LIMIT = 25;
export const DEFAULT_MEMBER_MONTHLY_USD_LIMIT = 200;
export const DEFAULT_MEMBER_MONTHLY_UNCAPPED = true;

/** Single-source fallback for `ops_settings.defaultUserDailyUsdLimit` when unset. */
export const DEFAULT_USER_DAILY_USD_LIMIT = DEFAULT_MEMBER_DAILY_USD_LIMIT;
/** Single-source fallback for `ops_settings.defaultUserMonthlyUsdLimit` when unset. */
export const DEFAULT_USER_MONTHLY_USD_LIMIT = 100;

export const DEFAULT_DEVELOPER_ALLOWANCE = {
  dailyUsdLimit: DEFAULT_MEMBER_DAILY_USD_LIMIT,
  monthlyUsdLimit: 0,
  monthlyUncapped: DEFAULT_MEMBER_MONTHLY_UNCAPPED,
} as const;

export interface MemberAllowancePolicyLike {
  scopeId?: string | null;
  defaultMemberDailyUsdLimit?: number | null;
  defaultMemberMonthlyUsdLimit?: number | null;
  defaultMemberMonthlyUncapped?: boolean | null;
}

export interface UserAllowancePolicyLike {
  scopeId?: string | null;
  dailyUsdLimit?: number | null;
  monthlyUsdLimit?: number;
  monthlyUncapped?: boolean;
  allowanceSource?: AllowanceSource | null;
}

export interface OpsAllowanceDefaultsLike {
  defaultUserDailyUsdLimit?: number | null;
  defaultUserMonthlyUsdLimit?: number | null;
}

export interface MemberAllowanceScopeNames {
  orgName?: string | null;
  buName?: string | null;
  teamName?: string | null;
  orgId?: string | null;
  buId?: string | null;
  teamId?: string | null;
}

export interface ResolveEffectiveMemberAllowanceParams {
  userPolicy?: UserAllowancePolicyLike | null;
  teamPolicy?: MemberAllowancePolicyLike | null;
  buPolicy?: MemberAllowancePolicyLike | null;
  orgPolicy?: MemberAllowancePolicyLike | null;
  opsSettings?: OpsAllowanceDefaultsLike | null;
  scopeNames?: MemberAllowanceScopeNames;
}

export interface EffectiveMemberAllowance {
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  source: EffectiveAllowanceSource;
  sourceScopeId: string | null;
  sourceScopeName: string;
  inheritedDailyUsdLimit: number | null;
  inheritedMonthlyUsdLimit: number;
  inheritedMonthlyUncapped: boolean;
  inheritedFrom: 'org' | 'bu' | 'team';
  inheritedFromName: string;
}

export interface ComputeSafeDailyPaceParams {
  monthlySpendUsd: number;
  monthlyLimitUsd: number | null;
  monthlyUncapped?: boolean;
  now?: Date;
  timeZone?: string;
  billingCycleStartDay?: number;
}

export interface SafeDailyPaceResult {
  daysRemainingInPeriod: number;
  safeDailyPaceUsd: number | null;
  remainingMonthlyUsd: number | null;
}

const DAY_MS = 86_400_000;

function isFiniteNonNeg(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function cleanScopeName(name: string | null | undefined, fallback: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Resolves a developer's effective daily and monthly allowance using live cascading
 * inheritance: `Team -> Business Unit -> Organization -> opsSettings -> fallback ($25/day · $200/mo)`.
 *
 * When a Team or Business Unit overrides only daily OR only monthly, the specified
 * field takes effect while the unspecified field continues walking up to parent scopes.
 *
 * When `userPolicy.allowanceSource === 'custom'`, the user's explicit policy caps are
 * returned with `source: 'custom'`, while `inherited*` fields still report the live
 * parent baseline so UIs can show `"Follow default ($25/d · $200/mo from Team)"`.
 */
export function resolveEffectiveMemberAllowance(
  params: ResolveEffectiveMemberAllowanceParams = {},
): EffectiveMemberAllowance {
  const { userPolicy, teamPolicy, buPolicy, orgPolicy, opsSettings, scopeNames } = params;

  // 1. Resolve inherited daily limit: Team -> BU -> Org -> opsSettings -> $25 fallback
  let inheritedDailyUsdLimit: number | null;
  let dailySource: 'org' | 'bu' | 'team';

  if (isFiniteNonNeg(teamPolicy?.defaultMemberDailyUsdLimit)) {
    inheritedDailyUsdLimit = teamPolicy.defaultMemberDailyUsdLimit;
    dailySource = 'team';
  } else if (isFiniteNonNeg(buPolicy?.defaultMemberDailyUsdLimit)) {
    inheritedDailyUsdLimit = buPolicy.defaultMemberDailyUsdLimit;
    dailySource = 'bu';
  } else if (isFiniteNonNeg(orgPolicy?.defaultMemberDailyUsdLimit)) {
    inheritedDailyUsdLimit = orgPolicy.defaultMemberDailyUsdLimit;
    dailySource = 'org';
  } else if (opsSettings && opsSettings.defaultUserDailyUsdLimit !== undefined) {
    inheritedDailyUsdLimit =
      opsSettings.defaultUserDailyUsdLimit === null
        ? null
        : isFiniteNonNeg(opsSettings.defaultUserDailyUsdLimit)
          ? opsSettings.defaultUserDailyUsdLimit
          : DEFAULT_MEMBER_DAILY_USD_LIMIT;
    dailySource = 'org';
  } else {
    inheritedDailyUsdLimit = DEFAULT_MEMBER_DAILY_USD_LIMIT;
    dailySource = 'org';
  }

  // 2. Resolve inherited monthly limit / uncapped: Team -> BU -> Org -> opsSettings -> $200 fallback
  let inheritedMonthlyUsdLimit: number;
  let inheritedMonthlyUncapped: boolean;
  let monthlySource: 'org' | 'bu' | 'team';

  if (teamPolicy?.defaultMemberMonthlyUncapped === true) {
    inheritedMonthlyUsdLimit = 0;
    inheritedMonthlyUncapped = true;
    monthlySource = 'team';
  } else if (isFiniteNonNeg(teamPolicy?.defaultMemberMonthlyUsdLimit)) {
    inheritedMonthlyUsdLimit = teamPolicy.defaultMemberMonthlyUsdLimit;
    inheritedMonthlyUncapped = false;
    monthlySource = 'team';
  } else if (buPolicy?.defaultMemberMonthlyUncapped === true) {
    inheritedMonthlyUsdLimit = 0;
    inheritedMonthlyUncapped = true;
    monthlySource = 'bu';
  } else if (isFiniteNonNeg(buPolicy?.defaultMemberMonthlyUsdLimit)) {
    inheritedMonthlyUsdLimit = buPolicy.defaultMemberMonthlyUsdLimit;
    inheritedMonthlyUncapped = false;
    monthlySource = 'bu';
  } else if (orgPolicy?.defaultMemberMonthlyUncapped === true) {
    inheritedMonthlyUsdLimit = 0;
    inheritedMonthlyUncapped = true;
    monthlySource = 'org';
  } else if (isFiniteNonNeg(orgPolicy?.defaultMemberMonthlyUsdLimit)) {
    inheritedMonthlyUsdLimit = orgPolicy.defaultMemberMonthlyUsdLimit;
    inheritedMonthlyUncapped = false;
    monthlySource = 'org';
  } else if (isFiniteNonNeg(opsSettings?.defaultUserMonthlyUsdLimit)) {
    inheritedMonthlyUsdLimit = opsSettings.defaultUserMonthlyUsdLimit;
    inheritedMonthlyUncapped = false;
    monthlySource = 'org';
  } else {
    inheritedMonthlyUsdLimit = DEFAULT_MEMBER_MONTHLY_UNCAPPED
      ? 0
      : DEFAULT_MEMBER_MONTHLY_USD_LIMIT;
    inheritedMonthlyUncapped = DEFAULT_MEMBER_MONTHLY_UNCAPPED;
    monthlySource = 'org';
  }

  // 3. Determine most specific inherited scope (Team > BU > Org)
  const inheritedFrom: 'org' | 'bu' | 'team' =
    dailySource === 'team' || monthlySource === 'team'
      ? 'team'
      : dailySource === 'bu' || monthlySource === 'bu'
        ? 'bu'
        : 'org';

  const inheritedFromName =
    inheritedFrom === 'team'
      ? cleanScopeName(scopeNames?.teamName, 'Team default')
      : inheritedFrom === 'bu'
        ? cleanScopeName(scopeNames?.buName, 'Business unit default')
        : cleanScopeName(scopeNames?.orgName, 'Company default');

  const inheritedScopeId =
    inheritedFrom === 'team'
      ? (teamPolicy?.scopeId ?? scopeNames?.teamId ?? null)
      : inheritedFrom === 'bu'
        ? (buPolicy?.scopeId ?? scopeNames?.buId ?? null)
        : (orgPolicy?.scopeId ?? scopeNames?.orgId ?? null);

  // 4. Custom user override preserves explicit caps while keeping inherited baseline metadata
  if (userPolicy?.allowanceSource === 'custom') {
    const customUncapped = Boolean(userPolicy.monthlyUncapped);
    const customMonthly = customUncapped
      ? 0
      : isFiniteNonNeg(userPolicy.monthlyUsdLimit)
        ? userPolicy.monthlyUsdLimit
        : inheritedMonthlyUsdLimit;
    const customDaily =
      userPolicy.dailyUsdLimit === null
        ? null
        : isFiniteNonNeg(userPolicy.dailyUsdLimit)
          ? userPolicy.dailyUsdLimit
          : null;

    return {
      dailyUsdLimit: customDaily,
      monthlyUsdLimit: customMonthly,
      monthlyUncapped: customUncapped,
      source: 'custom',
      sourceScopeId: userPolicy.scopeId ?? null,
      sourceScopeName: 'Custom override',
      inheritedDailyUsdLimit,
      inheritedMonthlyUsdLimit,
      inheritedMonthlyUncapped,
      inheritedFrom,
      inheritedFromName,
    };
  }

  return {
    dailyUsdLimit: inheritedDailyUsdLimit,
    monthlyUsdLimit: inheritedMonthlyUsdLimit,
    monthlyUncapped: inheritedMonthlyUncapped,
    source: inheritedFrom,
    sourceScopeId: inheritedScopeId,
    sourceScopeName: inheritedFromName,
    inheritedDailyUsdLimit,
    inheritedMonthlyUsdLimit,
    inheritedMonthlyUncapped,
    inheritedFrom,
    inheritedFromName,
  };
}

function getZonedYmd(
  now: Date,
  timeZone?: string,
): { year: number; month: number; day: number } {
  const safeDate = Number.isNaN(now.getTime()) ? new Date() : now;
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(safeDate);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return { year, month, day };
    }
  } catch {
    // Fall back to UTC if an invalid IANA timezone string is provided.
  }
  return {
    year: safeDate.getUTCFullYear(),
    month: safeDate.getUTCMonth() + 1,
    day: safeDate.getUTCDate(),
  };
}

/**
 * Computes remaining days in the current billing period (inclusive of today) and the
 * developer's safe daily spending pace (`remainingMonthlyUsd / daysRemainingInPeriod`).
 */
export function computeSafeDailyPace(params: ComputeSafeDailyPaceParams): SafeDailyPaceResult {
  const rawStartDay = params.billingCycleStartDay ?? 1;
  const startDay = Number.isFinite(rawStartDay)
    ? Math.min(28, Math.max(1, Math.floor(rawStartDay)))
    : 1;

  const { year, month, day } = getZonedYmd(params.now ?? new Date(), params.timeZone);
  const todayUtcMs = Date.UTC(year, month - 1, day);
  const nextStartUtcMs =
    day >= startDay ? Date.UTC(year, month, startDay) : Date.UTC(year, month - 1, startDay);
  const daysRemainingInPeriod = Math.max(1, Math.round((nextStartUtcMs - todayUtcMs) / DAY_MS));

  if (
    params.monthlyUncapped === true ||
    params.monthlyLimitUsd === null ||
    !Number.isFinite(params.monthlyLimitUsd)
  ) {
    return {
      daysRemainingInPeriod,
      safeDailyPaceUsd: null,
      remainingMonthlyUsd: null,
    };
  }

  const spent = Number.isFinite(params.monthlySpendUsd) ? Math.max(0, params.monthlySpendUsd) : 0;
  const limit = Math.max(0, params.monthlyLimitUsd);
  const remainingMonthlyUsd = Number(Math.max(0, limit - spent).toFixed(4));
  const safeDailyPaceUsd = Number((remainingMonthlyUsd / daysRemainingInPeriod).toFixed(2));

  return {
    daysRemainingInPeriod,
    safeDailyPaceUsd,
    remainingMonthlyUsd,
  };
}
