import type { BudgetEnforcementMode, BudgetStatus, ScopeType } from '@agy/shared';
import { requestJson, toQueryString } from '../../api/client';

export interface HomeSavingsOpportunity {
  id: string;
  label: string;
  monthlyUsd: number;
}

export interface HomeChangeDriver {
  id: string;
  label: string;
  currentUsd: number;
  previousUsd: number;
  deltaUsd: number;
}

export interface HomeSummaryResponse {
  generatedAt: string;
  timezone: string;
  billingMonth: string;
  billingCycleStartDay: number;
  isPastMonth: boolean;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    effectiveLimitUsd: number | null;
    monthlyUncapped: boolean;
    enforcementMode: BudgetEnforcementMode;
    budgetStatus: BudgetStatus;
    downgradePct: number;
    hardStopPct: number;
  };
  spend: {
    totalUsd: number;
    requestCount: number;
  };
  forecast: {
    daysElapsed: number;
    daysInMonth: number;
    historyDaysWithSpend: number;
    projectedEndUsd: number;
    likelyLowUsd: number;
    likelyHighUsd: number;
    projectedCapDate: string | null;
    projectedDowngradeDate: string | null;
  };
  dailySeries: Array<{ date: string; totalUsd: number }>;
  changes: {
    totalDeltaUsd: number;
    previousPeriodUsd: number;
    topDrivers: HomeChangeDriver[];
  };
  savings: {
    totalMonthlyUsd: number;
    items: HomeSavingsOpportunity[];
  };
  adoption: {
    provisionedUsersCount: number;
    activeUsers7dCount: number;
    activeUsersMonthCount: number;
    avgSpendPerActiveUserUsd: number;
    top10PctSpendShare: number;
  };
}

export function getHomeSummary(
  params: { scopeType?: ScopeType; scopeId?: string; month?: string } = {},
  signal?: AbortSignal,
): Promise<HomeSummaryResponse> {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    month: params.month,
  });
  return requestJson<HomeSummaryResponse>(`/api/v1/home${qs}`, { signal });
}
