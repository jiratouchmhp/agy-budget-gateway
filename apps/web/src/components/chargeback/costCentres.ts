import type {
  BillingPeriodClosure,
  ChargebackReportResponse,
  CostCenterBvaRow,
  CostCentreOutlook,
  DisplayCurrency,
  FinOpsDigestPayload,
  HierarchyTreeResponse,
  SeriesResponse,
} from '@agy/shared';
import { formatCurrency, formatDisplayCurrency, formatUsdSubtitle } from '../../utils/format';
import { formatExactMoney } from '../finops/finopsFormat';
import { colorFor } from '../ui/colors';
import { formatMoney } from '../viz';

export interface ChargebackReportWithMeta extends ChargebackReportResponse {
  isClosedSnapshot?: boolean;
  budgetsReflectCurrentConfig?: boolean;
  summary: ChargebackReportResponse['summary'] & {
    orgCapUsd?: number | null;
    orgRemainingUsd?: number | null;
  };
}

export interface ChargebackCurrencyOverride {
  currency: DisplayCurrency;
  rate: number;
}

export interface ChargebackRemainingSummary {
  hasRemaining: boolean;
  remainingUsd: number;
  orgCapUsd: number | null;
  buCapsExceedOrgCap: boolean;
  overOrgCapByUsd: number;
}

const VALID_CURRENCIES = new Set<DisplayCurrency>(['USD', 'THB', 'SGD', 'IDR', 'JPY', 'AUD']);

/**
 * Resolves the frozen display currency and exchange rate for a closed billing period,
 * or returns null when the period is open and should use current Settings rates.
 */
export function resolveChargebackCurrency(
  report: Pick<ChargebackReportResponse, 'lockedDisplayCurrency' | 'lockedExchangeRate'> | null | undefined,
  lock?: Pick<BillingPeriodClosure, 'status' | 'frozenCurrency' | 'frozenFxRate'> | null,
): ChargebackCurrencyOverride | null {
  const fromReport = report?.lockedDisplayCurrency ?? null;
  const fromLock = lock?.status === 'locked' ? lock.frozenCurrency : null;
  const currency = fromReport ?? fromLock;
  if (!currency || !VALID_CURRENCIES.has(currency)) return null;
  if (currency === 'USD') return { currency: 'USD', rate: 1 };
  const rawRate = fromReport
    ? (report?.lockedExchangeRate ?? (lock?.status === 'locked' ? lock.frozenFxRate : null))
    : lock?.frozenFxRate;
  if (typeof rawRate !== 'number' || !Number.isFinite(rawRate) || rawRate <= 0) return null;
  return { currency, rate: rawRate };
}

/** Formats a USD amount with an optional locked closed-period currency override. */
export function formatChargebackMoney(
  usd: number,
  override?: ChargebackCurrencyOverride | null,
): string {
  if (!override) return formatMoney(usd);
  const sign = formatDisplayCurrency(0, {
    currency: override.currency,
    rate: override.rate,
  }).replace(/[\d.,\s-]+/g, '');
  if (!Number.isFinite(usd) || usd === 0) return `${sign}0`;
  const shown = Math.abs(usd) * override.rate;
  if (shown < 0.01) return `${usd < 0 ? '−<' : '<'}${sign}0.01`;
  const whole = shown >= 99.995 || Math.abs(shown - Math.round(shown)) < 0.005;
  const text = formatDisplayCurrency(Math.abs(usd), {
    currency: override.currency,
    rate: override.rate,
    decimals: whole ? 0 : 2,
  });
  return usd < 0 ? `−${text}` : text;
}

/** Formats the headline statement total using the locked closed-period rate when present. */
export function formatChargebackExactMoney(
  usd: number,
  override?: ChargebackCurrencyOverride | null,
  liveCurrency?: DisplayCurrency,
  liveRate?: number,
): string {
  if (usd === 0 || (usd > 0 && usd < 0.005)) {
    return formatChargebackMoney(usd, override);
  }
  const currency = override ? override.currency : liveCurrency;
  const rate = override ? override.rate : liveRate;
  return formatExactMoney(usd, currency, rate);
}

/** Returns a canonical USD tooltip when displaying a non-USD amount under the active or locked rate. */
export function formatChargebackUsdSubtitle(
  usd: number | null | undefined,
  override?: ChargebackCurrencyOverride | null,
  decimals?: number,
): string | null {
  if (!override) return formatUsdSubtitle(usd, decimals);
  if (override.currency === 'USD') return null;
  return `${formatCurrency(usd, decimals)} USD`;
}

/**
 * Computes remaining (or over-budget) USD for Chargeback without exceeding the organization cap
 * on live org-scope statements, while leaving closed snapshot statements unchanged.
 */
