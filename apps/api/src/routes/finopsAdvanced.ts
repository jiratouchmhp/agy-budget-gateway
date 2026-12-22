import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateCommitmentPoolInputSchema,
  CreateModelPricingHistoryInputSchema,
  DisplayCurrencySchema,
  ScopeTypeSchema,
  UsageTimeRangeSchema,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeStatisticalForecast,
  computeUtilizationPct,
  getDefaultModelPricing,
  microUsdToUsd,
  resolveModelAlias,
  type AllocationHealth,
  type BillingPeriodClosure,
  type BillingPeriodClosureStatus,
  type BudgetPolicy,
  type CommitmentPool,
  type CommitmentPoolStatus,
  type DisplayCurrency,
  type ModelCatalogEntry,
  type ModelProvider,
  type OpsSettings,
  type ScopeType,
  type StatisticalForecast,
  type UsageTimeRange,
  type User,
  type UserRole,
} from '@agy/shared';
import type { ModelSpendAggregateRow, UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getPeriodKeys,
  getUtcDateKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { fetchUnifiedTelemetry } from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

const RATE_CARD_READ_ROLES: readonly UserRole[] = ['org_admin', 'bu_admin', 'finops_viewer'];
const PERIOD_LOCK_READ_ROLES: readonly UserRole[] = [
  'org_admin',
  'bu_admin',
  'finops_viewer',
  'security_auditor',
];
const ORG_ADMIN_ONLY: readonly UserRole[] = ['org_admin'];

const OptionalQueryDateYmdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const OptionalBillingMonthSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM'),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const RateCardsQuerySchema = z.object({
  modelId: z.string().trim().max(128).optional(),
});

const CommitmentsQuerySchema = z.object({
  status: z.enum(['active', 'expired']).optional(),
  provider: z.string().trim().max(64).optional(),
});

