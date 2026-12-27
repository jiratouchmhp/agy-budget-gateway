import { useCallback, useMemo, useState } from 'react';
import {
  sortCatalogModels,
  type CatalogSortMode,
  type ModelCatalogEntry,
  type ModelProvider,
} from '@agy/shared';
import { AlertTriangle, ArrowRight, CheckCircle2, Layers, Trash2, TriangleAlert } from 'lucide-react';
import { Link, useRoute } from '../../router';
import { formatProviderLabel, pluralize } from '../../utils/format';
import { Legend, SplitBar, type SplitPart } from '../ui/Bars';
import { Card, Grid, Outlook } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { FilterBar, FilterSelect, SearchBox } from '../ui/FilterBar';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { ModelOnboardingWizard } from './ModelOnboardingWizard';
import { PriceCard } from './catalog/CatalogCharts';
import { CatalogNotices } from './catalog/CatalogNotices';
import { CatalogTable } from './catalog/CatalogTable';
import { ModelDrawer } from './catalog/ModelDrawer';
import { STATUS_FILTERS, connectionHealthOf, lifecycleOf, matchesStatus, type StatusFilter } from './catalog/modelText';
import { useModelCatalog } from './catalog/useModelCatalog';

export interface ModelCatalogProps {
  wizardOpen?: boolean;
  onWizardOpenChange?: (open: boolean) => void;
}

export const CATALOG_SORT_OPTIONS: ReadonlyArray<{ value: CatalogSortMode; label: string }> = [
  { value: 'spend', label: 'Highest spend' },
  { value: 'newest', label: 'Newest first' },
  { value: 'active', label: 'Active first' },
  { value: 'lowest_cost', label: 'Lowest cost' },
  { value: 'name', label: 'Name A–Z' },
];

export function parseCatalogSortMode(raw: string | undefined): CatalogSortMode {
  if (raw === 'newest' || raw === 'active' || raw === 'lowest_cost' || raw === 'name' || raw === 'spend') {
    return raw;
  }
  return 'spend';
}

const NO_MODELS: ModelCatalogEntry[] = [];

