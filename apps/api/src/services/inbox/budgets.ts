import {
  addDaysToDateKey,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  FORECAST_HISTORY_DAYS,
  forecastMonthEnd,
  getBillingMonthBounds,
  type BudgetAlertEvent,
  type InboxAction,
  type InboxFact,
  type InboxItem,
  type InboxItemDetail,
  type InboxRecord,
  type ScopeType,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import { getLocalMidnightIsoInTz } from '../budgetEngine.js';
import {
  alertActionRank,
  canAcknowledgeBudgetAlerts,
  canSeeRequests,
  deriveNameFromEmail,
  describeAlertActionShort,
  fmtMoney,
  formatDayMonth,
  getScopeLiveMonthlySpendUsd,
  hydrateUsersIntoContext,
  isScopeVisibleToUser,
  MAX_DETAIL_RECORDS,
  MAX_INDIVIDUAL_PEOPLE_ALERTS,
  policyScopeFromEnforcement,
  resolveModelDisplayName,
  resolveScopeDisplayName,
  resolveUserForAlert,
  type InboxSharedContext,
} from './context.js';
import {
  buildDailySeries,
  buildModelBreakdown,
  buildTopSpendersBreakdown,
  fetchScopeUsageBuckets,
} from './usage.js';

interface MergedMonthAlerts {
  all: BudgetAlertEvent[];
  open: BudgetAlertEvent[];
  redisAlertIds: Set<string>;
}

export async function fetchMergedMonthAlerts(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
  options: { includeAcknowledged?: boolean } = {},
): Promise<MergedMonthAlerts> {
  const acknowledged = options.includeAcknowledged === false ? false : undefined;
  const [sharedSqlRes, userSqlRes, redisAlertsRaw] = await Promise.all([
    services.repo.listBudgetAlerts({
      sinceIso: ctx.monthStartIso,
      scopeTypes: ['org', 'bu', 'team'],
      acknowledged,
      limit: 5_000,
    }),
    services.repo.listBudgetAlerts({
      sinceIso: ctx.monthStartIso,
      scopeTypes: ['user'],
      acknowledged,
      limit: 5_000,
    }),
    services.budgetEngine.listRecentRedisAlerts(200),
  ]);

  const monthStartMs = Date.parse(ctx.monthStartIso);
  const redisAlerts = redisAlertsRaw.filter((a) => {
    const ts = Date.parse(a.eventTs);
    return !Number.isFinite(monthStartMs) || (Number.isFinite(ts) && ts >= monthStartMs);
  });
  const redisAlertIds = new Set(redisAlerts.map((a) => a.alertId));

  const mergedById = new Map<string, BudgetAlertEvent>();
  for (const a of sharedSqlRes.alerts) {
    mergedById.set(a.alertId, a);
  }
  for (const a of userSqlRes.alerts) {
    mergedById.set(a.alertId, a);
  }
  const missingOpenRedisAlerts =
    options.includeAcknowledged === false
      ? redisAlerts.filter((a) => !a.acknowledged && !mergedById.has(a.alertId))
      : [];
  const sqlAcknowledgedIds = new Set<string>();
  if (missingOpenRedisAlerts.length > 0) {
    const missingIds = new Set(missingOpenRedisAlerts.map((a) => a.alertId));
    const missingScopeTypes = Array.from(new Set(missingOpenRedisAlerts.map((a) => a.scopeType)));
    const missingTimestamps = missingOpenRedisAlerts
      .map((a) => Date.parse(a.eventTs))
      .filter((ms) => Number.isFinite(ms));
    const minRedisMs = missingTimestamps.length > 0 ? Math.min(...missingTimestamps) : Number.NaN;
    // Pad slightly backward to tolerate sub-second formatting differences in SQLite TEXT timestamps.
    const ackSinceMs =
      Number.isFinite(minRedisMs) && Number.isFinite(monthStartMs)
        ? Math.max(monthStartMs, minRedisMs - 60_000)
        : Number.isFinite(monthStartMs)
          ? monthStartMs
          : Number.NaN;
    const ackSinceIso = Number.isFinite(ackSinceMs)
      ? new Date(ackSinceMs).toISOString()
      : ctx.monthStartIso;
    const pageSize = 5_000;
    let offset = 0;
    while (sqlAcknowledgedIds.size < missingIds.size) {
      const ackRes = await services.repo.listBudgetAlerts({
        sinceIso: ackSinceIso,
        scopeTypes: missingScopeTypes,
        acknowledged: true,
        limit: pageSize,
        offset,
      });
      for (const a of ackRes.alerts) {
        if (missingIds.has(a.alertId)) {
          sqlAcknowledgedIds.add(a.alertId);
        }
      }
      offset += ackRes.alerts.length;
      if (ackRes.alerts.length < pageSize || offset >= ackRes.total) break;
    }
  }
  for (const a of redisAlerts) {
    const existing = mergedById.get(a.alertId);
    if (!existing) {
      if (
        options.includeAcknowledged === false &&
        (a.acknowledged || sqlAcknowledgedIds.has(a.alertId))
      ) {
        continue;
      }
      mergedById.set(a.alertId, a);
    } else if (a.acknowledged && !existing.acknowledged) {
      mergedById.set(a.alertId, { ...existing, acknowledged: true });
    }
  }

  const rawMerged = Array.from(mergedById.values());
  await hydrateUsersIntoContext(services, ctx, {
    userIds: rawMerged
      .filter((a) => policyScopeFromEnforcement(a.scopeType) === 'user')
      .map((a) => a.scopeId),
    emails: rawMerged.map((a) => a.userEmail ?? '').filter(Boolean),
  });

  const all = rawMerged.filter((a) => {
    const scope = policyScopeFromEnforcement(a.scopeType);
    return isScopeVisibleToUser(ctx, scope, a.scopeId, authUser, a.userEmail);
  });
  all.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
  const open = all.filter((a) => !a.acknowledged);
  return { all, open, redisAlertIds };
}

function pickRepresentativeAlert(alerts: readonly BudgetAlertEvent[]): BudgetAlertEvent {
  return [...alerts].sort((a, b) => {
    const pctDiff = b.thresholdPct - a.thresholdPct;
    if (pctDiff !== 0) return pctDiff;
    const actDiff = alertActionRank(b.actionTaken) - alertActionRank(a.actionTaken);
    if (actDiff !== 0) return actDiff;
    return Date.parse(b.eventTs) - Date.parse(a.eventTs);
  })[0];
}

export function newestTimestamp(values: readonly string[]): string {
  let best = values[0] ?? new Date().toISOString();
  let bestMs = Date.parse(best);
  for (const v of values) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      best = v;
      bestMs = ms;
    }
  }
  return best;
}

