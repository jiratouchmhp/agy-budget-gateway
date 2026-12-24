/** What the Home page shows first: `GET /api/v1/home`. One pass over the month's usage, so it stays quick. */
import type { BudgetEnforcementMode, BudgetStatus, ModelProvider, ScopeType } from './types.js';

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

export interface HomeDay {
  date: string;
  totalUsd: number;
  savedUsd: number;
  requestCount: number;
  /** People with an account who sent at least one request that day. */
  activeUsers: number;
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
  dailySeries: HomeDay[];
  /** Spend on the same days of the month before, in the same order. */
  previousDays: Array<{ date: string; totalUsd: number }>;
  /** What reused prompts and cheaper models took off the list price this month. */
  saved: { totalUsd: number; listUsd: number };
  /** Every model with spend, highest first. */
  models: Array<{ modelId: string; displayName: string; provider: ModelProvider; totalUsd: number }>;
  /** Share of prompt tokens that came from the cache, and the organization's target. */
  cache: { hitRatePct: number; targetPct: number };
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
