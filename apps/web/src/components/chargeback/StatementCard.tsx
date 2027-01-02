import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChargebackReportResponse, Focus12Record, HierarchyTreeResponse, SeriesResponse } from '@agy/shared';
import { ArrowRight, ChevronRight, Download, ReceiptText } from 'lucide-react';
import { getSeries } from '../../api/series';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatPercent, pluralize } from '../../utils/format';
import { downloadExportFile } from '../costs/costsUtils';
import { ExportErrorBanner } from '../costs/parts';
import { formatHumanDate } from '../finops/finopsFormat';
import { BarList } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { SERIES_COLORS, colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Skeleton, linkClass } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { Table, Th } from '../ui/Table';
import { formatPercentWhole } from '../viz';
import {
  formatChargebackMoney,
  formatChargebackUsdSubtitle,
  type ChargebackCurrencyOverride,
  type ChargebackReportWithMeta,
  type CostCentre,
} from './costCentres';

const right = 'text-right whitespace-nowrap font-mono-tabular';

export type StatementSortKey = 'cost_center' | 'budget' | 'spent' | 'projected' | 'variance';
export type StatementSortDirection = 'asc' | 'desc';

const DEFAULT_SORT_DIR: Record<StatementSortKey, StatementSortDirection> = {
  cost_center: 'asc',
  budget: 'desc',
  spent: 'desc',
  projected: 'desc',
  variance: 'desc',
};

export interface ConstituentTeamRow {
  teamId: string;
  name: string;
  buName: string | null;
  spentUsd: number;
  capUsd: number | null;
  projectedEndUsd: number | null;
  userCount: number | null;
}

export interface ConstituentModelRow {
  modelId: string;
  label: string;
  totalUsd: number;
}

