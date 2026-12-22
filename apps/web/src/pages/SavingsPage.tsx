import { useCallback, useEffect, useState } from 'react';
import type { DisplayCurrency, FinOpsEfficiencyResponse } from '@agy/shared';
import {
  getFinOpsEfficiency,
  getUsageAnalytics,
  type ExtendedTokenUsageAnalyticsResponse,
} from '../api/client';
import { SavingsOpportunitiesView } from '../components/savings/SavingsOpportunitiesView';
import { SavingsPlannerView } from '../components/savings/SavingsPlannerView';
import { LoadError, PageHeader, Skeleton, ViewTabs } from '../components/ui/Page';
import { ScopeBar, usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

export function SavingsPage() {
  const { route } = useRoute();
  const { access, capabilities } = useSession();
  const scope = useScope();
  const period = usePeriod();

  const view = activeView(route) ?? 'opportunities';
  const scopeType = scope?.scopeType;
  const scopeId = scope?.scopeId;
  const range = period.range;
  const month = period.month;

  const [efficiency, setEfficiency] = useState<FinOpsEfficiencyResponse | null>(null);
  const [loadingEff, setLoadingEff] = useState(true);
  const [effError, setEffError] = useState<string | null>(null);

  const [usage, setUsage] = useState<ExtendedTokenUsageAnalyticsResponse | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);

  const [reloadTick, setReloadTick] = useState(0);

  const displayCurrency: DisplayCurrency = capabilities.displayCurrency ?? 'USD';
  const exchangeRateToUsd =
    typeof capabilities.exchangeRateToUsd === 'number' &&
    Number.isFinite(capabilities.exchangeRateToUsd) &&
    capabilities.exchangeRateToUsd > 0
      ? capabilities.exchangeRateToUsd
      : 1;

  // Load efficiency data once per scope & period (shared between Opportunities and Try a change).
  useEffect(() => {
    if (!scopeType || !scopeId) return;
    const controller = new AbortController();
    setLoadingEff(true);
    setEffError(null);
    getFinOpsEfficiency(
      {
        scopeType,
        scopeId,
        range,
        month: month ?? undefined,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        setEfficiency(res);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setEffError(err instanceof Error ? err.message : 'Savings analysis could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingEff(false);
      });
    return () => controller.abort();
  }, [scopeType, scopeId, range, month, reloadTick]);

  // Load realized savings summary only on Opportunities view (once per scope & period).
  useEffect(() => {
    if (view !== 'opportunities' || !scopeType || !scopeId) return;
    const controller = new AbortController();
    setLoadingUsage(true);
    getUsageAnalytics(
      {
        scopeType,
        scopeId,
        range,
        month: month ?? undefined,
        childPageSize: 1,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        setUsage(res);
      })
      .catch(() => {
        // Realized savings is supplementary; Opportunities still works from efficiency data.
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingUsage(false);
      });
    return () => controller.abort();
  }, [view, scopeType, scopeId, range, month, reloadTick]);

  const handleRetry = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  const resolvedScopeLabel =
    scope?.scopeType === 'user'
      ? (efficiency?.scope.scopeName ?? usage?.scope.scopeName ?? scope.label)
      : scope?.label;

  return (
    <div className="space-y-6" data-testid="savings-page">
      <PageHeader
        title="Savings"
        lede="Where money can be saved without slowing teams down, and how much you have already kept."
      />
      <ViewTabs
        page="savings"
        views={allowedViews('savings', access)}
        active={view}
        params={route.params}
      />
      <ScopeBar periods="all" scopeLabel={resolvedScopeLabel} />

      {!scope || (loadingEff && !efficiency) ? (
        <div className="space-y-6 pt-2">
          <div className="grid grid-cols-1 gap-6 border-y border-line py-6 md:grid-cols-2">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : effError && !efficiency ? (
        <LoadError what="Savings" detail={effError} onRetry={handleRetry} />
      ) : efficiency ? (
        view === 'plan' ? (
          <SavingsPlannerView
            baseline={efficiency.whatIfBaseline}
            scopeName={efficiency.scope.scopeName}
            scopeType={efficiency.scope.scopeType}
            scopeId={efficiency.scope.scopeId}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
            onPolicyApplied={handleRetry}
          />
        ) : (
          <SavingsOpportunitiesView
            efficiency={efficiency}
            usage={usage}
            usageLoading={loadingUsage}
            periodLabel={period.label}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
          />
        )
      ) : null}
    </div>
  );
}
