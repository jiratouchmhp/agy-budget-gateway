import type { PortalMeResponse } from '../../api/client';
import type { TopUpDrawerTarget, TopUpScopeOption } from '../topup/types';
import { readSharedPoolNotice } from './myLimits';

/**
 * Budgets a person can request more budget for.
 * Under normal conditions, only their personal budget is exposed so Team/BU pools stay private.
 * Only when a Team or BU shared pool actively constrains them is that scope included (with
 * dollar figures omitted whenever the server redacted them).
 */
export function myTopUpScopes(me: PortalMeResponse): TopUpScopeOption[] {
  const { user, team, bu } = me;
  const scopes: TopUpScopeOption[] = [
    {
      scopeType: 'user',
      scopeId: user.userId,
      scopeName: user.displayName || user.email,
      monthlySpendUsd: user.monthlySpendUsd,
      effectiveLimitUsd: user.effectiveLimitUsd,
      monthlyUncapped: Boolean(user.monthlyUncapped ?? user.policy?.monthlyUncapped),
      activeTopupUsd: user.activeTopupUsd ?? 0,
      status: user.effectiveStatus ?? user.status,
    },
  ];

  const notice = readSharedPoolNotice(me);
  if (!notice) {
    return scopes;
  }

  if (notice.scope === 'team') {
    scopes.push({
      scopeType: 'team',
      scopeId: team.teamId,
      scopeName: team.name,
      ...(team.redacted
        ? {}
        : {
            monthlySpendUsd: team.monthlySpendUsd,
            effectiveLimitUsd: team.effectiveLimitUsd,
            monthlyUncapped: Boolean(team.monthlyUncapped),
          }),
      status: team.status,
    });
  } else if (notice.scope === 'bu' || notice.scope === 'org') {
    scopes.push({
      scopeType: 'bu',
      scopeId: bu.buId,
      scopeName: bu.name,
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

/** Opens the drawer on one of those budgets. */
export function myTopUpTarget(me: PortalMeResponse, kind: TopUpScopeOption['scopeType']): TopUpDrawerTarget {
  const scopes = myTopUpScopes(me);
  const { scopeType, scopeId, scopeName } = scopes.find((s) => s.scopeType === kind) ?? scopes[0];
  return { mode: 'request', scopeType, scopeId, scopeName, requesterUserId: me.user.userId, availableScopes: scopes };
}

/** The budget that holds this person back, so the button asks for the right one. */
export function limitingBudget(me: PortalMeResponse): TopUpScopeOption['scopeType'] {
  const { user } = me;
  if (user.status === 'blocked' || user.status === 'downgraded') return 'user';
  const notice = readSharedPoolNotice(me);
  if (notice?.scope === 'team') return 'team';
  if (notice?.scope === 'bu' || notice?.scope === 'org') return 'bu';
  return 'user';
}

/**
 * Links from the command line, the editor extension and the "over budget" answer: `/me?action=topup&scope=team`,
 * and the older `#topup?scope=team`. Returns the budget to open, or null when the address asks for nothing.
 */
export function topUpFromAddress(
  params: { action?: string; scope?: string },
  hash: string,
): { kind: TopUpScopeOption['scopeType']; fromHash: boolean } | null {
  const [path, query] = hash.replace(/^#\/?/, '').trim().split('?');
  const fromHash = path.toLowerCase() === 'topup';
  if (params.action?.toLowerCase() !== 'topup' && !fromHash) return null;
  const scope = (params.scope || new URLSearchParams(query ?? '').get('scope') || '').trim().toLowerCase();
  if (scope === 'team' || scope === 'team_monthly') return { kind: 'team', fromHash };
  if (['bu', 'bu_monthly', 'org', 'org_monthly'].includes(scope)) return { kind: 'bu', fromHash };
  return { kind: 'user', fromHash };
}
