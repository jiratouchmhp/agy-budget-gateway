import type { BudgetStatus, ScopeType, TopUpScopeType, TopUpTargetPeriod, UserRole } from '@agy/shared';

/** What is known about a budget before extra is added to it. */
export interface TopUpBudget {
  monthlySpendUsd?: number;
  effectiveLimitUsd?: number;
  monthlyUncapped?: boolean;
  dailySpendUsd?: number;
  dailyLimitUsd?: number | null;
  activeTopupUsd?: number;
  status?: BudgetStatus;
  targetPeriod?: TopUpTargetPeriod;
}

export interface TopUpScopeOption extends TopUpBudget {
  scopeType: TopUpScopeType;
  scopeId: string;
  scopeName: string;
}

export interface TopUpDrawerTarget extends TopUpBudget {
  /** `emergency` gives the budget right away, `request` asks an approver. */
  mode: 'emergency' | 'request';
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  /** When true, renders the unified target picker inside TopUpDrawer (used from Top-up requests). */
  allowScopePicker?: boolean;
  targetUserRole?: UserRole;
  requesterUserId?: string;
  availableScopes?: TopUpScopeOption[];
}

/** Requests are for a person, a team or a unit. A limit of the whole organization is asked for by the unit. */
export const requestScope = (scopeType: ScopeType): TopUpScopeType => (scopeType === 'org' ? 'bu' : scopeType);
