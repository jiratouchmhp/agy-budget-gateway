import { useMemo, useState } from 'react';
import type { BudgetRunwayResponse, BudgetRunwayRow } from '@agy/shared';
import { CircleCheck, OctagonX, Timer, TriangleAlert } from 'lucide-react';
import { getDeepDiveRunway } from '../../api/deepDive';
import { pluralize } from '../../utils/format';
import { Loaded } from '../finops/parts';
import { useRequest } from '../finops/useRequest';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { RunwayCountdownChart, formatMoney, type RunwayCountdownItem } from '../viz';

export type RunwayLevel = 'bu' | 'team' | 'user';

export const RUNWAY_PAGE_SIZE = 12;

export interface RunwaySummaryBuckets {
  critical: number;
  warning: number;
  healthy: number;
  uncapped: number;
  total: number;
}

/** Counts critical (exhausted + <=3d / >=90%), warning (<=7d / projected overrun), and healthy scopes. */
export function runwaySummaryBuckets(data: BudgetRunwayResponse): RunwaySummaryBuckets {
  const { summary } = data;
  return {
    critical: summary.exhaustedCount + summary.criticalCount,
    warning: summary.warningCount,
    healthy: summary.healthyCount,
    uncapped: summary.uncappedCount,
    total: summary.totalScopes,
  };
}

/** Maps live `/api/v1/analytics/deep-dive/runway` rows into RunwayCountdownChart items. */
export function toRunwayCountdownItems(rows: readonly BudgetRunwayRow[]): RunwayCountdownItem[] {
  return rows.map((row) => {
    const parts: string[] = [];
    if (row.scopeType === 'bu') {
      if (row.costCenter) parts.push(row.costCenter);
      else if (row.activeUsersCount > 0) parts.push(`${row.activeUsersCount} active`);
    } else if (row.parentName) {
      parts.push(row.parentName);
    }
    if (row.enforcementMode === 'shadow') {
      parts.push('Monitor only');
    }

    return {
      id: row.scopeId,
      label: row.scopeName,
      subtitle: parts.length > 0 ? parts.join(' · ') : undefined,
      daysToDowngrade: row.daysToDowngrade,
      daysToHardStop: row.daysToHardStop,
      utilizationPct: row.utilizationPct,
      spendUsd: row.mtdSpendUsd,
      limitUsd: row.monthlyUncapped ? null : row.effectiveLimitUsd,
      dailyBurnRateUsd: row.trailing7dBurnRateUsd > 0 ? row.trailing7dBurnRateUsd : row.dailyBurnRateUsd,
      projectedOverrunUsd: row.projectedOverrunUsd,
      risk: row.risk,
    };
  });
}

function levelNoun(level: RunwayLevel): [string, string] {
  if (level === 'bu') return ['business unit', 'business units'];
  if (level === 'team') return ['team', 'teams'];
  return ['user', 'users'];
}

/** One-sentence executive finding summarizing the current runway view. */
export function describeRunwayFinding(data: BudgetRunwayResponse, level: RunwayLevel): string | null {
  const buckets = runwaySummaryBuckets(data);
  if (buckets.total === 0) return null;
  const [one, many] = levelNoun(level);
  if (buckets.critical > 0) {
    const overrun =
      data.summary.totalProjectedOverrunUsd > 0.5
        ? ` — **${formatMoney(data.summary.totalProjectedOverrunUsd)}** projected overrun.`
        : '.';
    return `**${pluralize(buckets.critical, one, many)}** exhausted or within 3 days of cap${overrun}`;
  }
  if (buckets.warning > 0) {
    return `**${pluralize(buckets.warning, one, many)}** approaching cap within this billing cycle.`;
  }
  return `All **${pluralize(buckets.total, one, many)}** are on track within their monthly cap.`;
}

interface BudgetRunwayCardProps {
  rootScope: { scopeType: 'org' | 'bu' | 'team'; scopeId: string };
  allowUnits: boolean;
  defaultLevel: RunwayLevel;
  version: number;
  selectedScopeId?: string | null;
  onSelectRow?: (row: BudgetRunwayRow) => void;
}

