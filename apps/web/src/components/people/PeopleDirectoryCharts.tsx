import { useMemo, useState, type CSSProperties } from 'react';
import type { PaginatedUsersFacets, UserRole } from '@agy/shared';
import { Building2, KeyRound, ShieldCheck, Users } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatRoleLabel, pluralize } from '../../utils/format';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor, SERIES_COLORS, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { Skeleton } from '../ui/Page';
import { DonutChart, formatCount } from '../viz';
import {
  formatDirectoryProviderLabel,
  normalizeProviderFilter,
  type PeopleFilters,
  type PeopleStatusFilter,
} from './peopleFilters';

export interface DirectoryUnitOption {
  id: string;
  label: string;
  userCount: number;
}

export interface PeopleDirectoryChartsProps {
  facets: PaginatedUsersFacets | null;
  filters: PeopleFilters;
  /** True when the signed-in user is scoped to a single BU or team (shows team bars instead of BU bars). */
  buScoped: boolean;
  units: readonly DirectoryUnitOption[];
  teams: readonly DirectoryUnitOption[];
  selectedUnitId: string;
  selectedTeamId: string;
  onSelectStatus: (status: PeopleStatusFilter) => void;
  onSelectUnit: (buId: string | null) => void;
  onSelectTeam: (teamId: string | null) => void;
  onSelectRole: (role: UserRole | null) => void;
  onSelectSource: (source: string | null) => void;
}

const MAX_BARS = 6;

