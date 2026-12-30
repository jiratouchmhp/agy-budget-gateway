import { useState } from 'react';
import { Activity, Bot, Code2, Cpu, GitBranch, Terminal, Workflow, type LucideIcon } from 'lucide-react';
import type { PortalCacheHitPoint, PortalRepoSpendRow, PortalWorkflowSpendRow } from '@agy/shared';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { BarList, type BarItem } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { TrendChart, type VizTable } from '../viz';
import { formatPortalWorkflowLabel, getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';

export type AttributionTab = 'repos' | 'workflows';

const MAX_ATTRIBUTION_ROWS = 6;

const WORKFLOW_ICON: Record<string, LucideIcon> = {
  interactive_ide: Code2,
  ci_agent: Terminal,
  background_subagent: Bot,
  api: Cpu,
};

/** Computes weighted average personal cache hit rate across active days in the series. */
export function computeSeriesCacheAvg(
  series: readonly PortalCacheHitPoint[],
  fallbackPct?: number,
): number | null {
  const active = series.filter((p) => p.requests > 0);
  if (active.length === 0) {
    return typeof fallbackPct === 'number' && Number.isFinite(fallbackPct) && fallbackPct > 0
      ? fallbackPct
      : null;
  }
  const totalReqs = active.reduce((sum, p) => sum + p.requests, 0);
  if (totalReqs <= 0) return null;
  const weighted = active.reduce((sum, p) => sum + p.cacheHitPct * p.requests, 0);
  return weighted / totalReqs;
}

/** Builds BarList rows for either repository or workflow attribution, sorted by spend descending. */
export function buildAttributionBarItems({
  tab,
  byRepo,
  byWorkflow,
  format,
}: {
  tab: AttributionTab;
  byRepo: readonly PortalRepoSpendRow[];
  byWorkflow: readonly PortalWorkflowSpendRow[];
  format: MyFormat;
}): BarItem[] {
  if (tab === 'repos') {
    const sorted = [...byRepo]
      .filter((r) => r.costUsd > 0 || r.requests > 0)
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
    const totalUsd = sorted.reduce((sum, r) => sum + Math.max(0, r.costUsd), 0);
    return sorted.slice(0, MAX_ATTRIBUTION_ROWS).map((row) => {
      const share = totalUsd > 0 ? (100 * row.costUsd) / totalUsd : null;
      return {
        id: row.repoSlug,
        label: row.repoSlug,
        value: totalUsd > 0 ? row.costUsd : row.requests,
        display: format.money(row.costUsd),
        right: share !== null ? format.percent(share) : `${row.requests}`,
        icon: GitBranch,
        color: 'var(--viz-1)',
      };
    });
  }

  const sorted = [...byWorkflow]
    .filter((w) => w.costUsd > 0 || w.requests > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
  const totalUsd = sorted.reduce((sum, w) => sum + Math.max(0, w.costUsd), 0);
  return sorted.slice(0, MAX_ATTRIBUTION_ROWS).map((row) => {
    const share = totalUsd > 0 ? (100 * row.costUsd) / totalUsd : null;
    const key = (row.workflowType ?? '').trim().toLowerCase();
    return {
      id: row.workflowType,
      label: formatPortalWorkflowLabel(row.workflowType, format.locale),
      value: totalUsd > 0 ? row.costUsd : row.requests,
      display: format.money(row.costUsd),
      right: share !== null ? format.percent(share) : `${row.requests}`,
      icon: WORKFLOW_ICON[key] ?? Workflow,
      color: 'var(--viz-1)',
    };
  });
}

/** Personal daily cache-hit trend against the team average, paired with My Repos & Workflows attribution. */
export function MyEfficiencyCard({
  cacheHitSeries = [],
  teamAvgCacheHitPct,
  personalCacheHitRatePct,
  byRepo = [],
  byWorkflow = [],
  isCurrentPeriod,
  format,
}: {
  cacheHitSeries: readonly PortalCacheHitPoint[] | undefined;
  teamAvgCacheHitPct: number | null | undefined;
  personalCacheHitRatePct: number | undefined;
  byRepo: readonly PortalRepoSpendRow[] | undefined;
  byWorkflow: readonly PortalWorkflowSpendRow[] | undefined;
  isCurrentPeriod: boolean;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const dc = getPortalDeepDiveCopy(format.locale).efficiency;
  const [tab, setTab] = useState<AttributionTab>(() =>
    byRepo.length === 0 && byWorkflow.length > 0 ? 'workflows' : 'repos',
  );

  const hasActiveCacheDays = cacheHitSeries.some((p) => p.requests > 0);
  const hasAuthoritativeRate =
    typeof personalCacheHitRatePct === 'number' && Number.isFinite(personalCacheHitRatePct);
  const personalAvg = hasAuthoritativeRate
    ? personalCacheHitRatePct
    : computeSeriesCacheAvg(cacheHitSeries, personalCacheHitRatePct);
  const teamAvg =
    typeof teamAvgCacheHitPct === 'number' && Number.isFinite(teamAvgCacheHitPct)
      ? teamAvgCacheHitPct
      : null;
  const delta =
    personalAvg !== null && teamAvg !== null
      ? Math.round(personalAvg) - Math.round(teamAvg)
      : null;

  let finding: string | null = null;
  if (personalAvg !== null && hasActiveCacheDays) {
    if (teamAvg !== null) {
      finding = fill(personalAvg >= teamAvg ? dc.findingAboveTeam : dc.findingBelowTeam, {
        personal: format.percent(personalAvg),
        team: format.percent(teamAvg),
      });
    } else {
      finding = fill(dc.findingNoTeam, { personal: format.percent(personalAvg) });
    }
  }

  const xLabels = cacheHitSeries.map((p) => format.day(p.day));
  const cacheTable: VizTable = {
    columns: [
      { label: dc.colDay },
      { label: dc.colCacheRate, align: 'right' },
      { label: dc.colRequests, align: 'right' },
    ],
    rows: [...cacheHitSeries]
      .reverse()
      .map((p) => [
        format.day(p.day),
        p.requests > 0 ? format.percent(p.cacheHitPct) : '—',
        p.requests.toLocaleString('en-US'),
      ]),
  };

  const repoItems = buildAttributionBarItems({ tab: 'repos', byRepo, byWorkflow, format });
  const workflowItems = buildAttributionBarItems({ tab: 'workflows', byRepo, byWorkflow, format });
  const activeItems = tab === 'repos' ? repoItems : workflowItems;

  return (
    <Card
      span={12}
      wide
      icon={Activity}
      title={dc.title}
      finding={finding}
      info={dc.info}
      testId="portal-efficiency-card"
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div data-testid="portal-cache-trend-pane" className="min-w-0 lg:col-span-7">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-small font-semibold text-secondary-ink">{dc.cacheHeading}</h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {personalAvg !== null && hasActiveCacheDays ? (
                <Chip tone="blue">{format.percent(personalAvg)}</Chip>
              ) : null}
              {delta !== null && hasActiveCacheDays ? (
                <Chip tone={delta >= 0 ? 'good' : 'warn'}>
                  {fill(dc.vsTeam, { delta: `${delta >= 0 ? '+' : ''}${delta}%` })}
                </Chip>
              ) : null}
            </div>
          </div>

          {hasActiveCacheDays ? (
            <TrendChart
              height={224}
              label={dc.cacheChartLabel}
              x={xLabels}
              series={[
                {
                  id: 'personal-cache-hit',
                  label: dc.personalSeries,
                  values: cacheHitSeries.map((p) => (p.requests > 0 ? p.cacheHitPct : null)),
                  color: 'var(--viz-1)',
                },
              ]}
              max={100}
              todayIsPartial={isCurrentPeriod}
              format={format.percent}
              tickFormat={(v) => `${Math.round(v)}%`}
              target={
                teamAvg !== null
                  ? {
                      value: teamAvg,
                      label: fill(dc.teamAverage, { pct: format.percent(teamAvg) }),
                    }
                  : undefined
              }
              table={cacheTable}
            />
          ) : (
            <EmptyArt size="sm" title={dc.cacheEmptyTitle} detail={dc.cacheEmptyDetail} />
          )}
        </div>

        <div
          data-testid="portal-attribution-pane"
          className="flex min-w-0 flex-col border-t border-line pt-5 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-small font-semibold whitespace-nowrap text-secondary-ink">{dc.attributionHeading}</h3>
            <Segmented
              label={dc.toggleAria}
              testId="portal-attribution-toggle"
              value={tab}
              onChange={setTab}
              options={[
                {
                  id: 'repos',
                  label: dc.tabRepos,
                  count: byRepo.length,
                  testId: 'portal-attr-tab-repos',
                },
                {
                  id: 'workflows',
                  label: dc.tabWorkflows,
                  count: byWorkflow.length,
                  testId: 'portal-attr-tab-workflows',
                },
              ]}
            />
          </div>

          {activeItems.length > 0 ? (
            <BarList
              label={tab === 'repos' ? dc.reposBarLabel : dc.workflowsBarLabel}
              items={activeItems}
            />
          ) : (
            <EmptyArt
              size="sm"
              scene="list"
              title={tab === 'repos' ? dc.reposEmptyTitle : dc.workflowsEmptyTitle}
              detail={tab === 'repos' ? dc.reposEmptyDetail : dc.workflowsEmptyDetail}
            />
          )}
        </div>
      </div>
    </Card>
  );
}
