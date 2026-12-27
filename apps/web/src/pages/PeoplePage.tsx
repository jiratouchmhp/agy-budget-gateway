import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IdpSourceConfig, ModelCatalogEntry, PaginatedUsersResponse } from '@agy/shared';
import { Download, Plus, Upload, Users } from 'lucide-react';
import {
  buildUsersExportCsvUrl,
  getAdminKeys,
  getBrokerDevices,
  getIdpSources,
  getModels,
  getOpsSettings,
  getPaginatedUsers,
} from '../api/client';
import { buildAncestorAllowedModels, type DirectoryPerson } from '../components/budgets/budgetsUtils';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import { useBudgetUnits } from '../components/budgets/useBudgetTree';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { UserIdentitiesDrawer } from '../components/identity/UserIdentitiesDrawer';
import { PaginationBar } from '../components/PaginationBar';
import { ConfirmPeopleDialog } from '../components/people/ConfirmPeopleDialog';
import { OffboardUserModal } from '../components/people/OffboardUserModal';
import { PeopleBulkBar } from '../components/people/PeopleBulkBar';
import { PeopleCsvImportDialog } from '../components/people/PeopleCsvImportDialog';
import { parsePeopleFilters, toPeopleQuery, writeSpendRange } from '../components/people/peopleFilters';
import { PeopleRiskQuadrantCard } from '../components/people/PeopleRiskQuadrantCard';
import { PeopleSummary, type PeopleScope } from '../components/people/PeopleSummary';
import { PeopleTable, type ClientPosture, type PeopleSelection } from '../components/people/PeopleTable';
import { PeopleToolbar } from '../components/people/PeopleToolbar';
import { RehireUserModal, type RehireTarget } from '../components/people/RehireUserModal';
import { usePeopleActions } from '../components/people/usePeopleActions';
import { usePersonMenu } from '../components/people/usePersonMenu';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { Card, Grid } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useRoute } from '../router';
import { useSession } from '../session';

