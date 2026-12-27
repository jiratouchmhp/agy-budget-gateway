import { useCallback, useMemo, useRef, useState } from 'react';
import { describeFirstCap, type BudgetRunwayRow, type ModelCatalogEntry, type ScopeType } from '@agy/shared';
import { Archive, CircleCheck, OctagonX, Plus, TriangleAlert, Users, Wallet, type LucideIcon } from 'lucide-react';
import { getModels, getOpsSettings, getPaginatedUsers } from '../api/client';
import { AssignMembersDrawer, type AssignMembersTarget } from '../components/AssignMembersDrawer';
import { scopeKey, toCap, useBudgetForecasts, type BudgetNode } from '../components/budgets/budgetForecast';
import { BudgetMapCard, type BudgetRoot } from '../components/budgets/BudgetMapCard';
import { BudgetRunwayCard } from '../components/budgets/BudgetRunwayCard';
import { BudgetTable } from '../components/budgets/BudgetTable';
import { buildAncestorAllowedModels, formatCapMoney } from '../components/budgets/budgetsUtils';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import { DeveloperDefaultsCard } from '../components/budgets/DeveloperDefaultsCard';
import { OrganizationStructureView } from '../components/budgets/OrganizationStructureView';
import { RebalanceBudgetDialog } from '../components/budgets/RebalanceBudgetDialog';
import { useBudgetMenus } from '../components/budgets/useBudgetMenus';
import { parseBudgetStatusFilter, useBudgetRows, useBudgetUnits, type BudgetStatusFilter } from '../components/budgets/useBudgetTree';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { Segmented } from '../components/ui/KpiTabs';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { SearchBox } from '../components/ui/SearchBox';
import type { Tone } from '../components/ui/tones';
import { formatMoney } from '../components/viz';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

const OUTLOOK_ICONS: Partial<Record<Tone, LucideIcon>> = { good: CircleCheck, warn: TriangleAlert, bad: OctagonX };

function clock(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
}

