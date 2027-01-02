import {
  type InboxCloseRoutineResponse,
  describeSecurityFinding,
  type BudgetAlertEvent,
  type InboxItem,
  type ScopeType,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import {
  canAcknowledgeBudgetAlerts,
  canResolveSpendAnomalies,
  canTriageSecurityFindings,
  hydrateUsersIntoContext,
  InboxHttpError,
  isScopeVisibleToUser,
  loadSharedContext,
  policyScopeFromEnforcement,
  resolveScopeDisplayName,
  resolveUserForAlert,
  type InboxCloseOptions,
  type InboxCloseResult,
} from './context.js';

import { fetchMergedMonthAlerts, listPendingUserRequestIds } from './budgets.js';

import {
  loadSecurityFindingGroups,
  isRoutineGroup,
  markFindingsResolved,
  parseSecurityItemSubId,
} from './security.js';

function sortInboxItems(items: InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => {
    const urgentDiff = Number(b.urgent) - Number(a.urgent);
    if (urgentDiff !== 0) return urgentDiff;
    const timeDiff = Date.parse(b.openedAt) - Date.parse(a.openedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export async function closeInboxItem(
  services: AppServices,
  id: string,
  options: InboxCloseOptions,
): Promise<InboxCloseResult> {
  const trimmed = id.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) {
    throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
  }
  const prefix = trimmed.slice(0, colonIdx);
  const subId = trimmed.slice(colonIdx + 1);
  if (!subId) {
    throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
  }

  if (prefix === 'request') {
    throw new InboxHttpError(
      400,
      'USE_TOPUP_DECIDE',
      'Use the budget request decision endpoint to approve or decline requests.',
    );
  }
  if (prefix === 'access') {
    throw new InboxHttpError(
      400,
      'NOT_CLOSABLE_IN_INBOX',
      'Access items are completed on their own page.',
    );
  }

  const ctx = await loadSharedContext(services, options.now ?? new Date());
  const note = options.note?.trim() || null;

  if (prefix === 'budget') {
    if (!canAcknowledgeBudgetAlerts(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot acknowledge budget alerts.',
      );
    }

    const [merged, pendingUserIds] = await Promise.all([
      fetchMergedMonthAlerts(services, ctx, options.authUser),
      listPendingUserRequestIds(services),
    ]);

    let matchingAll: BudgetAlertEvent[] = [];
    let matchingOpen: BudgetAlertEvent[] = [];
    let auditBuId: string | null =
      options.authUser?.role === 'bu_admin' ? options.authUser.buId : null;
    let summaryTarget = trimmed;

    if (subId === 'people') {
      const isEligibleUserAlert = (a: BudgetAlertEvent): boolean => {
        if (policyScopeFromEnforcement(a.scopeType) !== 'user') return false;
        const resolved = resolveUserForAlert(ctx, a);
        const uid = resolved?.userId ?? a.scopeId;
        return !pendingUserIds.has(uid) && !pendingUserIds.has(a.scopeId);
      };
      matchingAll = merged.all.filter(isEligibleUserAlert);
      matchingOpen = merged.open.filter(isEligibleUserAlert);
      summaryTarget = 'grouped personal budget alerts';
    } else {
      const idx = subId.indexOf(':');
      if (idx <= 0) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }
      const scopeType = subId.slice(0, idx) as ScopeType;
      const scopeId = subId.slice(idx + 1);
      if (!['org', 'bu', 'team', 'user'].includes(scopeType) || !scopeId) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }
      if (!isScopeVisibleToUser(ctx, scopeType, scopeId, options.authUser)) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }

      const matchesTarget = (a: BudgetAlertEvent): boolean => {
        const aScope = policyScopeFromEnforcement(a.scopeType);
        if (aScope !== scopeType) return false;
        if (scopeType === 'user') {
          const resolved = resolveUserForAlert(ctx, a);
          return a.scopeId === scopeId || resolved?.userId === scopeId;
        }
        return a.scopeId === scopeId;
      };
      matchingAll = merged.all.filter(matchesTarget);
      matchingOpen = merged.open.filter(matchesTarget);
      if (scopeType === 'bu') auditBuId = scopeId;
      else if (scopeType === 'team') auditBuId = ctx.teamBuById.get(scopeId) ?? auditBuId;
      else if (scopeType === 'user') auditBuId = ctx.userById.get(scopeId)?.buId ?? auditBuId;
      summaryTarget = resolveScopeDisplayName(ctx, scopeType, scopeId);
    }

    if (matchingAll.length === 0) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
    }

    const openIds = Array.from(new Set(matchingOpen.map((a) => a.alertId)));
    if (openIds.length === 0) {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const redisIdsToAck = openIds.filter((alertId) => merged.redisAlertIds.has(alertId));
    await Promise.all([
      services.repo.acknowledgeBudgetAlertsByIds(openIds),
      Promise.all(redisIdsToAck.map((alertId) => services.budgetEngine.acknowledgeRedisAlert(alertId))),
    ]);

    return {
      response: { ok: true, id: trimmed, closed: openIds.length },
      audit: {
        targetType: 'budget_alert_group',
        targetId: trimmed,
        buId: auditBuId,
        summary: `Acknowledged ${openIds.length} budget alert${openIds.length === 1 ? '' : 's'} for ${summaryTarget}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          note,
          closed: openIds.length,
          alertIds: openIds,
        },
      },
    };
  }

  if (prefix === 'spend') {
    if (!canResolveSpendAnomalies(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot resolve spend anomalies.',
      );
    }

    const anomaly = await services.repo.getFinOpsAnomalyById(subId);
    if (anomaly?.scopeType === 'user') {
      await hydrateUsersIntoContext(services, ctx, { userIds: [anomaly.scopeId] });
    }
    if (!anomaly || !isScopeVisibleToUser(ctx, anomaly.scopeType, anomaly.scopeId, options.authUser)) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Spend item not found');
    }

    if (anomaly.status !== 'open') {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const nextStatus = options.action === 'acknowledge' ? 'acked' : 'resolved';
    await services.repo.updateFinOpsAnomalyStatus(
      anomaly.anomalyId,
      nextStatus,
      options.actorEmail,
    );

    const auditBuId =
      anomaly.scopeType === 'bu'
        ? anomaly.scopeId
        : anomaly.scopeType === 'team'
          ? (ctx.teamBuById.get(anomaly.scopeId) ?? null)
          : anomaly.scopeType === 'user'
            ? (ctx.userById.get(anomaly.scopeId)?.buId ?? null)
            : null;

    return {
      response: { ok: true, id: trimmed, closed: 1 },
      audit: {
        targetType: 'finops_anomaly',
        targetId: anomaly.anomalyId,
        buId: auditBuId,
        summary: `Marked unusual spend for ${anomaly.scopeName || anomaly.scopeId} as ${nextStatus}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          previousStatus: anomaly.status,
          status: nextStatus,
          note,
          closed: 1,
        },
      },
    };
  }

  if (prefix === 'security') {
    if (!canTriageSecurityFindings(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot resolve security findings.',
      );
    }

    const parsed = parseSecurityItemSubId(subId);
    if (!parsed) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Security finding group not found');
    }

    const groups = await loadSecurityFindingGroups(services, ctx, options.authUser, {
      userEmail: parsed.userEmail,
      findingCode: parsed.findingCode,
      includeClosed: true,
    });
    const group = groups[0];
    if (!group || group.allAuditIds.length === 0) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Security finding group not found');
    }

    const openAuditIds = Array.from(new Set(group.openRecords.map((r) => r.auditId)));
    if (openAuditIds.length === 0) {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const resolutionNote =
      note ?? (options.action === 'acknowledge' ? 'Acknowledged from Inbox' : 'Resolved from Inbox');
    await markFindingsResolved(services, openAuditIds, resolutionNote, options.actorEmail);

    const desc = describeSecurityFinding(group.findingCode);
    return {
      response: { ok: true, id: trimmed, closed: openAuditIds.length },
      audit: {
        targetType: 'soc_audit_group',
        targetId: trimmed,
        buId: group.buId || null,
        summary: `Resolved ${openAuditIds.length} ${desc.shortLabel.toLowerCase()} finding${openAuditIds.length === 1 ? '' : 's'} for ${group.userEmail}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          note,
          closed: openAuditIds.length,
          auditIds: openAuditIds,
        },
      },
    };
  }

  throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
}

/** Closes all routine findings the person could see on their list, and nothing else. Safe to repeat. */
export async function closeRoutineFindings(
  services: AppServices,
  options: { authUser?: User; actorEmail: string; seenAt: string; note?: string; now?: Date },
): Promise<{ response: InboxCloseRoutineResponse; audit?: InboxCloseResult['audit'] }> {
  if (!canTriageSecurityFindings(options.authUser)) {
    throw new InboxHttpError(403, 'FORBIDDEN_ROLE', 'Your role cannot resolve security findings.');
  }
  const ctx = await loadSharedContext(services, options.now ?? new Date());
  const rawSeenMs = Date.parse(options.seenAt);
  const nowMs = ctx.now.getTime();
  const seenMs = Number.isFinite(rawSeenMs) ? Math.min(rawSeenMs, nowMs) : nowMs;
  const groups = (await loadSecurityFindingGroups(services, ctx, options.authUser))
    .filter(isRoutineGroup)
    .map((g) => ({
      ...g,
      openRecords: g.openRecords.filter((r) => Date.parse(r.eventTs) <= seenMs),
    }))
    .filter((g) => g.openRecords.length > 0);
  const auditIds = Array.from(new Set(groups.flatMap((g) => g.openRecords.map((r) => r.auditId))));
  if (auditIds.length === 0) return { response: { ok: true, items: 0, closed: 0 } };

  const note = options.note?.trim() || null;
  await markFindingsResolved(services, auditIds, note ?? 'Closed with other routine findings', options.actorEmail);

  const byType: Record<string, number> = {};
  for (const g of groups) {
    const label = describeSecurityFinding(g.findingCode).shortLabel;
    byType[label] = (byType[label] ?? 0) + g.openRecords.length;
  }
  return {
    response: { ok: true, items: groups.length, closed: auditIds.length },
    audit: {
      targetType: 'soc_audit_group',
      targetId: 'security:routine',
      buId: options.authUser?.role === 'bu_admin' ? options.authUser.buId : null,
      summary: `Closed ${groups.length} routine finding${groups.length === 1 ? '' : 's'} (${auditIds.length} prompt${auditIds.length === 1 ? '' : 's'}) together${note ? ` (${note})` : ''}`,
      after: { note, closed: auditIds.length, byType, inboxItemIds: groups.map((g) => g.id), auditIds },
    },
  };
}

export interface InboxCloseAllSpendResponse {
  ok: true;
  closed: number;
}

/**
 * Resolves all currently open spend anomaly items visible to the caller.
 * Restricted to `org_admin` (org-wide or optional `buId`) and `bu_admin` (own business unit only).
 */
export async function closeAllSpend(
  services: AppServices,
  options: { authUser?: User; actorEmail: string; buId?: string; note?: string },
): Promise<{ response: InboxCloseAllSpendResponse; audit?: InboxCloseResult['audit'] }> {
  if (!canResolveSpendAnomalies(options.authUser)) {
    throw new InboxHttpError(
      403,
      'FORBIDDEN_ROLE',
      'Only organization or business unit administrators can close all spend items.',
    );
  }

  let targetBuId: string | undefined;
  if (options.authUser?.role === 'bu_admin') {
    if (options.buId && options.buId !== options.authUser.buId) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_BU_SCOPE',
        'Business unit administrators can only close spend items in their own business unit.',
      );
    }
    targetBuId = options.authUser.buId;
  } else if (options.buId) {
    targetBuId = options.buId;
  }

  const note = options.note?.trim() || null;
  const closed = await services.repo.closeAllOpenAnomalies({
    ...(targetBuId !== undefined ? { buId: targetBuId } : {}),
    closedBy: options.actorEmail,
    reason: note ?? 'closed_all_from_inbox',
  });
  if (closed === 0) {
    return { response: { ok: true, closed: 0 } };
  }

  return {
    response: { ok: true, closed },
    audit: {
      targetType: 'finops_anomaly_group',
      targetId: targetBuId ? `spend:bu:${targetBuId}` : 'spend:all',
      buId: targetBuId ?? null,
      summary: `Closed ${closed} open spend ${closed === 1 ? 'item' : 'items'}${note ? ` (${note})` : ''}`,
      after: { closed, buId: targetBuId ?? null, note },
    },
  };
}