const NO_PEOPLE: DirectoryPerson[] = [];
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function PeoplePage() {
  const { route, navigate, setParams } = useRoute();
  const { role, can, userId, email, buId, teamId: ownTeamId, capabilities, reloadTree, refreshInbox } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const { canManageUsers, canEditMemberCaps } = can;
  const canViewIdentity = can.canManageIdentityAndSync || can.canViewIdentityReadOnly;

  const { org, units, teams, manageableUnits, manageableTeams, drawerOrganizations } = useBudgetUnits(true);
  const filters = useMemo(() => parsePeopleFilters(route.params), [route.params]);

  // Whose people: a team manager sees one team, a unit admin one unit, everyone else what the address says.
  const { scopeType, scopeId = '' } = route.params;
  const teamId = isTeamManager && ownTeamId ? ownTeamId : scopeType === 'team' ? scopeId : '';
  const unitId = isTeamManager ? '' : isBuAdmin && buId ? buId : scopeType === 'bu' ? scopeId : (teams.find((t) => t.teamId === teamId)?.buId ?? '');
  const scope = useMemo<PeopleScope>(() => {
    if (teamId) return { scopeType: 'team', scopeId: teamId, teamId };
    if (scopeType === 'bu' && scopeId) return { scopeType: 'bu', scopeId, buId: scopeId };
    return {};
  }, [teamId, scopeType, scopeId]);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<PaginatedUsersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlyMap<string, DirectoryPerson>>(() => new Map());
  const [postureByUserId, setPostureByUserId] = useState<ReadonlyMap<string, ClientPosture>>(() => new Map());
  const clearSelection = useCallback(() => setSelected(new Map()), []);

  const query = useMemo(() => toPeopleQuery(filters, { buId: scope.buId, teamId: scope.teamId }), [filters, scope]);
  const queryKey = JSON.stringify(query);
  // A new filter starts on the first page, in the same render, so the old page is never asked for.
  const [shownKey, setShownKey] = useState(queryKey);
  if (shownKey !== queryKey) {
    setShownKey(queryKey);
    setPage(1);
  }
  useEffect(clearSelection, [clearSelection, queryKey, page, pageSize]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    getPaginatedUsers({ ...query, page, pageSize }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setData(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Try again in a moment.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, page, pageSize, version]);

  useEffect(() => {
    const controller = new AbortController();
    const deviceReq = getBrokerDevices(
      { status: 'active', buId: scope.buId, teamId: scope.teamId, page: 1, pageSize: 100 },
      { signal: controller.signal },
    ).catch(() => null);
    const keyReq = can.canManageDevicesAndKeys
      ? getAdminKeys({
          status: 'active',
          buId: scope.buId,
          teamId: scope.teamId,
          page: 1,
          pageSize: 100,
        }).catch(() => null)
      : Promise.resolve(null);

    Promise.all([deviceReq, keyReq]).then(([devicesRes, keysRes]) => {
      if (controller.signal.aborted) return;
      const next = new Map<string, ClientPosture>();
      for (const dev of devicesRes?.items ?? []) {
        if (dev.status === 'active') next.set(dev.userId, 'device');
      }
      for (const key of keysRes?.items ?? []) {
        if (key.status !== 'active' && key.status !== 'expiring_soon') continue;
        if (key.authPhase === 'mtls_cert') {
          next.set(key.userId, 'mtls');
        } else if (key.authPhase === 'citizen_dpop' || key.authPhase === 'phase2_broker') {
          if (next.get(key.userId) !== 'mtls') next.set(key.userId, 'device');
        } else if (!next.has(key.userId)) {
          next.set(key.userId, 'key');
        }
      }
      setPostureByUserId(next);
    });
    return () => controller.abort();
  }, [scope.buId, scope.teamId, version, can.canManageDevicesAndKeys]);

  const refresh = useCallback(
    async (withInbox = true) => {
      setVersion((v) => v + 1);
      await reloadTree();
      if (withInbox) refreshInbox();
    },
    [reloadTree, refreshInbox],
  );

  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [identitiesUser, setIdentitiesUser] = useState<DirectoryPerson | null>(null);
  const [offboardTarget, setOffboardTarget] = useState<DirectoryPerson | null>(null);
  const [rehireTarget, setRehireTarget] = useState<RehireTarget | null>(null);
  /** People the bulk cap drawer is for. Empty means a team or unit chosen in the drawer, null means closed. */
  const [bulkCapUsers, setBulkCapUsers] = useState<DirectoryPerson[] | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  // Only the drawers need these, so they load when a drawer first opens.
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const [idpSources, setIdpSources] = useState<IdpSourceConfig[]>([]);
  const loaded = useRef({ policy: false, sources: false });

  const editCap = (p: DirectoryPerson) => {
    getModels().then(setModels, () => undefined);
    if (!loaded.current.policy && can.canViewSettingsReadOnly) {
      getOpsSettings()
        .then((ops) => {
          loaded.current.policy = true;
          if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
        })
        .catch(() => {
          loaded.current.policy = false;
        });
    }
    const team = teams.find((t) => t.teamId === p.teamId);
    setPolicyTarget({
      scopeType: 'user',
      scopeId: p.userId,
      scopeName: p.displayName,
      policy: p.policy,
      monthlySpendUsd: p.monthlySpendUsd,
      activeTopupUsd: p.activeTopupUsd,
      parentLimitUsd: team?.policy.monthlyUncapped ? null : (team?.effectiveLimitUsd ?? null),
      ancestorAllowedModels: buildAncestorAllowedModels(org, units, teams, 'user', p.buId, p.teamId),
    });
  };
  const openIdentities = (person: DirectoryPerson) => {
    if (canViewIdentity && !loaded.current.sources) {
      loaded.current.sources = true;
      getIdpSources().then(setIdpSources, () => undefined);
    }
    setIdentitiesUser(person);
  };

  const {
    actionBusy,
    confirmAction,
    setConfirmAction,
    confirm,
    handleBulkAssign,
    handleRestoreUser,
    handleBulkRestore,
  } = usePeopleActions({
    selectedIds: Array.from(selected.keys()),
    refresh,
    onBulkDone: clearSelection,
  });
  const buildPersonMenu = usePersonMenu({
    canViewIdentity,
    openIdentitiesDrawer: openIdentities,
    setEntityDrawer,
    setTopUpTarget,
    setDeleteTarget,
    setConfirmAction,
    onOffboardUser: (person) => setOffboardTarget(person),
    onRehireUser: (person) => setRehireTarget({ kind: 'single', user: person }),
  });

  /** What the signed-in person may do with someone. */
  const rightsOver = (p: DirectoryPerson) => {
    const self = Boolean((userId && p.userId === userId) || (email && sameText(p.email, email)));
    const inScope = isOrgAdmin || (isBuAdmin && (!buId || p.buId === buId)) || (isTeamManager && Boolean(ownTeamId) && p.teamId === ownTeamId);
    const higher = isBuAdmin && p.role === 'org_admin';
    const mayBudget = inScope && !higher && (!self || isOrgAdmin);
    return {
      self,
      inScope,
      higher,
      canEditCap: canEditMemberCaps && mayBudget,
      canManage: canManageUsers && inScope && !self && !higher,
      canGiveExtra: can.canIssueEmergencyTopUp && mayBudget,
    };
  };

  const people = data?.items ?? NO_PEOPLE;
  const blockedReason = (p: DirectoryPerson) => {
    const { self, higher, inScope } = rightsOver(p);
    if (self) return 'You cannot bulk-edit your own account';
    if (higher) return 'Organization admin accounts require an organization admin';
    return inScope ? null : 'Outside your business unit';
  };
  const selectable = people.filter((p) => blockedReason(p) === null);
  const chosenHere = selectable.filter((p) => selected.has(p.userId)).length;
  const allChosen = selectable.length > 0 && chosenHere === selectable.length;
  const selection: PeopleSelection | undefined =
    canManageUsers || canEditMemberCaps
      ? {
          ids: new Set(selected.keys()),
          blockedReason,
          toggle: (p) =>
            setSelected((before) => {
              const next = new Map(before);
              if (!next.delete(p.userId)) next.set(p.userId, p);
              return next;
            }),
          toggleAll: () => setSelected(allChosen ? new Map() : new Map(selectable.map((p) => [p.userId, p]))),
          all: allChosen,
          some: chosenHere > 0 && !allChosen,
          none: selectable.length === 0,
        }
      : undefined;

  const capUsageByScopeId = useMemo(() => {
    const usage = new Map<string, number>();
    if (org) usage.set(org.orgId, org.utilizationPct);
    for (const u of units) usage.set(u.buId, u.utilizationPct);
    for (const t of teams) usage.set(t.teamId, t.utilizationPct);
    return usage;
  }, [org, units, teams]);

  const teamNameById = useMemo(() => new Map(teams.map((t) => [t.teamId, t.name])), [teams]);
  const selectedUsersList = Array.from(selected.values());
  const inactiveSelectedCount = selectedUsersList.filter((p) => p.userStatus !== 'active').length;

  const filtered = Boolean(filters.q || filters.role || filters.spend || filters.dormant) || filters.status !== 'all' || (!isTeamManager && Boolean(scopeId));
  const clearFilters = () =>
    setParams({ q: undefined, role: undefined, status: undefined, scopeType: undefined, scopeId: undefined, spend: undefined }, { replace: true });

  const canAdd = canManageUsers && manageableTeams.length > 0 && org !== null;
  const addPerson = () => {
    if (!org) return;
    setEntityDrawer({
      kind: 'user',
      defaultOrgId: org.orgId,
      defaultBuId: unitId || manageableUnits.find((u) => u.active)?.buId || manageableUnits[0]?.buId,
      defaultTeamId: teamId || manageableTeams.find((t) => t.active && (!unitId || t.buId === unitId))?.teamId || manageableTeams[0]?.teamId,
    });
  };

  const moreItems: MenuItem[] = [
    ...(canManageUsers ? [{ id: 'import-csv', label: 'Import from CSV', hint: 'Add or update multiple people with a preview', icon: Upload, onSelect: () => setImportOpen(true) }] : []),
    { id: 'export-csv', label: 'Export CSV', hint: 'Everyone in the current filter', icon: Download, href: buildUsersExportCsvUrl(query) },
    ...(canEditMemberCaps ? [{ id: 'bulk-set-cap', label: 'Bulk edit user caps', hint: 'For an entire team or business unit', icon: Users, onSelect: () => setBulkCapUsers([]) }] : []),
  ];

  const option = (id: string, label: string) => ({ id, label });
  return (
    <div className="space-y-[18px]" data-testid="people-page">
      <PageBar title="People" />

      <Grid>
        <PeopleSummary
          scope={scope}
          version={version}
          range={filters.spend}
          onRange={(range) => setParams({ spend: range ? writeSpendRange(range) : undefined }, { replace: true })}
          onSelectPerson={(p) => (rightsOver(p).canEditCap ? editCap(p) : navigate({ page: 'costs', params: { scopeType: 'user', scopeId: p.userId } }))}
          onSeeClosest={() => setParams({ status: 'active', action: 'utilization_desc' })}
          canConnect={can.canManageIdentityAndSync}
        />

        {people.length > 0 ? (
          <PeopleRiskQuadrantCard
            people={people}
            onSelectPerson={(p) =>
              rightsOver(p).canEditCap
                ? editCap(p)
                : navigate({ page: 'costs', params: { scopeType: 'user', scopeId: p.userId } })
            }
          />
        ) : null}

        <Card flush label="People directory">
          <PeopleToolbar
            filters={filters}
            setParams={setParams}
            units={isTeamManager || isBuAdmin ? [] : units.map((u) => option(u.buId, u.name))}
            teams={isTeamManager ? [] : teams.filter((t) => !unitId || t.buId === unitId).map((t) => option(t.teamId, t.name))}
            unitId={unitId}
            teamId={teamId}
            fixedUnit={isBuAdmin}
            data={data}
            filtered={filtered}
            onClear={clearFilters}
            actions={
              <>
                <MenuButton label="More" items={moreItems} align="right" testId="people-more-menu" />
                {canAdd ? (
                  <button type="button" id="btn-provision-user" data-testid="btn-provision-user" onClick={addPerson} className="ledger-btn-primary">
                    <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    Add person
                  </button>
                ) : null}
              </>
            }
          />

          {selection && selected.size > 0 ? (
            <PeopleBulkBar
              count={selected.size}
              inactiveCount={inactiveSelectedCount}
              busy={actionBusy}
              isOrgAdmin={isOrgAdmin}
              canBulkApplyCaps={canEditMemberCaps}
              canManageUsers={canManageUsers}
              units={manageableUnits.filter((u) => u.active).map((u) => ({ ...u, teams: u.teams.filter((t) => t.active) })).filter((u) => u.teams.length > 0)}
              onSetCap={() => setBulkCapUsers(selectedUsersList)}
              onAssign={async (change, done) => {
                await handleBulkAssign(change, done);
              }}
              onStatus={(status) => setConfirmAction({ kind: 'bulk_status', status, count: selected.size })}
              onRestore={() => setRehireTarget({ kind: 'bulk', users: selectedUsersList })}
              onClear={clearSelection}
            />
          ) : null}

          {error ? (
            <div className="px-4 pb-4">
              <LoadError what={data ? 'Latest people list' : 'People'} detail={error} onRetry={() => setVersion((v) => v + 1)} />
            </div>
          ) : null}

          {!data ? (
            error ? null : (
              <div className="space-y-3 border-t border-line p-4" aria-busy="true">
                {Array.from({ length: 8 }, (_, i) => (
                  <Skeleton key={i} className="h-11 w-full" />
                ))}
              </div>
            )
          ) : people.length === 0 ? (
            <div className="border-t border-line p-4">
              <EmptyArt
                scene={filtered ? 'search' : 'list'}
                title={filtered ? 'No matching people' : 'No users provisioned yet'}
                detail={filtered ? 'Remove a filter or try another search.' : 'Add a person or connect your sign-in directory.'}
                action={
                  filtered ? (
                    <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                      Clear filters
                    </button>
                  ) : canAdd ? (
                    <button type="button" onClick={addPerson} className="ledger-btn-secondary">
                      Add person
                    </button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div aria-busy={loading} className={loading ? 'opacity-60 transition-opacity duration-200' : 'transition-opacity duration-200'}>
              <PeopleTable
                people={people}
                version={version}
                capUsageByScopeId={capUsageByScopeId}
                postureByUserId={postureByUserId}
                teamNameById={teamNameById}
                selection={selection}
                hideTeamColumn={isTeamManager}
                sort={filters.sort}
                onSort={(sort) => setParams({ action: sort === 'spend_desc' ? undefined : sort }, { replace: true })}
                actions={(p) => {
                  const { self, canEditCap, canManage, canGiveExtra, inScope } = rightsOver(p);
                  return {
                    onEditCap: canEditCap ? () => editCap(p) : undefined,
                    items: buildPersonMenu(p, {
                      isSelf: self,
                      canManageThisUser: canManage,
                      canEmergencyTopUpUser: canGiveExtra,
                      canRequestTopUpUser: !canGiveExtra && isTeamManager && inScope,
                    }),
                  };
                }}
                footer={
                  data.total > pageSize || page > 1 ? (
                    <PaginationBar
                      page={data.page}
                      pageSize={data.pageSize}
                      total={data.total}
                      totalPages={data.totalPages}
                      itemLabel="people"
                      onPageChange={setPage}
                      onPageSizeChange={(next) => {
                        setPageSize(next);
                        setPage(1);
                      }}
                    />
                  ) : undefined
                }
              />
            </div>
          )}
        </Card>
      </Grid>

      <PolicyDrawer target={policyTarget} models={models} orgTimezone={orgTimezone} operatorEmail={email} onClose={() => setPolicyTarget(null)} onSaved={() => void refresh()} />
      <CreateEntityDrawer
        state={entityDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        onClose={() => setEntityDrawer(null)}
        onSaved={() => void refresh(false)}
      />
      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={() => {
          clearSelection();
          void refresh(false);
        }}
      />
      <TopUpDrawer target={topUpTarget} userRole={role} currentUserId={userId} currentBuId={buId} onClose={() => setTopUpTarget(null)} onCompleted={() => void refresh()} />
      <UserIdentitiesDrawer
        user={identitiesUser}
        sources={idpSources}
        allTeamsFlat={teams}
        canManageIdentity={can.canManageIdentityAndSync}
        onClose={() => setIdentitiesUser(null)}
        onChanged={() => refresh(false)}
      />
      <BulkApplyCapDrawer
        open={bulkCapUsers !== null}
        onClose={() => setBulkCapUsers(null)}
        onApplied={() => {
          clearSelection();
          void refresh();
        }}
        isTeamManager={isTeamManager}
        userTeamId={ownTeamId}
        manageableUnits={manageableUnits}
        manageableTeams={manageableTeams}
        defaultUnitId={unitId || undefined}
        defaultTeamId={teamId || undefined}
        selectedUsers={bulkCapUsers ?? NO_PEOPLE}
      />
      <PeopleCsvImportDialog
        open={importOpen}
        sampleTeamId={(manageableTeams.find((t) => t.active) ?? manageableTeams[0])?.teamId ?? ''}
        onClose={() => setImportOpen(false)}
        onImported={() => void refresh(false)}
      />
      <OffboardUserModal
        user={offboardTarget}
        onClose={() => setOffboardTarget(null)}
        onOffboarded={() => {
          clearSelection();
          void refresh(true);
        }}
      />
      <RehireUserModal
        target={rehireTarget}
        busy={actionBusy}
        onClose={() => setRehireTarget(null)}
        onConfirm={() => {
          if (!rehireTarget) return;
          if (rehireTarget.kind === 'single') {
            void handleRestoreUser(rehireTarget.user).then((ok) => {
              if (ok) setRehireTarget(null);
            });
          } else {
            const ids = rehireTarget.users
              .filter((u) => u.userStatus !== 'active')
              .map((u) => u.userId);
            void handleBulkRestore(ids).then((ok) => {
              if (ok) setRehireTarget(null);
            });
          }
        }}
      />
      {confirmAction ? <ConfirmPeopleDialog action={confirmAction} busy={actionBusy} onClose={() => setConfirmAction(null)} onConfirm={confirm} /> : null}
    </div>
  );
}
