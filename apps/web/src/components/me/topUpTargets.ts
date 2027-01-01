import type { ScopeType, TopUpTargetPeriod } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import type { TopUpDrawerTarget, TopUpScopeOption } from '../topup/types';
import {
  inferTeamConstraintState,
  readPortalTeams,
  readSharedPoolNotice,
  type PortalTeamOption,
} from './myLimits';

export interface DailyAwareTopUpScopeOption extends TopUpScopeOption {
  dailySpendUsd?: number;
  dailyLimitUsd?: number | null;
  targetPeriod?: TopUpTargetPeriod;
}

export interface DailyAwareTopUpDrawerTarget extends TopUpDrawerTarget {
  dailySpendUsd?: number;
  dailyLimitUsd?: number | null;
  targetPeriod?: TopUpTargetPeriod;
  isOrgAdmin?: boolean;
  availableScopes?: DailyAwareTopUpScopeOption[];
}

function toTeamScopeOption(
  me: PortalMeResponse,
  option: PortalTeamOption,
): DailyAwareTopUpScopeOption {
  const isPrimary = option.teamId === me.team.teamId;
  const redacted = Boolean(option.redacted ?? (isPrimary ? me.team.redacted : false));
  const inferred = inferTeamConstraintState(option);
  return {
    scopeType: 'team',
    scopeId: option.teamId,
    scopeName: option.teamName || (isPrimary ? me.team.name : option.teamId),
    targetPeriod: 'monthly',
    ...(redacted
      ? {}
      : {
          ...(typeof option.monthlySpentUsd === 'number'
            ? { monthlySpendUsd: option.monthlySpentUsd }
            : isPrimary
              ? { monthlySpendUsd: me.team.monthlySpendUsd }
              : {}),
          ...(typeof option.monthlyLimitUsd === 'number'
            ? { effectiveLimitUsd: option.monthlyLimitUsd }
            : isPrimary
              ? { effectiveLimitUsd: me.team.effectiveLimitUsd }
              : {}),
          monthlyUncapped: Boolean(
            option.monthlyUncapped ?? (isPrimary ? me.team.monthlyUncapped : false),
          ),
        }),
    status: option.status ?? inferred ?? (isPrimary ? me.team.status : 'healthy'),
  };
}

/** True when the company-wide shared budget pool is exhausted and blocking requests. */
export function isOrgBudgetExhausted(me: PortalMeResponse): boolean {
  const notice = readSharedPoolNotice(me);
  return (notice?.scope === 'org' && notice.state === 'blocked') || me.org?.status === 'blocked';
}

/**
 * Budgets a person can request more budget for.
 * Under normal conditions, only their personal daily allowance is exposed so Team/BU pools stay private.
 * Only when a Team or BU shared pool actively constrains them (or a specific project team is selected
 * from a request link) is that scope included, with dollar figures omitted whenever redacted.
 * When the company-wide budget is exhausted, the business unit scope is never pushed in its place.
 */
export function myTopUpScopes(
  me: PortalMeResponse,
  options?: { preferredTeamId?: string | null },
): DailyAwareTopUpScopeOption[] {
  const { user, team, bu } = me;
  const scopes: DailyAwareTopUpScopeOption[] = [
    {
      scopeType: 'user',
      scopeId: user.userId,
      scopeName: user.displayName || user.email,
      dailySpendUsd: user.dailySpendUsd,
      dailyLimitUsd: user.dailyLimitUsd ?? null,
      targetPeriod: 'daily',
      monthlySpendUsd: user.monthlySpendUsd,
      effectiveLimitUsd: user.effectiveLimitUsd,
      monthlyUncapped: Boolean(user.monthlyUncapped ?? user.policy?.monthlyUncapped),
      activeTopupUsd: user.activeTopupUsd ?? 0,
      status: user.effectiveStatus ?? user.status,
    },
  ];

  const preferredTeamId = options?.preferredTeamId?.trim() || '';
  const notice = readSharedPoolNotice(me, preferredTeamId || undefined);
  const allTeams = readPortalTeams(me);
  const seenTeamIds = new Set<string>();

  const pushTeamById = (teamId: string, fallbackName?: string | null) => {
    const cleanId = teamId.trim();
    if (!cleanId || seenTeamIds.has(cleanId)) return;
    const match = allTeams.find((t) => t.teamId === cleanId);
    if (match) {
      seenTeamIds.add(cleanId);
      scopes.push(toTeamScopeOption(me, match));
      return;
    }
    if (cleanId === team.teamId) {
      seenTeamIds.add(cleanId);
      scopes.push({
        scopeType: 'team',
        scopeId: team.teamId,
        scopeName: team.name,
        targetPeriod: 'monthly',
        ...(team.redacted
          ? {}
          : {
              monthlySpendUsd: team.monthlySpendUsd,
              effectiveLimitUsd: team.effectiveLimitUsd,
              monthlyUncapped: Boolean(team.monthlyUncapped),
            }),
        status: team.status,
      });
      return;
    }
    if (fallbackName?.trim()) {
      seenTeamIds.add(cleanId);
      scopes.push({
        scopeType: 'team',
        scopeId: cleanId,
        scopeName: fallbackName.trim(),
        targetPeriod: 'monthly',
        status: notice?.state === 'blocked' ? 'blocked' : 'downgraded',
      });
    }
  };

  if (preferredTeamId) {
    const isKnownMemberTeam =
      preferredTeamId === team.teamId || allTeams.some((t) => t.teamId === preferredTeamId);
    if (isKnownMemberTeam) {
      pushTeamById(preferredTeamId);
    }
  }

  if (notice?.scope === 'team') {
    const noticeTeamId = (notice.teamId ?? notice.scopeId ?? '').trim() || team.teamId;
    const noticeTeamName = notice.teamName ?? notice.scopeName ?? (noticeTeamId === team.teamId ? team.name : noticeTeamId);
    pushTeamById(noticeTeamId, noticeTeamName);
  }

  // Include any constrained primary or secondary project team the developer belongs to.
  if (notice?.scope !== 'org') {
    for (const candidate of allTeams) {
      if (inferTeamConstraintState(candidate)) {
        pushTeamById(candidate.teamId);
      }
    }
  }

  if (notice?.scope === 'bu') {
    scopes.push({
      scopeType: 'bu',
      scopeId: bu.buId,
      scopeName: bu.name,
      targetPeriod: 'monthly',
      ...(bu.redacted
        ? {}
        : {
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: Boolean(bu.monthlyUncapped),
          }),
      status: bu.status,
    });
  }

  return scopes;
}

