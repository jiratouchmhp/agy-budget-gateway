import {
  addDaysToDateKey,
  type FinOpsAnomaly,
  type InboxAction,
  type InboxFact,
  type InboxItem,
  type InboxItemDetail,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import { getLocalMidnightIsoInTz } from '../budgetEngine.js';
import {
  canResolveSpendAnomalies,
  fmtMoney,
  formatDateKeyInTz,
  formatDayMonth,
  hydrateUsersIntoContext,
  isScopeVisibleToUser,
  resolveModelDisplayName,
  resolveScopeDisplayName,
  type InboxSharedContext,
} from './context.js';
import {
  buildDailySeries,
  buildModelBreakdown,
  buildTopSpendersBreakdown,
  fetchScopeUsageBuckets,
} from './usage.js';

function parseAnomalyDetail(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return {};
  }
  return {};
}

function buildSpendItem(
  ctx: InboxSharedContext,
  anomaly: FinOpsAnomaly,
  authUser?: User,
): InboxItem {
  const detailObj = parseAnomalyDetail(anomaly.detailJson);
  const dayCount =
    Array.isArray(detailObj.days) && detailObj.days.length > 0 ? detailObj.days.length : 1;
  const scopeName = resolveScopeDisplayName(
    ctx,
    anomaly.scopeType,
    anomaly.scopeId,
    anomaly.scopeName,
  );
  const obsStr = fmtMoney(ctx.opsSettings, anomaly.observedUsd);
  const baseStr = fmtMoney(ctx.opsSettings, anomaly.baselineUsd);
  const ratio = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : 0;

  const isRunaway = anomaly.anomalyType === 'hourly_runaway';
  const title = isRunaway
    ? `${scopeName} spent ${obsStr} in one hour`
    : `${scopeName} spent ${obsStr}`;
  const detail = isRunaway
    ? `Hourly threshold: ${baseStr}`
    : ratio >= 1.2
      ? `${ratio.toFixed(1)}× daily baseline (${baseStr})`
      : `Daily baseline: ${baseStr}`;

  const canResolve = canResolveSpendAnomalies(authUser);
  const actions: InboxAction[] = canResolve ? ['resolve', 'open'] : ['open'];
  const note =
    !canResolve && authUser?.role === 'team_manager'
      ? 'An administrator can mark this resolved'
      : null;

  const isAuditor = authUser?.role === 'security_auditor';
  const openPath = isAuditor
    ? '/costs/requests'
    : `/costs?scopeType=${encodeURIComponent(anomaly.scopeType)}&scopeId=${encodeURIComponent(anomaly.scopeId)}`;

  return {
    id: `spend:${anomaly.anomalyId}`,
    kind: 'spend',
    title,
    detail,
    urgent: anomaly.severity === 'critical' || isRunaway,
    scopeType: anomaly.scopeType,
    scopeId: anomaly.scopeId,
    scopeName,
    amountUsd: anomaly.observedUsd,
    openedAt: anomaly.detectedAt,
    count: dayCount,
    actions,
    note,
    openPath,
    openLabel: isAuditor ? 'Open requests' : 'Open costs',
  };
}

export async function listSpendItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const raw = await services.repo.listFinOpsAnomalies({ status: 'open', limit: 500 });
  await hydrateUsersIntoContext(services, ctx, {
    userIds: raw.filter((a) => a.scopeType === 'user').map((a) => a.scopeId),
  });
  return raw
    .filter((a) => isScopeVisibleToUser(ctx, a.scopeType, a.scopeId, authUser))
    .map((a) => buildSpendItem(ctx, a, authUser));
}

