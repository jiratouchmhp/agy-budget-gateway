import { addDaysToDateKey, computeUsageCost, type ScopeType } from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../../db/repository.js';
import type { AppServices } from '../../routes/context.js';
import { deriveNameFromEmail, resolveModelDisplayName, type InboxSharedContext } from './context.js';

export async function fetchScopeUsageBuckets(
  services: AppServices,
  ctx: InboxSharedContext,
  scopeType: ScopeType,
  scopeId: string,
  sinceIso: string,
): Promise<UsageAnalyticsBucketRow[]> {
  const filter = {
    sinceIso,
    ...(scopeType === 'org' ? { orgId: scopeId } : {}),
    ...(scopeType === 'bu' ? { buId: scopeId } : {}),
    ...(scopeType === 'team' ? { teamId: scopeId } : {}),
    ...(scopeType === 'user' ? { userId: scopeId } : {}),
  };
  return services.bqTelemetry.isFinOpsEnabled
    ? services.bqTelemetry.getUsageAnalyticsBuckets(filter, ctx.timeZone)
    : services.repo.getUsageAnalyticsBuckets(filter, ctx.timeZone);
}

export function buildDailySeries(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  days: number,
): Array<{ date: string; usd: number }> {
  const spendByDate = new Map<string, number>();
  for (const b of buckets) {
    const usd = computeUsageCost(b, ctx.modelById).totalUsd;
    spendByDate.set(b.usageDate, (spendByDate.get(b.usageDate) ?? 0) + usd);
  }
  const startDate = addDaysToDateKey(ctx.todayKey, -(days - 1));
  const series: Array<{ date: string; usd: number }> = [];
  for (let i = 0; i < days; i += 1) {
    const date = addDaysToDateKey(startDate, i);
    series.push({
      date,
      usd: Number((spendByDate.get(date) ?? 0).toFixed(2)),
    });
  }
  return series;
}

export function buildModelBreakdown(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  minDateKey?: string,
  limit = 6,
): Array<{ label: string; usd: number }> {
  const byModel = new Map<string, number>();
  for (const b of buckets) {
    if (minDateKey && b.usageDate < minDateKey) continue;
    const cost = computeUsageCost(b, ctx.modelById);
    if (cost.totalUsd <= 0) continue;
    const label = resolveModelDisplayName(cost.resolvedModel, ctx.modelById);
    byModel.set(label, (byModel.get(label) ?? 0) + cost.totalUsd);
  }
  const sorted = Array.from(byModel.entries())
    .map(([label, usd]) => ({ label, usd: Number(usd.toFixed(2)) }))
    .filter((entry) => entry.usd > 0)
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  if (sorted.length <= limit) return sorted;
  const top = sorted.slice(0, limit - 1);
  const restUsd = sorted.slice(limit - 1).reduce((s, e) => s + e.usd, 0);
  top.push({ label: 'Other models', usd: Number(restUsd.toFixed(2)) });
  return top;
}

export function buildTopSpendersBreakdown(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  minDateKey?: string,
  limit = 6,
): Array<{ label: string; usd: number }> {
  const byUser = new Map<string, { label: string; usd: number }>();
  for (const b of buckets) {
    if (minDateKey && b.usageDate < minDateKey) continue;
    const usd = computeUsageCost(b, ctx.modelById).totalUsd;
    if (usd <= 0) continue;
    const key = b.userId || b.userEmail.toLowerCase();
    const user = ctx.userById.get(b.userId) ?? ctx.userByEmail.get(b.userEmail.toLowerCase());
    const label = user?.displayName ?? (b.userEmail ? deriveNameFromEmail(b.userEmail) : key);
    const prev = byUser.get(key);
    if (prev) {
      prev.usd += usd;
    } else {
      byUser.set(key, { label, usd });
    }
  }
  return Array.from(byUser.values())
    .map((entry) => ({ label: entry.label, usd: Number(entry.usd.toFixed(2)) }))
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label))
    .slice(0, limit);
}
