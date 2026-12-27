import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { willGoOver, type BusinessUnitNode, type OrgNode, type TeamNode } from '@agy/shared';
import { useSession } from '../../session';
import { toCap, type BudgetForecasts, type BudgetKind, type BudgetNode } from './budgetForecast';
import type { UnitRow } from './BudgetTable';
import { readExpandedUnitsStorage, writeExpandedUnitsStorage, type FlatTeam } from './budgetsUtils';

export type BudgetStatusFilter = 'all' | 'over' | 'near_cap' | 'stopped';

export function parseBudgetStatusFilter(raw?: string): BudgetStatusFilter {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'over':
      return 'over';
    case 'near_cap':
    case 'alert':
    case 'downgraded':
      return 'near_cap';
    case 'stopped':
    case 'blocked':
      return 'stopped';
    default:
      return 'all';
  }
}

function matchesStatus(kind: BudgetKind, node: BudgetNode, filter: BudgetStatusFilter, forecasts: BudgetForecasts | null): boolean {
  if (filter === 'all') return true;
  if (filter === 'stopped') return node.status === 'blocked';
  if (filter === 'over') return node.active && willGoOver(toCap(kind, node, forecasts));
  return node.status === 'alert' || node.status === 'downgraded';
}

const has = (text: string | null | undefined, query: string) => (text ?? '').toLowerCase().includes(query);

/** Which units and teams this person sees and may change. */
export function useBudgetUnits(showArchived: boolean, selectedOrgId?: string | null) {
  const { role, buId, tree } = useSession();
  const organizations = tree?.organizations ?? [];
  const org =
    (selectedOrgId ? organizations.find((o) => o.orgId === selectedOrgId) : undefined) ??
    organizations[0] ??
    null;
  const ownUnit = role === 'bu_admin' ? buId : null;
  return useMemo(() => {
    const units = org?.businessUnits ?? [];
    const activeUnits = units.filter((u) => u.active);
    const teams: FlatTeam[] = units.flatMap((u) => u.teams.map((t) => ({ ...t, buName: u.name })));
    const manageableUnits = ownUnit ? units.filter((u) => u.buId === ownUnit) : units;
    const manageableTeams = ownUnit ? teams.filter((t) => t.buId === ownUnit) : teams;
    return {
      organizations,
      org,
      units,
      activeUnits,
      visibleUnits: showArchived ? units : activeUnits,
      teams,
      manageableUnits,
      manageableTeams,
      activeManageableTeams: manageableTeams.filter((t) => t.active),
      archivedCount: units.reduce((n, u) => n + (u.active ? 0 : 1) + u.teams.filter((t) => !t.active).length, 0),
      drawerOrganizations: organizations.map((o) => (ownUnit ? { ...o, businessUnits: o.businessUnits.filter((u) => u.buId === ownUnit) } : o)),
    };
  }, [organizations, org, ownUnit, showArchived]);
}

/** The rows of the table after search and filter, and which units are open. */
export function useBudgetRows({
  org,
  units,
  hideUnitRows = false,
  showArchived,
  query,
  filter,
  forecasts,
}: {
  /** Non-null only when the user can view the organization row (org_admin / finops_viewer). */
  org?: OrgNode | null;
  units: readonly BusinessUnitNode[];
  /** True for team_manager, who only sees their own team without parent unit totals. */
  hideUnitRows?: boolean;
  showArchived: boolean;
  query: string;
  filter: BudgetStatusFilter;
  forecasts: BudgetForecasts | null;
}) {
  const [openUnits, setOpenUnits] = useState<Set<string>>(() => new Set());
  const started = useRef(false);
  const teamCount = units.reduce((n, u) => n + (showArchived ? u.teams.length : u.teams.filter((t) => t.active).length), 0);

  // Closed at first when there are more than ten teams. What someone opens is remembered while the tab is open.
  useEffect(() => {
    if (started.current || units.length === 0) return;
    started.current = true;
    setOpenUnits(new Set(readExpandedUnitsStorage() ?? (teamCount > 10 ? [] : units.map((u) => u.buId))));
  }, [units, teamCount]);

  const remember = useCallback((next: Set<string>) => {
    setOpenUnits(next);
    writeExpandedUnitsStorage(next);
  }, []);
  const toggle = useCallback(
    (id: string) => {
      const next = new Set(openUnits);
      if (!next.delete(id)) next.add(id);
      remember(next);
    },
    [openUnits, remember],
  );

  const filtered = Boolean(query) || filter !== 'all';
  const showOrgRow = useMemo(() => {
    if (!org) return false;
    if (!filtered) return true;
    const q = query.toLowerCase();
    const orgText = !q || has(org.name, q) || has(org.costCenter, q);
    return orgText && matchesStatus('org', org, filter, forecasts);
  }, [org, filtered, query, filter, forecasts]);

  const rows = useMemo<UnitRow[]>(() => {
    const q = query.toLowerCase();
    return units.flatMap((bu): UnitRow[] => {
      const teams = showArchived ? bu.teams : bu.teams.filter((t) => t.active);
      if (!filtered) return [{ bu, teams, open: hideUnitRows ? true : openUnits.has(bu.buId) }];
      if (hideUnitRows) {
        const found = teams.filter((t: TeamNode) => (!q || has(t.name, q) || has(t.managerEmail, q)) && matchesStatus('team', t, filter, forecasts));
        return found.length > 0 ? [{ bu, teams: found, open: true }] : [];
      }
      const unitText = !q || has(bu.name, q) || has(bu.costCenter, q) || has(bu.buAdminEmail, q);
      const unitMatches = unitText && matchesStatus('unit', bu, filter, forecasts);
      const found = teams.filter((t: TeamNode) => (unitText || has(t.name, q) || has(t.managerEmail, q)) && matchesStatus('team', t, filter, forecasts));
      return unitMatches || found.length > 0 ? [{ bu, teams: found, open: found.length > 0 }] : [];
    });
  }, [units, hideUnitRows, showArchived, filtered, query, filter, forecasts, openUnits]);

  const counts = useMemo(() => {
    const nodes: Array<readonly [BudgetKind, BudgetNode]> = [
      ...(org ? [['org', org] as const] : []),
      ...units.flatMap((u) => [
        ...(hideUnitRows ? [] : [['unit', u] as const]),
        ...u.teams.filter((t) => showArchived || t.active).map((t) => ['team', t] as const),
      ]),
    ];
    const count = (f: BudgetStatusFilter) => nodes.filter(([kind, node]) => matchesStatus(kind, node, f, forecasts)).length;
    return { over: forecasts ? count('over') : undefined, near_cap: count('near_cap'), stopped: count('stopped') };
  }, [org, units, hideUnitRows, showArchived, forecasts]);

  const openable = hideUnitRows ? [] : rows.filter((r) => r.teams.length > 0).map((r) => r.bu.buId);
  const allOpen = openable.length > 0 && openable.every((id) => openUnits.has(id));
  return { rows, showOrgRow, counts, filtered, toggle, canOpenAll: openable.length > 0, allOpen, toggleAll: () => remember(new Set(allOpen ? [] : openable)) };
}