interface GroupedBudgetAlertBucket {
  id: string;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  representative: BudgetAlertEvent;
  alerts: BudgetAlertEvent[];
  openedAt: string;
}

function buildBudgetGroups(
  ctx: InboxSharedContext,
  openAlerts: readonly BudgetAlertEvent[],
  pendingUserRequestIds: ReadonlySet<string>,
): {
  nonUserGroups: GroupedBudgetAlertBucket[];
  userGroups: GroupedBudgetAlertBucket[];
} {
  const nonUserMap = new Map<string, BudgetAlertEvent[]>();
  const userMap = new Map<string, BudgetAlertEvent[]>();

  for (const alert of openAlerts) {
    const scope = policyScopeFromEnforcement(alert.scopeType);
    if (scope === 'user') {
      const matchedUser = resolveUserForAlert(ctx, alert);
      const userId = matchedUser?.userId ?? alert.scopeId;
      if (pendingUserRequestIds.has(userId) || pendingUserRequestIds.has(alert.scopeId)) {
        continue;
      }
      const list = userMap.get(userId) ?? [];
      list.push(alert);
      userMap.set(userId, list);
    } else {
      const key = `${scope}:${alert.scopeId}`;
      const list = nonUserMap.get(key) ?? [];
      list.push(alert);
      nonUserMap.set(key, list);
    }
  }

  const nonUserGroups: GroupedBudgetAlertBucket[] = [];
  for (const [key, alerts] of nonUserMap.entries()) {
    const [scopeType, ...rest] = key.split(':');
    const scopeId = rest.join(':');
    const typedScope = scopeType as ScopeType;
    const representative = pickRepresentativeAlert(alerts);
    nonUserGroups.push({
      id: `budget:${typedScope}:${scopeId}`,
      scopeType: typedScope,
      scopeId,
      scopeName: resolveScopeDisplayName(ctx, typedScope, scopeId, representative.scopeName),
      representative,
      alerts,
      openedAt: newestTimestamp(alerts.map((a) => a.eventTs)),
    });
  }

  const userGroups: GroupedBudgetAlertBucket[] = [];
  for (const [userId, alerts] of userMap.entries()) {
    const representative = pickRepresentativeAlert(alerts);
    userGroups.push({
      id: `budget:user:${userId}`,
      scopeType: 'user',
      scopeId: userId,
      scopeName: resolveScopeDisplayName(ctx, 'user', userId, representative.scopeName),
      representative,
      alerts,
      openedAt: newestTimestamp(alerts.map((a) => a.eventTs)),
    });
  }

  return { nonUserGroups, userGroups };
}