export async function getSpendItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  anomalyId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  const anomaly = await services.repo.getFinOpsAnomalyById(anomalyId);
  if (!anomaly || anomaly.status !== 'open') return null;
  if (anomaly.scopeType === 'user') {
    await hydrateUsersIntoContext(services, ctx, { userIds: [anomaly.scopeId] });
  }
  if (!isScopeVisibleToUser(ctx, anomaly.scopeType, anomaly.scopeId, authUser)) return null;

  const item = buildSpendItem(ctx, anomaly, authUser);

  const detailObj = parseAnomalyDetail(anomaly.detailJson);

  const fourteenDaysAgoDate = addDaysToDateKey(ctx.todayKey, -13);
  const sinceIso = getLocalMidnightIsoInTz(fourteenDaysAgoDate, ctx.timeZone);
  const buckets = await fetchScopeUsageBuckets(
    services,
    ctx,
    anomaly.scopeType,
    anomaly.scopeId,
    sinceIso,
  );
  const daily = buildDailySeries(buckets, ctx, 14);
  const anomalyDateKey =
    typeof detailObj.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(detailObj.date)
      ? detailObj.date
      : formatDateKeyInTz(new Date(anomaly.detectedAt), ctx.timeZone);
  const dayBuckets = buckets.filter((b) => b.usageDate === anomalyDateKey);
  const driverBuckets = dayBuckets.length > 0 ? dayBuckets : buckets;

  const topModels = buildModelBreakdown(driverBuckets, ctx, undefined, 6);
  if (anomaly.scopeType !== 'user') {
    await hydrateUsersIntoContext(services, ctx, {
      userIds: driverBuckets.map((b) => b.userId),
      emails: driverBuckets.map((b) => b.userEmail),
    });
  }
  const topPeople =
    anomaly.scopeType === 'user' ? [] : buildTopSpendersBreakdown(driverBuckets, ctx, undefined, 6);

  let mainDriver = 'No request detail recorded for this window';
  const explicitModel =
    typeof detailObj.requestedModel === 'string' && detailObj.requestedModel.trim()
      ? resolveModelDisplayName(detailObj.requestedModel, ctx.modelById)
      : typeof detailObj.topModel === 'string' && detailObj.topModel.trim()
        ? resolveModelDisplayName(detailObj.topModel, ctx.modelById)
        : null;

  if (anomaly.scopeType !== 'user' && topPeople[0]) {
    const modelPart = topModels[0] ? ` on ${topModels[0].label}` : '';
    mainDriver = `${topPeople[0].label} (${fmtMoney(ctx.opsSettings, topPeople[0].usd)})${modelPart}`;
  } else if (topModels[0]) {
    mainDriver = `${topModels[0].label} (${fmtMoney(ctx.opsSettings, topModels[0].usd)})`;
  } else if (explicitModel && explicitModel !== 'Model not recorded') {
    mainDriver = explicitModel;
  }

  const dayKind = detailObj.dayBucket === 'weekend' ? 'weekend day' : 'weekday';
  const ratio = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : 0;
  const deltaUsd = Math.max(0, anomaly.observedUsd - anomaly.baselineUsd);
  const isRunaway = anomaly.anomalyType === 'hourly_runaway';

  const headline = isRunaway
    ? `${item.scopeName ?? anomaly.scopeId} spent ${fmtMoney(ctx.opsSettings, anomaly.observedUsd)} in one hour`
    : `${item.scopeName ?? anomaly.scopeId} spent ${fmtMoney(ctx.opsSettings, anomaly.observedUsd)} on ${formatDayMonth(anomalyDateKey, ctx.timeZone)}`;

  const facts: InboxFact[] = [
    {
      label: 'Observed',
      value: fmtMoney(ctx.opsSettings, anomaly.observedUsd),
    },
    {
      label: isRunaway ? 'Hourly threshold' : 'Daily baseline',
      value: isRunaway
        ? `${fmtMoney(ctx.opsSettings, anomaly.baselineUsd)} per hour`
        : `${fmtMoney(ctx.opsSettings, anomaly.baselineUsd)} (${dayKind} average)`,
    },
    {
      label: 'Difference',
      value:
        ratio >= 1.1
          ? `${ratio.toFixed(1)}× normal (+${fmtMoney(ctx.opsSettings, deltaUsd)})`
          : `+${fmtMoney(ctx.opsSettings, deltaUsd)}`,
    },
    {
      label: 'Main driver',
      value: mainDriver,
    },
    {
      label: 'Severity',
      value: anomaly.severity === 'critical' ? 'High' : 'Medium',
    },
  ];

  const peakObservedUsd =
    typeof detailObj.peakObservedUsd === 'number' && Number.isFinite(detailObj.peakObservedUsd)
      ? detailObj.peakObservedUsd
      : null;
  if (!isRunaway && peakObservedUsd !== null && peakObservedUsd > anomaly.observedUsd + 0.01) {
    const peakDate =
      typeof detailObj.peakDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(detailObj.peakDate)
        ? detailObj.peakDate
        : null;
    facts.push({
      label: 'Peak spend',
      value: peakDate
        ? `${fmtMoney(ctx.opsSettings, peakObservedUsd)} (${formatDayMonth(peakDate, ctx.timeZone)})`
        : fmtMoney(ctx.opsSettings, peakObservedUsd),
    });
  }
  const dayCount = Array.isArray(detailObj.days) ? detailObj.days.length : 0;
  if (!isRunaway && dayCount > 1) {
    facts.push({
      label: 'Days above normal',
      value: String(dayCount),
    });
  }

  const breakdown = anomaly.scopeType === 'user' ? topModels : topPeople.length > 0 ? topPeople : topModels;
  const breakdownTitle =
    anomaly.scopeType === 'user'
      ? 'Spend by model'
      : topPeople.length > 0
        ? 'Top spenders'
        : 'Spend by model';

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
    records: [],
    maxApproveUsd: null,
    picture: {
      type: 'spike',
      observedUsd: anomaly.observedUsd,
      usualUsd: anomaly.baselineUsd,
      perHour: isRunaway,
    },
  };
}