function CatalogInventoryCard({ models }: { models: readonly ModelCatalogEntry[] }) {
  const summary = useMemo(() => {
    let active = 0;
    let pilot = 0;
    let draft = 0;
    let off = 0;
    let healthy = 0;
    let attention = 0;
    for (const m of models) {
      const lc = lifecycleOf(m);
      if (lc === 'draft') draft += 1;
      else if (!m.enabled) off += 1;
      else if (lc === 'pilot') pilot += 1;
      else active += 1;

      const health = connectionHealthOf(m);
      if (health.label === 'Connected') healthy += 1;
      else if (health.label === 'Failed' || health.label === 'Drifted' || health.label === 'Unverified') attention += 1;
    }
    return { active, pilot, draft, off, healthy, attention };
  }, [models]);

  const parts: SplitPart[] = [
    { id: 'active', label: 'Active', value: summary.active, color: 'var(--viz-1)', display: String(summary.active) },
    { id: 'pilot', label: 'Pilot', value: summary.pilot, color: 'var(--viz-3)', display: String(summary.pilot) },
    { id: 'draft', label: 'Draft', value: summary.draft, color: 'var(--warn-fill)', display: String(summary.draft) },
    { id: 'off', label: 'Disabled', value: summary.off, color: 'var(--viz-0)', display: String(summary.off) },
  ].filter((p) => p.value > 0);

  const finding =
    summary.attention > 0
      ? `**${summary.attention}** ${summary.attention === 1 ? 'model needs' : 'models need'} a connection or sync check.`
      : `**${summary.active + summary.pilot}** of **${models.length}** ${models.length === 1 ? 'model is' : 'models are'} enabled for routing.`;

  return (
    <Card
      span={5}
      icon={Layers}
      tone={summary.attention > 0 ? 'warn' : 'good'}
      title="Catalog status"
      finding={finding}
      info="Live inventory of enabled, pilot, draft, and disabled models. Open Performance & usage for spend, latency, and spend migration charts."
      testId="model-inventory-summary-card"
      action={
        <Link
          to={{ page: 'models', view: 'analytics' }}
          data-testid="catalog-open-analytics-link"
          className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap text-small`}
        >
          Performance &amp; usage
          <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </Link>
      }
    >
      <div className="flex flex-1 flex-col justify-between gap-4">
        <div className="space-y-2.5">
          {parts.length > 0 ? (
            <>
              <SplitBar height={14} label="Models by catalog lifecycle status" parts={parts} />
              <Legend items={parts} />
            </>
          ) : (
            <p className="text-small text-muted">No models configured yet.</p>
          )}
        </div>

        <dl className="grid grid-cols-3 gap-2.5 border-t border-line pt-3">
          <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
            <dt className="text-caption text-muted">Connected</dt>
            <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
              {summary.healthy}
            </dd>
          </div>
          <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
            <dt className="text-caption text-muted">Pilot</dt>
            <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
              {summary.pilot}
            </dd>
          </div>
          <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
            <dt className="text-caption text-muted">Needs check</dt>
            <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
              {summary.attention}
            </dd>
          </div>
        </dl>
      </div>
    </Card>
  );
}

/** Inventory-first model catalog: pricing, readiness, access controls, and drawer settings. */
export function ModelCatalog({ wizardOpen = false, onWizardOpenChange }: ModelCatalogProps) {
  const { route, setParams } = useRoute();
  const open = useCallback((modelId: string) => setParams({ item: modelId }), [setParams]);
  const close = useCallback(() => setParams({ item: undefined }), [setParams]);
  const catalog = useModelCatalog(open);
  const [deleteTarget, setDeleteTarget] = useState<ModelCatalogEntry | null>(null);

  const search = route.params.q ?? '';
  const provider = (route.params.source as ModelProvider | undefined) ?? 'all';
  const status: StatusFilter = STATUS_FILTERS.find((f) => f.id === route.params.status)?.id ?? 'all';
  const sortBy = parseCatalogSortMode(route.params.sort);
  const filtered = Boolean(search) || provider !== 'all' || status !== 'all';

  const models = catalog.models ?? NO_MODELS;
  const { usage, names } = catalog;
  const providers = useMemo(
    () => [...new Set(models.map((m) => m.provider))].sort((a, b) => formatProviderLabel(a).localeCompare(formatProviderLabel(b))),
    [models],
  );
  const outlookSummary = useMemo(() => {
    let activeReady = 0;
    let attention = 0;
    let drafts = 0;
    for (const m of models) {
      const lc = lifecycleOf(m);
      if (lc === 'draft') {
        drafts += 1;
      } else if (m.enabled) {
        activeReady += 1;
      }
      const health = connectionHealthOf(m);
      if (health.label === 'Failed' || health.label === 'Drifted' || health.label === 'Unverified') {
        attention += 1;
      }
    }
    return { activeReady, attention, drafts };
  }, [models]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const cheaper = (m: ModelCatalogEntry) => (m.downgradeTargetModelId ? (names.get(m.downgradeTargetModelId) ?? m.downgradeTargetModelId) : '');
    const matched = models.filter(
      (m) =>
        (provider === 'all' || m.provider === provider) &&
        matchesStatus(m, status) &&
        [m.displayName, m.modelId, formatProviderLabel(m.provider), cheaper(m)].some((text) => text.toLowerCase().includes(q)),
    );
    return sortCatalogModels(matched, usage ?? undefined, sortBy);
  }, [models, provider, status, search, names, usage, sortBy]);
  const selected = models.find((m) => m.modelId === route.params.item) ?? null;

  if (!catalog.models) {
    return catalog.error ? (
      <LoadError what="Models" detail={catalog.error} onRetry={() => void catalog.reload()} />
    ) : (
      <div className="space-y-[18px]">
        <Grid>
          <Skeleton className="h-[340px] rounded-2xl [--span:7]" />
          <Skeleton className="h-[340px] rounded-2xl [--span:5]" />
        </Grid>
        <Skeleton className="h-[520px] rounded-2xl" />
      </div>
    );
  }

  const conflict = catalog.inUse;
  return (
    <div className="space-y-[18px]" data-testid="model-catalog-view">
      {models.length > 0 ? (
        <Outlook
          testId="catalog-outlook"
          icon={outlookSummary.attention > 0 ? AlertTriangle : CheckCircle2}
          tone={outlookSummary.attention > 0 ? 'warn' : outlookSummary.activeReady > 0 ? 'good' : 'plain'}
          title={
            outlookSummary.attention > 0
              ? `${pluralize(outlookSummary.activeReady, 'active model')} ready for routing · ${outlookSummary.attention} ${outlookSummary.attention === 1 ? 'needs' : 'need'} connection check`
              : `${pluralize(outlookSummary.activeReady, 'active model')} ready for routing`
          }
          detail={
            outlookSummary.drafts > 0
              ? `${pluralize(providers.length, 'provider')} configured · ${pluralize(outlookSummary.drafts, 'draft')} awaiting verification.`
              : `${pluralize(providers.length, 'provider')} configured across ${pluralize(models.length, 'catalog model')}.`
          }
        />
      ) : null}

      <CatalogNotices catalog={catalog} />
      {models.length > 0 ? (
        <Grid>
          <PriceCard models={models} usage={usage} span={7} />
          <CatalogInventoryCard models={models} />
        </Grid>
      ) : null}

      <FilterBar
        testId="catalog-filter-bar"
        actions={
          <span className="font-mono-tabular text-small whitespace-nowrap text-muted">
            {shown.length === models.length ? '' : `${shown.length} of `}
            {models.length} {models.length === 1 ? 'model' : 'models'}
          </span>
        }
      >
        <SearchBox
          id="models-search-input"
          testId="models-search-input"
          label="Search models"
          placeholder="Search models or providers"
          value={search}
          onChange={(next) => setParams({ q: next || undefined })}
          className="sm:w-64"
        />
        <FilterSelect
          id="models-provider-filter"
          testId="models-provider-filter"
          label="Filter by provider"
          value={provider}
          defaultValue="all"
          allLabel="All providers"
          onChange={(next) => setParams({ source: next === 'all' ? undefined : next })}
          options={providers.map((p) => ({ value: p, label: formatProviderLabel(p) }))}
          selectClassName="min-w-[148px]"
        />
        <FilterSelect
          id="models-status-filter"
          testId="models-status-filter"
          label="Filter by status"
          value={status}
          defaultValue="all"
          onChange={(next) => setParams({ status: next === 'all' ? undefined : next })}
          options={STATUS_FILTERS.map((f) => ({ value: f.id, label: f.label }))}
          selectClassName="min-w-[136px]"
        />
        <div className="inline-flex items-center gap-1.5">
          <label htmlFor="models-sort-filter" className="text-caption whitespace-nowrap text-muted">
            Sort by
          </label>
          <FilterSelect
            id="models-sort-filter"
            testId="models-sort-filter"
            label="Sort by"
            value={sortBy}
            defaultValue="spend"
            onChange={(next) => setParams({ sort: next === 'spend' ? undefined : next })}
            options={CATALOG_SORT_OPTIONS}
            selectClassName="min-w-[144px]"
          />
        </div>
      </FilterBar>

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
