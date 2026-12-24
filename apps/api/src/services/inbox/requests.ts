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
  type Team,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import { evaluateTopUpCanDecide } from '../../routes/topups.js';
import { getLocalMidnightIsoInTz } from '../budgetEngine.js';
import {
  canSeeRequests,
  DAY_MS,
  explainCannotDecide,
  firstNameOf,
  fmtMoney,
  formatDayMonth,
  getScopeLiveMonthlySpendUsd,
  hydrateUsersIntoContext,
  isScopeVisibleToUser,
  resolveScopeDisplayName,
  type InboxSharedContext,
} from './context.js';
import { buildDailySeries, buildModelBreakdown, fetchScopeUsageBuckets } from './usage.js';

interface RequestStatusSnapshot {
  policy: BudgetPolicy | null;
  spendUsd: number;
  dailySpendUsd: number;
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
      const dailyLimit =
        target.scopeType === 'user' && policy?.dailyUsdLimit && policy.dailyUsdLimit > 0
          ? policy.dailyUsdLimit
          : null;
      const dailyUtilPct =
        dailyLimit !== null ? computeUtilizationPct(spend.dailyUsd, dailyLimit, false) : null;
      const hardStopPct = policy?.hardStopPct ?? 100;
      const dailyBlocked = dailyUtilPct !== null && dailyUtilPct >= hardStopPct;
      const status = policy
        ? computeBudgetStatus(utilPct, policy, dailyUtilPct)
        : 'healthy';

      result.set(key, {
        policy,
        spendUsd: spend.monthlyUsd,
        dailySpendUsd: spend.dailyUsd,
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

  const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
  const amountStr = fmtMoney(ctx.opsSettings, req.requestedUsd);
  const title = `${targetName} asks for ${amountStr}`;

  const utilRounded = Math.round(snap?.utilPct ?? 0);
  const isBlocked = snap?.status === 'blocked' || Boolean(snap?.dailyBlocked);
  const isDowngraded = snap?.status === 'downgraded';

  let detail: string;
  if (snap?.dailyBlocked && snap.status !== 'blocked') {
    detail = 'Stopped at the daily cap';
  } else if (isBlocked) {
    detail = `Stopped at ${Math.max(100, utilRounded)}% of the cap`;
  } else if (isDowngraded) {
    detail = `On a cheaper model at ${utilRounded}% of the cap`;
  } else if (!snap?.policy || snap.policy.monthlyUncapped) {
    detail = `${fmtMoney(ctx.opsSettings, snap?.spendUsd ?? 0)} spent this month`;
  } else if (req.scopeType === 'team') {
    detail = `Team at ${utilRounded}% of cap`;
  } else if (req.scopeType === 'bu') {
    detail = `Unit at ${utilRounded}% of cap`;
  } else {
    detail = `At ${utilRounded}% of the cap`;
  }

  const actions: InboxAction[] = evalRes.allowed
    ? ['approve', 'decline', 'open']
    : ['open'];
  const note = evalRes.allowed ? null : explainCannotDecide(evalRes.reason, req, ctx.opsSettings);

  const targetUser = req.scopeType === 'user' ? ctx.userById.get(req.scopeId) : undefined;
  const openPath =
    req.scopeType === 'user'
      ? `/people?q=${encodeURIComponent(targetUser?.email || targetName)}`
      : '/budgets';
  const openLabel = req.scopeType === 'user' ? 'Open person' : 'Open budgets';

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
      count: 1,
      actions,
      note,
      openPath,
      openLabel,
    },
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
      ...raw.map((r) => r.requesterUserId),
      ...raw.filter((r) => r.scopeType === 'user').map((r) => r.scopeId),
    ],
  });
  const visible = raw.filter((r) => isScopeVisibleToUser(ctx, r.scopeType, r.scopeId, authUser));
  if (visible.length === 0) return [];
  const snapshots = await computeRequestStatusSnapshots(services, ctx, visible);
  return visible.map((r) => buildRequestItem(ctx, r, snapshots.get(`${r.scopeType}:${r.scopeId}`), authUser).item);
}

