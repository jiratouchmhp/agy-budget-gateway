import type {
  BusinessUnitNode,
  OrgNode,
  PaginatedUsersResponse,
  ScopeType,
  TeamNode,
} from '@agy/shared';
import { formatDisplayCurrency, isLocalDisplayCurrencyActive } from '../../utils/format';
import { money } from '../viz/text';

export type FlatTeam = TeamNode & { buName: string };
export type DirectoryPerson = PaginatedUsersResponse['items'][number];

const EXPANDED_UNITS_KEY = 'agy.budgets.expandedUnits';

/**
 * Money for caps: whole dollars from $100 up, cents below $100 when fractional.
 */
export function formatCapMoney(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(safe, { decimals: 0 });
  }
  const abs = Math.abs(safe);
  if (abs >= 100 || Math.abs(safe - Math.round(safe)) < 0.005) {
    return formatDisplayCurrency(safe, { decimals: 0 });
  }
  return formatDisplayCurrency(safe, { decimals: 2 });
}

/** Share of a cap that is used. The server rounds its own figure, which turns a few cents into zero. */
export function usedPercent(n: { monthlySpendUsd: number; effectiveLimitUsd: number; utilizationPct: number }): number {
  return n.effectiveLimitUsd > 0 ? (100 * n.monthlySpendUsd) / n.effectiveLimitUsd : n.utilizationPct;
}

/** Share of a person's daily allowance used today (treats $0 daily limit as 100% paused). */
export function personalDailyPercent(n: {
  dailySpendUsd: number;
  dailyLimitUsd: number | null;
  dailyUtilizationPct: number | null;
}): number | null {
  if (n.dailyLimitUsd === null || n.dailyLimitUsd === undefined) return null;
  if (n.dailyLimitUsd <= 0) return 100;
  const computed = (100 * n.dailySpendUsd) / n.dailyLimitUsd;
  return Math.max(computed, n.dailyUtilizationPct ?? 0);
}

/**
 * Primary personal utilization percent: prefers Today's spend vs Daily allowance,
 * falling back to an explicit optional monthly personal ceiling only when no daily cap is set.
 */
export function personalCapPercent(n: {
  dailySpendUsd: number;
  dailyLimitUsd: number | null;
  dailyUtilizationPct: number | null;
  monthlySpendUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  utilizationPct: number;
  policy?: { monthlyUncapped?: boolean };
}): number | null {
  const dailyPct = personalDailyPercent(n);
  if (dailyPct !== null) return dailyPct;
  const uncapped = Boolean(n.monthlyUncapped || n.policy?.monthlyUncapped);
  if (uncapped || n.effectiveLimitUsd <= 0) return null;
  return usedPercent(n);
}

export function formatLeftMoney(
  spendUsd: number,
  limitUsd: number,
  uncapped: boolean,
): { text: string; over: boolean } {
  if (uncapped) return { text: 'Uncapped', over: false };
  const diff = limitUsd - spendUsd;
  if (diff < -0.005) {
    return { text: `Over by ${money(Math.abs(diff))}`, over: true };
  }
  return { text: money(Math.max(0, diff)), over: false };
}

export interface StatusNote {
  label: string;
  toneClass: string;
}

/**
 * Says when the active limit comes from above the person, for example "Team at 72%".
 * Returns null when the person's own cap is the limiting scope or when all parent scopes are healthy.
 */
export function describeParentCap(
  u: DirectoryPerson,
  capUsageByScopeId: ReadonlyMap<string, number>,
): StatusNote | null {
  if (!u.effectiveStatus || u.effectiveStatus === 'healthy') return null;

  let scopeLabel: string;
  let usagePct: number | undefined;
  switch (u.limitingScope) {
    case 'team_monthly':
      scopeLabel = 'Team';
      usagePct = capUsageByScopeId.get(u.teamId);
      break;
    case 'bu_monthly':
      scopeLabel = 'Business unit';
      usagePct = capUsageByScopeId.get(u.buId);
      break;
    case 'org_monthly':
      scopeLabel = 'Organization';
      usagePct = capUsageByScopeId.get(u.orgId);
      break;
    default:
      return null;
  }

  const toneClass =
    u.effectiveStatus === 'blocked'
      ? 'text-status-blocked'
      : u.effectiveStatus === 'downgraded'
        ? 'text-status-downgraded'
        : 'text-status-alert';

  if (usagePct === undefined) {
    return {
      label: `${scopeLabel} ${u.effectiveStatus === 'blocked' ? 'at' : 'near'} cap`,
      toneClass,
    };
  }
  return {
    label: `${scopeLabel} at ${Math.floor(usagePct)}%`,
    toneClass,
  };
}

export function buildAncestorAllowedModels(
  primaryOrg: OrgNode | null,
  businessUnits: readonly BusinessUnitNode[],
  allTeams: readonly FlatTeam[],
  scopeType: ScopeType,
  buId?: string,
  teamId?: string,
): Array<{ scopeLabel: string; allowedModels: string[] }> {
  const ancestors: Array<{ scopeLabel: string; allowedModels: string[] }> = [];
  if (!primaryOrg || scopeType === 'org') return ancestors;

  const orgAllowed = primaryOrg.policy.allowedModelIds;
  if (Array.isArray(orgAllowed) && orgAllowed.length > 0) {
    ancestors.push({
      scopeLabel: `Organization (${primaryOrg.name})`,
      allowedModels: orgAllowed,
    });
  }
  if (scopeType === 'bu') return ancestors;

  const parentBu = buId ? businessUnits.find((b) => b.buId === buId) : undefined;
  const buAllowed = parentBu?.policy.allowedModelIds;
  if (parentBu && Array.isArray(buAllowed) && buAllowed.length > 0) {
    ancestors.push({
      scopeLabel: `Business unit (${parentBu.name})`,
      allowedModels: buAllowed,
    });
  }
  if (scopeType === 'team') return ancestors;

  const parentTeam = teamId ? allTeams.find((t) => t.teamId === teamId) : undefined;
  const teamAllowed = parentTeam?.policy.allowedModelIds;
  if (parentTeam && Array.isArray(teamAllowed) && teamAllowed.length > 0) {
    ancestors.push({
      scopeLabel: `Team (${parentTeam.name})`,
      allowedModels: teamAllowed,
    });
  }
  return ancestors;
}

export function readExpandedUnitsStorage(): string[] | null {
  try {
    const raw = window.sessionStorage.getItem(EXPANDED_UNITS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return null;
  }
}

export function writeExpandedUnitsStorage(ids: Iterable<string>): void {
  try {
    window.sessionStorage.setItem(EXPANDED_UNITS_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}
