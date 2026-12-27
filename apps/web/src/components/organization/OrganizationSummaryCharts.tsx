import { useMemo, useState, type CSSProperties } from 'react';
import type {
  HierarchyTreeResponse,
  OrgNode,
  PaginatedUsersFacets,
  UserRole,
} from '@agy/shared';
import { Building2, CalendarClock, Cpu, ShieldCheck, Users } from 'lucide-react';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatShortDate, pluralize } from '../../utils/format';
import { Card } from '../ui/Card';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';

export interface OrganizationSummaryChartsProps {
  tree: HierarchyTreeResponse;
  facets: PaginatedUsersFacets | null;
  role: UserRole | null;
  currentBuId: string | null;
  currentTeamId: string | null;
  /** Count of active workload service accounts, or null if not available for this role. */
  serviceAccountCount: number | null;
  /** Optional map of secondary member counts per BU or team (loaded for smaller orgs). */
  secondaryByBuId?: ReadonlyMap<string, number>;
  secondaryByTeamId?: ReadonlyMap<string, number>;
  onSelectBu: (buId: string, teamId?: string) => void;
}

interface HeadcountBarRow {
  id: string;
  buId: string;
  teamId?: string;
  label: string;
  activeCount: number;
  totalCount: number;
  secondaryCount: number;
  sublabel?: string;
  color: string;
}

const MAX_INITIAL_BARS = 7;