export async function getRequestItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  requestId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (!canSeeRequests(authUser)) return null;
  const req = await services.repo.getTopUpRequest(requestId);
  if (!req || req.status !== 'pending') return null;
  await hydrateUsersIntoContext(services, ctx, {
    userIds: [req.requesterUserId, ...(req.scopeType === 'user' ? [req.scopeId] : [])],
  });
  if (!isScopeVisibleToUser(ctx, req.scopeType, req.scopeId, authUser)) return null;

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
  const headline = `${targetName} asks for ${amountStr} for ${req.durationDays} ${dayWord}`;

  const facts: InboxFact[] = [];
  const requester = ctx.userById.get(req.requesterUserId);
  if (req.scopeType !== 'user' || req.requesterUserId !== req.scopeId) {
    facts.push({
      label: 'Asked by',
      value: requester
        ? `${requester.displayName} (${requester.email})`
        : req.requesterName || req.requesterEmail,
    });
  }
  const spendUsd = snap?.spendUsd ?? 0;
  const effLimitUsd = snap?.effLimitUsd ?? 0;
  const uncapped = !snap?.policy || Boolean(snap.policy.monthlyUncapped);
  facts.push({
    label: 'Spent this month',
    value: uncapped
      ? `${fmtMoney(ctx.opsSettings, spendUsd)} (no monthly cap)`
      : `${fmtMoney(ctx.opsSettings, spendUsd)} of ${fmtMoney(ctx.opsSettings, effLimitUsd)} (${Math.round(snap?.utilPct ?? 0)}%)`,
  });

  // Compute "If you approve" effects: cap change, parent room, and whether work resumes
  const untilDate = formatDayMonth(
    new Date(ctx.now.getTime() + req.durationDays * DAY_MS).toISOString(),
    ctx.timeZone,
  );
  const capLabel =
    req.scopeType === 'user'
      ? `Personal cap until ${untilDate}`
      : req.scopeType === 'team'
        ? `Team cap until ${untilDate}`
        : `Unit cap until ${untilDate}`;

  const effects: InboxEffect[] = [
    {
      label: capLabel,
      before: uncapped ? 'No cap' : fmtMoney(ctx.opsSettings, effLimitUsd),
      after: uncapped ? 'No cap' : fmtMoney(ctx.opsSettings, effLimitUsd + req.requestedUsd),
    },
  ];

  // Check parent budget room (user -> team & unit, team -> unit, bu -> org)
  const parentChain: Array<{ scopeType: ScopeType; scopeId: string; name: string }> = [];
  if (req.scopeType === 'user') {
    const user = ctx.userById.get(req.scopeId);
    if (user) {
      const team = ctx.teamById.get(user.teamId);
      if (team) parentChain.push({ scopeType: 'team', scopeId: team.teamId, name: team.name });
      const bu = ctx.buById.get(user.buId);
      if (bu) parentChain.push({ scopeType: 'bu', scopeId: bu.buId, name: bu.name });
    }
  } else if (req.scopeType === 'team') {
    const team = ctx.teamById.get(req.scopeId);
    const bu = team ? ctx.buById.get(team.buId) : undefined;
    if (bu) parentChain.push({ scopeType: 'bu', scopeId: bu.buId, name: bu.name });
  } else if (req.scopeType === 'bu') {
    const bu = ctx.buById.get(req.scopeId);
    const org = bu ? ctx.orgById.get(bu.orgId) : undefined;
    if (org) parentChain.push({ scopeType: 'org', scopeId: org.orgId, name: org.name });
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

    if (!addedRoomEffect || roomLeft < req.requestedUsd) {
      addedRoomEffect = true;
      parentPicture = {
        scopeType: parent.scopeType,
        name: parent.name,
        spentUsd: parentSpend.monthlyUsd,
        capUsd: parentLimit,
        addUsd: req.requestedUsd,
      };
      let afterText: string;
      if (roomLeft <= 0) {
        afterText = `No room left — ${parent.name} is already at its ${fmtMoney(ctx.opsSettings, parentLimit)} cap`;
      } else if (roomLeft < req.requestedUsd) {
        afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)} (less than the ${amountStr} asked for)`;
      } else {
        afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)}`;
      }
      effects.push({
        label: `Room left in the ${parent.name} budget`,
        before: null,
        after: afterText,
      });
    }
  }

  // Work resumes on
  const newCap = effLimitUsd + req.requestedUsd;
  const newUtil = uncapped ? 0 : computeUtilizationPct(spendUsd, newCap, false);
  const hardStopPct = snap?.policy?.hardStopPct ?? 100;
  const downgradePct = snap?.policy?.downgradePct ?? 90;

  let resumesText: string;
  if (blockedParentName) {
    resumesText = `Still stopped until the ${blockedParentName} budget is raised`;
  } else if (!uncapped && newUtil >= hardStopPct) {
    resumesText = 'Still stopped at the cap — this amount does not cover spend so far';
  } else if (!uncapped && newUtil >= downgradePct && ctx.opsSettings.autoDowngradeEnabled) {
    resumesText = 'A cheaper model until spend drops below the switch threshold';
  } else if (downgradedParentName && ctx.opsSettings.autoDowngradeEnabled) {
    resumesText = `A cheaper model while ${downgradedParentName} is near its cap`;
  } else if (req.scopeType === 'user') {
    resumesText = `the model ${firstNameOf(targetName)} asked for`;
  } else if (req.scopeType === 'team') {
    resumesText = 'the models the team asks for';
  } else {
    resumesText = 'the models the unit asks for';
  }

  effects.push({
    label: 'Work resumes on',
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
    breakdownTitle: 'Where it went this month',
    effects,
    effectsTitle: 'If you approve',
    records: [],
    maxApproveUsd,
    picture:
      uncapped || newCap <= 0
        ? null
        : {
            type: 'budget',
            spentUsd: spendUsd,
            capUsd: effLimitUsd,
            capAfterUsd: newCap,
            likelyEndUsd: null,
            warnPct: snap?.policy?.alertPct1 ?? 70,
            cheaperPct: downgradePct,
            parent: parentPicture,
          },
  };
}