function buildSingleBudgetInboxItem(
  ctx: InboxSharedContext,
  group: GroupedBudgetAlertBucket,
  authUser?: User,
): InboxItem {
  const rep = group.representative;
  const spentStr = fmtMoney(ctx.opsSettings, rep.spendUsd);
  const limitStr = fmtMoney(ctx.opsSettings, rep.effectiveLimitUsd);
  const isDaily = rep.scopeType === 'user_daily';
  const urgent = rep.actionTaken === 'BLOCK' || rep.thresholdPct >= 100;

  const title = isDaily
    ? `${group.scopeName} reached ${rep.thresholdPct}% of daily limit`
    : `${group.scopeName} reached ${rep.thresholdPct}% of limit`;

  const baseSpend =
    rep.effectiveLimitUsd > 0 ? `${spentStr} of ${limitStr}` : `${spentStr} spent`;
  const statusSuffix =
    rep.actionTaken === 'BLOCK'
      ? ' · Limit reached'
      : rep.actionTaken === 'DOWNGRADE'
        ? ' · Fallback model active'
        : '';

  const isAuditor = authUser?.role === 'security_auditor';
  const user = group.scopeType === 'user' ? ctx.userById.get(group.scopeId) : undefined;
  const openPath = isAuditor
    ? '/audit/alerts'
    : group.scopeType === 'user'
      ? `/budgets/users?q=${encodeURIComponent(user?.email || group.scopeName)}`
      : '/budgets';
  const openLabel = isAuditor
    ? 'Open alerts'
    : group.scopeType === 'user'
      ? 'Open in User caps'
      : 'Open budgets';

  const actions: InboxAction[] = canAcknowledgeBudgetAlerts(authUser)
    ? ['acknowledge', 'open']
    : ['open'];

  return {
    id: group.id,
    kind: 'budget',
    title,
    detail: `${baseSpend}${statusSuffix}`,
    urgent,
    scopeType: group.scopeType,
    scopeId: group.scopeId,
    scopeName: group.scopeName,
    amountUsd: rep.spendUsd,
    openedAt: group.openedAt,
    count: group.alerts.length,
    actions,
    note: null,
    openPath,
    openLabel,
  };
}

