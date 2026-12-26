import { useMemo, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { ArrowDownRight, ArrowRight, GitBranch, ShieldAlert, TrendingDown } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { formatTierLabel, pluralize } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { EmptyArt } from '../../ui/EmptyArt';
import { VendorMark } from '../../ui/Face';
import { Segmented } from '../../ui/KpiTabs';
import { formatMoney } from '../../viz';
import { lifecycleOf, shortRate } from './modelText';
import type { UsageByModel } from './useModelCatalog';

export interface TopologyTargetNode {
  modelId: string;
  displayName: string;
  provider: string;
  outputUsdPer1m: number | null;
  enabled: boolean;
  inCatalog: boolean;
  savingsPct: number | null;
}

export interface TopologyRouteRow {
  model: ModelCatalogEntry;
  spendUsd: number;
  spendPct: number;
  downgrade: TopologyTargetNode | null;
  fallbacks: TopologyTargetNode[];
  hasAnyRoute: boolean;
  isHighTier: boolean;
}

type TopologyFilter = 'all' | 'routed' | 'uncovered';

const TIER_RANK: Record<string, number> = {
  frontier: 0,
  pro: 1,
  flash: 2,
  flash_lite: 3,
};

function buildTargetNode(
  targetId: string,
  sourceOutputUsdPer1m: number,
  byId: ReadonlyMap<string, ModelCatalogEntry>,
): TopologyTargetNode {
  const target = byId.get(targetId);
  if (!target) {
    return {
      modelId: targetId,
      displayName: targetId,
      provider: 'custom_openai',
      outputUsdPer1m: null,
      enabled: false,
      inCatalog: false,
      savingsPct: null,
    };
  }
  const savingsPct =
    sourceOutputUsdPer1m > 0 && target.outputUsdPer1m < sourceOutputUsdPer1m
      ? Math.round(((sourceOutputUsdPer1m - target.outputUsdPer1m) / sourceOutputUsdPer1m) * 100)
      : null;
  return {
    modelId: target.modelId,
    displayName: target.displayName,
    provider: target.provider,
    outputUsdPer1m: target.outputUsdPer1m,
    enabled: target.enabled && lifecycleOf(target) !== 'draft',
    inCatalog: true,
    savingsPct,
  };
}

/**
 * Maps active frontier/pro models (and any active model configuring downgrade or failover routes)
 * into structured rows for the routing topology diagram.
 */
export function buildModelTopologyRows(
  models: readonly ModelCatalogEntry[],
  usage: UsageByModel | null,
): TopologyRouteRow[] {
  const byId = new Map(models.map((m) => [m.modelId, m]));
  const active = models.filter((m) => m.enabled && lifecycleOf(m) !== 'draft');

  return active
    .map((model): TopologyRouteRow | null => {
      const downgradeId =
        model.downgradeTargetModelId && model.downgradeTargetModelId !== model.modelId
          ? model.downgradeTargetModelId
          : null;
      const fallbackIds = (model.fallbackModelIds ?? []).filter(
        (id, idx, arr) => Boolean(id) && id !== model.modelId && arr.indexOf(id) === idx,
      );
      const isHighTier = model.tier === 'frontier' || model.tier === 'pro';
      const hasAnyRoute = Boolean(downgradeId) || fallbackIds.length > 0;
      if (!isHighTier && !hasAnyRoute) return null;

      const used = usage?.get(model.modelId);
      return {
        model,
        spendUsd: used?.spendUsd ?? 0,
        spendPct: used?.spendPct ?? 0,
        downgrade: downgradeId ? buildTargetNode(downgradeId, model.outputUsdPer1m, byId) : null,
        fallbacks: fallbackIds.map((id) => buildTargetNode(id, model.outputUsdPer1m, byId)),
        hasAnyRoute,
        isHighTier,
      };
    })
    .filter((row): row is TopologyRouteRow => row !== null)
    .sort((a, b) => {
      if (a.hasAnyRoute !== b.hasAnyRoute) return a.hasAnyRoute ? -1 : 1;
      const tierDiff = (TIER_RANK[a.model.tier] ?? 9) - (TIER_RANK[b.model.tier] ?? 9);
      if (tierDiff !== 0) return tierDiff;
      return b.spendUsd - a.spendUsd || a.model.displayName.localeCompare(b.model.displayName);
    });
}

function TargetPill({
  node,
  step,
  tone,
  onSelect,
}: {
  node: TopologyTargetNode;
  step?: number;
  tone: 'downgrade' | 'fallback';
  onSelect: (modelId: string) => void;
}) {
  const broken = !node.inCatalog || !node.enabled;
  return (
    <button
      type="button"
      data-testid={`topology-target-${node.modelId}`}
      onClick={() => node.inCatalog && onSelect(node.modelId)}
      disabled={!node.inCatalog}
      title={
        !node.inCatalog
          ? 'Referenced model is not in the catalog'
          : !node.enabled
            ? `${node.displayName} is turned off — click to open model settings`
            : `Open ${node.displayName} in drawer`
      }
      className={cn(
        'group inline-flex min-h-9 max-w-full items-center gap-2 rounded-xl border bg-card px-2.5 py-1.5 text-left transition-[border-color,box-shadow,transform] duration-150',
        node.inCatalog && 'cursor-pointer hover:-translate-y-px hover:border-line-strong hover:shadow-[var(--elevation-ledger)]',
        broken
          ? 'border-[var(--warn-fill)] border-dashed'
          : tone === 'downgrade'
            ? 'border-line'
            : 'border-line',
      )}
    >
      {step !== undefined ? (
        <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent-subtle font-mono-tabular text-caption font-semibold text-plot">
          {step}
        </span>
      ) : null}
      <VendorMark provider={node.provider} size={22} />
      <span className="min-w-0">
        <span className="block truncate text-small font-semibold text-ink group-hover:text-plot">
          {node.displayName}
        </span>
        <span className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
          {node.outputUsdPer1m !== null ? (
            <span className="font-mono-tabular">{shortRate(node.outputUsdPer1m)}/1M out</span>
          ) : null}
          {node.savingsPct !== null && node.savingsPct > 0 && tone === 'downgrade' ? (
            <span className="font-semibold text-good">−{node.savingsPct}% cost</span>
          ) : null}
          {!node.inCatalog ? (
            <span className="font-medium text-warn">Missing</span>
          ) : !node.enabled ? (
            <span className="font-medium text-warn">Turned off</span>
          ) : null}
        </span>
      </span>
    </button>
  );
}

/** Visual flow map of active frontier/pro models to their budget downgrade and error failover chains. */
export function ModelTopologyCard({
  models,
  usage,
  downgradePct = 90,
  onOpenModel,
}: {
  models: readonly ModelCatalogEntry[];
  usage: UsageByModel | null;
  downgradePct?: number;
  onOpenModel: (modelId: string) => void;
}) {
  const [filter, setFilter] = useState<TopologyFilter>('all');
  const rows = useMemo(() => buildModelTopologyRows(models, usage), [models, usage]);

  const stats = useMemo(() => {
    const withDowngrade = rows.filter((r) => r.downgrade !== null).length;
    const withFallback = rows.filter((r) => r.fallbacks.length > 0).length;
    const uncoveredHighTier = rows.filter((r) => r.isHighTier && !r.downgrade).length;
    const brokenLinks = rows.reduce((count, r) => {
      let bad = 0;
      if (r.downgrade && (!r.downgrade.inCatalog || !r.downgrade.enabled)) bad += 1;
      bad += r.fallbacks.filter((f) => !f.inCatalog || !f.enabled).length;
      return count + bad;
    }, 0);
    return { withDowngrade, withFallback, uncoveredHighTier, brokenLinks };
  }, [rows]);

  const visibleRows = useMemo(() => {
    if (filter === 'routed') return rows.filter((r) => r.hasAnyRoute);
    if (filter === 'uncovered') return rows.filter((r) => r.isHighTier && (!r.downgrade || r.fallbacks.length === 0));
    return rows;
  }, [rows, filter]);

  const hasRouted = rows.some((r) => r.hasAnyRoute);
  const hasUncovered = rows.some((r) => r.isHighTier && (!r.downgrade || r.fallbacks.length === 0));

  const finding = useMemo(() => {
    if (rows.length === 0) return null;
    if (stats.brokenLinks > 0) {
      return `**${pluralize(stats.brokenLinks, 'routing target')}** ${stats.brokenLinks === 1 ? 'is' : 'are'} disabled or missing from the catalog.`;
    }
    if (stats.uncoveredHighTier > 0) {
      return `**${pluralize(stats.withDowngrade, 'model')}** ${stats.withDowngrade === 1 ? 'steps' : 'step'} down at ${downgradePct}% cap; **${pluralize(stats.uncoveredHighTier, 'frontier or pro model')}** ${stats.uncoveredHighTier === 1 ? 'has' : 'have'} no budget downgrade target.`;
    }
    return `**${pluralize(stats.withDowngrade, 'model')}** ${stats.withDowngrade === 1 ? 'steps' : 'step'} down at ${downgradePct}% cap and **${pluralize(stats.withFallback, 'model')}** ${stats.withFallback === 1 ? 'carries' : 'carry'} error failover chains.`;
  }, [rows.length, stats, downgradePct]);

  return (
    <Card
      span={12}
      icon={GitBranch}
      tone={stats.brokenLinks > 0 ? 'warn' : 'blue'}
      title="Downgrade & fallback routing"
      finding={finding}
      info={`Shows how each active frontier or pro model shifts to a lower-cost model at ${downgradePct}% of a budget cap, and which backup models take over on upstream errors or rate limits. Select any model to edit its route.`}
      testId="model-topology-card"
      action={
        hasRouted && hasUncovered ? (
          <Segmented
            label="Filter routing topology"
            testId="model-topology-filter"
            value={filter}
            onChange={setFilter}
            options={[
              { id: 'all', label: 'All', count: rows.length },
              { id: 'routed', label: 'Routed', count: rows.filter((r) => r.hasAnyRoute).length },
              {
                id: 'uncovered',
                label: 'Gaps',
                count: rows.filter((r) => r.isHighTier && (!r.downgrade || r.fallbacks.length === 0)).length,
              },
            ]}
          />
        ) : undefined
      }
    >
      {rows.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No active routing paths"
          detail="Turn on a frontier or pro model, or configure a downgrade or failover target in any model drawer."
        />
      ) : (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center gap-2 text-caption text-mid">
            <Chip tone="hot" icon={TrendingDown}>
              {pluralize(stats.withDowngrade, 'budget downgrade')}
            </Chip>
            <Chip tone="blue" icon={GitBranch}>
              {pluralize(stats.withFallback, 'error failover chain')}
            </Chip>
            {stats.uncoveredHighTier > 0 ? (
              <Chip tone="warn" icon={ShieldAlert}>
                {pluralize(stats.uncoveredHighTier, 'frontier/pro model')} without downgrade
              </Chip>
            ) : null}
            <span className="ml-auto text-caption text-muted">Select any node to open model settings</span>
          </div>

          <ul className="space-y-2.5" aria-label="Model downgrade and failover topology">
            {visibleRows.map((row) => {
              const { model } = row;
              return (
                <li
                  key={model.modelId}
                  data-testid={`topology-row-${model.modelId}`}
                  className="rounded-xl border border-line bg-paper p-3 transition-colors hover:border-line-strong"
                >
                  <div className="grid items-center gap-3 lg:grid-cols-[minmax(220px,270px)_minmax(0,1fr)]">
                    {/* Primary source model node */}
                    <button
                      type="button"
                      data-testid={`topology-source-${model.modelId}`}
                      onClick={() => onOpenModel(model.modelId)}
                      className="group flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-card p-2.5 text-left shadow-[var(--elevation-ledger)] transition-[border-color,box-shadow,transform] duration-150 hover:-translate-y-px hover:border-plot hover:shadow-[var(--elevation-card)]"
                    >
                      <VendorMark provider={model.provider} size={32} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-body font-semibold text-secondary-ink group-hover:text-plot">
                          {model.displayName}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
                          <span>{formatTierLabel(model.tier)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{shortRate(model.outputUsdPer1m)}/1M out</span>
                          {row.spendUsd > 0 ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-tabular font-medium text-ink">
                                {formatMoney(row.spendUsd)}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </button>

                    {/* Branching routes */}
                    <div className="space-y-2">
                      {/* Budget cap downgrade branch */}
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="hidden h-px w-4 shrink-0 bg-line-strong sm:inline-block"
                        />
                        <span className="inline-flex min-w-[144px] items-center gap-1.5 rounded-lg bg-hot-soft px-2.5 py-1 text-caption font-semibold text-hot">
                          <ArrowDownRight className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
                          At {downgradePct}% cap
                        </span>
                        <ArrowRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                        {row.downgrade ? (
                          <TargetPill node={row.downgrade} tone="downgrade" onSelect={onOpenModel} />
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOpenModel(model.modelId)}
                            className="inline-flex min-h-8 items-center rounded-xl border border-dashed border-line-strong bg-card/60 px-3 py-1 text-caption text-muted transition-colors hover:border-plot hover:text-plot"
                          >
                            Stays on this model · Set downgrade target
                          </button>
                        )}
                      </div>

                      {/* Upstream error / 429 failover chain */}
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="hidden h-px w-4 shrink-0 bg-line-strong sm:inline-block"
                        />
                        <span className="inline-flex min-w-[144px] items-center gap-1.5 rounded-lg bg-accent-subtle px-2.5 py-1 text-caption font-semibold text-plot">
                          <GitBranch className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
                          On error or rate limit
                        </span>
                        <ArrowRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                        {row.fallbacks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {row.fallbacks.map((fb, idx) => (
                              <div key={fb.modelId} className="flex items-center gap-1.5">
                                {idx > 0 ? (
                                  <ArrowRight
                                    className="size-3.5 shrink-0 text-muted"
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <TargetPill
                                  node={fb}
                                  step={idx + 1}
                                  tone="fallback"
                                  onSelect={onOpenModel}
                                />
                              </div>
                            ))}
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOpenModel(model.modelId)}
                            className="inline-flex min-h-8 items-center rounded-xl border border-dashed border-line-strong bg-card/60 px-3 py-1 text-caption text-muted transition-colors hover:border-plot hover:text-plot"
                          >
                            No failover chain · Add backup model
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
}