function CoverageBar({
  label,
  covered,
  total,
  unitLabel,
  delayMs,
}: {
  label: string;
  covered: number;
  total: number;
  unitLabel: string;
  delayMs: number;
}) {
  const pct = total > 0 ? Math.round((covered / total) * 100) : 0;
  const fillColor =
    total === 0
      ? 'var(--viz-0)'
      : pct >= 100
        ? 'var(--good-fill)'
        : pct >= 60
          ? 'var(--viz-1)'
          : 'var(--warn-fill)';

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-small">
        <span className="font-medium text-ink">{label}</span>
        <span className="shrink-0 font-mono-tabular text-caption text-mid">
          <strong className="font-semibold text-ink">{total > 0 ? `${pct}%` : '—'}</strong>
          {total > 0 ? ` (${covered} of ${total} ${unitLabel})` : ` (no ${unitLabel})`}
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${label}: ${pct}%`}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-2 w-full overflow-hidden rounded-full bg-well"
      >
        {total > 0 && pct > 0 ? (
          <span
            style={
              {
                width: `${Math.max(pct, 2)}%`,
                background: fillColor,
                '--d': `${delayMs}ms`,
              } as CSSProperties
            }
            className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
          />
        ) : null}
      </div>
    </div>
  );
}

/** Headcount breakdown and structure governance coverage cards for the Units & teams page. */
export function OrganizationSummaryCharts({
  tree,
  facets,
  role,
  currentBuId,
  currentTeamId,
  serviceAccountCount,
  secondaryByBuId,
  secondaryByTeamId,
  onSelectBu,
}: OrganizationSummaryChartsProps) {
  useColorVersion();
  const [showAllBars, setShowAllBars] = useState(false);

  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const isBuOrTeamScoped = (isBuAdmin && Boolean(currentBuId)) || (isTeamManager && Boolean(currentTeamId));

  const scopedOrgs = useMemo<OrgNode[]>(() => {
    return tree.organizations
      .map((org) => {
        let bus = org.businessUnits;
        if (isBuAdmin && currentBuId) {
          bus = bus.filter((b) => b.buId === currentBuId);
        } else if (isTeamManager && currentTeamId) {
          bus = bus
            .map((b) => ({
              ...b,
              teams: b.teams.filter((t) => t.teamId === currentTeamId),
            }))
            .filter((b) => b.teams.length > 0);
        }
        return { ...org, businessUnits: bus };
      })
      .filter((org) => org.businessUnits.length > 0 || isOrgAdmin || role === 'finops_viewer');
  }, [tree.organizations, isBuAdmin, isTeamManager, isOrgAdmin, role, currentBuId, currentTeamId]);

  const {
    rows,
    totalActive,
    totalPeople,
    activeOrgCount,
    activeBuCount,
    activeTeamCount,
    costCentersAssigned,
    teamsWithManager,
    populatedTeams,
    expiringTeams,
    expiringSoonCount,
    nextExpiringDate,
  } = useMemo(() => {
    const activeOrgs = scopedOrgs.filter((o) => o.active);
    const activeBus = scopedOrgs.flatMap((o) => o.businessUnits.filter((b) => b.active));
    const activeTeams = activeBus.flatMap((b) =>
      b.teams.filter((t) => t.active).map((t) => ({ ...t, buName: b.name })),
    );

    const byBuMap = new Map((facets?.byBu ?? []).map((entry) => [entry.buId, entry]));

    const computedRows: HeadcountBarRow[] = isBuOrTeamScoped
      ? activeTeams
          .map((tm) => {
            const sec = secondaryByTeamId?.get(tm.teamId) ?? 0;
            return {
              id: tm.teamId,
              buId: tm.buId,
              teamId: tm.teamId,
              label: tm.name,
              activeCount: tm.userCount,
              totalCount: tm.userCount,
              secondaryCount: sec,
              sublabel: tm.managerEmail ? `Manager: ${tm.managerEmail}` : 'No manager assigned',
              color: colorFor('team', tm.teamId),
            };
          })
          .sort((a, b) => b.activeCount - a.activeCount || a.label.localeCompare(b.label))
      : activeBus
          .map((bu) => {
            const facetEntry = byBuMap.get(bu.buId);
            const activeCount = facetEntry ? facetEntry.activeCount : bu.userCount;
            const totalCount = facetEntry ? facetEntry.totalCount : bu.userCount;
            const sec = secondaryByBuId?.get(bu.buId) ?? 0;
            const unitActiveTeams = bu.teams.filter((t) => t.active);
            const emptyTeams = unitActiveTeams.filter((t) => t.userCount === 0).length;
            const teamSummary =
              emptyTeams > 0
                ? `${pluralize(unitActiveTeams.length, 'team')} · ${emptyTeams} empty`
                : pluralize(unitActiveTeams.length, 'team');
            return {
              id: bu.buId,
              buId: bu.buId,
              label: bu.name,
              activeCount,
              totalCount,
              secondaryCount: sec,
              sublabel: bu.costCenter ? `${bu.costCenter} · ${teamSummary}` : teamSummary,
              color: colorFor('unit', bu.buId),
            };
          })
          .sort(
            (a, b) =>
              b.activeCount - a.activeCount ||
              b.totalCount - a.totalCount ||
              a.label.localeCompare(b.label),
          );

    const sumActive = facets
      ? facets.active
      : computedRows.reduce((acc, r) => acc + r.activeCount, 0);
    const sumTotal = facets
      ? facets.total
      : computedRows.reduce((acc, r) => acc + r.totalCount, 0);

    const withCostCenter = activeBus.filter((b) => Boolean(b.costCenter?.trim())).length;
    const withManager = activeTeams.filter((t) => Boolean(t.managerEmail?.trim())).length;
    const withMembers = activeTeams.filter((t) => t.userCount > 0).length;

    const nowMs = Date.now();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const expiring = activeTeams
      .filter((t) => Boolean(t.expiresAt))
      .sort((a, b) => (a.expiresAt ?? '').localeCompare(b.expiresAt ?? ''));
    const soon = expiring.filter((t) => {
      const ts = t.expiresAt ? Date.parse(t.expiresAt) : NaN;
      return Number.isFinite(ts) && ts - nowMs <= thirtyDaysMs;
    }).length;

    return {
      rows: computedRows,
      totalActive: sumActive,
      totalPeople: sumTotal,
      activeOrgCount: activeOrgs.length,
      activeBuCount: activeBus.length,
      activeTeamCount: activeTeams.length,
      costCentersAssigned: withCostCenter,
      teamsWithManager: withManager,
      populatedTeams: withMembers,
      expiringTeams: expiring.length,
      expiringSoonCount: soon,
      nextExpiringDate: expiring[0]?.expiresAt ?? null,
    };
  }, [scopedOrgs, facets, isBuOrTeamScoped, secondaryByBuId, secondaryByTeamId]);

  const maxCount = Math.max(1, ...rows.map((r) => Math.max(r.activeCount, r.totalCount)));
  const visibleRows =
    showAllBars || rows.length <= MAX_INITIAL_BARS + 1
      ? rows
      : rows.slice(0, MAX_INITIAL_BARS);
  const totalShownActive = rows.reduce((acc, r) => acc + r.activeCount, 0);

  const headcountFinding = isBuOrTeamScoped
    ? `**${totalActive.toLocaleString('en-US')}** active ${totalActive === 1 ? 'person' : 'people'} across **${pluralize(activeTeamCount, 'active team')}**. Select a team to jump to it.`
    : `**${totalActive.toLocaleString('en-US')}** active ${totalActive === 1 ? 'person' : 'people'}${totalPeople > totalActive ? ` (${totalPeople.toLocaleString('en-US')} total)` : ''} across **${pluralize(activeBuCount, 'business unit')}** and **${pluralize(activeTeamCount, 'team')}**. Select a unit to jump to it.`;

  const missingCostCenters = activeBuCount - costCentersAssigned;
  const missingManagers = activeTeamCount - teamsWithManager;
  const coverageTone =
    missingCostCenters > 0 || missingManagers > 0 || expiringSoonCount > 0 ? 'warn' : 'good';
  const coverageFinding =
    activeBuCount === 0
      ? 'Add your first business unit to track cost center and manager coverage.'
      : missingCostCenters === 0 && missingManagers === 0
        ? `Every active business unit has a cost center and all **${activeTeamCount}** teams have a manager.`
        : [
            missingCostCenters > 0
              ? `**${pluralize(missingCostCenters, 'unit')}** missing a cost center`
              : null,
            missingManagers > 0
              ? `**${pluralize(missingManagers, 'team')}** missing a manager`
              : null,
          ]
            .filter(Boolean)
            .join(' and ') + '.';

  const canOpenWorkloads = isOrgAdmin || isBuAdmin;

  return (
    <>
      <Card
        span={7}
        wide
        icon={Users}
        title={isBuOrTeamScoped ? 'Headcount by team' : 'Headcount by business unit'}
        finding={headcountFinding}
        info={
          isBuOrTeamScoped
            ? 'Active primary members per team. Selecting a bar expands and scrolls to that team below.'
            : 'Active headcount per business unit from the directory. Selecting a bar expands and scrolls to that unit below.'
        }
        testId="org-headcount-chart"
        action={
          <Link to={{ page: 'people' }} className={linkClass}>
            Open People
          </Link>
        }
      >
        {rows.length === 0 ? (
          <EmptyArt
            size="sm"
            scene="chart"
            title={isBuOrTeamScoped ? 'No active teams yet' : 'No active business units yet'}
            detail="Headcount distribution appears once units and teams are active."
          />
        ) : (
          <div className="space-y-1">
            <ul
              data-viz="bar-list"
              aria-label={isBuOrTeamScoped ? 'Headcount by team' : 'Headcount by business unit'}
              className="-my-1"
            >
              {visibleRows.map((row, idx) => {
                const share =
                  totalShownActive > 0 ? Math.round((row.activeCount / totalShownActive) * 100) : 0;
                const widthPct = maxCount > 0 ? (row.activeCount / maxCount) * 100 : 0;
                return (
                  <li key={row.id}>
                    <button
                      type="button"
                      data-testid={`org-headcount-bar-${row.id}`}
                      onClick={() => onSelectBu(row.buId, row.teamId)}
                      className="group -mx-2 block w-[calc(100%+16px)] rounded-xl px-2 py-2 text-left transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-plot"
                    >
                      <span className="flex items-center gap-2 text-small">
                        <span
                          aria-hidden="true"
                          style={{ background: row.color }}
                          className="size-2 shrink-0 rounded-[3px]"
                        />
                        <span
                          title={row.label}
                          className="min-w-0 truncate font-medium text-ink group-hover:text-plot"
                        >
                          {row.label}
                        </span>
                        {row.secondaryCount > 0 ? (
                          <span className="shrink-0 rounded-full bg-accent-subtle px-1.5 py-0.5 font-mono-tabular text-caption font-medium text-plot">
                            +{row.secondaryCount} secondary
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 font-mono-tabular font-semibold text-ink">
                          {row.activeCount.toLocaleString('en-US')}
                          {row.totalCount > row.activeCount ? (
                            <span className="font-normal text-muted">
                              {' '}
                              / {row.totalCount.toLocaleString('en-US')}
                            </span>
                          ) : null}
                        </span>
                        <span className="min-w-9 shrink-0 text-right font-mono-tabular text-caption text-muted">
                          {share}%
                        </span>
                      </span>
                      <span className="mt-1.5 block h-2 overflow-hidden rounded-full bg-well">
                        {row.activeCount > 0 ? (
                          <span
                            style={
                              {
                                width: `${Math.max(widthPct, 1.5)}%`,
                                background: row.color,
                                '--d': `${Math.min(idx, 8) * 45}ms`,
                              } as CSSProperties
                            }
                            className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                          />
                        ) : null}
                      </span>
                      {row.sublabel ? (
                        <span className="mt-1 block truncate text-caption text-muted">
                          {row.sublabel}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>

            {rows.length > MAX_INITIAL_BARS + 1 ? (
              <button
                type="button"
                aria-expanded={showAllBars}
                onClick={() => setShowAllBars((v) => !v)}
                className="mt-1 text-small font-medium text-plot hover:underline"
              >
                {showAllBars ? 'Show fewer' : `Show all ${rows.length}`}
              </button>
            ) : null}
          </div>
        )}
      </Card>

      <Card
        span={5}
        wide
        icon={ShieldCheck}
        tone={coverageTone}
        title="Structure coverage"
        finding={coverageFinding}
        info="Tracks governance metadata across your active organizations, business units, and teams: finance cost centers, assigned team managers, expiring pilot teams, and workload service accounts."
        testId="org-coverage-card"
      >
        <div className="flex flex-1 flex-col justify-between gap-4">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-line bg-paper/60 px-2.5 py-2.5">
              <div className="flex items-center gap-1 text-caption text-muted" title="Active organizations">
                <Building2 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">Orgs</span>
              </div>
              <p
                data-testid="org-kpi-active-orgs"
                className="mt-1 font-mono-tabular text-title font-semibold text-ink"
              >
                {activeOrgCount.toLocaleString('en-US')}
              </p>
              <p
                className="mt-0.5 truncate text-caption text-muted"
                title={`${pluralize(activeBuCount, 'unit')} · ${pluralize(activeTeamCount, 'team')}`}
              >
                {activeBuCount} units · {activeTeamCount} teams
              </p>
            </div>

            <div className="rounded-xl border border-line bg-paper/60 px-2.5 py-2.5">
              <div className="flex items-center gap-1 text-caption text-muted" title="Active workload service accounts">
                <Cpu className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">Workloads</span>
              </div>
              <p
                data-testid="org-kpi-service-accounts"
                className="mt-1 font-mono-tabular text-title font-semibold text-ink"
              >
                {serviceAccountCount !== null ? serviceAccountCount.toLocaleString('en-US') : '—'}
              </p>
              <p className="mt-0.5 truncate text-caption text-muted">
                {canOpenWorkloads ? (
                  <Link
                    to={{ page: 'access', view: 'automation' }}
                    className="font-medium text-plot hover:underline"
                  >
                    Manage
                  </Link>
                ) : (
                  'Active'
                )}
              </p>
            </div>

            <div
              className={cn(
                'rounded-xl border px-2.5 py-2.5',
                expiringSoonCount > 0
                  ? 'border-status-alert-border bg-warn-soft/45'
                  : 'border-line bg-paper/60',
              )}
            >
              <div className="flex items-center gap-1 text-caption text-muted" title="Teams with an expiration date">
                <CalendarClock className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">Expiring</span>
              </div>
              <p
                data-testid="org-kpi-expiring-teams"
                className={cn(
                  'mt-1 font-mono-tabular text-title font-semibold',
                  expiringSoonCount > 0 ? 'text-warn' : 'text-ink',
                )}
              >
                {expiringTeams.toLocaleString('en-US')}
              </p>
              <p className="mt-0.5 truncate text-caption text-muted">
                {nextExpiringDate ? `Next ${formatShortDate(nextExpiringDate)}` : 'None set'}
              </p>
            </div>
          </div>

          <div className="space-y-3 border-t border-line pt-3.5">
            <CoverageBar
              label="Cost centers assigned"
              covered={costCentersAssigned}
              total={activeBuCount}
              unitLabel={activeBuCount === 1 ? 'unit' : 'units'}
              delayMs={0}
            />
            <CoverageBar
              label="Teams with manager"
              covered={teamsWithManager}
              total={activeTeamCount}
              unitLabel={activeTeamCount === 1 ? 'team' : 'teams'}
              delayMs={70}
            />
            <CoverageBar
              label="Teams with members"
              covered={populatedTeams}
              total={activeTeamCount}
              unitLabel={activeTeamCount === 1 ? 'team' : 'teams'}
              delayMs={140}
            />
          </div>
        </div>
      </Card>
    </>
  );
}