/** Opens the drawer on one of those budgets, passing daily allowance fields and org-admin capability. */
export function myTopUpTarget(
  me: PortalMeResponse,
  kind: ScopeType,
  options?: { isOrgAdmin?: boolean; scopeId?: string | null },
): DailyAwareTopUpDrawerTarget {
  const requestedScopeId = options?.scopeId?.trim() || undefined;
  const preferredTeamId = kind === 'team' ? requestedScopeId : undefined;
  const scopes = myTopUpScopes(me, { preferredTeamId });
  const chosen =
    (requestedScopeId
      ? scopes.find((s) => s.scopeType === kind && s.scopeId === requestedScopeId)
      : undefined) ??
    scopes.find((s) => s.scopeType === kind) ??
    scopes[0];
  return {
    mode: 'request',
    scopeType: chosen.scopeType,
    scopeId: chosen.scopeId,
    scopeName: chosen.scopeName,
    dailySpendUsd: chosen.dailySpendUsd,
    dailyLimitUsd: chosen.dailyLimitUsd,
    targetPeriod: chosen.targetPeriod ?? (chosen.scopeType === 'user' ? 'daily' : 'monthly'),
    monthlySpendUsd: chosen.monthlySpendUsd,
    effectiveLimitUsd: chosen.effectiveLimitUsd,
    monthlyUncapped: chosen.monthlyUncapped,
    activeTopupUsd: chosen.activeTopupUsd,
    status: chosen.status,
    isOrgAdmin: options?.isOrgAdmin ?? me.user.role === 'org_admin',
    requesterUserId: me.user.userId,
    availableScopes: scopes,
  };
}

/** The budget that holds this person back, so the button asks for the right one. */
export function limitingBudget(me: PortalMeResponse, preferredTeamId?: string | null): ScopeType {
  if (isOrgBudgetExhausted(me)) return 'org';
  const { user } = me;
  const cleanPreferred = preferredTeamId?.trim() || '';
  const notice = readSharedPoolNotice(me, cleanPreferred || undefined);
  const dailyBlocked =
    user.dailyLimitUsd !== null &&
    user.dailyLimitUsd !== undefined &&
    (user.dailyLimitUsd <= 0 || (user.dailyUtilizationPct ?? 0) >= (user.policy?.hardStopPct ?? 100));
  const dailyConstrained =
    dailyBlocked ||
    (user.dailyLimitUsd !== null &&
      user.dailyLimitUsd !== undefined &&
      (user.dailyUtilizationPct ?? 0) >= (user.policy?.downgradePct ?? 90));
  const userBlocked = dailyBlocked || user.status === 'blocked';

  if (!userBlocked && notice?.state === 'blocked') {
    return notice.scope;
  }
  if (dailyConstrained || user.status === 'blocked' || user.status === 'downgraded') return 'user';
  if (notice?.scope === 'org') return 'org';
  if (notice?.scope === 'team') return 'team';
  if (notice?.scope === 'bu') return 'bu';

  const teams = readPortalTeams(me);
  if (cleanPreferred && (cleanPreferred === me.team.teamId || teams.some((t) => t.teamId === cleanPreferred))) {
    return 'team';
  }
  if (teams.some((t) => inferTeamConstraintState(t) !== null)) {
    return 'team';
  }
  return 'user';
}

/**
 * Links from the command line, the editor extension and the "over budget" answer:
 * `/me?action=topup&scope=team`, `/me?action=topup&scopeType=team&scopeId=<id>`,
 * and the older `#topup?scope=team`. Returns the budget to open, or null when the address asks for nothing.
 */
export function topUpFromAddress(
  params: { action?: string; scope?: string; scopeType?: string; scopeId?: string; teamId?: string },
  hash: string,
): { kind: ScopeType; scopeId?: string; fromHash: boolean } | null {
  const [path, query] = hash.replace(/^#\/?/, '').trim().split('?');
  const fromHash = path.toLowerCase() === 'topup';
  if (params.action?.toLowerCase() !== 'topup' && !fromHash) return null;
  const hashParams = new URLSearchParams(query ?? '');
  const scope = (
    params.scope ||
    params.scopeType ||
    hashParams.get('scope') ||
    hashParams.get('scopeType') ||
    (params.teamId || hashParams.get('teamId') ? 'team' : '')
  )
    .trim()
    .toLowerCase();
  const scopeId =
    (
      params.scopeId ||
      params.teamId ||
      hashParams.get('scopeId') ||
      hashParams.get('teamId') ||
      ''
    ).trim() || undefined;
  if (scope === 'team' || scope === 'team_monthly') return { kind: 'team', scopeId, fromHash };
  if (scope === 'bu' || scope === 'bu_monthly') return { kind: 'bu', scopeId, fromHash };
  if (scope === 'org' || scope === 'org_monthly') return { kind: 'org', scopeId, fromHash };
  return { kind: 'user', scopeId, fromHash };
}
