import type { FastifyInstance } from 'fastify';
import {
  computeUtilizationPct,
  isFirstPartyModel,
  microUsdToUsd,
  type BillingReconciliationRow,
  type DailySpendPoint,
  type ModelSpendBreakdown,
  type OverviewStats,
  type ReconciliationStatus,
} from '@agy/shared';
import {
  getUtcBillingMonth,
  getUtcDateKey,
  getUtcMonthStartIso,
} from '../services/budgetEngine.js';
import { buildHierarchyTree, type AppServices } from './context.js';
import { listMergedBudgetAlerts } from './logs.js';

export function registerOverviewRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/overview', async () => {
    const now = new Date();
    const billingMonth = getUtcBillingMonth(now);
    const monthStartIso = getUtcMonthStartIso(now);
    const fourteenDaysAgoIso = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 13, 0, 0, 0, 0),
    ).toISOString();
    const sevenDaysAgoDate = getUtcDateKey(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6)),
    );

    const opsSettings = await services.repo.getOpsSettings();
    const billingExportTable = (
      opsSettings.bqBillingExportTable ||
      services.config.bqBillingExportTable ||
      ''
    ).trim();

    const useBigQueryFinOps = services.bqTelemetry.isFinOpsEnabled;

    const [tree, dailyAggRows, modelAggRows, catalog, alertsRes, pendingTopups, billingMap] =
      await Promise.all([
        buildHierarchyTree(services),
        useBigQueryFinOps
          ? services.bqTelemetry.getDailySpendSeries(fourteenDaysAgoIso)
          : services.repo.getDailySpendSeries(fourteenDaysAgoIso),
        useBigQueryFinOps
          ? services.bqTelemetry.getModelSpendBreakdown(monthStartIso)
          : services.repo.getModelSpendBreakdown(monthStartIso),
        services.repo.listModels(),
        listMergedBudgetAlerts(services, { limit: 20 }),
        services.repo.listTopUpRequests({ status: 'pending' }),
        billingExportTable
          ? services.bqTelemetry
              .getBillingReconciliation(sevenDaysAgoDate, billingExportTable)
              .catch((err) => {
                console.error(
                  '[overview] BigQuery Cloud Billing reconciliation query failed:',
                  err instanceof Error ? err.message : String(err),
                );
                return null;
              })
          : Promise.resolve(null),
      ]);

    const primaryOrg = tree.organizations[0];
    const monthlySpendUsd = primaryOrg?.monthlySpendUsd ?? 0;
    const orgMonthlyLimitUsd = primaryOrg?.effectiveLimitUsd ?? 5_000;
    const orgUtilizationPct = computeUtilizationPct(monthlySpendUsd, orgMonthlyLimitUsd);

    // Build complete 14-day contiguous daily series (1P Gemini vs 3P partner models + cache savings)
    const seriesByDate = new Map<string, DailySpendPoint>();
    for (let d = 13; d >= 0; d -= 1) {
      const dateStr = getUtcDateKey(
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - d)),
      );
      seriesByDate.set(dateStr, {
        date: dateStr,
        firstPartyUsd: 0,
        thirdPartyUsd: 0,
        cacheSavingsUsd: 0,
        totalUsd: 0,
        requestCount: 0,
      });
    }

    for (const row of dailyAggRows) {
      const point = seriesByDate.get(row.date);
      if (!point) continue;
      const usd = microUsdToUsd(row.costMicroUsd);
      if (isFirstPartyModel(row.provider)) {
        point.firstPartyUsd = Number((point.firstPartyUsd + usd).toFixed(4));
      } else {
        point.thirdPartyUsd = Number((point.thirdPartyUsd + usd).toFixed(4));
      }
      point.cacheSavingsUsd = Number((point.cacheSavingsUsd + row.cacheSavingsUsd).toFixed(4));
      point.totalUsd = Number((point.firstPartyUsd + point.thirdPartyUsd).toFixed(4));
      point.requestCount += row.requestCount;
    }

    const dailySeries = Array.from(seriesByDate.values());

    // Build Model Mix breakdown
    const catalogById = new Map(catalog.map((m) => [m.modelId, m]));
    const totalModelSpendMicro = modelAggRows.reduce((sum, r) => sum + r.costMicroUsd, 0);
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalCacheSavingsUsd = 0;
    let totalRequestsMonth = 0;

    const modelBreakdown: ModelSpendBreakdown[] = modelAggRows.map((row) => {
      const entry = catalogById.get(row.modelId);
      const spendUsd = microUsdToUsd(row.costMicroUsd);
      totalInputTokens += row.inputTokens;
      totalCachedTokens += row.cachedTokens;
      totalCacheSavingsUsd += row.cacheSavingsUsd;
      totalRequestsMonth += row.requestCount;

      return {
        modelId: row.modelId,
        displayName: entry?.displayName ?? row.modelId,
        provider: row.provider,
        tier: entry?.tier ?? 'pro',
        isFirstParty: isFirstPartyModel(row.provider),
        requestCount: row.requestCount,
        inputTokens: row.inputTokens,
        cachedTokens: row.cachedTokens,
        outputTokens: row.outputTokens,
        spendUsd: Number(spendUsd.toFixed(4)),
        sharePct:
          totalModelSpendMicro > 0
            ? Number(((row.costMicroUsd / totalModelSpendMicro) * 100).toFixed(1))
            : 0,
      };
    });

    const cacheHitRatePct =
      totalInputTokens > 0
        ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(1))
        : 0;

    // Honest 7-day Cloud Billing Reconciliation (zero synthetic/hardcoded drift samples!)
    const todayKey = getUtcDateKey(now);
    const yesterdayKey = getUtcDateKey(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)),
    );
    const last7 = dailySeries.slice(-7).reverse();

    let reconciliationStatus: ReconciliationStatus;
    let avgAbsDriftPct = 0;
    let reconciliationRows: BillingReconciliationRow[];

    if (!billingExportTable || !billingMap) {
      reconciliationStatus = 'NOT_CONFIGURED';
      reconciliationRows = last7.map((pt) => ({
        usageDate: pt.date,
        gatewayEstimatedUsd: Number(pt.totalUsd.toFixed(2)),
        gcpBilledNetUsd: null,
        varianceUsd: null,
        variancePct: null,
        status: 'PENDING_BILLING_EXPORT',
      }));
    } else {
      reconciliationRows = last7.map((pt) => {
        const estimated = Number(pt.totalUsd.toFixed(4));
        const billedRaw = billingMap.get(pt.date);

        if (billedRaw === undefined) {
          const isRecentLag = pt.date === todayKey || pt.date === yesterdayKey;
          return {
            usageDate: pt.date,
            gatewayEstimatedUsd: Number(estimated.toFixed(2)),
            gcpBilledNetUsd: null,
            varianceUsd: null,
            variancePct: null,
            status: isRecentLag || estimated === 0 ? 'PENDING_BILLING_EXPORT' : 'MISSING_BILLING_DATA',
          };
        }

        const billed = Number(billedRaw.toFixed(2));
        const estRounded = Number(estimated.toFixed(2));
        const varianceUsd = Number((billed - estRounded).toFixed(2));
        const variancePct =
          estRounded > 0
            ? Number(((varianceUsd / estRounded) * 100).toFixed(2))
            : billed > 0
              ? 100
              : 0;
        const status: ReconciliationStatus =
          Math.abs(variancePct) > 2.0 ? 'RATE_DRIFT_REVIEW' : 'RECONCILED';

        return {
          usageDate: pt.date,
          gatewayEstimatedUsd: estRounded,
          gcpBilledNetUsd: billed,
          varianceUsd,
          variancePct,
          status,
        };
      });

      const reconciledRows = reconciliationRows.filter((r) => r.variancePct !== null);
      avgAbsDriftPct =
        reconciledRows.length > 0
          ? Number(
              (
                reconciledRows.reduce((sum, r) => sum + Math.abs(r.variancePct ?? 0), 0) /
                reconciledRows.length
              ).toFixed(2),
            )
          : 0;

      if (reconciledRows.length === 0) {
        reconciliationStatus = 'PENDING_BILLING_EXPORT';
      } else if (reconciledRows.some((r) => r.status === 'RATE_DRIFT_REVIEW') || avgAbsDriftPct > 2.0) {
        reconciliationStatus = 'RATE_DRIFT_REVIEW';
      } else {
        reconciliationStatus = 'RECONCILED';
      }
    }

    const response: OverviewStats = {
      billingMonth,
      generatedAt: now.toISOString(),
      kpis: {
        monthlySpendUsd: Number(monthlySpendUsd.toFixed(2)),
        orgMonthlyLimitUsd: Number(orgMonthlyLimitUsd.toFixed(2)),
        orgUtilizationPct,
        activeDowngradesCount: tree.totals.downgradedCount,
        activeBlocksCount: tree.totals.blockedCount,
        pendingTopupsCount: pendingTopups.length,
        cacheSavingsUsd: Number(totalCacheSavingsUsd.toFixed(2)),
        cacheHitRatePct,
        totalRequestsMonth,
        reconciliationStatus,
        reconciliationDriftPct: avgAbsDriftPct,
      },
      dailySeries,
      modelBreakdown,
      reconciliationRows,
      recentAlerts: alertsRes.alerts,
      pendingTopups,
    };

    return response;
  });
}