export function BudgetsPage() {
  const { route, setParams } = useRoute();
  const { access, role, can, userId, email, buId, teamId, capabilities, tree, treeError, reloadTree, refreshInbox } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  const views = useMemo(() => allowedViews('budgets', access), [access]);
  const effectiveView = resolveActiveView(route, views, 'allocations');

  const query = (route.params.q ?? '').trim();
  const filter = parseBudgetStatusFilter(route.params.status);
  const [showArchived, setShowArchived] = useState(false);
  const { org, units, activeUnits, visibleUnits, teams, manageableUnits, manageableTeams, activeManageableTeams, archivedCount, drawerOrganizations } =
    useBudgetUnits(showArchived);

  const [version, setVersion] = useState(0);
  const { forecasts, error: forecastError, retry } = useBudgetForecasts(Boolean(org), version);

  // What this person is responsible for. The organization's other units are hidden from unit admins and team managers.
  const root = useMemo<BudgetRoot | null>(() => {
    const team = isTeamManager ? teams.find((t) => t.teamId === teamId) : undefined;
    if (team) return { kind: 'team', node: team };
    const unit = isBuAdmin ? units.find((u) => u.buId === buId) : undefined;
    if (unit) return { kind: 'unit', node: unit };
    return org ? { kind: 'org', node: org, units: activeUnits } : null;
  }, [org, units, activeUnits, teams, isTeamManager, isBuAdmin, teamId, buId]);

  const { rows, showOrgRow, counts, filtered, toggle, canOpenAll, allOpen, toggleAll } = useBudgetRows({
    org: root?.kind === 'org' ? org : null,
    units: visibleUnits,
    hideUnitRows: root?.kind === 'team',
    showArchived,
    query,
    filter,
    forecasts,
  });

  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [assignTarget, setAssignTarget] = useState<AssignMembersTarget | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [loadingRunwayScopeId, setLoadingRunwayScopeId] = useState<string | null>(null);
  const runwayLookupSeq = useRef(0);

  // Model catalog refreshes whenever the cap drawer opens so newly verified or disabled models stay in sync.
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const tzLoaded = useRef(false);
  const loadPolicyDetails = useCallback(() => {
    getModels().then(setModels, () => undefined);
    if (!tzLoaded.current && can.canViewSettingsReadOnly) {
      getOpsSettings()
        .then((ops) => {
          tzLoaded.current = true;
          if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
        })
        .catch(() => {
          tzLoaded.current = false;
        });
    }
  }, [can.canViewSettingsReadOnly]);

  const afterChange = useCallback(() => {
    void reloadTree();
    refreshInbox();
    setVersion((v) => v + 1);
  }, [reloadTree, refreshInbox]);

  const { orgMenuItems, buildUnitMenuItems, buildTeamMenuItems, canManageTeamInBu, canManageOrgAndBus } = useBudgetMenus({
    primaryOrg: org,
    activeBusinessUnits: activeUnits,
    activeTeamsInScope: activeManageableTeams,
    setEntityDrawer,
    setTopUpTarget,
    setDeleteTarget,
    setAssignTarget,
  });

  function editCap(scopeType: ScopeType, scopeId: string, node: BudgetNode, parentLimitUsd: number | null, unitId?: string) {
    loadPolicyDetails();
    const forecast = forecasts?.byScope.get(scopeKey(scopeType === 'bu' ? 'unit' : scopeType === 'org' ? 'org' : 'team', scopeId));
    setPolicyTarget({
      scopeType,
      scopeId,
      scopeName: node.name,
      policy: node.policy,
      monthlySpendUsd: node.monthlySpendUsd,
      activeTopupUsd: node.activeTopupUsd,
      parentLimitUsd,
      buId: unitId,
      ancestorAllowedModels: buildAncestorAllowedModels(org, units, teams, scopeType, unitId),
      trend: forecasts && forecast ? { days: forecasts.days, values: forecast.values, projectedEndUsd: forecast.projectedEndUsd } : undefined,
    });
  }

  const capped = (nodes: readonly BudgetNode[]) => nodes.filter((n) => n.active && !n.policy.monthlyUncapped && n.effectiveLimitUsd > 0).length;
  const canMove = isOrgAdmin && (capped(teams) >= 2 || capped(activeUnits) >= 2);

  const moreItems: MenuItem[] = [];
  if (org && can.canEditMemberCaps) {
    moreItems.push({ id: 'bulk-apply-cap', label: 'Bulk edit user caps', hint: 'Update monthly and daily caps across multiple users', icon: Users, onSelect: () => setBulkOpen(true) });
  }
  if (archivedCount > 0) {
    moreItems.push({
      id: 'toggle-archived',
      label: showArchived ? 'Hide archived business units and teams' : `Show archived (${archivedCount})`,
      icon: Archive,
      onSelect: () => setShowArchived((v) => !v),
    });
  }

  const outlook = useMemo(() => {
    if (!org || !root || (!forecasts && !forecastError)) return null;
    if (root.kind === 'team') return describeFirstCap([toCap('team', root.node, forecasts)]);
    if (root.kind === 'unit') {
      return describeFirstCap([
        toCap('unit', root.node, forecasts),
        ...root.node.teams.filter((t) => t.active).map((t) => toCap('team', t, forecasts)),
      ]);
    }
    return describeFirstCap([
      toCap('org', org, forecasts),
      ...activeUnits.flatMap((u) => [toCap('unit', u, forecasts), ...u.teams.filter((t) => t.active).map((t) => toCap('team', t, forecasts))]),
    ]);
  }, [org, root, activeUnits, forecasts, forecastError]);

  const rootCap = root && !root.node.policy.monthlyUncapped ? root.node.effectiveLimitUsd : null;

  const orgCap = org && !org.policy.monthlyUncapped ? org.effectiveLimitUsd : null;
  const unitCaps = activeUnits.reduce((sum, u) => sum + (u.policy.monthlyUncapped ? 0 : u.effectiveLimitUsd), 0);
  const overBy = root?.kind === 'org' && orgCap !== null && orgCap > 0 ? Math.max(0, unitCaps - orgCap) : 0;

  const canInteractWithRunway = isOrgAdmin || isBuAdmin || isTeamManager;
  const runwayRootScope = useMemo<{ scopeType: 'org' | 'bu' | 'team'; scopeId: string } | null>(() => {
    if (!root) return null;
    if (root.kind === 'org') return { scopeType: 'org', scopeId: root.node.orgId };
    if (root.kind === 'unit') return { scopeType: 'bu', scopeId: root.node.buId };
    return { scopeType: 'team', scopeId: root.node.teamId };
  }, [root]);

  const handleSelectRunwayRow = useCallback(
    async (row: BudgetRunwayRow) => {
      if (!canInteractWithRunway) return;

      if (row.scopeType === 'bu') {
        const bu = units.find((u) => u.buId === row.scopeId);
        if (!bu) return;
        if (canManageOrgAndBus) {
          editCap('bu', bu.buId, bu, orgCap);
          return;
        }
        if (isBuAdmin && (!buId || bu.buId === buId)) {
          setTopUpTarget({
            mode: 'request',
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: bu.policy.monthlyUncapped,
            activeTopupUsd: bu.activeTopupUsd,
            status: bu.status,
          });
        }
        return;
      }

      if (row.scopeType === 'team') {
        const bu = units.find((u) => u.teams.some((t) => t.teamId === row.scopeId));
        const tm = bu?.teams.find((t) => t.teamId === row.scopeId);
        if (!bu || !tm) return;
        if (canManageTeamInBu(tm.buId)) {
          editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId);
          return;
        }
        if (isTeamManager && tm.teamId === teamId) {
          setTopUpTarget({
            mode: 'request',
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: tm.monthlySpendUsd,
            effectiveLimitUsd: tm.effectiveLimitUsd,
            monthlyUncapped: tm.policy.monthlyUncapped,
            activeTopupUsd: tm.activeTopupUsd,
            status: tm.status,
          });
        }
        return;
      }

      if (row.scopeType === 'user') {
        const seq = ++runwayLookupSeq.current;
        const openUserPolicy = (person: {
          userId: string;
          displayName: string;
          buId: string;
          teamId: string;
          policy: BudgetNode['policy'];
          monthlySpendUsd: number;
          activeTopupUsd: number;
        }) => {
          loadPolicyDetails();
          const parentTeam = teams.find((t) => t.teamId === person.teamId);
          setPolicyTarget({
            scopeType: 'user',
            scopeId: person.userId,
            scopeName: person.displayName,
            policy: person.policy,
            monthlySpendUsd: person.monthlySpendUsd,
            activeTopupUsd: person.activeTopupUsd,
            parentLimitUsd: parentTeam?.policy.monthlyUncapped ? null : (parentTeam?.effectiveLimitUsd ?? null),
            buId: person.buId,
            teamId: person.teamId,
            ancestorAllowedModels: buildAncestorAllowedModels(org, units, teams, 'user', person.buId, person.teamId),
          });
        };

        const isSelfNonOrgAdmin = Boolean(userId && row.scopeId === userId && !isOrgAdmin);

        const openUserTopUp = () => {
          setTopUpTarget({
            mode: can.canIssueEmergencyTopUp && !isSelfNonOrgAdmin ? 'emergency' : 'request',
            scopeType: 'user',
            scopeId: row.scopeId,
            scopeName: row.scopeName,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: row.mtdSpendUsd,
            effectiveLimitUsd: row.effectiveLimitUsd,
            monthlyUncapped: row.monthlyUncapped,
            activeTopupUsd: row.activeTopupUsd,
            status: row.status,
          });
        };

        if (!can.canEditMemberCaps || isSelfNonOrgAdmin) {
          openUserTopUp();
          return;
        }

        // Fast path: check in-memory tree users first before querying the paginated user directory.
        const treeUser = units.flatMap((u) => u.teams).flatMap((t) => t.users).find((u) => u.userId === row.scopeId);
        if (treeUser) {
          openUserPolicy(treeUser);
          return;
        }

        setLoadingRunwayScopeId(row.scopeId);
        try {
          const res = await getPaginatedUsers({
            q: row.scopeName,
            teamId: row.parentId ?? undefined,
            page: 1,
            pageSize: 25,
          });
          if (runwayLookupSeq.current !== seq) return;
          let matched = res.items.find((u) => u.userId === row.scopeId);
          if (!matched && row.parentId) {
            const teamRes = await getPaginatedUsers({ teamId: row.parentId, page: 1, pageSize: 50 });
            if (runwayLookupSeq.current !== seq) return;
            matched = teamRes.items.find((u) => u.userId === row.scopeId);
          }
          if (matched) {
            openUserPolicy(matched);
          } else {
            openUserTopUp();
          }
        } catch {
          if (runwayLookupSeq.current === seq) {
            openUserTopUp();
          }
        } finally {
          if (runwayLookupSeq.current === seq) {
            setLoadingRunwayScopeId(null);
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canInteractWithRunway, units, teams, org, orgCap, canManageOrgAndBus, canManageTeamInBu, isBuAdmin, isTeamManager, buId, teamId, userId, can.canEditMemberCaps, can.canIssueEmergencyTopUp, loadPolicyDetails, forecasts],
  );

  const clearFilters = () => setParams({ q: undefined, status: undefined }, { replace: true });
  const setFilter = (next: BudgetStatusFilter) => setParams({ status: next === 'all' ? undefined : next }, { replace: true });
  const waitingForFilter = filter === 'over' && !forecasts && !forecastError;

  return (
    <div className="space-y-[18px]" data-testid="budgets-page">
      <PageBar title="Budgets" note={forecasts ? `Updated ${clock(forecasts.generatedAt, forecasts.timezone)}` : undefined} />
      <ViewTabs page="budgets" views={views} active={effectiveView} />

      {!tree && treeError ? (
        <LoadError what="Budgets" detail={treeError} onRetry={() => void reloadTree()} />
      ) : !tree ? (
        <div className="space-y-[18px]" aria-busy="true">
          <Skeleton className="h-12 w-full max-w-xl" />
          <Skeleton className="h-[290px] w-full rounded-2xl" />
          <Skeleton className="h-[480px] w-full rounded-2xl" />
        </div>
      ) : !org || !root ? (
        <Card>
          <EmptyArt title="No organization yet" detail="Budgets appear here once setup is finished." />
        </Card>
      ) : effectiveView === 'structure' ? (
        <div className="space-y-[18px]" data-testid="hierarchy-page">
          {treeError ? <LoadError what="Latest organization details" detail={treeError} onRetry={() => void reloadTree()} /> : null}
          <OrganizationStructureView
            tree={tree}
            role={role}
            currentBuId={buId}
            currentTeamId={teamId}
            canManageOrgAndBus={canManageOrgAndBus}
            canManageTeams={can.canManageTeams}
            canManageUsers={can.canManageUsers}
            showArchived={showArchived}
            archivedCount={archivedCount}
            version={version}
            onToggleShowArchived={() => setShowArchived((v) => !v)}
            onOpenEntityDrawer={setEntityDrawer}
            onOpenDeleteModal={setDeleteTarget}
            onOpenAssignMembers={setAssignTarget}
          />
        </div>
      ) : (
        <div className="space-y-[18px]" data-testid="hierarchy-page">
          {treeError ? <LoadError what="Latest budget figures" detail={treeError} onRetry={() => void reloadTree()} /> : null}

          {outlook ? (
            <Outlook
              testId="budgets-outlook"
              icon={OUTLOOK_ICONS[outlook.tone] ?? Wallet}
              tone={outlook.tone}
              title={outlook.title}
              detail={
                overBy > 0.5 ? (
                  <span data-testid="budgets-overallocation-note">
                    Business unit caps add up to <b>{formatCapMoney(unitCaps)}</b>, which is <b>{formatCapMoney(overBy)} more</b> than the organization cap.
                  </span>
                ) : (
                  <>
                    <b>{formatMoney(root.node.monthlySpendUsd)}</b> {rootCap === null ? 'used this month (uncapped).' : `of ${formatCapMoney(rootCap)} used this month.`}
                  </>
                )
              }
            />
          ) : (
            <Skeleton className="h-[52px] w-full max-w-xl" />
          )}

          <Grid>
            <DeveloperDefaultsCard
              canEdit={isOrgAdmin}
              version={version}
              onUpdated={afterChange}
              onSelectScopeOverride={(scope) => {
                if (scope.scopeType === 'bu' && canManageOrgAndBus) {
                  const bu = units.find((u) => u.buId === scope.scopeId);
                  if (bu) editCap('bu', bu.buId, bu, orgCap);
                  return;
                }
                if (scope.scopeType === 'team') {
                  const bu = units.find((u) => u.teams.some((t) => t.teamId === scope.scopeId));
                  const tm = bu?.teams.find((t) => t.teamId === scope.scopeId);
                  if (bu && tm && canManageTeamInBu(tm.buId)) {
                    editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId);
                  }
                }
              }}
            />

            <BudgetMapCard root={root} onMove={canMove ? () => setMoveOpen(true) : undefined} />

            {runwayRootScope ? (
              <BudgetRunwayCard
                rootScope={runwayRootScope}
                allowUnits={root.kind !== 'team' && !isTeamManager}
                defaultLevel={root.kind === 'org' && !isTeamManager && !isBuAdmin ? 'bu' : 'team'}
                version={version}
                selectedScopeId={loadingRunwayScopeId ?? policyTarget?.scopeId ?? topUpTarget?.scopeId ?? null}
                onSelectRow={canInteractWithRunway ? (row) => void handleSelectRunwayRow(row) : undefined}
              />
            ) : null}

            <Card flush label="Business units and teams" testId="budgets-table-card">
              <div className="flex flex-wrap items-center gap-2.5 px-4 py-3.5">
                <SearchBox
                  value={query}
                  onChange={(q) => setParams({ q: q || undefined }, { replace: true })}
                  label="Search business units or teams"
                  placeholder="Search units or teams"
                  testId="budgets-search-input"
                />
                <Segmented
                  label="Filter by budget status"
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { id: 'all', label: 'All', testId: 'budgets-status-all' },
                    { id: 'over', label: 'Overrun risk', count: counts.over, testId: 'budgets-status-over' },
                    { id: 'near_cap', label: 'Near limit', count: counts.near_cap, testId: 'budgets-status-near_cap' },
                    { id: 'stopped', label: 'Limit reached', count: counts.stopped, testId: 'budgets-status-stopped' },
                  ]}
                />
                <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                  {filtered ? (
                    <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                      Clear filters
                    </button>
                  ) : canOpenAll ? (
                    <button type="button" data-testid="budgets-expand-toggle" onClick={toggleAll} className="ledger-btn-secondary">
                      {allOpen ? 'Collapse all' : 'Expand all'}
                    </button>
                  ) : null}
                  <MenuButton label="More" items={moreItems} align="right" testId="budgets-more-menu" />
                  {org && canManageOrgAndBus ? (
                    <button
                      type="button"
                      id="btn-new-bu"
                      data-testid="btn-new-bu"
                      onClick={() => setEntityDrawer({ kind: 'bu', defaultOrgId: org.orgId })}
                      className="ledger-btn-secondary"
                    >
                      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      Add business unit
                    </button>
                  ) : null}
                  {can.canManageTeams && manageableUnits.length > 0 ? (
                    <button
                      type="button"
                      id="btn-new-team"
                      data-testid="btn-new-team"
                      onClick={() =>
                        setEntityDrawer({
                          kind: 'team',
                          defaultOrgId: org.orgId,
                          defaultBuId: (isBuAdmin && buId) || manageableUnits.find((u) => u.active)?.buId || manageableUnits[0]?.buId,
                        })
                      }
                      className="ledger-btn-primary"
                    >
                      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      Add team
                    </button>
                  ) : null}
                </div>
              </div>

              {forecastError && !forecasts ? (
                <div className="px-4 pb-3.5">
                  <LoadError what="Spend forecasts" detail={forecastError} onRetry={retry} />
                </div>
              ) : null}

              <BudgetTable
                org={org}
                rootKind={root.kind}
                showOrgRow={showOrgRow}
                rows={waitingForFilter ? [] : rows}
                forecasts={forecasts}
                failed={Boolean(forecastError)}
                showArchived={showArchived}
                onToggle={toggle}
                orgActions={{ items: orgMenuItems, onEdit: canManageOrgAndBus ? () => editCap('org', org.orgId, org, null) : undefined }}
                unitActions={(bu) => ({
                  items: buildUnitMenuItems(bu),
                  onEdit: canManageOrgAndBus ? () => editCap('bu', bu.buId, bu, orgCap) : undefined,
                })}
                teamActions={(tm, bu) => ({
                  items: buildTeamMenuItems(tm, bu),
                  onEdit: canManageTeamInBu(tm.buId)
                    ? () => editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId)
                    : undefined,
                })}
                empty={
                  waitingForFilter ? (
                    <Skeleton className="my-3 h-40 w-full" />
                  ) : rows.length > 0 || showOrgRow ? undefined : filtered ? (
                    <EmptyArt
                      size="sm"
                      scene={filter === 'over' && !query ? 'done' : 'search'}
                      title={filter === 'over' && !query ? 'No budgets projected to exceed cap' : 'No matching business units or teams'}
                      detail={filter === 'over' && !query ? 'At the current pace, all budgets stay within cap through month-end.' : 'Try another search or filter.'}
                      action={
                        <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                          Clear filters
                        </button>
                      }
                    />
                  ) : (
                    <EmptyArt
                      size="sm"
                      scene="list"
                      title="No business units yet"
                      detail="Create a business unit to organize teams and set shared monthly budgets."
                      action={
                        canManageOrgAndBus ? (
                          <button type="button" onClick={() => setEntityDrawer({ kind: 'bu', defaultOrgId: org.orgId })} className="ledger-btn-secondary">
                            Add business unit
                          </button>
                        ) : undefined
                      }
                    />
                  )
                }
              />
            </Card>
          </Grid>
        </div>
      )}

      <PolicyDrawer target={policyTarget} models={models} orgTimezone={orgTimezone} operatorEmail={email} onClose={() => setPolicyTarget(null)} onSaved={afterChange} />
      <CreateEntityDrawer
        state={entityDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        currentUserId={userId}
        onClose={() => setEntityDrawer(null)}
        onSaved={afterChange}
        onRequestDelete={(target) => setDeleteTarget(target)}
      />
      <ScopeDeleteModal target={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={afterChange} />
      <AssignMembersDrawer target={assignTarget} isOrgAdmin={isOrgAdmin} isBuAdmin={isBuAdmin} currentBuId={buId} onClose={() => setAssignTarget(null)} onAssigned={afterChange} />
      <TopUpDrawer target={topUpTarget} userRole={role} currentUserId={userId} currentBuId={buId} onClose={() => setTopUpTarget(null)} onCompleted={afterChange} />
      <BulkApplyCapDrawer
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        onApplied={afterChange}
        isOrgAdmin={isOrgAdmin}
        isTeamManager={isTeamManager}
        userTeamId={teamId}
        manageableUnits={manageableUnits}
        manageableTeams={manageableTeams}
      />
      <RebalanceBudgetDialog open={moveOpen} onClose={() => setMoveOpen(false)} onApplied={afterChange} units={units} teams={teams} />
    </div>
  );
}