function InteractiveBarList({
  items,
  selectedId,
  onSelect,
  ariaLabel,
  testIdPrefix,
}: {
  items: ReadonlyArray<{
    id: string;
    label: string;
    value: number;
    display: string;
    right?: string;
    color: string;
  }>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  ariaLabel: string;
  testIdPrefix: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const full = Math.max(1, ...items.map((i) => i.value));
  const shown = showAll || items.length <= MAX_BARS + 1 ? items : items.slice(0, MAX_BARS);

  return (
    <div className="space-y-1">
      <ul data-viz="bar-list" aria-label={ariaLabel} className="-my-1">
        {shown.map((item, idx) => {
          const pct = Math.min(100, Math.max(0, (100 * item.value) / full));
          const active = selectedId === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                data-testid={`${testIdPrefix}-${item.id}`}
                aria-pressed={active}
                onClick={() => onSelect(item.id)}
                className={cn(
                  '-mx-2 block w-[calc(100%+16px)] rounded-xl border px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-plot',
                  active
                    ? 'border-accent-border bg-accent-subtle/60'
                    : 'border-transparent hover:bg-row-hover',
                )}
              >
                <span className="flex items-center gap-2 text-small text-ink">
                  <span
                    aria-hidden="true"
                    style={{ background: item.color }}
                    className="size-2 shrink-0 rounded-[3px]"
                  />
                  <span title={item.label} className="min-w-0 truncate font-medium">
                    {item.label}
                  </span>
                  <span className="ml-auto shrink-0 font-mono-tabular font-semibold">
                    {item.display}
                  </span>
                  {item.right ? (
                    <span className="min-w-9 shrink-0 text-right font-mono-tabular text-caption text-muted">
                      {item.right}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1.5 block h-2 overflow-hidden rounded-full bg-well">
                  {item.value > 0 ? (
                    <span
                      style={
                        {
                          width: `${Math.max(pct, 1.5)}%`,
                          background: item.color,
                          '--d': `${Math.min(idx, 8) * 40}ms`,
                        } as CSSProperties
                      }
                      className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                    />
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {items.length > MAX_BARS + 1 ? (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((v) => !v)}
          className="mt-1 text-caption font-medium text-plot hover:underline"
        >
          {showAll ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      ) : null}
    </div>
  );
}

/** Server-faceted directory status, org distribution, and role/sign-in charts for the People page. */
export function PeopleDirectoryCharts({
  facets,
  filters,
  buScoped,
  units,
  teams,
  selectedUnitId,
  selectedTeamId,
  onSelectStatus,
  onSelectUnit,
  onSelectTeam,
  onSelectRole,
  onSelectSource,
}: PeopleDirectoryChartsProps) {
  useColorVersion();
  const [distributionTab, setDistributionTab] = useState<'roles' | 'sources'>('roles');

  const conflictCount = facets?.conflictCount ?? 0;
  const total = facets?.total ?? 0;
  const activeCount = facets?.active ?? 0;
  const suspendedCount = facets?.suspended ?? 0;
  const offboardedCount = facets?.offboarded ?? 0;
  const mfaEnrolled = facets?.mfaEnrolledCount ?? 0;
  const mfaPct = total > 0 ? Math.round((mfaEnrolled / total) * 100) : 0;

  const statusParts = useMemo(
    () => [
      {
        id: 'active',
        label: 'Active',
        value: activeCount,
        color: 'var(--viz-1)',
        display: formatCount(activeCount),
      },
      {
        id: 'suspended',
        label: 'Suspended',
        value: suspendedCount,
        color: 'var(--warn-fill)',
        display: formatCount(suspendedCount),
      },
      {
        id: 'offboarded',
        label: 'Offboarded',
        value: offboardedCount,
        color: 'var(--viz-0)',
        display: formatCount(offboardedCount),
      },
    ],
    [activeCount, suspendedCount, offboardedCount],
  );

  const unitBarItems = useMemo(() => {
    if (buScoped) {
      const sorted = [...teams].sort((a, b) => b.userCount - a.userCount || a.label.localeCompare(b.label));
      const sum = sorted.reduce((acc, t) => acc + t.userCount, 0);
      return sorted.map((t) => ({
        id: t.id,
        label: t.label,
        value: t.userCount,
        display: formatCount(t.userCount),
        right: sum > 0 ? `${Math.round((t.userCount / sum) * 100)}%` : '0%',
        color: colorFor('team', t.id),
      }));
    }

    const fromFacets = facets?.byBu ?? [];
    if (fromFacets.length > 0) {
      const sum = fromFacets.reduce((acc, b) => acc + b.totalCount, 0);
      return fromFacets.map((b) => ({
        id: b.buId,
        label: b.buName,
        value: b.totalCount,
        display:
          b.activeCount !== b.totalCount
            ? `${formatCount(b.activeCount)} / ${formatCount(b.totalCount)}`
            : formatCount(b.totalCount),
        right: sum > 0 ? `${Math.round((b.totalCount / sum) * 100)}%` : '0%',
        color: colorFor('unit', b.buId),
      }));
    }

    const fallback = [...units].sort((a, b) => b.userCount - a.userCount || a.label.localeCompare(b.label));
    const sum = fallback.reduce((acc, u) => acc + u.userCount, 0);
    return fallback.map((u) => ({
      id: u.id,
      label: u.label,
      value: u.userCount,
      display: formatCount(u.userCount),
      right: sum > 0 ? `${Math.round((u.userCount / sum) * 100)}%` : '0%',
      color: colorFor('unit', u.id),
    }));
  }, [buScoped, teams, facets?.byBu, units]);

  const roleBarItems = useMemo(() => {
    const entries = Object.entries(facets?.byRole ?? {}).filter(([, count]) => count > 0);
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const sum = entries.reduce((acc, [, count]) => acc + count, 0);
    return entries.map(([roleId, count], i) => ({
      id: roleId,
      label: formatRoleLabel(roleId),
      value: count,
      display: formatCount(count),
      right: sum > 0 ? `${Math.round((count / sum) * 100)}%` : '0%',
      color: SERIES_COLORS[i % SERIES_COLORS.length],
    }));
  }, [facets?.byRole]);

  const providerBarItems = useMemo(() => {
    const grouped = new Map<string, number>();
    for (const [rawKey, count] of Object.entries(facets?.byProvider ?? {})) {
      if (count <= 0) continue;
      const canonical = normalizeProviderFilter(rawKey) ?? rawKey;
      grouped.set(canonical, (grouped.get(canonical) ?? 0) + count);
    }
    const entries = Array.from(grouped.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const sum = entries.reduce((acc, [, count]) => acc + count, 0);
    return entries.map(([providerId, count], i) => ({
      id: providerId,
      label: formatDirectoryProviderLabel(providerId),
      value: count,
      display: formatCount(count),
      right: sum > 0 ? `${Math.round((count / sum) * 100)}%` : '0%',
      color: SERIES_COLORS[i % SERIES_COLORS.length],
    }));
  }, [facets?.byProvider]);

  const statusFinding = !facets
    ? null
    : conflictCount > 0
      ? `**${formatCount(activeCount)}** of ${formatCount(total)} active · **${pluralize(conflictCount, 'sign-in conflict')}** to review.`
      : `**${formatCount(activeCount)}** of ${formatCount(total)} ${total === 1 ? 'person is' : 'people are'} active.`;

  const orgFinding = !facets
    ? null
    : unitBarItems.length > 0
      ? `**${unitBarItems[0].label}** leads with ${unitBarItems[0].display} ${unitBarItems[0].value === 1 ? 'person' : 'people'}. Select a bar to filter.`
      : buScoped
        ? 'No teams populated in this unit yet.'
        : 'No business units populated yet.';

  const distFinding = !facets
    ? null
    : distributionTab === 'roles'
      ? roleBarItems.length > 0
        ? `**${pluralize(roleBarItems.length, 'role')}** represented across ${formatCount(total)} people.`
        : 'Role breakdown appears once people are added.'
      : providerBarItems.length > 0
        ? `**${pluralize(providerBarItems.length, 'sign-in source')}** active · **${mfaPct}%** with 2FA enrolled.`
        : 'Sign-in sources appear once people are added.';

  const activeLegendStatus =
    filters.status === 'active' || filters.status === 'suspended' || filters.status === 'offboarded'
      ? filters.status
      : null;

  const selectedProviderId = filters.source ? (normalizeProviderFilter(filters.source) ?? filters.source) : null;

  return (
    <>
      <Card
        span={4}
        wide
        icon={Users}
        tone={conflictCount > 0 ? 'warn' : 'blue'}
        title="Directory status"
        finding={statusFinding}
        info="Breakdown of active, suspended, and offboarded accounts across your scope. Select a status in the legend to filter the directory."
        testId="people-directory-status-card"
      >
        {!facets ? (
          <Skeleton className="h-[196px] w-full" />
        ) : total === 0 ? (
          <EmptyArt size="sm" scene="list" title="No people in directory yet" />
        ) : (
          <div className="flex flex-1 flex-col justify-between gap-3">
            <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-center">
              <div className="w-[126px] shrink-0">
                <DonutChart
                  label="Directory status distribution"
                  height={126}
                  thickness={15}
                  format={formatCount}
                  parts={statusParts}
                  centre={
                    <>
                      <b className="block font-mono-tabular text-title font-semibold text-secondary-ink">
                        {formatCount(total)}
                      </b>
                      <span className="text-caption text-muted">
                        {total === 1 ? 'person' : 'people'}
                      </span>
                    </>
                  }
                />
              </div>
              <div className="min-w-0 flex-1">
                <Legend
                  items={statusParts}
                  selected={activeLegendStatus}
                  onSelect={(id) =>
                    onSelectStatus((id as PeopleStatusFilter | null) ?? 'all')
                  }
                  className="flex-col items-start gap-1"
                />
              </div>
            </div>

            {conflictCount > 0 || filters.status === 'conflict' ? (
              <button
                type="button"
                data-testid="people-chart-conflict-pill"
                aria-pressed={filters.status === 'conflict'}
                onClick={() =>
                  onSelectStatus(filters.status === 'conflict' ? 'all' : 'conflict')
                }
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-small font-medium transition-colors',
                  filters.status === 'conflict'
                    ? 'border-status-alert-border bg-warn-soft text-warn'
                    : 'border-status-alert-border/70 bg-warn-soft/45 text-ink hover:bg-warn-soft',
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="size-3.5 shrink-0 text-warn" strokeWidth={2} aria-hidden="true" />
                  Sign-in conflicts
                </span>
                <span className="rounded-full bg-card px-2 py-0.5 font-mono-tabular text-caption font-semibold text-warn">
                  {formatCount(conflictCount)}
                </span>
              </button>
            ) : null}
          </div>
        )}
      </Card>

      <Card
        span={4}
        wide
        icon={Building2}
        title={buScoped ? 'People by team' : 'People by business unit'}
        finding={orgFinding}
        info={
          buScoped
            ? 'Headcount across teams in your business unit. Select a team to filter the directory.'
            : 'Headcount by business unit across the directory. Select a unit to filter the directory.'
        }
        testId="people-directory-org-card"
      >
        {!facets ? (
          <Skeleton className="h-[196px] w-full" />
        ) : unitBarItems.length === 0 ? (
          <EmptyArt
            size="sm"
            scene="chart"
            title={buScoped ? 'No teams populated' : 'No business units populated'}
          />
        ) : (
          <InteractiveBarList
            items={unitBarItems}
            selectedId={buScoped ? selectedTeamId || null : selectedUnitId || null}
            onSelect={(id) => {
              if (buScoped) {
                onSelectTeam(selectedTeamId === id ? null : id);
              } else {
                onSelectUnit(selectedUnitId === id ? null : id);
              }
            }}
            ariaLabel={buScoped ? 'People by team' : 'People by business unit'}
            testIdPrefix={buScoped ? 'people-chart-team' : 'people-chart-bu'}
          />
        )}
      </Card>

      <Card
        span={4}
        wide
        icon={ShieldCheck}
        title="Roles & sign-in sources"
        finding={distFinding}
        info="Switch between role distribution and sign-in identity sources. Select any bar to filter the directory below."
        testId="people-directory-roles-sources-card"
        action={
          <Segmented<'roles' | 'sources'>
            label="Breakdown dimension"
            testId="people-chart-dimension-toggle"
            value={distributionTab}
            onChange={setDistributionTab}
            options={[
              { id: 'roles', label: 'Roles' },
              { id: 'sources', label: 'Sign-in sources' },
            ]}
          />
        }
      >
        {!facets ? (
          <Skeleton className="h-[196px] w-full" />
        ) : (
          <div className="flex flex-1 flex-col justify-between gap-3">
            {distributionTab === 'roles' ? (
              roleBarItems.length === 0 ? (
                <EmptyArt size="sm" scene="chart" title="No role data yet" />
              ) : (
                <InteractiveBarList
                  items={roleBarItems}
                  selectedId={filters.role || null}
                  onSelect={(id) =>
                    onSelectRole(filters.role === id ? null : (id as UserRole))
                  }
                  ariaLabel="People by role"
                  testIdPrefix="people-chart-role"
                />
              )
            ) : providerBarItems.length === 0 ? (
              <EmptyArt size="sm" scene="chart" title="No sign-in source data yet" />
            ) : (
              <InteractiveBarList
                items={providerBarItems}
                selectedId={selectedProviderId}
                onSelect={(id) =>
                  onSelectSource(selectedProviderId === id ? null : id)
                }
                ariaLabel="People by sign-in source"
                testIdPrefix="people-chart-source"
              />
            )}

            {total > 0 ? (
              <div
                data-testid="people-mfa-enrollment-strip"
                className="flex items-center justify-between gap-3 border-t border-line pt-2.5 text-caption text-mid"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="size-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  Two-step verification (2FA)
                </span>
                <span className="font-mono-tabular">
                  <strong className="font-semibold text-ink">{mfaPct}%</strong> enrolled ({formatCount(mfaEnrolled)} of {formatCount(total)})
                </span>
              </div>
            ) : null}
          </div>
        )}
      </Card>
    </>
  );
}