function buildGroupedPeopleBudgetItem(
  ctx: InboxSharedContext,
  userGroups: readonly GroupedBudgetAlertBucket[],
  authUser?: User,
): InboxItem {
  const stoppedCount = userGroups.filter(
    (g) => g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100,
  ).length;
  const downgradedCount = userGroups.filter(
    (g) =>
      !(g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100) &&
      g.representative.actionTaken === 'DOWNGRADE',
  ).length;
  const notifyCount = userGroups.length - stoppedCount - downgradedCount;
  const totalAlerts = userGroups.reduce((sum, g) => sum + g.alerts.length, 0);

  const parts: string[] = [];
  if (stoppedCount > 0) parts.push(`${stoppedCount} at limit`);
  if (downgradedCount > 0) parts.push(`${downgradedCount} on fallback model`);
  if (notifyCount > 0 && parts.length < 2) parts.push(`${notifyCount} near limit`);
  const detail = parts.join(', ') || `${userGroups.length} users near personal limit`;

  const isAuditor = authUser?.role === 'security_auditor';
  const actions: InboxAction[] = canAcknowledgeBudgetAlerts(authUser)
    ? ['acknowledge', 'open']
    : ['open'];

  return {
    id: 'budget:people',
    kind: 'budget',
    title: `${userGroups.length} users reached a budget threshold`,
    detail,
    urgent: stoppedCount > 0,
    scopeType: null,
    scopeId: null,
    scopeName: null,
    amountUsd: null,
    openedAt: newestTimestamp(userGroups.map((g) => g.openedAt)),
    count: totalAlerts,
    actions,
    note: null,
    openPath: isAuditor ? '/audit/alerts' : '/budgets/users?status=near_cap',
    openLabel: isAuditor ? 'Open alerts' : 'Open people',
  };
}

export async function listPendingUserRequestIds(services: AppServices): Promise<Set<string>> {
  try {
    const pending = await services.repo.listTopUpRequests({
      status: 'pending',
      scopeType: 'user',
      limit: 500,
    });
    return new Set(pending.map((r) => r.scopeId));
  } catch {
    return new Set();
  }
}

export async function listBudgetItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const [merged, pendingUserIds] = await Promise.all([
    fetchMergedMonthAlerts(services, ctx, authUser, { includeAcknowledged: false }),
    canSeeRequests(authUser)
      ? listPendingUserRequestIds(services)
      : Promise.resolve(new Set<string>()),
  ]);
  const { nonUserGroups, userGroups } = buildBudgetGroups(ctx, merged.open, pendingUserIds);

  const items: InboxItem[] = nonUserGroups.map((g) => buildSingleBudgetInboxItem(ctx, g, authUser));
  if (userGroups.length > MAX_INDIVIDUAL_PEOPLE_ALERTS) {
    items.push(buildGroupedPeopleBudgetItem(ctx, userGroups, authUser));
  } else {
    for (const g of userGroups) {
      items.push(buildSingleBudgetInboxItem(ctx, g, authUser));
    }
  }
  return items;
}