const PeriodLockPostInputSchema = z.object({
  billingMonth: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}$/, 'billingMonth must be YYYY-MM'),
  status: z.enum(['open', 'locked']).default('locked'),
  frozenCurrency: DisplayCurrencySchema.optional(),
  displayCurrency: DisplayCurrencySchema.optional(),
  frozenFxRate: z.number().positive().max(100_000).optional(),
  exchangeRateToUsd: z.number().positive().max(100_000).optional(),
  totalSpendUsd: z.number().min(0).max(1_000_000_000).optional(),
  totalBudgetUsd: z.number().min(0).max(1_000_000_000).optional(),
  disputeNotes: z
    .union([z.literal(''), z.null(), z.string().trim().max(4000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

const RebalanceBudgetInputSchema = z.object({
  fromScopeType: ScopeTypeSchema,
  fromScopeId: z.string().trim().min(1).max(128),
  toScopeType: ScopeTypeSchema,
  toScopeId: z.string().trim().min(1).max(128),
  amountUsd: z.number().positive().max(10_000_000),
  dryRun: z.boolean().optional().default(false),
  reason: z.string().trim().min(3).max(500),
});

const ExecutiveReportQuerySchema = z.object({
  format: z.enum(['html', 'json']).default('json'),
  range: UsageTimeRangeSchema.default('mtd'),
  month: OptionalBillingMonthSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  scopeType: z.enum(['org', 'bu', 'team']).optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
});

const CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

const ZERO_DECIMAL_CURRENCIES = new Set<DisplayCurrency>(['JPY', 'IDR']);

function formatReportMoney(
  usd: number,
  currency: DisplayCurrency | undefined,
  exchangeRateToUsd: number | undefined,
  decimals = 2,
): string {
  const safeCur: DisplayCurrency =
    currency && currency in CURRENCY_SYMBOLS ? currency : 'USD';
  const safeRate =
    safeCur !== 'USD' &&
    typeof exchangeRateToUsd === 'number' &&
    Number.isFinite(exchangeRateToUsd) &&
    exchangeRateToUsd > 0
      ? exchangeRateToUsd
      : 1;
  const converted = (Number.isFinite(usd) ? usd : 0) * safeRate;
  const sym = CURRENCY_SYMBOLS[safeCur];
  const resolvedDecimals = ZERO_DECIMAL_CURRENCIES.has(safeCur) ? 0 : decimals;
  const formatted = Math.abs(converted).toLocaleString('en-US', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  });
  return converted < 0 ? `-${sym}${formatted}` : `${sym}${formatted}`;
}

function escapeHtml(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function enforceRoles(
  req: FastifyRequest,
  reply: FastifyReply,
  allowedRoles: readonly UserRole[],
): { allowed: true; authUser?: User } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && !allowedRoles.includes(authUser.role)) {
    reply.code(403).send({
      error: `Insufficient role '${authUser.role}' for ${req.method.toUpperCase()} ${(req.url || '').split('?')[0]}`,
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

function isInternalProbeBucket(
  bucket: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  const served = (bucket.servedModel || '').trim().toLowerCase();
  const requested = (bucket.requestedModel || '').trim().toLowerCase();
  const surface = (bucket.clientSurface || '').trim().toLowerCase();
  return (
    served.startsWith('__agy_probe_') ||
    requested.startsWith('__agy_probe_') ||
    surface === 'ops-model-preflight'
  );
}

function normalizeProviderForCommitment(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (
    s === 'google' ||
    s === 'gcp' ||
    s === 'google cloud' ||
    s === 'google_cloud' ||
    s === 'vertex' ||
    s === 'vertex_ai' ||
    s === 'vertex ai'
  ) {
    return 'google';
  }
  if (s === 'azure' || s === 'azure_openai' || s === 'azure openai') {
    return 'azure_openai';
  }
  return s;
}

function inferModelProvider(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const fromCatalog = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (fromCatalog) return fromCatalog.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

export interface EnrichedCommitmentPool extends CommitmentPool {
  realizedSpendUsd: number;
  utilizationPct: number;
  burnRatioPct: number;
  idleWasteUsd: number;
  overageUsd: number;
  estimatedDiscountSavingsUsd: number;
  matchedModelIds: string[];
}

export interface CommitmentsUtilizationResult {
  billingMonth: string;
  commitments: EnrichedCommitmentPool[];
  summary: {
    activePoolsCount: number;
    totalMonthlyCommitmentUsd: number;
    totalRealizedSpendUsd: number;
    totalIdleWasteUsd: number;
    totalEstimatedDiscountSavingsUsd: number;
    overallUtilizationPct: number;
  };
}

async function computeCommitmentsUtilization(
  services: AppServices,
  opsSettings: OpsSettings,
  filter?: { status?: CommitmentPoolStatus; provider?: string },
  now: Date = new Date(),
): Promise<CommitmentsUtilizationResult> {
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(
    opsSettings.billingCycleStartDay ?? 1,
  );
  const { monthKey, monthStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

  const [pools, catalog, sqlModelRows, bqModelRows] = await Promise.all([
    services.repo.listCommitmentPools(filter),
    services.repo.listModels(),
    services.repo.getModelSpendBreakdown(monthStartIso),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry.getModelSpendBreakdown(monthStartIso).catch(() => [] as ModelSpendAggregateRow[])
      : Promise.resolve([] as ModelSpendAggregateRow[]),
  ]);

  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));

  // Merge SQL & BigQuery model spend (taking max per canonical modelId to never under-report or double-count)
  const spendByCanonicalModel = new Map<string, number>();
  const accumulateRows = (rows: readonly ModelSpendAggregateRow[]) => {
    const localMap = new Map<string, number>();
    for (const r of rows) {
      const lower = (r.modelId || '').trim().toLowerCase();
      if (!lower || lower.startsWith('__agy_probe_')) continue;
      const canonical = resolveModelAlias(r.modelId);
      const usd = microUsdToUsd(r.costMicroUsd);
      localMap.set(canonical, (localMap.get(canonical) ?? 0) + usd);
    }
    for (const [mId, usd] of localMap.entries()) {
      spendByCanonicalModel.set(mId, Math.max(spendByCanonicalModel.get(mId) ?? 0, usd));
    }
  };
  accumulateRows(sqlModelRows);
  accumulateRows(bqModelRows);

  const enriched: EnrichedCommitmentPool[] = pools.map((pool) => {
    const normPoolProvider = normalizeProviderForCommitment(pool.provider);
    const familyLower = pool.modelFamily?.trim().toLowerCase() ?? '';
    let realizedSpendUsd = 0;
    const matchedModelIds: string[] = [];

    for (const [modelId, usd] of spendByCanonicalModel.entries()) {
      const provider = inferModelProvider(modelId, catalogById);
      const normModelProvider = normalizeProviderForCommitment(provider);
      if (normPoolProvider !== 'all' && normPoolProvider !== normModelProvider) {
        continue;
      }
      if (familyLower) {
        const displayName = (catalogById.get(modelId)?.displayName ?? '').toLowerCase();
        if (!modelId.toLowerCase().includes(familyLower) && !displayName.includes(familyLower)) {
          continue;
        }
      }
      realizedSpendUsd += usd;
      matchedModelIds.push(modelId);
    }

    const commitUsd = Math.max(0, pool.monthlyCommitmentUsd);
    const realizedRounded = Number(realizedSpendUsd.toFixed(4));
    const burnRatioPct =
      commitUsd > 0 ? Number(((realizedSpendUsd / commitUsd) * 100).toFixed(1)) : 0;
    const utilizationPct =
      commitUsd > 0 ? Number(Math.min(100, (realizedSpendUsd / commitUsd) * 100).toFixed(1)) : 0;
    const idleWasteUsd = Number(Math.max(0, commitUsd - realizedSpendUsd).toFixed(2));
    const overageUsd = Number(Math.max(0, realizedSpendUsd - commitUsd).toFixed(2));
    const coveredUsd = Math.min(realizedSpendUsd, commitUsd);
    const estimatedDiscountSavingsUsd = Number(
      (coveredUsd * (Math.max(0, Math.min(100, pool.discountPct ?? 0)) / 100)).toFixed(2),
    );

    return {
      ...pool,
      realizedSpendUsd: realizedRounded,
      utilizationPct,
      burnRatioPct,
      idleWasteUsd,
      overageUsd,
      estimatedDiscountSavingsUsd,
      matchedModelIds: matchedModelIds.sort(),
    };
  });

  const activePools = enriched.filter((p) => p.status === 'active');
  const totalMonthlyCommitmentUsd = Number(
    activePools.reduce((sum, p) => sum + Math.max(0, p.monthlyCommitmentUsd), 0).toFixed(2),
  );
  const totalRealizedSpendUsd = Number(
    activePools.reduce((sum, p) => sum + p.realizedSpendUsd, 0).toFixed(2),
  );
  const totalIdleWasteUsd = Number(
    activePools.reduce((sum, p) => sum + p.idleWasteUsd, 0).toFixed(2),
  );
  const totalEstimatedDiscountSavingsUsd = Number(
    activePools.reduce((sum, p) => sum + p.estimatedDiscountSavingsUsd, 0).toFixed(2),
  );
  const overallUtilizationPct =
    totalMonthlyCommitmentUsd > 0
      ? Number(
          Math.min(100, (totalRealizedSpendUsd / totalMonthlyCommitmentUsd) * 100).toFixed(1),
        )
      : 0;

  return {
    billingMonth: monthKey,
    commitments: enriched,
    summary: {
      activePoolsCount: activePools.length,
      totalMonthlyCommitmentUsd,
      totalRealizedSpendUsd,
      totalIdleWasteUsd,
      totalEstimatedDiscountSavingsUsd,
      overallUtilizationPct,
    },
  };
}

interface PeriodChargebackCostCenterRow {
  costCenter: string;
  buIds: string[];
  buNames: string[];
  allocatedBudgetUsd: number;
  effectiveBudgetUsd: number;
  actualSpendUsd: number;
  varianceUsd: number;
  utilizationPct: number | null;
  allocationHealth: AllocationHealth;
}

interface PeriodChargebackSnapshot {
  billingMonth: string;
  periodStart: string;
  periodEnd: string;
  totalSpendUsd: number;
  totalBudgetUsd: number;
  costCenters: PeriodChargebackCostCenterRow[];
}

function computeDeterministicChargebackSha256(params: {
  billingMonth: string;
  frozenCurrency: DisplayCurrency;
  frozenFxRate: number;
  totalSpendUsd: number;
  totalBudgetUsd: number;
  costCenters: readonly PeriodChargebackCostCenterRow[];
}): string {
  const canonical = JSON.stringify({
    billingMonth: params.billingMonth,
    frozenCurrency: params.frozenCurrency,
    frozenFxRate: Number(params.frozenFxRate.toFixed(6)),
    totalSpendUsd: Number(params.totalSpendUsd.toFixed(4)),
    totalBudgetUsd: Number(params.totalBudgetUsd.toFixed(4)),
    costCenters: [...params.costCenters]
      .sort((a, b) => a.costCenter.localeCompare(b.costCenter))
      .map((cc) => ({
        costCenter: cc.costCenter,
        buIds: [...cc.buIds].sort(),
        allocatedBudgetUsd: Number(cc.allocatedBudgetUsd.toFixed(2)),
        effectiveBudgetUsd: Number(cc.effectiveBudgetUsd.toFixed(2)),
        actualSpendUsd: Number(cc.actualSpendUsd.toFixed(4)),
      })),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

async function computePeriodChargebackSnapshot(
  services: AppServices,
  billingMonth: string,
  opsSettings: OpsSettings,
  scopeFilter?: { buId?: string },
): Promise<PeriodChargebackSnapshot> {
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const [yStr, mStr] = billingMonth.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const periodStart = `${billingMonth}-01`;
  const periodEnd = `${billingMonth}-${String(lastDay).padStart(2, '0')}`;
  const sinceIso = getLocalMidnightIsoInTz(periodStart, timeZone);

  const [tree, catalog, rawBuckets] = await Promise.all([
    buildHierarchyTree(services, { includeUsers: false }),
    services.repo.listModels(),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getUsageAnalyticsBuckets({ buId: scopeFilter?.buId, sinceIso }, timeZone)
          .catch(() =>
            services.repo.getUsageAnalyticsBuckets({ buId: scopeFilter?.buId, sinceIso }),
          )
      : services.repo.getUsageAnalyticsBuckets({ buId: scopeFilter?.buId, sinceIso }),
  ]);

  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
  const primaryOrg = tree.organizations[0];
  const visibleBus = (primaryOrg?.businessUnits ?? []).filter((b) =>
    scopeFilter?.buId ? b.buId === scopeFilter.buId : true,
  );
  const buById = new Map(visibleBus.map((b) => [b.buId, b]));

  const buSpendMap = new Map<string, number>();
  let unattributedSpendUsd = 0;

  for (const b of rawBuckets) {
    if (b.usageDate < periodStart || b.usageDate > periodEnd) continue;
    if (isInternalProbeBucket(b)) continue;
    const usd =
      b.estimatedUsd > 0
        ? b.estimatedUsd
        : computeCostBreakdown({
            modelId: resolveModelAlias(b.servedModel),
            inputTokens: b.inputTokens,
            cachedTokens: b.cachedInputTokens,
            outputTokens: b.outputTokens,
            thinkingTokens: b.thinkingTokens,
            pricingEntry: catalogById.get(resolveModelAlias(b.servedModel)),
          }).costUsd;
    if (buById.has(b.buId)) {
      buSpendMap.set(b.buId, (buSpendMap.get(b.buId) ?? 0) + usd);
    } else if (!scopeFilter?.buId) {
      unattributedSpendUsd += usd;
    }
  }

  const ccAcc = new Map<
    string,
    {
      buIds: string[];
      buNames: string[];
      allocatedBudgetUsd: number;
      effectiveBudgetUsd: number;
      actualSpendUsd: number;
      hasUncapped: boolean;
    }
  >();

  for (const bu of visibleBus) {
    const cc = (bu.costCenter ?? '').trim() || 'UNASSIGNED';
    const cur = ccAcc.get(cc) ?? {
      buIds: [],
      buNames: [],
      allocatedBudgetUsd: 0,
      effectiveBudgetUsd: 0,
      actualSpendUsd: 0,
      hasUncapped: false,
    };
    cur.buIds.push(bu.buId);
    cur.buNames.push(bu.name);
    cur.allocatedBudgetUsd += bu.baseLimitUsd;
    cur.effectiveBudgetUsd += bu.effectiveLimitUsd;
    cur.actualSpendUsd += buSpendMap.get(bu.buId) ?? 0;
    if (bu.policy.monthlyUncapped) cur.hasUncapped = true;
    ccAcc.set(cc, cur);
  }

  let totalSpendUsd = unattributedSpendUsd;
  let totalBudgetUsd = 0;

  const costCenters: PeriodChargebackCostCenterRow[] = Array.from(ccAcc.entries())
    .map(([costCenter, g]) => {
      totalSpendUsd += g.actualSpendUsd;
      totalBudgetUsd += g.effectiveBudgetUsd;
      const util =
        !g.hasUncapped && g.effectiveBudgetUsd > 0
          ? computeUtilizationPct(g.actualSpendUsd, g.effectiveBudgetUsd)
          : null;
      let allocationHealth: AllocationHealth = 'balanced';
      if (util !== null && util >= 90) allocationHealth = 'constrained';
      else if (util !== null && util < 25 && g.effectiveBudgetUsd >= 50) {
        allocationHealth = 'under_utilized';
      }
      return {
        costCenter,
        buIds: [...g.buIds].sort(),
        buNames: g.buNames,
        allocatedBudgetUsd: Number(g.allocatedBudgetUsd.toFixed(2)),
        effectiveBudgetUsd: Number(g.effectiveBudgetUsd.toFixed(2)),
        actualSpendUsd: Number(g.actualSpendUsd.toFixed(4)),
        varianceUsd: Number((g.actualSpendUsd - g.effectiveBudgetUsd).toFixed(2)),
        utilizationPct: util,
        allocationHealth,
      };
    })
    .sort((a, b) => a.costCenter.localeCompare(b.costCenter));

  return {
    billingMonth,
    periodStart,
    periodEnd,
    totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
    totalBudgetUsd: Number(totalBudgetUsd.toFixed(2)),
    costCenters,
  };
}

function computeReportRangeWindow(
  range: UsageTimeRange,
  now: Date,
  timeZone: string,
  explicitMonth?: string,
  customFrom?: string,
  customTo?: string,
): {
  sinceIso: string;
  dayKeys: string[];
  rangeStartDate: string;
  rangeEndDate: string;
} {
  const todayKey = getDateKeyInTz(now, timeZone);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
  let startUtc: Date;
  let endUtc: Date = todayUtc;

  const parseYmd = (raw?: string): Date | null => {
    if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const [y, m, d] = raw.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return Number.isNaN(dt.getTime()) ? null : dt;
  };

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth)) {
    const [ey, em] = explicitMonth.split('-').map(Number);
    startUtc = new Date(Date.UTC(ey, em - 1, 1));
    const lastOfMonth = new Date(Date.UTC(ey, em, 0));
    endUtc = lastOfMonth.getTime() < todayUtc.getTime() ? lastOfMonth : todayUtc;
  } else if (range === 'custom') {
    const parsedEnd = parseYmd(customTo) ?? todayUtc;
    const parsedStart =
      parseYmd(customFrom) ??
      new Date(
        Date.UTC(parsedEnd.getUTCFullYear(), parsedEnd.getUTCMonth(), parsedEnd.getUTCDate() - 29),
      );
    if (parsedStart.getTime() <= parsedEnd.getTime()) {
      startUtc = parsedStart;
      endUtc = parsedEnd;
    } else {
      startUtc = parsedEnd;
      endUtc = parsedStart;
    }
    const maxStartMs = endUtc.getTime() - 365 * 86_400_000;
    if (startUtc.getTime() < maxStartMs) {
      startUtc = new Date(maxStartMs);
    }
  } else if (range === 'last_month') {
    startUtc = new Date(Date.UTC(ty, tm - 2, 1));
    endUtc = new Date(Date.UTC(ty, tm - 1, 0));
  } else if (range === '1d') {
    startUtc = todayUtc;
  } else if (range === '7d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 6));
  } else if (range === '14d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 13));
  } else if (range === '30d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 29));
  } else if (range === '90d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 89));
  } else if (range === 'qtd') {
    const qStartMonth0 = Math.floor((tm - 1) / 3) * 3;
    startUtc = new Date(Date.UTC(ty, qStartMonth0, 1));
  } else if (range === 'ytd') {
    startUtc = new Date(Date.UTC(ty, 0, 1));
  } else if (range === '12m') {
    startUtc = new Date(Date.UTC(ty, tm - 12, 1));
  } else {
    startUtc = new Date(Date.UTC(ty, tm - 1, 1));
  }

  const dayKeys: string[] = [];
  const cursor = new Date(startUtc.getTime());
  while (cursor.getTime() <= endUtc.getTime()) {
    dayKeys.push(getUtcDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const rangeStartDate = dayKeys[0] ?? todayKey;
  const rangeEndDate = dayKeys[dayKeys.length - 1] ?? todayKey;
  return {
    sinceIso: getLocalMidnightIsoInTz(rangeStartDate, timeZone),
    dayKeys,
    rangeStartDate,
    rangeEndDate,
  };
}

async function resolveScopeDisplayName(
  services: AppServices,
  scopeType: ScopeType,
  scopeId: string,
): Promise<{ exists: boolean; name: string; buId?: string | null }> {
  if (scopeType === 'org') {
    const org = await services.repo.getOrganization(scopeId);
    return org ? { exists: true, name: org.name, buId: null } : { exists: false, name: scopeId };
  }
  if (scopeType === 'bu') {
    const bu = await services.repo.getBusinessUnit(scopeId);
    return bu ? { exists: true, name: bu.name, buId: bu.buId } : { exists: false, name: scopeId };
  }
  if (scopeType === 'team') {
    const team = await services.repo.getTeam(scopeId);
    return team
      ? { exists: true, name: team.name, buId: team.buId }
      : { exists: false, name: scopeId };
  }
  const user = await services.repo.getUser(scopeId);
  return user
    ? { exists: true, name: `${user.displayName} (${user.email})`, buId: user.buId }
    : { exists: false, name: scopeId };
}

function buildPreservedPolicyPatch(
  policy: BudgetPolicy,
  nextMonthlyUsdLimit: number,
  updatedBy: string,
) {
  return {
    monthlyUsdLimit: nextMonthlyUsdLimit,
    monthlyUncapped: false,
    dailyUsdLimit: policy.dailyUsdLimit,
    alertPct1: policy.alertPct1,
    alertPct2: policy.alertPct2,
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    downgradeMap: { ...policy.downgradeMap },
    resetTimezone: policy.resetTimezone,
    tpmLimit: policy.tpmLimit ?? null,
    rpmLimit: policy.rpmLimit ?? null,
    maxParallelRequests: policy.maxParallelRequests ?? null,
    allowedModelIds: policy.allowedModelIds ?? null,
    allowedMcpServers: policy.allowedMcpServers ?? null,
    blockedMcpServers: policy.blockedMcpServers ?? null,
    blockedTools: policy.blockedTools ?? null,
    maxToolSchemaEstTokens: policy.maxToolSchemaEstTokens ?? null,
    maxInputTokensPerRequest: policy.maxInputTokensPerRequest ?? null,
    maxCostUsdPerRequest: policy.maxCostUsdPerRequest ?? null,
    enforcementMode: policy.enforcementMode ?? 'enforce',
    updatedBy,
  };
}

interface ExecutiveReportPayload {
  generatedAt: string;
  period: {
    range: UsageTimeRange;
    from: string;
    to: string;
    billingMonth: string;
    timezone: string;
    displayCurrency: DisplayCurrency;
    exchangeRateToUsd: number;
  };
  scope: {
    scopeType: 'org' | 'bu' | 'team';
    scopeId: string;
    scopeName: string;
    clamped?: boolean;
  };
  kpis: {
    totalSpendUsd: number;
    effectiveBudgetUsd: number | null;
    utilizationPct: number | null;
    totalRequests: number;
    totalTokens: number;
    activeUsersCount: number;
    provisionedUsersCount: number;
    adoptionRatePct: number;
    cacheHitRatePct: number;
    cacheSavingsUsd: number;
    downgradeSavingsUsd: number;
    totalOptimizationSavingsUsd: number;
    paygVsSeatsSavingsUsd: number | null;
    projectedEomUsd: number;
    statisticalForecast: StatisticalForecast;
  };
  bva: {
    summary: {
      totalAllocatedBudgetUsd: number;
      totalEffectiveBudgetUsd: number;
      totalActualSpendUsd: number;
      netVarianceUsd: number;
    };
    rows: PeriodChargebackCostCenterRow[];
  };
  commitments: {
    summary: CommitmentsUtilizationResult['summary'];
    items: EnrichedCommitmentPool[];
  };
  topModels: Array<{
    modelId: string;
    displayName: string;
    provider: ModelProvider;
    requestCount: number;
    totalTokens: number;
    totalUsd: number;
    sharePct: number;
    cacheHitRatePct: number;
  }>;
  periodLock: {
    billingMonth: string;
    status: BillingPeriodClosureStatus;
    exportSha256: string;
    checksumSource: 'period_lock' | 'live_preview';
    frozenCurrency: DisplayCurrency;
    frozenFxRate: number;
    lockedBy: string | null;
    lockedAt: string | null;
    disputeNotes: string | null;
  };
}

function renderExecutiveReportHtml(report: ExecutiveReportPayload): string {
  const cur = report.period.displayCurrency;
  const fx = report.period.exchangeRateToUsd;
  const fmt = (usd: number, dec = 2) => formatReportMoney(usd, cur, fx, dec);
  const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US');

  const bvaRowsHtml =
    report.bva.rows.length > 0
      ? report.bva.rows
          .map(
            (r) => `
          <tr>
            <td><strong>${escapeHtml(r.costCenter)}</strong><div class="sub">${escapeHtml(r.buNames.join(', '))}</div></td>
            <td class="num">${escapeHtml(fmt(r.allocatedBudgetUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(r.effectiveBudgetUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(r.actualSpendUsd, 2))}</td>
            <td class="num ${r.varianceUsd > 0 ? 'warn' : 'ok'}">${escapeHtml(fmt(r.varianceUsd, 2))}</td>
            <td class="num">${r.utilizationPct !== null ? `${r.utilizationPct.toFixed(1)}%` : 'Uncapped'}</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No cost-center budget rows recorded for this scope.</td></tr>`;

  const commitmentRowsHtml =
    report.commitments.items.length > 0
      ? report.commitments.items
          .map(
            (c) => `
          <tr>
            <td><strong>${escapeHtml(c.name)}</strong><div class="sub">${escapeHtml(c.provider)}${c.modelFamily ? ` · ${escapeHtml(c.modelFamily)}` : ''} · ${escapeHtml(c.commitmentType)}</div></td>
            <td class="num">${escapeHtml(fmt(c.monthlyCommitmentUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(c.realizedSpendUsd, 2))}</td>
            <td class="num">${c.utilizationPct.toFixed(1)}%</td>
            <td class="num ${c.idleWasteUsd > 0 ? 'warn' : 'ok'}">${escapeHtml(fmt(c.idleWasteUsd, 2))}</td>
            <td class="num">${c.discountPct.toFixed(1)}%</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No active CUD / GSU commitment pools configured.</td></tr>`;

  const modelRowsHtml =
    report.topModels.length > 0
      ? report.topModels
          .map(
            (m) => `
          <tr>
            <td><strong>${escapeHtml(m.displayName)}</strong><div class="sub">${escapeHtml(m.modelId)} · ${escapeHtml(m.provider)}</div></td>
            <td class="num">${escapeHtml(fmtInt(m.requestCount))}</td>
            <td class="num">${escapeHtml(fmtInt(m.totalTokens))}</td>
            <td class="num">${escapeHtml(fmt(m.totalUsd, 2))}</td>
            <td class="num">${m.sharePct.toFixed(1)}%</td>
            <td class="num">${m.cacheHitRatePct.toFixed(1)}%</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No model usage recorded in the selected window.</td></tr>`;

  const fxCaption =
    cur !== 'USD' ? `Display currency: ${cur} (1 USD = ${fx} ${cur})` : 'Display currency: USD';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Executive FinOps Report — ${escapeHtml(report.scope.scopeName)} (${escapeHtml(report.period.from)} to ${escapeHtml(report.period.to)})</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      background: #ffffff;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    .page { max-width: 1020px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #1d4ed8;
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    h1 { margin: 0 0 4px 0; font-size: 22px; font-weight: 700; color: #0f172a; }
    h2 {
      margin: 28px 0 10px 0;
      font-size: 14px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #1e3a8a;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 6px;
    }
    .meta { color: #475569; font-size: 12px; }
    .meta-right { text-align: right; color: #475569; font-size: 12px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi-card {
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 12px 14px;
      background: #f8fafc;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; color: #64748b; }
    .kpi-value { font-size: 20px; font-weight: 700; color: #0f172a; margin-top: 4px; }
    .kpi-sub { font-size: 11px; color: #475569; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
    th { background: #f8fafc; font-size: 11px; font-weight: 600; text-transform: uppercase; color: #475569; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .sub { font-size: 11px; color: #64748b; }
    .ok { color: #0f766e; }
    .warn { color: #b45309; }
    .empty { text-align: center; color: #64748b; padding: 16px; }
    .checksum-box {
      margin-top: 28px;
      padding: 14px 16px;
      border: 1px solid #cbd5e1;
      border-left: 4px solid #1d4ed8;
      border-radius: 6px;
      background: #f8fafc;
    }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; word-break: break-all; }
    @media print {
      body { padding: 0; }
      .kpi-card, .checksum-box { break-inside: avoid; }
      table { page-break-inside: auto; }
      tr { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header>
      <div>
        <h1>Enterprise AI FinOps Executive Report</h1>
        <div class="meta">Scope: <strong>${escapeHtml(report.scope.scopeName)}</strong> (${escapeHtml(report.scope.scopeType.toUpperCase())}) · Window: ${escapeHtml(report.period.from)} to ${escapeHtml(report.period.to)} (${escapeHtml(report.period.range)})</div>
        <div class="meta">${escapeHtml(fxCaption)} · Timezone: ${escapeHtml(report.period.timezone)}</div>
      </div>
      <div class="meta-right">
        <div><strong>Billing Period:</strong> ${escapeHtml(report.periodLock.billingMonth)}</div>
        <div><strong>Lock Status:</strong> ${escapeHtml(report.periodLock.status.toUpperCase())}</div>
        <div><strong>Generated:</strong> ${escapeHtml(report.generatedAt)}</div>
      </div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Realized Spend</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.totalSpendUsd, 2))}</div>
        <div class="kpi-sub">${report.kpis.effectiveBudgetUsd !== null ? `Budget: ${escapeHtml(fmt(report.kpis.effectiveBudgetUsd, 0))} (${report.kpis.utilizationPct?.toFixed(1) ?? '0.0'}%)` : 'Uncapped scope'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">EOM Forecast (P50 / P90)</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.statisticalForecast.p50EomUsd, 0))}</div>
        <div class="kpi-sub">P10: ${escapeHtml(fmt(report.kpis.statisticalForecast.p10EomUsd, 0))} · P90: ${escapeHtml(fmt(report.kpis.statisticalForecast.p90EomUsd, 0))} · Exhaust Prob: ${report.kpis.statisticalForecast.exhaustionProbabilityPct.toFixed(1)}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Optimization Savings</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.totalOptimizationSavingsUsd, 2))}</div>
        <div class="kpi-sub">Cache ${escapeHtml(fmt(report.kpis.cacheSavingsUsd, 2))} (${report.kpis.cacheHitRatePct.toFixed(1)}% hit) · Downgrade ${escapeHtml(fmt(report.kpis.downgradeSavingsUsd, 2))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Developer Adoption</div>
        <div class="kpi-value">${escapeHtml(fmtInt(report.kpis.activeUsersCount))} / ${escapeHtml(fmtInt(report.kpis.provisionedUsersCount))}</div>
        <div class="kpi-sub">${report.kpis.adoptionRatePct.toFixed(1)}% active · ${escapeHtml(fmtInt(report.kpis.totalRequests))} requests</div>
      </div>
    </section>

    <h2>Budget vs Actual (Cost-Center Chargeback)</h2>
    <table>
      <thead>
        <tr>
          <th>Cost Center / Business Units</th>
          <th class="num">Base Budget</th>
          <th class="num">Effective Budget</th>
          <th class="num">Actual Spend</th>
          <th class="num">Variance</th>
          <th class="num">Utilization</th>
        </tr>
      </thead>
      <tbody>
        ${bvaRowsHtml}
      </tbody>
    </table>

    <h2>CUD &amp; Provisioned Commitment Utilization</h2>
    <div class="meta">Active Pools: ${report.commitments.summary.activePoolsCount} · Total Commitment: ${escapeHtml(fmt(report.commitments.summary.totalMonthlyCommitmentUsd, 0))}/mo · Overall Utilization: ${report.commitments.summary.overallUtilizationPct.toFixed(1)}% · Idle Waste: ${escapeHtml(fmt(report.commitments.summary.totalIdleWasteUsd, 2))}</div>
    <table>
      <thead>
        <tr>
          <th>Commitment Pool</th>
          <th class="num">Monthly Commit</th>
          <th class="num">Realized Spend</th>
          <th class="num">Utilization</th>
          <th class="num">Idle CUD Waste</th>
          <th class="num">Discount</th>
        </tr>
      </thead>
      <tbody>
        ${commitmentRowsHtml}
      </tbody>
    </table>

    <h2>Top Models by Spend</h2>
    <table>
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">Requests</th>
          <th class="num">Total Tokens</th>
          <th class="num">Spend</th>
          <th class="num">Share</th>
          <th class="num">Cache Hit</th>
        </tr>
      </thead>
      <tbody>
        ${modelRowsHtml}
      </tbody>
    </table>

    <div class="checksum-box">
      <div><strong>Accounting Period Lock &amp; Integrity Checksum (${escapeHtml(report.periodLock.billingMonth)})</strong></div>
      <div class="meta">Status: <strong>${escapeHtml(report.periodLock.status.toUpperCase())}</strong> (${escapeHtml(report.periodLock.checksumSource)})${report.periodLock.lockedBy ? ` · Locked by ${escapeHtml(report.periodLock.lockedBy)} at ${escapeHtml(report.periodLock.lockedAt)}` : ''}</div>
      <div class="mono">SHA-256: ${escapeHtml(report.periodLock.exportSha256)}</div>
      ${report.periodLock.disputeNotes ? `<div class="meta">Notes: ${escapeHtml(report.periodLock.disputeNotes)}</div>` : ''}
    </div>
  </div>
</body>
</html>`;
}

export function registerFinOpsAdvancedRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // 1. Enterprise Rate Cards (Effective-Dated Model Pricing History)
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/rate-cards', async (req, reply) => {
    const auth = enforceRoles(req, reply, RATE_CARD_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(RateCardsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const [entries, catalog] = await Promise.all([
      services.repo.listModelPricingHistory(query.modelId || undefined),
      services.repo.listModels(),
    ]);
    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const rateCards = entries.map((entry) => {
      const canonical = resolveModelAlias(entry.modelId);
      const model = catalogById.get(canonical) ?? getDefaultModelPricing(canonical);
      return {
        ...entry,
        displayName: model?.displayName ?? entry.modelId,
        provider: model?.provider ?? inferModelProvider(entry.modelId, catalogById),
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      rateCards,
      items: rateCards,
      total: rateCards.length,
    };
  });

  app.post('/api/v1/finops/rate-cards', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateModelPricingHistoryInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const created = await services.repo.insertModelPricingHistory({
      ...input,
      createdBy: input.createdBy?.trim() || actorEmail,
    });

    await recordAdminAudit(services, req, {
      action: 'finops.rate_card_created',
      targetType: 'rate_card',
      targetId: created.pricingId,
      summary: `Created rate card for ${created.modelId} (effective ${created.effectiveFrom}, discount ${created.contractedDiscountPct}%, category ${created.pricingCategory})`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  // -------------------------------------------------------------------------
  // 2. CUD / GSU / Enterprise Commitment Pools & Live Utilization
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/commitments', async (req, reply) => {
    const auth = enforceRoles(req, reply, RATE_CARD_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(CommitmentsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const result = await computeCommitmentsUtilization(
      services,
      opsSettings,
      {
        status: query.status,
        provider: query.provider || undefined,
      },
      now,
    );

    return {
      generatedAt: now.toISOString(),
      billingMonth: result.billingMonth,
      summary: result.summary,
      commitments: result.commitments,
      items: result.commitments,
      total: result.commitments.length,
    };
  });

  app.post('/api/v1/finops/commitments', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateCommitmentPoolInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const created = await services.repo.createCommitmentPool(input);
    await recordAdminAudit(services, req, {
      action: 'finops.commitment_created',
      targetType: 'commitment_pool',
      targetId: created.commitmentId,
      summary: `Created ${created.commitmentType} commitment pool '${created.name}' ($${created.monthlyCommitmentUsd}/mo, ${created.discountPct}% discount)`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  app.delete<{ Params: { commitmentId: string } }>(
    '/api/v1/finops/commitments/:commitmentId',
    async (req, reply) => {
      const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
      if (!auth.allowed) return;

      const commitmentId = req.params.commitmentId?.trim() ?? '';
      const existing = await services.repo.getCommitmentPool(commitmentId);
      if (!existing) {
        return reply.code(404).send({
          error: `Commitment pool '${commitmentId}' not found`,
          code: 'COMMITMENT_NOT_FOUND',
        });
      }

      await services.repo.deleteCommitmentPool(commitmentId);
      await recordAdminAudit(services, req, {
        action: 'finops.commitment_deleted',
        targetType: 'commitment_pool',
        targetId: commitmentId,
        summary: `Deleted commitment pool '${existing.name}' (${commitmentId})`,
        before: existing,
      });

      return { deleted: true, commitmentId };
    },
  );

  // -------------------------------------------------------------------------
  // 3. Billing Period Accounting Locks & FX Freeze
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/period-locks', async (req, reply) => {
    const auth = enforceRoles(req, reply, PERIOD_LOCK_READ_ROLES);
    if (!auth.allowed) return;

    const closures = await services.repo.listBillingPeriodClosures();
    const mapped = closures.map((c) => ({
      ...c,
      displayCurrency: c.frozenCurrency,
      exchangeRateToUsd: c.frozenFxRate,
    }));

    return {
      generatedAt: new Date().toISOString(),
      periodLocks: mapped,
      closures: mapped,
      items: mapped,
      total: mapped.length,
    };
  });

  app.post('/api/v1/finops/period-locks', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(PeriodLockPostInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const [existing, opsSettings] = await Promise.all([
      services.repo.getBillingPeriodClosure(input.billingMonth),
      services.repo.getOpsSettings(),
    ]);

    const snapshot = await computePeriodChargebackSnapshot(
      services,
      input.billingMonth,
      opsSettings,
    );

    const frozenCurrency: DisplayCurrency =
      input.frozenCurrency ??
      input.displayCurrency ??
      existing?.frozenCurrency ??
      opsSettings.displayCurrency ??
      'USD';
    const frozenFxRate =
      input.frozenFxRate ??
      input.exchangeRateToUsd ??
      (frozenCurrency === (opsSettings.displayCurrency ?? 'USD')
        ? (opsSettings.exchangeRateToUsd ?? 1)
        : (existing?.frozenFxRate ?? 1));
    const totalSpendUsd =
      input.totalSpendUsd !== undefined ? input.totalSpendUsd : snapshot.totalSpendUsd;
    const totalBudgetUsd =
      input.totalBudgetUsd !== undefined ? input.totalBudgetUsd : snapshot.totalBudgetUsd;
    const disputeNotes =
      input.disputeNotes !== undefined ? input.disputeNotes : (existing?.disputeNotes ?? null);

    const nowIso = new Date().toISOString();
    const isLocking = input.status === 'locked';
    const exportSha256 = isLocking
      ? computeDeterministicChargebackSha256({
          billingMonth: input.billingMonth,
          frozenCurrency,
          frozenFxRate,
          totalSpendUsd,
          totalBudgetUsd,
          costCenters: snapshot.costCenters,
        })
      : null;

    const saved: BillingPeriodClosure = await services.repo.upsertBillingPeriodClosure({
      billingMonth: input.billingMonth,
      status: input.status,
      frozenCurrency,
      frozenFxRate,
      totalSpendUsd,
      totalBudgetUsd,
      disputeNotes,
      exportSha256,
      lockedBy: isLocking ? actorEmail : null,
      lockedAt: isLocking ? nowIso : null,
    });

    await recordAdminAudit(services, req, {
      action: isLocking ? 'finops.period_locked' : 'finops.period_unlocked',
      targetType: 'billing_period',
      targetId: saved.billingMonth,
      summary: isLocking
        ? `Locked billing period ${saved.billingMonth} (${saved.frozenCurrency} @ ${saved.frozenFxRate}, spend $${saved.totalSpendUsd.toFixed(2)}, sha256=${saved.exportSha256?.slice(0, 12)}...)`
        : `Unlocked billing period ${saved.billingMonth}`,
      before: existing,
      after: saved,
    });

    return {
      ...saved,
      displayCurrency: saved.frozenCurrency,
      exchangeRateToUsd: saved.frozenFxRate,
      chargebackSummary: {
        periodStart: snapshot.periodStart,
        periodEnd: snapshot.periodEnd,
        costCentersCount: snapshot.costCenters.length,
        totalSpendUsd: saved.totalSpendUsd,
        totalBudgetUsd: saved.totalBudgetUsd,
      },
    };
  });

  // -------------------------------------------------------------------------
  // 4. Atomic Budget Cap Rebalancing Between Scopes
  // -------------------------------------------------------------------------
  app.post('/api/v1/finops/rebalance', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(RebalanceBudgetInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (
      input.fromScopeType === input.toScopeType &&
      input.fromScopeId === input.toScopeId
    ) {
      return reply.code(400).send({
        error: 'Source and destination scopes must be different',
        code: 'SAME_SCOPE_REBALANCE',
      });
    }

    const [fromEntity, toEntity, fromPolicy, toPolicy, opsSettings] = await Promise.all([
      resolveScopeDisplayName(services, input.fromScopeType, input.fromScopeId),
      resolveScopeDisplayName(services, input.toScopeType, input.toScopeId),
      services.repo.getBudgetPolicy(input.fromScopeType, input.fromScopeId),
      services.repo.getBudgetPolicy(input.toScopeType, input.toScopeId),
      services.repo.getOpsSettings(),
    ]);

    if (!fromEntity.exists) {
      return reply.code(404).send({
        error: `Source scope ${input.fromScopeType}:${input.fromScopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    if (!toEntity.exists) {
      return reply.code(404).send({
        error: `Destination scope ${input.toScopeType}:${input.toScopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    if (!fromPolicy) {
      return reply.code(404).send({
        error: `No budget policy exists for source scope ${input.fromScopeType}:${input.fromScopeId}`,
        code: 'POLICY_NOT_FOUND',
      });
    }
    if (!toPolicy) {
      return reply.code(404).send({
        error: `No budget policy exists for destination scope ${input.toScopeType}:${input.toScopeId}`,
        code: 'POLICY_NOT_FOUND',
      });
    }
    if (fromPolicy.monthlyUncapped) {
      return reply.code(400).send({
        error: `Cannot rebalance cap from uncapped source scope ${input.fromScopeType}:${input.fromScopeId}`,
        code: 'SOURCE_SCOPE_UNCAPPED',
      });
    }
    if (toPolicy.monthlyUncapped) {
      return reply.code(400).send({
        error: `Cannot rebalance cap into uncapped destination scope ${input.toScopeType}:${input.toScopeId}`,
        code: 'TARGET_SCOPE_UNCAPPED',
      });
    }

    const now = new Date();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

    const [sqlRollup, bqRollup, redisSnap] = await Promise.all([
      services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry
            .getScopeSpendSummary({ monthStartIso, dayStartIso })
            .catch(() => ({
              monthlyByUser: new Map(),
              dailyByUser: new Map(),
              monthlyByTeam: new Map(),
              monthlyByBu: new Map(),
              monthlyByOrg: new Map(),
            }))
        : Promise.resolve({
            monthlyByUser: new Map(),
            dailyByUser: new Map(),
            monthlyByTeam: new Map(),
            monthlyByBu: new Map(),
            monthlyByOrg: new Map(),
          }),
      services.budgetEngine.getLiveRedisSpendSnapshot(
        {
          orgIds: [
            ...(input.fromScopeType === 'org' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'org' ? [input.toScopeId] : []),
          ],
          buIds: [
            ...(input.fromScopeType === 'bu' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'bu' ? [input.toScopeId] : []),
          ],
          teamIds: [
            ...(input.fromScopeType === 'team' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'team' ? [input.toScopeId] : []),
          ],
          userIds: [
            ...(input.fromScopeType === 'user' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'user' ? [input.toScopeId] : []),
          ],
        },
        now,
      ),
    ]);

    const getCurrentSpendUsd = (scopeType: ScopeType, scopeId: string): number => {
      if (scopeType === 'org') {
        const micro = Math.max(
          sqlRollup.monthlyByOrg.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByOrg.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByOrg.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByOrg.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'org_monthly',
            scopeId,
            now,
            billingCycleStartDay,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      if (scopeType === 'bu') {
        const micro = Math.max(
          sqlRollup.monthlyByBu.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByBu.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByBu.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByBu.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'bu_monthly',
            scopeId,
            now,
            billingCycleStartDay,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      if (scopeType === 'team') {
        const micro = Math.max(
          sqlRollup.monthlyByTeam.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByTeam.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByTeam.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByTeam.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'team_monthly',
            scopeId,
            now,
            billingCycleStartDay,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      const micro = Math.max(
        sqlRollup.monthlyByUser.get(scopeId)?.spendMicroUsd ?? 0,
        bqRollup.monthlyByUser.get(scopeId)?.spendMicroUsd ?? 0,
        redisSnap.monthlyByUser.get(scopeId) ?? 0,
      );
      const inflight = Math.max(
        redisSnap.inflightMonthlyByUser.get(scopeId) ?? 0,
        services.budgetEngine.getLocalInflightMicroUsd(
          'user_monthly',
          scopeId,
          now,
          billingCycleStartDay,
        ),
      );
      return microUsdToUsd(micro + inflight);
    };

    const fromSpendUsd = getCurrentSpendUsd(input.fromScopeType, input.fromScopeId);
    const toSpendUsd = getCurrentSpendUsd(input.toScopeType, input.toScopeId);
    const availableHeadroomUsd = Number(
      Math.max(0, fromPolicy.monthlyUsdLimit - fromSpendUsd).toFixed(4),
    );

    if (input.amountUsd > availableHeadroomUsd + 1e-6) {
      return reply.code(400).send({
        error: `Insufficient unspent headroom in source scope '${fromEntity.name}': requested $${input.amountUsd.toFixed(2)}, available headroom is $${availableHeadroomUsd.toFixed(2)} (cap $${fromPolicy.monthlyUsdLimit.toFixed(2)}, spent $${fromSpendUsd.toFixed(2)})`,
        code: 'INSUFFICIENT_HEADROOM',
        availableHeadroomUsd,
        requestedAmountUsd: input.amountUsd,
        fromMonthlyUsdLimit: fromPolicy.monthlyUsdLimit,
        fromSpendUsd: Number(fromSpendUsd.toFixed(4)),
      });
    }

    const fromNewLimitUsd = Number(Math.max(0, fromPolicy.monthlyUsdLimit - input.amountUsd).toFixed(4));
    const toNewLimitUsd = Number((toPolicy.monthlyUsdLimit + input.amountUsd).toFixed(4));

    if (input.dryRun) {
      return {
        dryRun: true,
        applied: false,
        amountUsd: input.amountUsd,
        reason: input.reason,
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          scopeName: fromEntity.name,
          currentSpendUsd: Number(fromSpendUsd.toFixed(4)),
          availableHeadroomUsd,
          previousMonthlyUsdLimit: fromPolicy.monthlyUsdLimit,
          newMonthlyUsdLimit: fromNewLimitUsd,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          scopeName: toEntity.name,
          currentSpendUsd: Number(toSpendUsd.toFixed(4)),
          previousMonthlyUsdLimit: toPolicy.monthlyUsdLimit,
          newMonthlyUsdLimit: toNewLimitUsd,
        },
      };
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const { updatedFrom, updatedTo } = await services.repo.withTransaction(async () => {
      const nextFrom = await services.repo.upsertBudgetPolicy(
        input.fromScopeType,
        input.fromScopeId,
        buildPreservedPolicyPatch(fromPolicy, fromNewLimitUsd, actorEmail),
      );
      const nextTo = await services.repo.upsertBudgetPolicy(
        input.toScopeType,
        input.toScopeId,
        buildPreservedPolicyPatch(toPolicy, toNewLimitUsd, actorEmail),
      );
      return { updatedFrom: nextFrom, updatedTo: nextTo };
    });

    await Promise.all([
      services.budgetEngine.syncPolicyToRedis(updatedFrom),
      services.budgetEngine.syncPolicyToRedis(updatedTo),
    ]);

    await recordAdminAudit(services, req, {
      action: 'budget.rebalanced',
      targetType: 'budget_rebalance',
      targetId: `${input.fromScopeType}:${input.fromScopeId}->${input.toScopeType}:${input.toScopeId}`,
      summary: `Rebalanced $${input.amountUsd.toFixed(2)} from ${fromEntity.name} ($${fromPolicy.monthlyUsdLimit} -> $${updatedFrom.monthlyUsdLimit}) to ${toEntity.name} ($${toPolicy.monthlyUsdLimit} -> $${updatedTo.monthlyUsdLimit}): ${input.reason}`,
      before: {
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          monthlyUsdLimit: fromPolicy.monthlyUsdLimit,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          monthlyUsdLimit: toPolicy.monthlyUsdLimit,
        },
      },
      after: {
        amountUsd: input.amountUsd,
        reason: input.reason,
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          monthlyUsdLimit: updatedFrom.monthlyUsdLimit,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          monthlyUsdLimit: updatedTo.monthlyUsdLimit,
        },
      },
    });

    return {
      dryRun: false,
      applied: true,
      rebalancedAt: now.toISOString(),
      amountUsd: input.amountUsd,
      reason: input.reason,
      from: {
        scopeType: input.fromScopeType,
        scopeId: input.fromScopeId,
        scopeName: fromEntity.name,
        currentSpendUsd: Number(fromSpendUsd.toFixed(4)),
        availableHeadroomUsd,
        previousMonthlyUsdLimit: fromPolicy.monthlyUsdLimit,
        newMonthlyUsdLimit: updatedFrom.monthlyUsdLimit,
        policy: updatedFrom,
      },
      to: {
        scopeType: input.toScopeType,
        scopeId: input.toScopeId,
        scopeName: toEntity.name,
        currentSpendUsd: Number(toSpendUsd.toFixed(4)),
        previousMonthlyUsdLimit: toPolicy.monthlyUsdLimit,
        newMonthlyUsdLimit: updatedTo.monthlyUsdLimit,
        policy: updatedTo,
      },
    };
  });

  // -------------------------------------------------------------------------
  // 5. Self-Contained Executive Print-to-PDF HTML / JSON FinOps Report
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/executive-report', async (req, reply) => {
    const auth = enforceRoles(req, reply, RATE_CARD_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(ExecutiveReportQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { monthKey: currentBillingMonth, monthStartIso } = getPeriodKeys(
      now,
      timeZone,
      billingCycleStartDay,
    );

    const { sinceIso, dayKeys, rangeStartDate, rangeEndDate } = computeReportRangeWindow(
      query.range,
      now,
      timeZone,
      query.month,
      query.from,
      query.to,
    );
    const targetBillingMonth = query.month ?? rangeEndDate.slice(0, 7) ?? currentBillingMonth;
    const fetchSinceIso = [sinceIso, monthStartIso].sort()[0];

    const [tree, catalog, allActiveUsers, existingClosure] = await Promise.all([
      buildHierarchyTree(services, { includeUsers: false, authUser: auth.authUser }),
      services.repo.listModels(),
      services.repo.listUsers({ status: 'active' }),
      services.repo.getBillingPeriodClosure(targetBillingMonth),
    ]);

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );

    let scopeType: 'org' | 'bu' | 'team' = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    let clamped = false;

    if (auth.authUser?.role === 'bu_admin') {
      if (scopeType === 'team' && teamById.get(scopeId)?.buId === auth.authUser.buId) {
        scopeType = 'team';
      } else {
        if (scopeType === 'bu' && query.scopeId && query.scopeId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only view executive reports for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        clamped = scopeType === 'org';
        scopeType = 'bu';
        scopeId = auth.authUser.buId;
      }
    }

    const scopeNode =
      scopeType === 'team'
        ? teamById.get(scopeId)
        : scopeType === 'bu'
          ? buById.get(scopeId)
          : primaryOrg;
    if (!scopeNode && scopeType !== 'org') {
      return reply.code(404).send({
        error: `Scope ${scopeType}:${scopeId} not found`,
        code: 'NOT_FOUND',
      });
    }
    const scopeName = scopeNode?.name ?? scopeId;
    const scopeMonthlyUncapped = Boolean(scopeNode?.policy.monthlyUncapped);
    const effectiveBudgetUsd =
      scopeNode && !scopeMonthlyUncapped ? scopeNode.effectiveLimitUsd : null;

    const scopedUsers = allActiveUsers.filter((u) =>
      scopeType === 'team'
        ? u.teamId === scopeId
        : scopeType === 'bu'
          ? u.buId === scopeId
          : true,
    );
    const scopedUserIds = new Set(scopedUsers.map((u) => u.userId));

    const [unified, commitmentsRes, periodSnapshot] = await Promise.all([
      fetchUnifiedTelemetry({
        services,
        opsSettings,
        users: scopedUsers,
        catalog,
        primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        source: 'all',
        windowKeys: dayKeys,
        fetchSinceIso,
        hourlySinceIso: sinceIso,
        filter: {
          orgId: scopeType === 'org' ? scopeId : undefined,
          buId: scopeType === 'bu' ? scopeId : undefined,
          teamId: scopeType === 'team' ? scopeId : undefined,
        },
        providerFilter: 'all',
        allowOrgWideLitellm: false,
        now,
      }),
      computeCommitmentsUtilization(services, opsSettings, { status: 'active' }, now),
      computePeriodChargebackSnapshot(
        services,
        targetBillingMonth,
        opsSettings,
        scopeType === 'bu' ? { buId: scopeId } : undefined,
      ),
    ]);

    const todayKey = getDateKeyInTz(now, timeZone);
    const [cycleYear, cycleMonth] = currentBillingMonth.split('-').map(Number);
    const cycleStartDate = `${currentBillingMonth}-${String(billingCycleStartDay).padStart(2, '0')}`;
    const cycleStartUtc = new Date(Date.UTC(cycleYear, cycleMonth - 1, billingCycleStartDay));
    const nextCycleStartUtc = new Date(Date.UTC(cycleYear, cycleMonth, billingCycleStartDay));
    const [ty, tm, td] = todayKey.split('-').map(Number);
    const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
    const daysInCycle = Math.max(
      1,
      Math.round((nextCycleStartUtc.getTime() - cycleStartUtc.getTime()) / 86_400_000),
    );
    const daysElapsed = Math.max(
      1,
      Math.min(
        daysInCycle,
        Math.floor((todayUtc.getTime() - cycleStartUtc.getTime()) / 86_400_000) + 1,
      ),
    );
    const remainingDays = Math.max(0, daysInCycle - daysElapsed);

    let totalSpendUsd = 0;
    let totalRequests = 0;
    let totalTokens = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let cacheSavingsUsd = 0;
    let downgradeSavingsUsd = 0;
    let mtdSpendUsd = 0;
    const mtdDailyMap = new Map<string, number>();
    const activeUsers = new Set<string>();
    const modelAgg = new Map<
      string,
      {
        requestCount: number;
        totalTokens: number;
        totalInputTokens: number;
        cachedInputTokens: number;
        totalUsd: number;
      }
    >();

    for (const b of unified.activeBuckets) {
      if (isInternalProbeBucket(b)) continue;
      if (scopeType === 'bu' && b.buId !== scopeId) continue;
      if (scopeType === 'team' && b.teamId !== scopeId) continue;

      const resolvedModel = resolveModelAlias(b.servedModel);
      const pricingEntry = catalogById.get(resolvedModel);
      const bd = computeCostBreakdown({
        modelId: resolvedModel,
        inputTokens: b.inputTokens,
        cachedTokens: b.cachedInputTokens,
        outputTokens: b.outputTokens,
        thinkingTokens: b.thinkingTokens,
        pricingEntry,
      });
      const usd = b.estimatedUsd > 0 ? b.estimatedUsd : bd.costUsd;

      if (b.usageDate >= cycleStartDate && b.usageDate <= todayKey) {
        mtdSpendUsd += usd;
        mtdDailyMap.set(b.usageDate, (mtdDailyMap.get(b.usageDate) ?? 0) + usd);
      }

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;

      const dgSave =
        b.budgetAction === 'DOWNGRADE'
          ? microUsdToUsd(
              computeDowngradeSavingsMicroUsd({
                requestedModel: b.requestedModel,
                servedModel: b.servedModel,
                inputTokens: b.inputTokens,
                cachedTokens: b.cachedInputTokens,
                outputTokens: b.outputTokens,
                thinkingTokens: b.thinkingTokens,
                catalogById,
              }),
            )
          : 0;

      const toks = bd.billableInputTokens + bd.cachedInputTokens + bd.outputTokens + bd.thinkingTokens;
      const inToks = bd.billableInputTokens + bd.cachedInputTokens;

      totalSpendUsd += usd;
      totalRequests += b.requestCount;
      totalTokens += toks;
      totalInputTokens += inToks;
      totalCachedTokens += bd.cachedInputTokens;
      cacheSavingsUsd += bd.cacheSavingsUsd;
      downgradeSavingsUsd += dgSave;
      if (b.userId && scopedUserIds.has(b.userId)) {
        activeUsers.add(b.userId);
      }

      const m = modelAgg.get(resolvedModel) ?? {
        requestCount: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        cachedInputTokens: 0,
        totalUsd: 0,
      };
      m.requestCount += b.requestCount;
      m.totalTokens += toks;
      m.totalInputTokens += inToks;
      m.cachedInputTokens += bd.cachedInputTokens;
      m.totalUsd += usd;
      modelAgg.set(resolvedModel, m);
    }

    const mtdPoints: Array<{ date: string; spendUsd: number }> = [];
    const mtdCursor = new Date(cycleStartUtc.getTime());
    while (mtdCursor.getTime() <= todayUtc.getTime()) {
      const dk = getUtcDateKey(mtdCursor);
      mtdPoints.push({ date: dk, spendUsd: mtdDailyMap.get(dk) ?? 0 });
      mtdCursor.setUTCDate(mtdCursor.getUTCDate() + 1);
    }
    const statisticalForecast = computeStatisticalForecast(
      mtdPoints,
      remainingDays,
      effectiveBudgetUsd,
    );

    const elapsedFrac = Math.max(0.5, (now.getTime() - Date.parse(monthStartIso)) / 86_400_000);
    const projectedEomUsd = Number(((mtdSpendUsd / elapsedFrac) * daysInCycle).toFixed(2));
    const utilizationPct =
      effectiveBudgetUsd && effectiveBudgetUsd > 0
        ? computeUtilizationPct(totalSpendUsd, effectiveBudgetUsd)
        : null;
    const cacheHitRatePct =
      totalInputTokens > 0
        ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(1))
        : 0;
    const totalOptimizationSavingsUsd = Number((cacheSavingsUsd + downgradeSavingsUsd).toFixed(4));
    const provisionedUsersCount = scopedUsers.length;
    const activeUsersCount = activeUsers.size;
    const adoptionRatePct =
      provisionedUsersCount > 0
        ? Number(Math.min(100, (activeUsersCount / provisionedUsersCount) * 100).toFixed(1))
        : 0;

    const seatBench = opsSettings.seatBenchmarkUsdPerUser ?? 30;
    const proration =
      query.month || query.range === 'last_month' || query.range === '30d'
        ? 1
        : Math.max(1 / 30, dayKeys.length / 30);
    const paygVsSeatsSavingsUsd =
      seatBench > 0 && provisionedUsersCount > 0
        ? Number((provisionedUsersCount * seatBench * proration - totalSpendUsd).toFixed(2))
        : null;

    const topModels = Array.from(modelAgg.entries())
      .map(([modelId, m]) => {
        const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
        const provider = inferModelProvider(modelId, catalogById);
        return {
          modelId,
          displayName: entry?.displayName ?? modelId,
          provider,
          requestCount: Math.round(m.requestCount),
          totalTokens: Math.round(m.totalTokens),
          totalUsd: Number(m.totalUsd.toFixed(4)),
          sharePct:
            totalSpendUsd > 0 ? Number(((m.totalUsd / totalSpendUsd) * 100).toFixed(1)) : 0,
          cacheHitRatePct:
            m.totalInputTokens > 0
              ? Number(((m.cachedInputTokens / m.totalInputTokens) * 100).toFixed(1))
              : 0,
        };
      })
      .sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount)
      .slice(0, 10);

    const displayCurrency: DisplayCurrency =
      existingClosure?.status === 'locked'
        ? existingClosure.frozenCurrency
        : (opsSettings.displayCurrency ?? 'USD');
    const exchangeRateToUsd =
      existingClosure?.status === 'locked'
        ? existingClosure.frozenFxRate
        : (opsSettings.exchangeRateToUsd ?? 1);

    const liveSha256 = computeDeterministicChargebackSha256({
      billingMonth: targetBillingMonth,
      frozenCurrency: displayCurrency,
      frozenFxRate: exchangeRateToUsd,
      totalSpendUsd: periodSnapshot.totalSpendUsd,
      totalBudgetUsd: periodSnapshot.totalBudgetUsd,
      costCenters: periodSnapshot.costCenters,
    });
    const hasLockedChecksum =
      existingClosure?.status === 'locked' && Boolean(existingClosure.exportSha256);

    const totalAllocatedBudgetUsd = Number(
      periodSnapshot.costCenters.reduce((s, r) => s + r.allocatedBudgetUsd, 0).toFixed(2),
    );
    const totalEffectiveBudgetUsd = Number(
      periodSnapshot.costCenters.reduce((s, r) => s + r.effectiveBudgetUsd, 0).toFixed(2),
    );
    const totalActualBvaSpendUsd = Number(
      periodSnapshot.costCenters.reduce((s, r) => s + r.actualSpendUsd, 0).toFixed(2),
    );

    const report: ExecutiveReportPayload = {
      generatedAt: now.toISOString(),
      period: {
        range: query.range,
        from: rangeStartDate,
        to: rangeEndDate,
        billingMonth: targetBillingMonth,
        timezone: timeZone,
        displayCurrency,
        exchangeRateToUsd,
      },
      scope: {
        scopeType,
        scopeId,
        scopeName,
        ...(clamped ? { clamped: true } : {}),
      },
      kpis: {
        totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
        effectiveBudgetUsd,
        utilizationPct,
        totalRequests: Math.round(totalRequests),
        totalTokens: Math.round(totalTokens),
        activeUsersCount,
        provisionedUsersCount,
        adoptionRatePct,
        cacheHitRatePct,
        cacheSavingsUsd: Number(cacheSavingsUsd.toFixed(4)),
        downgradeSavingsUsd: Number(downgradeSavingsUsd.toFixed(4)),
        totalOptimizationSavingsUsd,
        paygVsSeatsSavingsUsd,
        projectedEomUsd,
        statisticalForecast,
      },
      bva: {
        summary: {
          totalAllocatedBudgetUsd,
          totalEffectiveBudgetUsd,
          totalActualSpendUsd: totalActualBvaSpendUsd,
          netVarianceUsd: Number((totalActualBvaSpendUsd - totalEffectiveBudgetUsd).toFixed(2)),
        },
        rows: periodSnapshot.costCenters,
      },
      commitments: {
        summary: commitmentsRes.summary,
        items: commitmentsRes.commitments,
      },
      topModels,
      periodLock: {
        billingMonth: targetBillingMonth,
        status: existingClosure?.status ?? 'open',
        exportSha256: hasLockedChecksum ? existingClosure!.exportSha256! : liveSha256,
        checksumSource: hasLockedChecksum ? 'period_lock' : 'live_preview',
        frozenCurrency: existingClosure?.frozenCurrency ?? displayCurrency,
        frozenFxRate: existingClosure?.frozenFxRate ?? exchangeRateToUsd,
        lockedBy: existingClosure?.lockedBy ?? null,
        lockedAt: existingClosure?.lockedAt ?? null,
        disputeNotes: existingClosure?.disputeNotes ?? null,
      },
    };

    if (query.format === 'html') {
      const html = renderExecutiveReportHtml(report);
      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header(
          'Content-Disposition',
          `inline; filename="agy-finops-executive-report-${targetBillingMonth}.html"`,
        )
        .send(html);
    }

    return report;
  });
}
