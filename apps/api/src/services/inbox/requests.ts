import {
  addDaysToDateKey,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  getBillingMonthBounds,
  type BudgetPolicy,
  type InboxAction,
  type InboxEffect,
  type InboxFact,
  type InboxItem,
  type InboxItemDetail,
  type InboxPicture,
  type ScopeType,
  type TopUpRequest,
  type TopUpTargetPeriod,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import { evaluateTopUpCanDecide } from '../../routes/topups.js';
import {
  computeDailyActiveTopup,
  computeDailyTopUpExpiresAt,
  getLocalMidnightIsoInTz,
} from '../budgetEngine.js';
import {
  canSeeRequests,
  DAY_MS,
  explainCannotDecide,
  fmtMoney,
  formatDateTimeShort,
  formatDayMonth,
  getScopeLiveMonthlySpendUsd,
  hydrateUsersIntoContext,
  isScopeVisibleToUser,
  resolveScopeDisplayName,
  type InboxSharedContext,
} from './context.js';
import { buildDailySeries, buildModelBreakdown, fetchScopeUsageBuckets } from './usage.js';

export type RequestInboxItemDetail = InboxItemDetail & {
  requesterCount?: number;
  monthlyCeilingUsd?: number;
  baseMonthlyCeilingUsd?: number;
  activeMonthlyTopupUsd?: number;
  monthlySpentUsd?: number;
  monthlyRemainingAfterApprovalUsd?: number;
  blockedByMonthlyCeiling?: boolean;
  id?: string;
  kind?: 'request';
  decided?: boolean;
  status?: TopUpRequest['status'];
  approverName?: string | null;
  approverEmail?: string | null;
  decidedAt?: string | null;
  decisionNote?: string | null;
  approvedUsd?: number | null;
  requestedUsd?: number;
  scopeType?: TopUpRequest['scopeType'];
  scopeId?: string;
  scopeName?: string;
};

interface RequestStatusSnapshot {
  policy: BudgetPolicy | null;
  spendUsd: number;
  dailySpendUsd: number;
  dailyLimitUsd: number | null;
  effLimitUsd: number;
  utilPct: number;
  dailyUtilPct: number | null;
  status: ReturnType<typeof computeBudgetStatus>;
  dailyBlocked: boolean;
}

async function computeRequestStatusSnapshots(
  services: AppServices,
  ctx: InboxSharedContext,
  requests: readonly TopUpRequest[],
): Promise<Map<string, RequestStatusSnapshot>> {
  const result = new Map<string, RequestStatusSnapshot>();
  if (requests.length === 0) return result;

  const uniqueTargets = new Map<string, { scopeType: TopUpRequest['scopeType']; scopeId: string }>();
  const buIds: string[] = [];
  const teamIds: string[] = [];
  const userIds: string[] = [];
  for (const r of requests) {
    const key = `${r.scopeType}:${r.scopeId}`;
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { scopeType: r.scopeType, scopeId: r.scopeId });
      if (r.scopeType === 'bu') buIds.push(r.scopeId);
      else if (r.scopeType === 'team') teamIds.push(r.scopeId);
      else userIds.push(r.scopeId);
    }
  }

  const [redisSnap, bqSummary] = await Promise.all([
    services.budgetEngine.getLiveRedisSpendSnapshot({ orgIds: [], buIds, teamIds, userIds }, ctx.now),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getScopeSpendSummary({ monthStartIso: ctx.monthStartIso, dayStartIso: ctx.dayStartIso })
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  await Promise.all(
    Array.from(uniqueTargets.entries()).map(async ([key, target]) => {
      const [policy, spend] = await Promise.all([
        services.repo.getBudgetPolicy(target.scopeType, target.scopeId),
        getScopeLiveMonthlySpendUsd(
          services,
          ctx,
          target.scopeType,
          target.scopeId,
          redisSnap,
          bqSummary,
        ),
      ]);
      const effLimitUsd = policy ? computeEffectiveLimitUsd(policy, ctx.now) : 0;
      const monthlyUncapped = policy ? Boolean(policy.monthlyUncapped) : true;
      const utilPct = policy
        ? computeUtilizationPct(spend.monthlyUsd, effLimitUsd, monthlyUncapped)
        : 0;
      const hasDailyLimit =
        target.scopeType === 'user' &&
        policy?.dailyUsdLimit !== null &&
        policy?.dailyUsdLimit !== undefined &&
        Number.isFinite(policy.dailyUsdLimit) &&
        policy.dailyUsdLimit >= 0;
      const dailyActiveTopupUsd =
        hasDailyLimit && policy
          ? computeDailyActiveTopup(policy, ctx.now.getTime()).sumUsd
          : 0;
      const dailyLimitUsd = hasDailyLimit
        ? Number((policy!.dailyUsdLimit! + dailyActiveTopupUsd).toFixed(4))
        : null;
      const dailyUtilPct =
        dailyLimitUsd !== null ? computeUtilizationPct(spend.dailyUsd, dailyLimitUsd, false) : null;
      const hardStopPct = policy?.hardStopPct ?? 100;
      const dailyBlocked = dailyUtilPct !== null && dailyUtilPct >= hardStopPct;
      const status = policy
        ? computeBudgetStatus(utilPct, policy, dailyUtilPct)
        : 'healthy';

      result.set(key, {
        policy,
        spendUsd: spend.monthlyUsd,
        dailySpendUsd: spend.dailyUsd,
        dailyLimitUsd,
        effLimitUsd,
        utilPct,
        dailyUtilPct,
        status,
        dailyBlocked,
      });
    }),
  );

  return result;
}

function isUserDailyRequest(
  req: Pick<TopUpRequest, 'scopeType' | 'targetPeriod'>,
  snap: RequestStatusSnapshot | undefined,
): boolean {
  if (req.scopeType !== 'user') return false;
  const period: TopUpTargetPeriod = req.targetPeriod ?? 'daily';
  return period === 'daily' || !snap?.policy || Boolean(snap.policy.monthlyUncapped);
}

function buildRequestItem(
  ctx: InboxSharedContext,
  req: TopUpRequest,
  snap: RequestStatusSnapshot | undefined,
  authUser?: User,
): { item: InboxItem; maxApproveUsd: number | null } {
  const evalRes = evaluateTopUpCanDecide(req, {
    authUser,
    opsSettings: ctx.opsSettings,
    userById: ctx.userById,
    teamBuById: ctx.teamBuById,
  });

  const requester = req.requesterUserId ? ctx.userById.get(req.requesterUserId) : undefined;
  const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
  const amountStr = fmtMoney(ctx.opsSettings, req.requestedUsd);
  const targetPeriod: TopUpTargetPeriod =
    req.targetPeriod ?? (req.scopeType === 'user' ? 'daily' : 'monthly');
  const isUserDaily = isUserDailyRequest(req, snap);
  const title = isUserDaily
    ? `${targetName} requested +${amountStr}/day`
    : `${targetName} requested ${amountStr}`;

  const utilRounded = Math.round(snap?.utilPct ?? 0);
  const dailyUtilRounded = Math.round(snap?.dailyUtilPct ?? 0);
  const hardStopPct = snap?.policy?.hardStopPct ?? 100;
  const monthlyBlockedNow =
    Boolean(snap?.policy && !snap.policy.monthlyUncapped) && (snap?.utilPct ?? 0) >= hardStopPct;
  const isBlocked = snap?.status === 'blocked' || Boolean(snap?.dailyBlocked);
  const isDowngraded = snap?.status === 'downgraded';

  let detail: string;
  if (isUserDaily && snap?.dailyLimitUsd !== null && snap?.dailyLimitUsd !== undefined) {
    if (snap.dailyBlocked) {
      detail = `Daily allowance reached (${fmtMoney(ctx.opsSettings, snap.dailySpendUsd)} of ${fmtMoney(ctx.opsSettings, snap.dailyLimitUsd)} today)`;
    } else if (monthlyBlockedNow) {
      detail = `Monthly ceiling reached (${fmtMoney(ctx.opsSettings, snap.spendUsd)} of ${fmtMoney(ctx.opsSettings, snap.effLimitUsd)} this month)`;
    } else if (isDowngraded) {
      detail = `Fallback model active at ${dailyUtilRounded}% of daily allowance`;
    } else {
      detail = `Today: ${fmtMoney(ctx.opsSettings, snap.dailySpendUsd)} of ${fmtMoney(ctx.opsSettings, snap.dailyLimitUsd)}/day`;
    }
  } else if (snap?.dailyBlocked && snap.status !== 'blocked') {
    detail = 'Daily allowance reached';
  } else if (isBlocked) {
    detail = `Limit reached at ${Math.max(100, utilRounded)}%`;
  } else if (isDowngraded) {
    detail = `Fallback model active at ${utilRounded}% of limit`;
  } else if (!snap?.policy || snap.policy.monthlyUncapped) {
    detail = `${fmtMoney(ctx.opsSettings, snap?.spendUsd ?? 0)} spent this month`;
  } else if (req.scopeType === 'team') {
    detail = `Team at ${utilRounded}% of limit`;
  } else if (req.scopeType === 'bu') {
    detail = `Business unit at ${utilRounded}% of limit`;
  } else {
    detail = `At ${utilRounded}% of limit`;
  }

  const actions: InboxAction[] = evalRes.allowed
    ? ['approve', 'decline', 'open']
    : ['open'];
  const note = evalRes.allowed
    ? null
    : explainCannotDecide(evalRes.reason, req, ctx.opsSettings, authUser);
  const canWithdraw = Boolean(
    authUser && req.status === 'pending' && req.requesterUserId === authUser.userId,
  );
  const selfAdminOverride = Boolean(evalRes.selfAdminOverride);

  const targetUser = req.scopeType === 'user' ? ctx.userById.get(req.scopeId) : undefined;
  const openPath =
    req.scopeType === 'user'
      ? `/budgets/users?q=${encodeURIComponent(targetUser?.email || targetName)}`
      : '/budgets';
  const openLabel = req.scopeType === 'user' ? 'Open in User caps' : 'Open budgets';

  const requesterCount = Math.max(1, req.requesterCount ?? 1);
  return {
    item: {
      id: `request:${req.requestId}`,
      kind: 'request',
      title,
      detail,
      urgent: isBlocked,
      scopeType: req.scopeType,
      scopeId: req.scopeId,
      scopeName: targetName,
      amountUsd: req.requestedUsd,
      openedAt: req.createdAt,
      count: requesterCount,
      actions,
      note,
      openPath,
      openLabel,
      canWithdraw,
      selfAdminOverride,
      targetPeriod,
      requesterRole: requester?.role ?? null,
      ...( { requesterCount } as Record<string, unknown> ),
    } as InboxItem,
    maxApproveUsd: evalRes.maxApproveUsd,
  };
}

export async function listRequestItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  if (!canSeeRequests(authUser)) return [];
  const raw = await services.repo.listTopUpRequests({ status: 'pending', limit: 500 });
  if (raw.length === 0) return [];
  await hydrateUsersIntoContext(services, ctx, {
    userIds: [
      ...raw
        .map((r) => r.requesterUserId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ...raw.filter((r) => r.scopeType === 'user').map((r) => r.scopeId),
    ],
  });
  const visible = raw.filter((r) => {
    if (!isScopeVisibleToUser(ctx, r.scopeType, r.scopeId, authUser)) return false;
    const requester = r.requesterUserId ? ctx.userById.get(r.requesterUserId) : undefined;
    if (requester && requester.status !== 'active') return false;
    if (r.scopeType === 'user') {
      const targetUser = ctx.userById.get(r.scopeId);
      if (targetUser && targetUser.status !== 'active') return false;
    }
    return true;
  });
  if (visible.length === 0) return [];
  const snapshots = await computeRequestStatusSnapshots(services, ctx, visible);
  return visible.map((r) => buildRequestItem(ctx, r, snapshots.get(`${r.scopeType}:${r.scopeId}`), authUser).item);
}

export async function getRequestItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  requestId: string,
  authUser?: User,
): Promise<RequestInboxItemDetail | null> {
  if (!canSeeRequests(authUser)) return null;
  const req = await services.repo.getTopUpRequest(requestId);
  if (!req) return null;
  await hydrateUsersIntoContext(services, ctx, {
    userIds: [
      ...(req.requesterUserId ? [req.requesterUserId] : []),
      ...(req.scopeType === 'user' ? [req.scopeId] : []),
    ],
    emails: req.approverEmail ? [req.approverEmail] : [],
  });
  if (!isScopeVisibleToUser(ctx, req.scopeType, req.scopeId, authUser)) return null;
  if (req.status !== 'pending') {
    const requester = req.requesterUserId ? ctx.userById.get(req.requesterUserId) : undefined;
    const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
    const requesterCount = Math.max(1, req.requesterCount ?? 1);
    const approverName =
      req.approverName ||
      (req.approverEmail
        ? (ctx.userByEmail.get(req.approverEmail.toLowerCase())?.displayName ?? null)
        : null);
    const approverLabel = approverName || req.approverEmail || 'an approver';
    const decidedWhen = req.decidedAt ? formatDateTimeShort(req.decidedAt, ctx.timeZone) : null;
    const statusLabel =
      req.status === 'approved'
        ? 'Approved'
        : req.status === 'rejected'
          ? 'Declined'
          : 'Expired';
    const decisionSummary =
      req.status === 'expired'
        ? 'This request has expired.'
        : decidedWhen
          ? `${statusLabel} by ${approverLabel} at ${decidedWhen}.`
          : `${statusLabel} by ${approverLabel}.`;
    const facts: InboxFact[] = [
      { label: 'Status', value: statusLabel },
      { label: 'Requested amount', value: fmtMoney(ctx.opsSettings, req.requestedUsd) },
    ];
    if (req.approvedUsd !== null && req.approvedUsd !== undefined) {
      facts.push({ label: 'Approved amount', value: fmtMoney(ctx.opsSettings, req.approvedUsd) });
    }
    if (req.approverEmail || approverName) {
      facts.push({ label: 'Decided by', value: approverLabel });
    }
    if (decidedWhen) {
      facts.push({ label: 'Decided at', value: decidedWhen });
    }
    if (req.decisionNote) {
      facts.push({ label: 'Note', value: req.decisionNote });
    }
    if (requesterCount > 1) {
      facts.push({ label: 'People asking', value: `${requesterCount} people asked` });
    }
    const targetUser = req.scopeType === 'user' ? ctx.userById.get(req.scopeId) : undefined;
    const openPath =
      req.scopeType === 'user'
        ? `/budgets/users?q=${encodeURIComponent(targetUser?.email || targetName)}`
        : '/budgets';
    const openLabel = req.scopeType === 'user' ? 'Open in User caps' : 'Open budgets';
    const targetPeriod: TopUpTargetPeriod =
      req.targetPeriod ?? (req.scopeType === 'user' ? 'daily' : 'monthly');
    return {
      item: {
        id: `request:${req.requestId}`,
        kind: 'request',
        title: `${targetName}: ${statusLabel}`,
        detail: decisionSummary,
        urgent: false,
        scopeType: req.scopeType,
        scopeId: req.scopeId,
        scopeName: targetName,
        amountUsd: req.approvedUsd ?? req.requestedUsd,
        openedAt: req.createdAt,
        count: requesterCount,
        actions: ['open'],
        note: decisionSummary,
        openPath,
        openLabel,
        canWithdraw: false,
        selfAdminOverride: false,
        targetPeriod,
        requesterRole: requester?.role ?? null,
        ...({ requesterCount } as Record<string, unknown>),
      } as InboxItem,
      headline: decisionSummary,
      quote: req.justification,
      facts,
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
      picture: null,
      canWithdraw: false,
      selfAdminOverride: false,
      targetPeriod,
      requesterRole: requester?.role ?? null,
      id: `request:${req.requestId}`,
      kind: 'request',
      decided: true,
      status: req.status,
      approverName,
      approverEmail: req.approverEmail ?? null,
      decidedAt: req.decidedAt ?? null,
      decisionNote: req.decisionNote ?? null,
      approvedUsd: req.approvedUsd ?? null,
      requestedUsd: req.requestedUsd,
      scopeType: req.scopeType,
      scopeId: req.scopeId,
      scopeName: targetName,
      requesterCount,
    };
  }
  const requesterCheck = req.requesterUserId ? ctx.userById.get(req.requesterUserId) : undefined;
  if (requesterCheck && requesterCheck.status !== 'active') return null;
  if (req.scopeType === 'user') {
    const targetCheck = ctx.userById.get(req.scopeId);
    if (targetCheck && targetCheck.status !== 'active') return null;
  }

  const snapshots = await computeRequestStatusSnapshots(services, ctx, [req]);
  const snap = snapshots.get(`${req.scopeType}:${req.scopeId}`);
  const { item, maxApproveUsd } = buildRequestItem(ctx, req, snap, authUser);

  const monthBounds = getBillingMonthBounds(ctx.billingMonth, ctx.billingCycleStartDay);
  const fourteenDaysAgoDate = addDaysToDateKey(ctx.todayKey, -13);
  const earliestDate =
    fourteenDaysAgoDate < monthBounds.startDate ? fourteenDaysAgoDate : monthBounds.startDate;
  const earliestIso = getLocalMidnightIsoInTz(earliestDate, ctx.timeZone);
  const buckets = await fetchScopeUsageBuckets(
    services,
    ctx,
    req.scopeType,
    req.scopeId,
    earliestIso,
  );
  const daily = buildDailySeries(buckets, ctx, 14);
  const breakdown = buildModelBreakdown(buckets, ctx, monthBounds.startDate, 6);

  const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
  const amountStr = fmtMoney(ctx.opsSettings, req.requestedUsd);
  const dayWord = req.durationDays === 1 ? 'day' : 'days';
  const isUserDaily = isUserDailyRequest(req, snap);
  const headline = isUserDaily
    ? `${targetName} requested +${amountStr}/day for ${req.durationDays} ${dayWord}`
    : `${targetName} requested ${amountStr} for ${req.durationDays} ${dayWord}`;

  const facts: InboxFact[] = [];
  const requester = req.requesterUserId ? ctx.userById.get(req.requesterUserId) : undefined;
  const requesterCount = Math.max(1, req.requesterCount ?? 1);
  if (req.scopeType !== 'user' || req.requesterUserId !== req.scopeId) {
    facts.push({
      label: 'Requested by',
      value: requester
        ? `${requester.displayName} (${requester.email})`
        : req.requesterName || req.requesterEmail,
    });
  }
  if (requesterCount > 1) {
    facts.push({
      label: 'People asking',
      value: `${requesterCount} people asked`,
    });
  }
  const spendUsd = snap?.spendUsd ?? 0;
  const dailySpendUsd = snap?.dailySpendUsd ?? 0;
  const dailyLimitUsd = snap?.dailyLimitUsd ?? null;
  const effLimitUsd = snap?.effLimitUsd ?? 0;
  const baseLimitUsd =
    snap?.policy && Number.isFinite(snap.policy.monthlyUsdLimit)
      ? Math.max(0, snap.policy.monthlyUsdLimit)
      : 0;
  const activeMonthlyTopupUsd = Math.max(0, effLimitUsd - baseLimitUsd);
  const uncapped = !snap?.policy || Boolean(snap.policy.monthlyUncapped);
  const hasMonthlyCeiling = req.scopeType === 'user' && !uncapped;
  const newMonthlyCap = Number((effLimitUsd + req.requestedUsd).toFixed(4));
  const monthlyRemainingAfterApprovalUsd = Number(Math.max(0, newMonthlyCap - spendUsd).toFixed(2));
  const hardStopPct = snap?.policy?.hardStopPct ?? 100;
  const downgradePct = snap?.policy?.downgradePct ?? 90;
  const monthlyBlockedNow = hasMonthlyCeiling && (snap?.utilPct ?? 0) >= hardStopPct;

  if (isUserDaily) {
    facts.push({
      label: 'Today',
      value:
        dailyLimitUsd !== null
          ? `${fmtMoney(ctx.opsSettings, dailySpendUsd)} of ${fmtMoney(ctx.opsSettings, dailyLimitUsd)}/day (${Math.round(snap?.dailyUtilPct ?? 0)}%)`
          : fmtMoney(ctx.opsSettings, dailySpendUsd),
    });
    facts.push({
      label: 'Spent this month',
      value: hasMonthlyCeiling
        ? `${fmtMoney(ctx.opsSettings, spendUsd)} of ${fmtMoney(ctx.opsSettings, effLimitUsd)} (${Math.round(snap?.utilPct ?? 0)}%)`
        : fmtMoney(ctx.opsSettings, spendUsd),
    });
  } else {
    facts.push({
      label: 'Spent this month',
      value: uncapped
        ? `${fmtMoney(ctx.opsSettings, spendUsd)} (uncapped)`
        : `${fmtMoney(ctx.opsSettings, spendUsd)} of ${fmtMoney(ctx.opsSettings, effLimitUsd)} (${Math.round(snap?.utilPct ?? 0)}%)`,
    });
  }

  // Compute "If you approve" effects: limit change, parent headroom, and model access after approval
  const targetExpiryIso =
    req.expiresAt && Number.isFinite(Date.parse(req.expiresAt)) && Date.parse(req.expiresAt) > ctx.now.getTime()
      ? req.expiresAt
      : isUserDaily
        ? computeDailyTopUpExpiresAt(ctx.now, req.durationDays, ctx.timeZone)
        : new Date(ctx.now.getTime() + req.durationDays * DAY_MS).toISOString();
  const untilDate = formatDayMonth(targetExpiryIso, ctx.timeZone);
  const effects: InboxEffect[] = isUserDaily
    ? [
        {
          label: `Daily allowance if approved (until ${untilDate})`,
          before:
            dailyLimitUsd !== null
              ? `${fmtMoney(ctx.opsSettings, dailyLimitUsd)}/day`
              : 'No daily cap',
          after:
            dailyLimitUsd !== null
              ? `${fmtMoney(ctx.opsSettings, dailyLimitUsd + req.requestedUsd)}/day`
              : `+${fmtMoney(ctx.opsSettings, req.requestedUsd)}/day`,
        },
      ]
    : [
        {
          label:
            req.scopeType === 'user'
              ? `Personal limit until ${untilDate}`
              : req.scopeType === 'team'
                ? `Team limit until ${untilDate}`
                : `Business unit limit until ${untilDate}`,
          before: uncapped ? 'Uncapped' : fmtMoney(ctx.opsSettings, effLimitUsd),
          after: uncapped ? 'Uncapped' : fmtMoney(ctx.opsSettings, effLimitUsd + req.requestedUsd),
        },
      ];

  if (hasMonthlyCeiling) {
    effects.push({
      label: 'Monthly ceiling',
      before: `This month: ${fmtMoney(ctx.opsSettings, spendUsd)} of ${fmtMoney(ctx.opsSettings, effLimitUsd)}`,
      after: `Can spend at most ${fmtMoney(ctx.opsSettings, monthlyRemainingAfterApprovalUsd)} more this month`,
    });
  }

  // Check parent budget room (user -> team, unit & org; team -> unit & org; bu -> org)
  const parentChain: Array<{ scopeType: ScopeType; scopeId: string; name: string }> = [];
  const seenParents = new Set<string>();
  const pushParent = (scopeType: ScopeType, scopeId: string, name: string) => {
    const key = `${scopeType}:${scopeId}`;
    if (!seenParents.has(key)) {
      seenParents.add(key);
      parentChain.push({ scopeType, scopeId, name });
    }
  };
  let resolvedOrgId: string | null = null;
  if (req.scopeType === 'user') {
    const user = ctx.userById.get(req.scopeId);
    if (user) {
      resolvedOrgId = user.orgId;
      const team = ctx.teamById.get(user.teamId);
      if (team) {
        resolvedOrgId = resolvedOrgId || team.orgId;
        pushParent('team', team.teamId, team.name);
      }
      const bu = ctx.buById.get(user.buId);
      if (bu) {
        resolvedOrgId = resolvedOrgId || bu.orgId;
        pushParent('bu', bu.buId, bu.name);
      }
    }
  } else if (req.scopeType === 'team') {
    const team = ctx.teamById.get(req.scopeId);
    if (team) resolvedOrgId = team.orgId;
    const bu = team ? ctx.buById.get(team.buId) : undefined;
    if (bu) {
      resolvedOrgId = resolvedOrgId || bu.orgId;
      pushParent('bu', bu.buId, bu.name);
    }
  } else if (req.scopeType === 'bu') {
    const bu = ctx.buById.get(req.scopeId);
    if (bu) resolvedOrgId = bu.orgId;
  }
  const orgNode =
    (resolvedOrgId ? ctx.orgById.get(resolvedOrgId) : undefined) ??
    ctx.orgById.values().next().value;
  if (orgNode) {
    pushParent('org', orgNode.orgId, orgNode.name);
  }

  let blockedParentName: string | null = null;
  let downgradedParentName: string | null = null;
  let addedRoomEffect = false;
  let parentPicture: Extract<InboxPicture, { type: 'budget' }>['parent'] = null;

  for (const parent of parentChain) {
    const [parentPolicy, parentSpend] = await Promise.all([
      services.repo.getBudgetPolicy(parent.scopeType, parent.scopeId),
      getScopeLiveMonthlySpendUsd(services, ctx, parent.scopeType, parent.scopeId),
    ]);
    if (!parentPolicy || parentPolicy.monthlyUncapped) continue;
    const parentLimit = computeEffectiveLimitUsd(parentPolicy, ctx.now);
    const parentUtil = computeUtilizationPct(parentSpend.monthlyUsd, parentLimit, false);
    const parentStatus = computeBudgetStatus(parentUtil, parentPolicy);
    const roomLeft = Math.max(0, parentLimit - parentSpend.monthlyUsd);

    if (parentStatus === 'blocked' && !blockedParentName) {
      blockedParentName = parent.name;
    } else if (parentStatus === 'downgraded' && !downgradedParentName) {
      downgradedParentName = parent.name;
    }

    const parentVisible = isScopeVisibleToUser(ctx, parent.scopeType, parent.scopeId, authUser);

    if (!addedRoomEffect || roomLeft < req.requestedUsd) {
      addedRoomEffect = true;
      if (parentVisible) {
        parentPicture = {
          scopeType: parent.scopeType,
          name: parent.name,
          spentUsd: parentSpend.monthlyUsd,
          capUsd: parentLimit,
          addUsd: req.requestedUsd,
        };
        let afterText: string;
        if (roomLeft <= 0) {
          afterText = `Budget exhausted — ${parent.name} has reached its ${fmtMoney(ctx.opsSettings, parentLimit)} limit`;
        } else if (roomLeft < req.requestedUsd) {
          afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)} (less than the ${amountStr} requested)`;
        } else {
          afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)}`;
        }
        effects.push({
          label: `Remaining ${parent.name} budget`,
          before: null,
          after: afterText,
        });
      } else {
        let afterText: string;
        if (roomLeft <= 0) {
          afterText = `Budget exhausted — ${parent.name} has reached its limit`;
        } else if (roomLeft < req.requestedUsd) {
          afterText = `Insufficient remaining room in ${parent.name} budget`;
        } else {
          afterText = 'Budget details restricted to parent-scope administrators';
        }
        effects.push({
          label: `Remaining ${parent.name} budget`,
          before: null,
          after: afterText,
        });
      }
    }
  }

  // Model access after approval (also checks user monthly ceiling because grants add once monthly)
  const newDailyCap =
    dailyLimitUsd !== null ? Number((dailyLimitUsd + req.requestedUsd).toFixed(4)) : null;
  const activeSpentUsd = isUserDaily ? dailySpendUsd : spendUsd;
  const activeCapBeforeUsd = isUserDaily ? (dailyLimitUsd ?? 0) : effLimitUsd;
  const activeCapAfterUsd = isUserDaily ? (newDailyCap ?? 0) : newMonthlyCap;
  const activeIsUncapped = isUserDaily ? dailyLimitUsd === null : uncapped;
  const newUtil = activeIsUncapped
    ? 0
    : computeUtilizationPct(activeSpentUsd, activeCapAfterUsd, false);
  const newMonthlyUtil = hasMonthlyCeiling
    ? computeUtilizationPct(spendUsd, newMonthlyCap, false)
    : 0;
  const monthlyBlockedAfterApproval = hasMonthlyCeiling && newMonthlyUtil >= hardStopPct;
  const monthlyDowngradedAfterApproval =
    hasMonthlyCeiling &&
    !monthlyBlockedAfterApproval &&
    newMonthlyUtil >= downgradePct &&
    ctx.opsSettings.autoDowngradeEnabled;

  let resumesText: string;
  if (blockedParentName) {
    resumesText = `Remains paused until ${blockedParentName} budget is increased`;
  } else if (!activeIsUncapped && newUtil >= hardStopPct) {
    resumesText = 'Remains paused at limit - this amount does not cover current spend';
  } else if (monthlyBlockedAfterApproval) {
    resumesText = `Remains paused at monthly ceiling. Spend this month still exceeds the ${fmtMoney(ctx.opsSettings, newMonthlyCap)} ceiling. Raise the monthly ceiling to resume access.`;
  } else if (
    (!activeIsUncapped && newUtil >= downgradePct && ctx.opsSettings.autoDowngradeEnabled) ||
    monthlyDowngradedAfterApproval
  ) {
    resumesText = 'Fallback model until spend is below the threshold';
  } else if (downgradedParentName && ctx.opsSettings.autoDowngradeEnabled) {
    resumesText = `Fallback model while ${downgradedParentName} is near its limit`;
  } else if (req.scopeType === 'user') {
    resumesText = 'Requested model restored';
  } else if (req.scopeType === 'team') {
    resumesText = 'Team’s requested models restored';
  } else {
    resumesText = 'Business unit’s requested models restored';
  }

  effects.push({
    label: 'Model access after approval',
    before: null,
    after: resumesText,
  });

  return {
    item,
    headline,
    quote: req.justification,
    facts,
    daily,
    dailyTitle: 'Last 14 days',
    breakdown,
    breakdownTitle: 'Spend by model',
    effects,
    effectsTitle: 'If you approve',
    records: [],
    maxApproveUsd,
    canWithdraw: item.canWithdraw,
    selfAdminOverride: item.selfAdminOverride,
    targetPeriod: item.targetPeriod,
    requesterRole: item.requesterRole,
    requesterCount,
    ...(hasMonthlyCeiling
      ? {
          monthlyCeilingUsd: Number(effLimitUsd.toFixed(2)),
          baseMonthlyCeilingUsd: Number(baseLimitUsd.toFixed(2)),
          activeMonthlyTopupUsd: Number(activeMonthlyTopupUsd.toFixed(2)),
          monthlySpentUsd: Number(spendUsd.toFixed(2)),
          monthlyRemainingAfterApprovalUsd,
          blockedByMonthlyCeiling: monthlyBlockedNow,
        }
      : {}),
    picture:
      activeIsUncapped || activeCapAfterUsd <= 0
        ? null
        : {
            type: 'budget',
            period: isUserDaily ? 'daily' : 'monthly',
            periodLabel: isUserDaily ? 'Today' : 'This month',
            spentUsd: activeSpentUsd,
            capUsd: activeCapBeforeUsd,
            capAfterUsd: activeCapAfterUsd,
            likelyEndUsd: null,
            warnPct: snap?.policy?.alertPct1 ?? 70,
            cheaperPct: downgradePct,
            parent: parentPicture,
          },
  };
}