export function resolveChargebackRemaining(
  report: ChargebackReportWithMeta,
  scopeType: 'org' | 'bu' | 'team',
  tree?: HierarchyTreeResponse | null,
): ChargebackRemainingSummary {
  const s = report.summary;
  const sumRemaining = s.totalEffectiveBudgetUsd - s.totalActualSpendUsd;
  const isClosedSnapshot = Boolean(report.isClosedSnapshot || report.snapshotUsed);

  if (scopeType !== 'org' || isClosedSnapshot) {
    return {
      hasRemaining: s.totalEffectiveBudgetUsd > 0,
      remainingUsd: sumRemaining,
      orgCapUsd: null,
      buCapsExceedOrgCap: false,
      overOrgCapByUsd: 0,
    };
  }

  const hasServerOrgCap = s.orgCapUsd !== undefined;
  const primaryOrg = tree?.organizations[0];
  const orgCapUsd =
    typeof s.orgCapUsd === 'number' && Number.isFinite(s.orgCapUsd) && s.orgCapUsd > 0
      ? s.orgCapUsd
      : !hasServerOrgCap &&
          primaryOrg &&
          !primaryOrg.policy.monthlyUncapped &&
          primaryOrg.effectiveLimitUsd > 0
        ? primaryOrg.effectiveLimitUsd
        : null;

  let remainingUsd = sumRemaining;
  let hasRemaining = s.totalEffectiveBudgetUsd > 0;

  if (typeof s.orgRemainingUsd === 'number' && Number.isFinite(s.orgRemainingUsd)) {
    remainingUsd = s.orgRemainingUsd;
    hasRemaining = true;
  } else if (orgCapUsd !== null) {
    const orgRemaining = orgCapUsd - s.totalActualSpendUsd;
    remainingUsd =
      s.totalEffectiveBudgetUsd > 0 ? Math.min(sumRemaining, orgRemaining) : orgRemaining;
    hasRemaining = true;
  }

  const overBy =
    orgCapUsd !== null && s.totalEffectiveBudgetUsd > orgCapUsd + 0.005
      ? Number((s.totalEffectiveBudgetUsd - orgCapUsd).toFixed(2))
      : 0;

  return {
    hasRemaining,
    remainingUsd,
    orgCapUsd,
    buCapsExceedOrgCap: overBy > 0,
    overOrgCapByUsd: overBy,
  };
}

export interface CostCentre extends CostCentreOutlook {
  id: string;
  /** The code, or nothing when the unit has none. */
  code: string | null;
  color: string;
  row: CostCenterBvaRow;
}

/** The rows of the statement with a name, a colour and, for a month that is still running, the likely finish. */
export function costCentresOf(
  report: ChargebackReportResponse,
  scope: { scopeType: 'org' | 'bu' | 'team'; scopeId: string },
  series: SeriesResponse | null,
  /** Only for the running month. */
  digest: FinOpsDigestPayload | null,
): CostCentre[] {
  const units = new Map((series?.spendByChild ?? []).filter((c) => c.scopeType === 'bu').map((c) => [c.scopeId, c]));
  return (report.costCenterRows ?? []).map((row) => {
    let likelyUsd: number | null = null;
    let runsOutOn: string | null = null;
    if (scope.scopeType === 'org') {
      const own = row.buIds.map((id) => units.get(id));
      const known = own.filter((c) => c && (c.projectedEndUsd !== null || c.totalUsd === 0));
      if (own.length > 0 && known.length === own.length && own.some((c) => c && c.projectedEndUsd !== null)) {
        likelyUsd = own.reduce((sum, c) => sum + (c?.projectedEndUsd ?? 0), 0);
      }
      if (own.length === 1) runsOutOn = own[0]?.stopsOn ?? null;
    } else if (digest && digest.projectedEomUsd > 0) {
      likelyUsd = digest.projectedEomUsd;
    }
    const code = row.costCenter && row.costCenter !== 'UNASSIGNED' ? row.costCenter : null;
    const hasCap = !(row.utilizationPct === null && row.effectiveBudgetUsd === 0);
    return {
      id: row.costCenter,
      code,
      name: row.buNames.join(', ') || code || 'No cost center',
      color: colorFor('unit', scope.scopeType === 'team' ? scope.scopeId : (row.buIds[0] ?? row.costCenter)),
      spentUsd: row.actualSpendUsd,
      budgetUsd: hasCap ? row.effectiveBudgetUsd : null,
      likelyUsd: likelyUsd !== null ? Math.max(likelyUsd, row.actualSpendUsd) : null,
      runsOutOn,
      row,
    };
  });
}