/** Budget burn runway countdown ranked by earliest projected exhaustion across units, teams, or people. */
export function BudgetRunwayCard({
  rootScope,
  allowUnits,
  defaultLevel,
  version,
  selectedScopeId,
  onSelectRow,
}: BudgetRunwayCardProps) {
  const [level, setLevel] = useState<RunwayLevel>(defaultLevel);
  const [page, setPage] = useState(1);

  const effectiveLevel: RunwayLevel = !allowUnits && level === 'bu' ? 'team' : level;

  const key = JSON.stringify({
    scopeType: rootScope.scopeType,
    scopeId: rootScope.scopeId,
    level: effectiveLevel,
    page,
    version,
  });

  const request = useRequest(key, (signal) =>
    getDeepDiveRunway(
      {
        scopeType: rootScope.scopeType,
        scopeId: rootScope.scopeId,
        level: effectiveLevel,
        sortBy: 'daysToHardStop',
        page,
        pageSize: RUNWAY_PAGE_SIZE,
      },
      { signal },
    ),
  );

  const levelOptions = useMemo(() => {
    const opts: Array<{ id: RunwayLevel; label: string; testId: string }> = [];
    if (allowUnits) {
      opts.push({ id: 'bu', label: 'Business units', testId: 'runway-level-bu' });
    }
    opts.push(
      { id: 'team', label: 'Teams', testId: 'runway-level-team' },
      { id: 'user', label: 'At-risk users', testId: 'runway-level-user' },
    );
    return opts;
  }, [allowUnits]);

  const data = request.data;
  const buckets = useMemo(() => (data ? runwaySummaryBuckets(data) : null), [data]);
  const items = useMemo(() => (data ? toRunwayCountdownItems(data.items) : []), [data]);
  const rowById = useMemo(
    () => new Map((data?.items ?? []).map((row) => [row.scopeId, row])),
    [data?.items],
  );

  const finding = useMemo(
    () => (data ? describeRunwayFinding(data, effectiveLevel) : null),
    [data, effectiveLevel],
  );

  function handleLevelChange(next: RunwayLevel) {
    setLevel(next);
    setPage(1);
  }

  const [one, many] = levelNoun(effectiveLevel);

  return (
    <Card
      flush
      icon={Timer}
      tone={buckets && buckets.critical > 0 ? 'bad' : buckets && buckets.warning > 0 ? 'warn' : 'blue'}
      title="Budget burn runway"
      finding={finding}
      info="Ranks scopes by earliest projected cap exhaustion using trailing 7-day spend pace. Amber markers indicate the downgrade threshold; red markers indicate the hard stop."
      action={
        <Segmented
          label="Budget runway level"
          value={effectiveLevel}
          onChange={handleLevelChange}
          options={levelOptions}
          testId="runway-level-toggle"
        />
      }
      testId="budget-runway-card"
    >
      <div className={request.loading && data ? 'opacity-65 transition-opacity' : 'transition-opacity'}>
        <div className="px-[18px] pb-[18px]">
          <Loaded request={request} what="Budget burn runway" height={240}>
            {(res) => {
              const summary = runwaySummaryBuckets(res);
              if (res.items.length === 0) {
                return (
                  <EmptyArt
                    size="sm"
                    scene="done"
                    title={`No ${many} to track yet`}
                    detail="Runway projections appear once budgets have spend or caps."
                  />
                );
              }

              return (
                <>
                  <div
                    data-testid="runway-summary-badges"
                    className="mb-3 flex flex-wrap items-center justify-between gap-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Chip
                        tone={summary.critical > 0 ? 'bad' : 'plain'}
                        icon={OctagonX}
                        title={`${res.summary.exhaustedCount} exhausted, ${res.summary.criticalCount} critical (≤3d or ≥90%)`}
                      >
                        Critical ≤3d: {summary.critical.toLocaleString('en-US')}
                      </Chip>
                      <Chip
                        tone={summary.warning > 0 ? 'warn' : 'plain'}
                        icon={TriangleAlert}
                        title="Projected to cross warning or monthly cap before cycle end"
                      >
                        Warning ≤7d: {summary.warning.toLocaleString('en-US')}
                      </Chip>
                      <Chip tone="good" icon={CircleCheck}>
                        Healthy: {summary.healthy.toLocaleString('en-US')}
                      </Chip>
                      {summary.uncapped > 0 ? (
                        <Chip tone="plain">Uncapped: {summary.uncapped.toLocaleString('en-US')}</Chip>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-caption text-muted">
                      {res.summary.totalProjectedOverrunUsd > 0.5 ? (
                        <span>
                          Projected overrun{' '}
                          <strong className="font-mono-tabular font-semibold text-bad">
                            {formatMoney(res.summary.totalProjectedOverrunUsd)}
                          </strong>
                        </span>
                      ) : null}
                      <span className="font-mono-tabular">
                        Day {res.daysElapsed} of {res.daysInMonth} ({res.daysRemaining}d remaining)
                      </span>
                    </div>
                  </div>

                  <RunwayCountdownChart
                    label={`Budget burn runway countdown by ${one}`}
                    items={items}
                    daysElapsed={res.daysElapsed}
                    daysInMonth={res.daysInMonth}
                    autoSort={false}
                    selectedId={selectedScopeId}
                    onSelect={
                      onSelectRow
                        ? (id) => {
                            const row = rowById.get(id);
                            if (row) onSelectRow(row);
                          }
                        : undefined
                    }
                    header={
                      onSelectRow ? (
                        <span className="text-caption text-muted">
                          Select any bar to edit the cap or grant a top-up
                        </span>
                      ) : undefined
                    }
                  />
                </>
              );
            }}
          </Loaded>
        </div>

        {data && data.total > RUNWAY_PAGE_SIZE ? (
          <PaginationBar
            page={data.page}
            pageSize={RUNWAY_PAGE_SIZE}
            total={data.total}
            totalPages={data.totalPages}
            itemLabel={many}
            onPageChange={setPage}
          />
        ) : null}
      </div>
    </Card>
  );
}