export async function getBudgetItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  const [merged, pendingUserIds] = await Promise.all([
    fetchMergedMonthAlerts(services, ctx, authUser, { includeAcknowledged: false }),
    canSeeRequests(authUser)
      ? listPendingUserRequestIds(services)
      : Promise.resolve(new Set<string>()),
  ]);
  const { nonUserGroups, userGroups } = buildBudgetGroups(ctx, merged.open, pendingUserIds);

  if (subId === 'people') {
    if (userGroups.length === 0) return null;
    const item = buildGroupedPeopleBudgetItem(ctx, userGroups, authUser);
    const stoppedCount = userGroups.filter(
      (g) => g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100,
    ).length;
    const downgradedCount = userGroups.filter(
      (g) =>
        !(g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100) &&
        g.representative.actionTaken === 'DOWNGRADE',
    ).length;
    const notifyCount = userGroups.length - stoppedCount - downgradedCount;
    const facts: InboxFact[] = [
      { label: 'Users affected', value: String(userGroups.length) },
    ];
    if (stoppedCount > 0) facts.push({ label: 'Limit reached', value: String(stoppedCount) });
    if (downgradedCount > 0) {
      facts.push({ label: 'Fallback model active', value: String(downgradedCount) });
    }
    if (notifyCount > 0) facts.push({ label: 'Near limit', value: String(notifyCount) });
    facts.push({ label: 'Open alerts this month', value: String(item.count) });

    const breakdown = [...userGroups]
      .sort((a, b) => b.representative.spendUsd - a.representative.spendUsd)
      .slice(0, 10)
      .map((g) => ({
        label: g.scopeName,
        usd: Number(g.representative.spendUsd.toFixed(2)),
      }));

    const records: InboxRecord[] = userGroups
      .flatMap((g) =>
        g.alerts.map((a) => {
          const user = ctx.userById.get(g.scopeId);
          const teamName = user ? (ctx.teamById.get(user.teamId)?.name ?? 'No team') : 'No team';
          return {
            at: a.eventTs,
            who: g.scopeName,
            what: `Reached ${a.thresholdPct}% (${fmtMoney(ctx.opsSettings, a.spendUsd)} of ${fmtMoney(ctx.opsSettings, a.effectiveLimitUsd)})`,
            where: teamName,
          };
        }),
      )
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, MAX_DETAIL_RECORDS);

    return {
      item,
      headline: item.title,
      quote: null,
      facts,
      daily: [],
      dailyTitle: null,
      breakdown,
      breakdownTitle: 'Highest spenders in this group',
      effects: [],
      effectsTitle: null,
      records,
      maxApproveUsd: null,
      picture: { type: 'people', stopped: stoppedCount, cheaper: downgradedCount, warned: notifyCount },
    };
  }

  const colonIdx = subId.indexOf(':');
  if (colonIdx <= 0) return null;
  const scopeType = subId.slice(0, colonIdx) as ScopeType;
  const scopeId = subId.slice(colonIdx + 1);
  if (!['org', 'bu', 'team', 'user'].includes(scopeType) || !scopeId) return null;
  if (!isScopeVisibleToUser(ctx, scopeType, scopeId, authUser)) return null;

  let group: GroupedBudgetAlertBucket | undefined;
  if (scopeType === 'user') {
    group = userGroups.find((g) => g.scopeId === scopeId);
    // Also allow opening a direct email link for a person who has an open alert even if they have a pending request
    if (!group) {
      const directAlerts = merged.open.filter((a) => {
        if (policyScopeFromEnforcement(a.scopeType) !== 'user') return false;
        const resolved = resolveUserForAlert(ctx, a);
        return (resolved?.userId ?? a.scopeId) === scopeId || a.scopeId === scopeId;
      });
      if (directAlerts.length > 0) {
        const rep = pickRepresentativeAlert(directAlerts);
        group = {
          id: `budget:user:${scopeId}`,
          scopeType: 'user',
          scopeId,
          scopeName: resolveScopeDisplayName(ctx, 'user', scopeId, rep.scopeName),
          representative: rep,
          alerts: directAlerts,
          openedAt: newestTimestamp(directAlerts.map((a) => a.eventTs)),
        };
      }
    }
  } else {
    group = nonUserGroups.find((g) => g.scopeType === scopeType && g.scopeId === scopeId);
  }
  if (!group) return null;

  const item = buildSingleBudgetInboxItem(ctx, group, authUser);
  const rep = group.representative;
  const monthBounds = getBillingMonthBounds(ctx.billingMonth, ctx.billingCycleStartDay);
  const forecastStartDate = addDaysToDateKey(ctx.todayKey, -FORECAST_HISTORY_DAYS);
  const earliestDate =
    forecastStartDate < monthBounds.startDate ? forecastStartDate : monthBounds.startDate;
  const earliestIso = getLocalMidnightIsoInTz(earliestDate, ctx.timeZone);

  const [policy, liveSpend, buckets] = await Promise.all([
    services.repo.getBudgetPolicy(scopeType, scopeId),
    getScopeLiveMonthlySpendUsd(services, ctx, scopeType, scopeId),
    fetchScopeUsageBuckets(services, ctx, scopeType, scopeId, earliestIso),
  ]);

  const effectiveCapUsd =
    policy && !policy.monthlyUncapped
      ? computeEffectiveLimitUsd(policy, ctx.now)
      : rep.effectiveLimitUsd > 0
        ? rep.effectiveLimitUsd
        : null;
  const spentUsd = Math.max(liveSpend.monthlyUsd, rep.spendUsd);
  const utilPct =
    effectiveCapUsd && effectiveCapUsd > 0
      ? computeUtilizationPct(spentUsd, effectiveCapUsd, false)
      : rep.actualPct;

  const dailyAll = buildDailySeries(buckets, ctx, FORECAST_HISTORY_DAYS + 1);
  const forecast = forecastMonthEnd({
    dailySpend: dailyAll.map((d) => ({ date: d.date, spendUsd: d.usd })),
    todayKey: ctx.todayKey,
    monthStartDate: monthBounds.startDate,
    nextMonthStartDate: monthBounds.nextStartDate,
    monthToDateUsd: spentUsd,
    monthlyCapUsd: effectiveCapUsd,
    downgradePct: policy?.downgradePct ?? 90,
    hardStopPct: policy?.hardStopPct ?? 100,
  });

  let paceText: string;
  if (effectiveCapUsd !== null && spentUsd >= effectiveCapUsd) {
    paceText = 'Already at limit';
  } else if (forecast.projectedHardStopDate) {
    paceText = `Projected to reach limit on ${formatDayMonth(forecast.projectedHardStopDate, ctx.timeZone)}`;
  } else if (forecast.projectedDowngradeDate) {
    paceText = `Projected to reach fallback threshold on ${formatDayMonth(forecast.projectedDowngradeDate, ctx.timeZone)}`;
  } else {
    paceText = 'On track to stay within limit this month';
  }

  const facts: InboxFact[] = [
    {
      label: rep.scopeType === 'user_daily' ? 'Daily limit' : 'Monthly limit',
      value: effectiveCapUsd !== null ? fmtMoney(ctx.opsSettings, effectiveCapUsd) : 'Uncapped',
    },
    {
      label: 'Spent this month',
      value:
        effectiveCapUsd !== null
          ? `${fmtMoney(ctx.opsSettings, spentUsd)} (${Math.round(utilPct)}%)`
          : fmtMoney(ctx.opsSettings, spentUsd),
    },
    {
      label: 'Projected month-end',
      value: fmtMoney(ctx.opsSettings, forecast.projectedEomUsd),
    },
    {
      label: 'Limit forecast',
      value: paceText,
    },
    {
      label: 'Current effect',
      value: describeAlertActionShort(rep.actionTaken),
    },
  ];

  const daily = dailyAll.slice(-14);
  if (scopeType !== 'user') {
    await hydrateUsersIntoContext(services, ctx, {
      userIds: buckets.map((b) => b.userId),
      emails: buckets.map((b) => b.userEmail),
    });
  }
  const breakdown =
    scopeType === 'user'
      ? buildModelBreakdown(buckets, ctx, monthBounds.startDate, 6)
      : buildTopSpendersBreakdown(buckets, ctx, monthBounds.startDate, 6);
  const breakdownTitle =
    scopeType === 'user' ? 'Spend by model' : 'Top spenders this month';

  const records: InboxRecord[] = [...group.alerts]
    .sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs))
    .slice(0, MAX_DETAIL_RECORDS)
    .map((a) => {
      const actor = a.userEmail
        ? ctx.userByEmail.get(a.userEmail.toLowerCase())?.displayName ?? deriveNameFromEmail(a.userEmail)
        : group!.scopeName;
      return {
        at: a.eventTs,
        who: actor,
        what: `Reached ${a.thresholdPct}% (${describeAlertActionShort(a.actionTaken)})`,
        where: resolveModelDisplayName(a.requestedModel, ctx.modelById),
      };
    });

  const periodWord = rep.scopeType === 'user_daily' ? 'daily' : 'monthly';
  const poss = scopeType === 'user' ? 'their' : 'its';
  const headline = `${group.scopeName} reached ${rep.thresholdPct}% of ${poss} ${periodWord} limit`;

  return {
    item,
    headline,
    quote: null,
    facts,
    daily,
    dailyTitle: 'Last 14 days',
    breakdown,
    breakdownTitle,
    effects: [],
    effectsTitle: null,
    records,
    maxApproveUsd: null,
    picture:
      effectiveCapUsd !== null && effectiveCapUsd > 0
        ? {
            type: 'budget',
            spentUsd,
            capUsd: effectiveCapUsd,
            capAfterUsd: null,
            likelyEndUsd: forecast.projectedEomUsd,
            warnPct: policy?.alertPct1 ?? 70,
            cheaperPct: policy?.downgradePct ?? 90,
            parent: null,
          }
        : null,
  };
}
