import { useCallback, useMemo, useState } from 'react';
import type { ModelCatalogEntry, ModelProvider } from '@agy/shared';
import { Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { useRoute } from '../../router';
import { formatProviderLabel } from '../../utils/format';
import { Grid } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { usePeriod, useScope } from '../ui/ScopeBar';
import { ModelOnboardingWizard } from './ModelOnboardingWizard';
import { PriceCard, SpendCard } from './catalog/CatalogCharts';
import { CatalogNotices } from './catalog/CatalogNotices';
import { CatalogTable } from './catalog/CatalogTable';
import { ModelDeepDiveSection } from './catalog/ModelDeepDiveSection';
import { ModelDrawer } from './catalog/ModelDrawer';
import { STATUS_FILTERS, matchesStatus, type StatusFilter } from './catalog/modelText';
import { useModelCatalog } from './catalog/useModelCatalog';

export interface ModelCatalogProps {
  wizardOpen?: boolean;
  onWizardOpenChange?: (open: boolean) => void;
  onResolvedScopeName?: (name: string | null) => void;
}

const NO_MODELS: ModelCatalogEntry[] = [];

/** Every model: what it costs, how much it is used, and who may use it. */
export function ModelCatalog({ wizardOpen = false, onWizardOpenChange, onResolvedScopeName }: ModelCatalogProps) {
  const { route, setParams } = useRoute();
  const scope = useScope();
  const period = usePeriod();
  const open = useCallback((modelId: string) => setParams({ item: modelId }), [setParams]);
  const close = useCallback(() => setParams({ item: undefined }), [setParams]);
  const catalog = useModelCatalog(open, scope, period, onResolvedScopeName);
  const [deleteTarget, setDeleteTarget] = useState<ModelCatalogEntry | null>(null);

  const search = route.params.q ?? '';
  const provider = (route.params.source as ModelProvider | undefined) ?? 'all';
  const status: StatusFilter = STATUS_FILTERS.find((f) => f.id === route.params.status)?.id ?? 'all';
  const filtered = Boolean(search) || provider !== 'all' || status !== 'all';

  const models = catalog.models ?? NO_MODELS;
  const { usage, names } = catalog;
  const providers = useMemo(
    () => [...new Set(models.map((m) => m.provider))].sort((a, b) => formatProviderLabel(a).localeCompare(formatProviderLabel(b))),
    [models],
  );
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const cheaper = (m: ModelCatalogEntry) => (m.downgradeTargetModelId ? (names.get(m.downgradeTargetModelId) ?? m.downgradeTargetModelId) : '');
    return models
      .filter(
        (m) =>
          (provider === 'all' || m.provider === provider) &&
          matchesStatus(m, status) &&
          [m.displayName, m.modelId, formatProviderLabel(m.provider), cheaper(m)].some((text) => text.toLowerCase().includes(q)),
      )
      .sort((a, b) => (usage?.get(b.modelId)?.spendUsd ?? 0) - (usage?.get(a.modelId)?.spendUsd ?? 0) || a.displayName.localeCompare(b.displayName));
  }, [models, provider, status, search, names, usage]);
  const selected = models.find((m) => m.modelId === route.params.item) ?? null;

  if (!catalog.models) {
    return catalog.error ? (
      <LoadError what="Models" detail={catalog.error} onRetry={() => void catalog.reload()} />
    ) : (
      <div className="space-y-[18px]">
        <Grid>
          <Skeleton className="h-[462px] rounded-2xl [--span:5]" />
          <Skeleton className="h-[462px] rounded-2xl [--span:7]" />
        </Grid>
        <Skeleton className="h-[640px] rounded-2xl" />
      </div>
    );
  }

  const conflict = catalog.inUse;
  return (
    <div className="space-y-[18px]">
      <CatalogNotices catalog={catalog} />
      {models.length > 0 ? (
        <>
          <Grid>
            <PriceCard models={models} usage={usage} />
            <SpendCard
              models={models}
              usage={usage}
              error={catalog.usageError}
              onRetry={() => void catalog.loadUsage()}
              canOpenTest={catalog.canOpenTest}
              periodLabel={period.label}
              scopeLabel={scope?.label}
            />
          </Grid>
          <ModelDeepDiveSection
            models={models}
            usage={usage}
            modelNames={names}
            scope={scope}
            period={period}
            onOpenModel={open}
          />
        </>
      ) : null}

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted" aria-hidden="true" />
          <input
            id="models-search-input"
            data-testid="models-search-input"
            type="search"
            aria-label="Search models"
            placeholder="Search models or providers"
            value={search}
            onChange={(e) => setParams({ q: e.target.value || undefined })}
            className="preline-search-soft pr-8 pl-8"
          />
          {search ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setParams({ q: undefined })}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <select
          id="models-provider-filter"
          aria-label="Filter by provider"
          value={provider}
          onChange={(e) => setParams({ source: e.target.value === 'all' ? undefined : e.target.value })}
          className="ledger-input w-auto min-w-[150px]"
        >
          <option value="all">All providers</option>
          {providers.map((p) => (
            <option key={p} value={p}>
              {formatProviderLabel(p)}
            </option>
          ))}
        </select>
        <select
          id="models-status-filter"
          aria-label="Filter by status"
          value={status}
          onChange={(e) => setParams({ status: e.target.value === 'all' ? undefined : e.target.value })}
          className="ledger-input w-auto min-w-[140px]"
        >
          {STATUS_FILTERS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
        <span className="ml-auto font-mono-tabular text-small text-muted">
          {shown.length === models.length ? '' : `${shown.length} of `}
          {models.length} {models.length === 1 ? 'model' : 'models'}
        </span>
      </div>

      {shown.length > 0 ? (
        <CatalogTable models={shown} catalog={catalog} onOpen={open} onDelete={setDeleteTarget} />
      ) : (
        <div className="rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]">
          <EmptyArt
            scene={filtered ? 'search' : 'list'}
            title={filtered ? 'No matching models' : 'No models yet'}
            detail={filtered ? 'Try a different search term or reset filters.' : 'Add a model to make it available through the gateway.'}
            action={
              filtered ? (
                <button type="button" onClick={() => setParams({ q: undefined, source: undefined, status: undefined })} className="ledger-btn-secondary">
                  Reset filters
                </button>
              ) : null
            }
          />
        </div>
      )}

      <ModelDrawer model={selected} catalog={catalog} onClose={close} onDelete={setDeleteTarget} />

      <ModelOnboardingWizard
        open={wizardOpen}
        onClose={() => onWizardOpenChange?.(false)}
        existingModels={models}
        teams={catalog.teams}
        onCreated={async () => {
          onWizardOpenChange?.(false);
          await catalog.reload();
        }}
      />

      {deleteTarget ? (
        <Dialog
          title={`Delete ${deleteTarget.displayName}?`}
          icon={Trash2}
          tone="bad"
          busy={catalog.deleting}
          onClose={() => setDeleteTarget(null)}
          testId="delete-model-confirm-banner"
          footer={
            <>
              <button type="button" disabled={catalog.deleting} onClick={() => setDeleteTarget(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                id="btn-confirm-delete-model"
                data-testid="btn-confirm-delete-model"
                disabled={catalog.deleting}
                onClick={async () => {
                  const target = deleteTarget;
                  const gone = await catalog.remove(target);
                  setDeleteTarget(null);
                  if (gone && route.params.item === target.modelId) close();
                }}
                className="ledger-btn-danger"
              >
                {catalog.deleting ? 'Deleting…' : 'Delete model'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Removes this model from the catalog, gateway routing, and workstation configs. Historical spend remains in reports.
          </p>
        </Dialog>
      ) : null}

      {conflict ? (
        <Dialog
          title={`${conflict.model.displayName} is configured as a downgrade target`}
          icon={TriangleAlert}
          tone="warn"
          busy={conflict.action === 'delete' ? catalog.deleting : catalog.switchingId === conflict.model.modelId}
          onClose={catalog.dismissInUse}
          testId="downgrade-target-conflict-banner"
          footer={
            <>
              <button type="button" onClick={catalog.dismissInUse} className="ledger-btn-secondary">
                {conflict.action === 'delete' ? 'Keep model' : 'Keep enabled'}
              </button>
              <button
                type="button"
                data-testid={conflict.action === 'delete' ? 'btn-force-delete-model' : 'btn-force-disable-model'}
                disabled={conflict.action === 'delete' ? catalog.deleting : catalog.switchingId === conflict.model.modelId}
                onClick={async () => {
                  if (conflict.action === 'delete') {
                    const gone = await catalog.remove(conflict.model, true);
                    if (gone && route.params.item === conflict.model.modelId) close();
                  } else {
                    await catalog.switchModel(conflict.model, true);
                  }
                }}
                className="ledger-btn-danger"
              >
                {conflict.action === 'delete' ? 'Delete anyway' : 'Disable anyway'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">{conflict.message}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
