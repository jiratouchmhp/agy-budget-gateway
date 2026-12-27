import { useCallback, useMemo } from 'react';
import { Link, useRoute } from '../../router';
import { Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { usePeriod, useScope } from '../ui/ScopeBar';
import { SpendCard } from './catalog/CatalogCharts';
import { ModelDeepDiveSection } from './catalog/ModelDeepDiveSection';
import { useModelCatalog } from './catalog/useModelCatalog';

export interface ModelAnalyticsViewProps {
  onResolvedScopeName?: (name: string | null) => void;
}

/** Scoped spend, request distribution, response latency, cost-vs-speed frontier, and spend migration across models. */
export function ModelAnalyticsView({ onResolvedScopeName }: ModelAnalyticsViewProps) {
  const { navigate } = useRoute();
  const scope = useScope();
  const period = usePeriod();

  const openModel = useCallback(
    (modelId: string) => {
      navigate({ page: 'models', view: 'catalog', params: { item: modelId } });
    },
    [navigate],
  );

  const catalog = useModelCatalog(openModel, scope, period, onResolvedScopeName, {
    skipReadiness: true,
  });
  const models = catalog.models;
  const totalRequests = useMemo(() => {
    if (!catalog.usage) return null;
    let total = 0;
    for (const u of catalog.usage.values()) {
      total += u.requests;
    }
    return total;
  }, [catalog.usage]);

  if (!models || (catalog.usage === null && !catalog.usageError && models.length > 0)) {
    return catalog.error ? (
      <LoadError what="Model performance" detail={catalog.error} onRetry={() => void catalog.reload()} />
    ) : (
      <div className="space-y-[18px]">
        <Skeleton className="h-[440px] rounded-2xl" />
        <Grid>
          <Skeleton className="h-[340px] rounded-2xl [--span:6]" />
          <Skeleton className="h-[340px] rounded-2xl [--span:6]" />
        </Grid>
      </div>
    );
  }

  if (models.length === 0) {
    return (
      <div className="rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]">
        <EmptyArt
          scene="chart"
          title="No models in catalog yet"
          detail="Add a model in the catalog to track spend, latency, and spend migration here."
        />
      </div>
    );
  }

  if (!catalog.usageError && totalRequests === 0) {
    return (
      <div
        data-testid="model-analytics-empty"
        className="rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
      >
        <EmptyArt
          scene="chart"
          title={`No model requests recorded for ${period.label}`}
          detail={
            scope?.label
              ? `Spend share, response latency, cost-speed frontier, and spend migration for ${scope.label} appear once requests flow through the gateway.`
              : 'Spend share, response latency, cost-speed frontier, and spend migration appear once requests flow through the gateway.'
          }
          action={
            catalog.canOpenTest ? (
              <Link
                to={{ page: 'guardrails', view: 'simulator' }}
                data-testid="analytics-empty-open-simulator"
                className="ledger-btn-secondary"
              >
                Policy simulator
              </Link>
            ) : null
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-[18px]" data-testid="model-analytics-view">
      <Grid>
        <SpendCard
          models={models}
          usage={catalog.usage}
          error={catalog.usageError}
          onRetry={() => void catalog.loadUsage()}
          canOpenTest={catalog.canOpenTest}
          periodLabel={period.label}
          scopeLabel={scope?.label}
          span={12}
        />
      </Grid>

      <ModelDeepDiveSection
        models={models}
        usage={catalog.usage}
        modelNames={catalog.names}
        scope={scope}
        period={period}
        onOpenModel={openModel}
      />
    </div>
  );
}