function formatModelName(modelId: string): string {
  return modelId
    .replace(/^vertex_ai\//i, '')
    .replace(/^openai\//i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function compareNullable(a: number | null, b: number | null, dir: StatementSortDirection): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'asc' ? a - b : b - a;
}

/** Filters statement rows by cost center code, unit name, or nested team name, then sorts by the active column. */
export function filterAndSortStatementRows(
  rows: readonly CostCentre[],
  search: string,
  sort: { key: StatementSortKey; dir: StatementSortDirection } | null,
  teamNamesByBuId?: ReadonlyMap<string, readonly string[]>,
): CostCentre[] {
  const needle = search.trim().toLowerCase();
  const filtered = needle
    ? rows.filter((r) => {
        if ((r.code ?? 'no cost center').toLowerCase().includes(needle)) return true;
        if (r.name.toLowerCase().includes(needle)) return true;
        if (r.row.buNames.some((n) => n.toLowerCase().includes(needle))) return true;
        if (teamNamesByBuId) {
          for (const buId of r.row.buIds) {
            if ((teamNamesByBuId.get(buId) ?? []).some((t) => t.toLowerCase().includes(needle))) {
              return true;
            }
          }
        }
        return false;
      })
    : [...rows];

  if (!sort) return filtered;

  return [...filtered].sort((a, b) => {
    let cmp = 0;
    if (sort.key === 'cost_center') {
      const la = a.code ?? a.name;
      const lb = b.code ?? b.name;
      cmp = la.localeCompare(lb, undefined, { sensitivity: 'base' });
      if (sort.dir === 'desc') cmp = -cmp;
    } else if (sort.key === 'budget') {
      cmp = compareNullable(a.budgetUsd, b.budgetUsd, sort.dir);
    } else if (sort.key === 'spent') {
      cmp = sort.dir === 'asc' ? a.spentUsd - b.spentUsd : b.spentUsd - a.spentUsd;
    } else if (sort.key === 'projected') {
      cmp = compareNullable(a.likelyUsd, b.likelyUsd, sort.dir);
    } else if (sort.key === 'variance') {
      const va = a.budgetUsd === null ? null : a.row.varianceUsd;
      const vb = b.budgetUsd === null ? null : b.row.varianceUsd;
      cmp = compareNullable(va, vb, sort.dir);
    }
    return cmp !== 0 ? cmp : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

/** Extracts constituent teams for a cost center from the active billing period series and hierarchy tree. */
export function constituentTeamsForCostCentre(
  costCentre: CostCentre,
  series: SeriesResponse | null | undefined,
  tree: HierarchyTreeResponse | null | undefined,
): ConstituentTeamRow[] {
  const buSet = new Set(costCentre.row.buIds);
  const bus = tree?.organizations[0]?.businessUnits ?? [];
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const treeTeamsById = new Map(
    bus
      .filter((b) => buSet.has(b.buId))
      .flatMap((b) => b.teams.map((t) => [t.teamId, { team: t, buName: b.name }] as const)),
  );

  const merged = new Map<string, ConstituentTeamRow>();

  // 1. Selected billing month actuals from `spend_by_child` (accurate for past months too).
  for (const child of series?.spendByChild ?? []) {
    if (child.scopeType !== 'team') continue;
    const parentBuId = child.parentId ?? '';
    if (buSet.size > 0 && !buSet.has(parentBuId) && !treeTeamsById.has(child.scopeId)) continue;
    const meta = treeTeamsById.get(child.scopeId);
    merged.set(child.scopeId, {
      teamId: child.scopeId,
      name: child.scopeName || meta?.team.name || child.scopeId,
      buName: meta?.buName ?? (parentBuId ? (buNameById.get(parentBuId) ?? null) : null),
      spentUsd: child.totalUsd,
      capUsd: child.capUsd,
      projectedEndUsd: child.projectedEndUsd,
      userCount: meta?.team.userCount ?? null,
    });
  }

  // 2. Include active teams from the hierarchy tree that had $0 spend in the period.
  for (const [teamId, { team, buName }] of treeTeamsById) {
    if (!team.active || merged.has(teamId)) continue;
    merged.set(teamId, {
      teamId,
      name: team.name,
      buName,
      spentUsd: 0,
      capUsd: team.policy.monthlyUncapped ? null : team.effectiveLimitUsd,
      projectedEndUsd: null,
      userCount: team.userCount,
    });
  }

  return Array.from(merged.values()).sort(
    (a, b) => b.spentUsd - a.spentUsd || a.name.localeCompare(b.name),
  );
}

/** Aggregates constituent models across `spend_by_model` responses with FOCUS preview fallback. */
export function aggregateModelsForCostCentre(
  responses: readonly SeriesResponse[] | undefined,
  focusPreview: readonly Focus12Record[],
  buIds: readonly string[],
): ConstituentModelRow[] {
  const totals = new Map<string, number>();

  if (responses && responses.length > 0) {
    for (const res of responses) {
      for (const m of res.spendByModel ?? []) {
        if (m.totalUsd > 0) {
          totals.set(m.id, (totals.get(m.id) ?? 0) + m.totalUsd);
        }
      }
    }
  } else if (focusPreview.length > 0) {
    const buSet = new Set(buIds);
    for (const rec of focusPreview) {
      if (buSet.size > 0 && !buSet.has(rec.SubAccountId)) continue;
      if (rec.EffectiveCost > 0) {
        totals.set(rec.SkuId, (totals.get(rec.SkuId) ?? 0) + rec.EffectiveCost);
      }
    }
  }

  return Array.from(totals.entries())
    .map(([modelId, totalUsd]) => ({
      modelId,
      label: formatModelName(modelId),
      totalUsd,
    }))
    .sort((a, b) => b.totalUsd - a.totalUsd || a.label.localeCompare(b.label));
}

function status(r: CostCentre, spent: boolean) {
  if (!spent) return null;
  if (r.budgetUsd === null) return <Chip>Uncapped</Chip>;
  if (r.row.allocationHealth === 'constrained') return <Chip tone="bad">Near limit</Chip>;
  if (r.likelyUsd !== null && r.likelyUsd > r.budgetUsd) return <Chip tone="warn">Overrun risk</Chip>;
  if (r.row.allocationHealth === 'under_utilized') return <Chip>Underutilized</Chip>;
  return <Chip tone="good">On track</Chip>;
}

/** The statement itself, one row per cost centre, with search, column sorting, and expandable drill-down. */
export function StatementCard({
  rows,
  report,
  finished,
  mayAdjust,
  canRebalance = false,
  downloadHref,
  onDownload,
  series,
  tree,
  target,
  month,
  currencyOverride,
}: {
  rows: readonly CostCentre[];
  report: ChargebackReportResponse;
  finished: boolean;
  mayAdjust: boolean;
  /** When true, surfaces a direct link to rebalance budgets in `/budgets`. */
  canRebalance?: boolean;
  downloadHref?: string;
  onDownload?: () => void;
  series?: SeriesResponse | null;
  tree?: HierarchyTreeResponse | null;
  target?: { scopeType: 'org' | 'bu' | 'team'; scopeId: string };
  month?: string | null;
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: StatementSortKey; dir: StatementSortDirection } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [modelCache, setModelCache] = useState<Record<string, { loading: boolean; models: ConstituentModelRow[] }>>({});
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const inflight = useRef<Set<string>>(new Set());

  const teamNamesByBuId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const bu of tree?.organizations[0]?.businessUnits ?? []) {
      map.set(bu.buId, bu.teams.map((t) => t.name));
    }
    return map;
  }, [tree]);

  const visibleRows = useMemo(
    () => filterAndSortStatementRows(rows, search, sort, teamNamesByBuId),
    [rows, search, sort, teamNamesByBuId],
  );

  const toggleSort = (key: StatementSortKey) => {
    setSort((prev) =>
      prev && prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: DEFAULT_SORT_DIR[key] },
    );
  };
  const sortedDir = (key: StatementSortKey): StatementSortDirection | null => (sort?.key === key ? sort.dir : null);

  const periodScopeKey = `${report.billingPeriodStart}|${month ?? ''}|${target?.scopeType ?? 'org'}|${target?.scopeId ?? ''}`;

  useEffect(() => {
    setExpanded(new Set());
  }, [periodScopeKey]);

  useEffect(() => {
    setExportError(null);
  }, [periodScopeKey, downloadHref]);

  const handleFallbackDownload = useCallback(async () => {
    if (!downloadHref || exporting) return;
    setExportError(null);
    setExporting(true);
    try {
      const res = await downloadExportFile(downloadHref, 'billing-summary.csv');
      if (!res.ok) {
        setExportError(res.error);
      }
    } finally {
      setExporting(false);
    }
  }, [downloadHref, exporting]);

  const loadModelsForRow = useCallback(
    (r: CostCentre) => {
      const cacheKey = `${periodScopeKey}|${r.id}`;
      if (modelCache[cacheKey] || inflight.current.has(cacheKey)) return;
      inflight.current.add(cacheKey);
      setModelCache((prev) => ({
        ...prev,
        [cacheKey]: {
          loading: true,
          models: aggregateModelsForCostCentre(undefined, report.focusPreview ?? [], r.row.buIds),
        },
      }));

      const scopeRequests: Array<{ scopeType: 'bu' | 'team'; scopeId: string }> =
        target?.scopeType === 'team'
          ? [{ scopeType: 'team', scopeId: target.scopeId }]
          : r.row.buIds.length > 0
            ? r.row.buIds.slice(0, 6).map((buId) => ({ scopeType: 'bu' as const, scopeId: buId }))
            : target && target.scopeType === 'bu'
              ? [{ scopeType: 'bu', scopeId: target.scopeId }]
              : [];

      if (scopeRequests.length === 0) {
        inflight.current.delete(cacheKey);
        setModelCache((prev) => ({
          ...prev,
          [cacheKey]: {
            loading: false,
            models: aggregateModelsForCostCentre(undefined, report.focusPreview ?? [], r.row.buIds),
          },
        }));
        return;
      }

      Promise.all(
        scopeRequests.map((sc) =>
          getSeries(['spend_by_model'], {
            scopeType: sc.scopeType,
            scopeId: sc.scopeId,
            range: 'mtd',
            month: month ?? undefined,
          }).catch(() => null),
        ),
      )
        .then((responses) => {
          const valid = responses.filter((res): res is SeriesResponse => res !== null);
          const models = aggregateModelsForCostCentre(
            valid.length > 0 ? valid : undefined,
            report.focusPreview ?? [],
            r.row.buIds,
          );
          setModelCache((prev) => ({
            ...prev,
            [cacheKey]: { loading: false, models },
          }));
        })
        .finally(() => {
          inflight.current.delete(cacheKey);
        });
    },
    [modelCache, periodScopeKey, report.focusPreview, target, month],
  );

  const toggleExpand = (r: CostCentre) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(r.id)) {
        next.delete(r.id);
      } else {
        next.add(r.id);
        loadModelsForRow(r);
      }
      return next;
    });
  };

  const budgetsReflectCurrentConfig = Boolean(
    (report as ChargebackReportWithMeta).budgetsReflectCurrentConfig,
  );
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const usdTip = (usd: number | null | undefined, decimals?: number) =>
    formatChargebackUsdSubtitle(usd, currencyOverride, decimals) ?? undefined;
  const spent = report.summary.totalActualSpendUsd > 0 || rows.some((r) => r.row.activeUsers > 0);
  const seats = spent && rows.some((r) => typeof r.row.paygVsSeatsSavingsUsd === 'number');
  const likely = !finished && rows.some((r) => r.likelyUsd !== null);
  const last = new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString();
  const colCount = 6 + (likely ? 1 : 0) + (seats ? 1 : 0) + (mayAdjust ? 1 : 0);

  return (
    <Card
      flush
      icon={ReceiptText}
      title="Cost center statement"
      finding={`${formatHumanDate(report.billingPeriodStart, report.timezone)}–${formatHumanDate(last, report.timezone)}`}
      info={`Billing dates use ${report.timezone}. Top-ups reflect approved temporary increases this month. Select a row to inspect teams and models.${budgetsReflectCurrentConfig ? ' Budgets reflect current limits because this past month is still open.' : ''}`}
      action={
        <span className="flex flex-wrap items-center gap-2">
          {canRebalance ? (
            <Link to={{ page: 'budgets' }} data-testid="link-rebalance-in-budgets" className="ledger-btn-secondary ledger-btn-sm">
              Rebalance in Budgets
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Link>
          ) : null}
          {(onDownload || downloadHref) && rows.length > 0 ? (
            <button
              type="button"
              disabled={exporting}
              aria-busy={exporting || undefined}
              data-testid="statement-download-btn"
              onClick={() => {
                setExportError(null);
                if (onDownload) {
                  onDownload();
                } else if (downloadHref) {
                  void handleFallbackDownload();
                }
              }}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {exporting ? 'Downloading…' : 'Download'}
            </button>
          ) : null}
        </span>
      }
      testId="cost-center-bva-table"
    >
      {exportError ? (
        <div className="border-t border-line px-4 py-3">
          <ExportErrorBanner
            message={exportError}
            onDismiss={() => setExportError(null)}
            testId="statement-export-error"
          />
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title="No cost centers yet"
          detail="Add cost center codes to business units in Units & teams."
          action={
            <Link to={{ page: 'organization' }} className="ledger-btn-secondary ledger-btn-sm">
              Add cost center codes
            </Link>
          }
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line px-4 py-3">
            <SearchBox
              value={search}
              onChange={setSearch}
              label="Search cost centers"
              placeholder="Search cost center or unit…"
              testId="statement-search-input"
            />
            <div className="flex items-center gap-2 text-caption text-muted">
              <span className="font-mono-tabular">
                {search
                  ? `${visibleRows.length} of ${rows.length} cost centers`
                  : `${rows.length} cost ${rows.length === 1 ? 'center' : 'centers'} · select row to expand`}
              </span>
              {search ? (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Clear
                </button>
              ) : null}
            </div>
          </div>

          {visibleRows.length === 0 ? (
            <div className="border-t border-line px-4 py-3">
              <EmptyArt
                size="sm"
                scene="search"
                title="No cost center matches"
                detail="Try searching by cost center code, business unit name, or team name."
                action={
                  <button type="button" onClick={() => setSearch('')} className="ledger-btn-secondary">
                    Clear search
                  </button>
                }
              />
            </div>
          ) : (
            <Table bare label="Statement by cost center" minWidth={likely || seats ? 940 : 820}>
              <thead>
                <tr>
                  <Th sorted={sortedDir('cost_center')} onSort={() => toggleSort('cost_center')}>
                    Cost center
                  </Th>
                  <Th align="right" sorted={sortedDir('budget')} onSort={() => toggleSort('budget')}>
                    {budgetsReflectCurrentConfig ? 'Budget (as set today)' : 'Budget'}
                  </Th>
                  <Th align="right">Top-ups</Th>
                  <Th align="right" sorted={sortedDir('spent')} onSort={() => toggleSort('spent')}>
                    Spent
                  </Th>
                  {likely ? (
                    <Th align="right" sorted={sortedDir('projected')} onSort={() => toggleSort('projected')}>
                      Projected month-end
                    </Th>
                  ) : null}
                  <Th align="right" sorted={sortedDir('variance')} onSort={() => toggleSort('variance')}>
                    Variance
                  </Th>
                  {seats ? <Th align="right">vs. fixed seats</Th> : null}
                  <Th>Status</Th>
                  {mayAdjust ? (
                    <Th align="right">
                      <span className="sr-only">Actions</span>
                    </Th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((r) => {
                  const { row } = r;
                  const saved = row.paygVsSeatsSavingsUsd;
                  const isOpen = expanded.has(r.id);
                  const cacheKey = `${periodScopeKey}|${r.id}`;
                  const modelEntry = modelCache[cacheKey];
                  const teams = isOpen ? constituentTeamsForCostCentre(r, series, tree) : [];
                  const models = isOpen
                    ? (modelEntry?.models ?? aggregateModelsForCostCentre(undefined, report.focusPreview ?? [], r.row.buIds))
                    : [];
                  const modelsTotal = models.reduce((s, m) => s + m.totalUsd, 0);

                  return (
                    <Fragment key={r.id}>
                      <tr
                        data-testid={`statement-row-${r.id}`}
                        data-selected={isOpen ? 'true' : undefined}
                        onClick={() => toggleExpand(r)}
                        className="cursor-pointer"
                      >
                        <td>
                          <span className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid={`statement-expand-${r.id}`}
                              aria-expanded={isOpen}
                              aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${r.code ?? r.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleExpand(r);
                              }}
                              className="-ml-1.5 grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-well hover:text-ink"
                            >
                              <ChevronRight
                                className={cn('size-3.5 transition-transform duration-200', isOpen && 'rotate-90')}
                                strokeWidth={2}
                                aria-hidden="true"
                              />
                            </button>
                            <span aria-hidden="true" style={{ background: r.color }} className="size-[9px] shrink-0 rounded-[3px]" />
                            <span>
                              <span className="block font-semibold whitespace-nowrap text-ink">{r.code ?? 'No cost center'}</span>
                              <span className="block text-caption text-muted">{r.name}</span>
                            </span>
                          </span>
                        </td>
                        <td title={usdTip(row.allocatedBudgetUsd, 0)} className={cn(right, 'text-ink')}>
                          {r.budgetUsd === null ? <span className="text-muted">Uncapped</span> : fmt(row.allocatedBudgetUsd)}
                        </td>
                        <td title={usdTip(row.topUpsGrantedUsd, 0)} className={cn(right, 'text-mid')}>
                          {row.topUpsGrantedUsd > 0 ? `+${fmt(row.topUpsGrantedUsd)}` : <span className="text-muted">—</span>}
                        </td>
                        <td title={usdTip(row.actualSpendUsd, 2)} className={right}>
                          <span className="font-semibold text-ink">{fmt(row.actualSpendUsd)}</span>
                          {row.utilizationPct !== null ? (
                            <span className="block text-caption text-muted">
                              {row.utilizationPct < 1
                                ? formatPercentWhole((100 * row.actualSpendUsd) / (row.effectiveBudgetUsd || 1))
                                : formatPercent(row.utilizationPct)}{' '}
                              used
                            </span>
                          ) : null}
                        </td>
                        {likely ? (
                          <td className={cn(right, 'text-mid')}>
                            {r.likelyUsd === null ? (
                              <span title="Insufficient daily spend history to project" className="text-muted">
                                —
                              </span>
                            ) : (
                              fmt(r.likelyUsd)
                            )}
                          </td>
                        ) : null}
                        <td title={usdTip(row.varianceUsd, 0)} className={right}>
                          {r.budgetUsd === null ? (
                            <span className="text-muted">Uncapped</span>
                          ) : (
                            <span className={cn('font-medium', row.varianceUsd <= 0 ? 'text-good' : 'text-bad')}>
                              {fmt(Math.abs(row.varianceUsd))} {row.varianceUsd <= 0 ? 'left' : 'over'}
                            </span>
                          )}
                        </td>
                        {seats ? (
                          <td className={right}>
                            {typeof saved === 'number' ? (
                              <span title={usdTip(saved, 0)} className={cn('font-medium', saved >= 0 ? 'text-good' : 'text-hot')}>
                                {fmt(Math.abs(saved))} {saved >= 0 ? 'less' : 'more'}
                              </span>
                            ) : (
                              <span className="text-muted">Not set</span>
                            )}
                          </td>
                        ) : null}
                        <td>{status(r, spent)}</td>
                        {mayAdjust ? (
                          <td className="text-right" onClick={(e) => e.stopPropagation()}>
                            <Link to={{ page: 'organization' }} className={linkClass}>
                              Manage
                            </Link>
                          </td>
                        ) : null}
                      </tr>

                      {isOpen ? (
                        <tr data-testid={`statement-detail-${r.id}`} className="bg-paper/70 hover:bg-paper/70!">
                          <td colSpan={colCount} className="p-0!">
                            <div className="anim-fade grid grid-cols-1 gap-5 px-5 py-4 md:grid-cols-2">
                              {/* Constituent teams */}
                              <div className="min-w-0">
                                <div className="mb-2.5 flex items-center justify-between gap-2">
                                  <h4 className="text-caption font-semibold text-mid">
                                    Constituent teams ({teams.length})
                                  </h4>
                                  <span className="text-caption text-muted">
                                    {pluralize(row.activeUsers, 'active user')} of {row.provisionedUsers.toLocaleString('en-US')}
                                  </span>
                                </div>
                                {teams.length === 0 ? (
                                  <p className="text-small text-muted">No teams mapped to this cost center.</p>
                                ) : (
                                  <ul className="divide-y divide-line rounded-xl border border-line bg-card">
                                    {teams.slice(0, 8).map((tm) => {
                                      const tmPct =
                                        tm.capUsd && tm.capUsd > 0 ? (100 * tm.spentUsd) / tm.capUsd : null;
                                      return (
                                        <li key={tm.teamId} className="flex items-center justify-between gap-3 px-3 py-2">
                                          <div className="min-w-0">
                                            <Link
                                              to={{ page: 'costs', params: { scopeType: 'team', scopeId: tm.teamId } }}
                                              className="block truncate text-small font-medium text-ink hover:text-plot hover:underline"
                                            >
                                              {tm.name}
                                            </Link>
                                            <p className="truncate text-caption text-muted">
                                              {r.row.buIds.length > 1 && tm.buName ? `${tm.buName} · ` : ''}
                                              {tm.capUsd === null ? 'Uncapped' : `Cap ${fmt(tm.capUsd)}`}
                                              {tm.projectedEndUsd !== null && !finished
                                                ? ` · Projected ${fmt(tm.projectedEndUsd)}`
                                                : ''}
                                            </p>
                                          </div>
                                          <div className="shrink-0 text-right">
                                            <span className="block font-mono-tabular text-small font-semibold text-ink">
                                              {fmt(tm.spentUsd)}
                                            </span>
                                            {tmPct !== null ? (
                                              <span className="block font-mono-tabular text-caption text-muted">
                                                {formatPercentWhole(tmPct)}
                                              </span>
                                            ) : null}
                                          </div>
                                        </li>
                                      );
                                    })}
                                    {teams.length > 8 ? (
                                      <li className="px-3 py-2 text-caption text-muted">
                                        <Link to={{ page: 'organization' }} className={linkClass}>
                                          +{teams.length - 8} more teams in Units &amp; teams
                                        </Link>
                                      </li>
                                    ) : null}
                                  </ul>
                                )}
                              </div>

                              {/* Constituent models */}
                              <div className="min-w-0">
                                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                                  <h4 className="text-caption font-semibold text-mid">
                                    Top models
                                  </h4>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {row.cacheSavingsUsd > 0.005 ? (
                                      <Chip tone="good">Cache −{fmt(row.cacheSavingsUsd)}</Chip>
                                    ) : null}
                                    {row.downgradeSavingsUsd > 0.005 ? (
                                      <Chip tone="blue">Downgrade −{fmt(row.downgradeSavingsUsd)}</Chip>
                                    ) : null}
                                  </div>
                                </div>
                                {modelEntry?.loading && models.length === 0 ? (
                                  <Skeleton className="h-28 w-full rounded-xl" />
                                ) : models.length === 0 ? (
                                  <p className="text-small text-muted">No model spend recorded in this billing period.</p>
                                ) : (
                                  <div className="rounded-xl border border-line bg-card px-3.5 py-3">
                                    <BarList
                                      label={`Top models for ${r.code ?? r.name}`}
                                      items={models.slice(0, 6).map((m, idx) => ({
                                        id: m.modelId,
                                        label: m.label,
                                        value: m.totalUsd,
                                        display: fmt(m.totalUsd),
                                        right:
                                          modelsTotal > 0
                                            ? formatPercentWhole((100 * m.totalUsd) / modelsTotal)
                                            : undefined,
                                        color: SERIES_COLORS[idx % SERIES_COLORS.length] ?? colorFor('kind', m.modelId),
                                      }))}
                                    />
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </Table>
          )}
        </>
      )}
    </Card>
  );
}
