import { useCallback, useEffect, useMemo, useState } from 'react';
import type { IdpSourceConfig, PaginatedUsersResponse } from '@agy/shared';
import { Download, Plus, Upload } from 'lucide-react';
import {
  buildUsersExportCsvUrl,
  getAdminKeys,
  getBrokerDevices,
  getIdpSources,
  getPaginatedUsers,
} from '../api/client';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';
import { useBudgetUnits } from '../components/budgets/useBudgetTree';
import { UserIdentitiesDrawer } from '../components/identity/UserIdentitiesDrawer';
import { PaginationBar } from '../components/PaginationBar';
import { ConfirmPeopleDialog } from '../components/people/ConfirmPeopleDialog';
import { OffboardUserModal } from '../components/people/OffboardUserModal';
import { PeopleBulkBar } from '../components/people/PeopleBulkBar';
import { PeopleCsvImportDialog } from '../components/people/PeopleCsvImportDialog';
import { PeopleDirectoryCharts } from '../components/people/PeopleDirectoryCharts';
import {
  formatDirectoryProviderLabel,
  normalizeProviderFilter,
  parsePeopleFilters,
  toPeopleQuery,
} from '../components/people/peopleFilters';
import { PeopleTable, type ClientPosture, type PeopleSelection } from '../components/people/PeopleTable';
import { PeopleToolbar } from '../components/people/PeopleToolbar';
import { PersonDrawer, type PersonDrawerState } from '../components/people/PersonDrawer';
import { RehireUserModal, type RehireTarget } from '../components/people/RehireUserModal';
import { usePeopleActions } from '../components/people/usePeopleActions';
import { usePersonMenu } from '../components/people/usePersonMenu';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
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
  const { route, setParams } = useRoute();
  const {
    role,
    can,
    userId,
    email,
    buId,
    teamId: ownTeamId,
    capabilities,
    reloadTree,
    refreshInbox,
  } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const { canManageUsers } = can;
  const canViewIdentity = can.canManageIdentityAndSync || can.canViewIdentityReadOnly;

  const { org, units, teams, manageableUnits, manageableTeams, drawerOrganizations } =
    useBudgetUnits(true);
  const filters = useMemo(() => parsePeopleFilters(route.params), [route.params]);

  // Whose people: a team manager sees one team, a unit admin one unit, everyone else what the address says.
  const { scopeType, scopeId = '' } = route.params;
  const teamId = isTeamManager && ownTeamId ? ownTeamId : scopeType === 'team' ? scopeId : '';
  const unitId = isTeamManager
    ? ''
    : isBuAdmin && buId
      ? buId
      : scopeType === 'bu'
        ? scopeId
        : (teams.find((t) => t.teamId === teamId)?.buId ?? '');
  const scope = useMemo<{ buId?: string; teamId?: string }>(() => {
    if (teamId) return { teamId };
    if (scopeType === 'bu' && scopeId) return { buId: scopeId };
    return {};
  }, [teamId, scopeType, scopeId]);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<PaginatedUsersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlyMap<string, DirectoryPerson>>(() => new Map());
  const [postureByUserId, setPostureByUserId] = useState<ReadonlyMap<string, ClientPosture>>(
    () => new Map(),
  );
  const [idpSources, setIdpSources] = useState<IdpSourceConfig[]>([]);
  const clearSelection = useCallback(() => setSelected(new Map()), []);

  const query = useMemo(
    () => toPeopleQuery(filters, { buId: scope.buId, teamId: scope.teamId }),
    [filters, scope],
  );
  const queryKey = JSON.stringify(query);
  // A new filter starts on the first page in the same render so stale pages are never requested.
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
        if (!controller.signal.aborted)
          setError(err instanceof Error ? err.message : 'Try again in a moment.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, page, pageSize, version]);

  useEffect(() => {
    if (!canViewIdentity) {
      setIdpSources([]);
      return;
    }
    let cancelled = false;
    getIdpSources()
      .then((sources) => {
        if (!cancelled) setIdpSources(sources);
      })
      .catch(() => {
        // Non-fatal: sign-in source filter still populates from server facets.byProvider
      });
    return () => {
      cancelled = true;
    };
  }, [canViewIdentity, version]);

  useEffect(() => {
    if (!can.canManageDevicesAndKeys) {
      setPostureByUserId(new Map());
      return;
    }
    const controller = new AbortController();
    const deviceReq = getBrokerDevices(
      { status: 'active', buId: scope.buId, teamId: scope.teamId, page: 1, pageSize: 100 },
      { signal: controller.signal },
    ).catch(() => null);
    const keyReq = getAdminKeys({
      status: 'active',
      buId: scope.buId,
      teamId: scope.teamId,
      page: 1,
      pageSize: 100,
    }).catch(() => null);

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

  const [personDrawer, setPersonDrawer] = useState<PersonDrawerState>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [identitiesUser, setIdentitiesUser] = useState<DirectoryPerson | null>(null);
  const [offboardTarget, setOffboardTarget] = useState<DirectoryPerson | null>(null);
  const [rehireTarget, setRehireTarget] = useState<RehireTarget | null>(null);
  const [importOpen, setImportOpen] = useState(false);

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
    openIdentitiesDrawer: (person) => setIdentitiesUser(person),
    setDeleteTarget,
    setConfirmAction,
    onOffboardUser: (person) => setOffboardTarget(person),
    onRehireUser: (person) => setRehireTarget({ kind: 'single', user: person }),
  });

  /** What the signed-in person may do with someone in the directory. */
  const rightsOver = (p: DirectoryPerson) => {
    const self = Boolean((userId && p.userId === userId) || (email && sameText(p.email, email)));
    const inScope =
      isOrgAdmin ||
      (isBuAdmin && (!buId || p.buId === buId)) ||
      (isTeamManager && Boolean(ownTeamId) && p.teamId === ownTeamId);
    const higher =
      isBuAdmin &&
      (p.role === 'org_admin' || p.role === 'finops_viewer' || p.role === 'security_auditor');
    return {
      self,
      inScope,
      higher,
      canEditProfile: canManageUsers && inScope && !higher,
      canManage: canManageUsers && inScope && !self && !higher,
    };
  };

  const people = data?.items ?? NO_PEOPLE;
  const blockedReason = (p: DirectoryPerson) => {
    const { self, higher, inScope } = rightsOver(p);
    if (self) return 'You cannot bulk-edit your own account';
    if (higher) return 'Organization-wide accounts require an organization admin';
    return inScope ? null : 'Outside your business unit';
  };
  const selectable = people.filter((p) => blockedReason(p) === null);
  const chosenHere = selectable.filter((p) => selected.has(p.userId)).length;
  const allChosen = selectable.length > 0 && chosenHere === selectable.length;
  const selection: PeopleSelection | undefined = canManageUsers
    ? {
        ids: new Set(selected.keys()),
        blockedReason,
        toggle: (p) =>
          setSelected((before) => {
            const next = new Map(before);
            if (!next.delete(p.userId)) next.set(p.userId, p);
            return next;
          }),
        toggleAll: () =>
          setSelected(allChosen ? new Map() : new Map(selectable.map((p) => [p.userId, p]))),
        all: allChosen,
        some: chosenHere > 0 && !allChosen,
        none: selectable.length === 0,
      }
    : undefined;

  const teamNameById = useMemo(() => new Map(teams.map((t) => [t.teamId, t.name])), [teams]);
  const selectedUsersList = Array.from(selected.values());
  const inactiveSelectedCount = selectedUsersList.filter((p) => p.userStatus !== 'active').length;

  // Build sign-in source filter options from configured IdP sources + server facets.byProvider.
  const sourceOptions = useMemo(() => {
    const map = new Map<string, string>();
    if (idpSources.length > 1) {
      for (const s of idpSources) {
        map.set(s.sourceId, s.name);
      }
    }
    for (const [rawKey, count] of Object.entries(data?.facets.byProvider ?? {})) {
      if (count <= 0) continue;
      const canonical = normalizeProviderFilter(rawKey) ?? rawKey;
      if (!map.has(canonical)) {
        const singleNamedSource =
          idpSources.length === 1 && idpSources[0].provider === canonical
            ? idpSources[0].name
            : null;
        map.set(canonical, singleNamedSource ?? formatDirectoryProviderLabel(canonical));
      }
    }
    if (filters.source && !map.has(filters.source)) {
      const matchedSource = idpSources.find((s) => s.sourceId === filters.source);
      map.set(
        filters.source,
        matchedSource ? matchedSource.name : formatDirectoryProviderLabel(filters.source),
      );
    }
    return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
  }, [idpSources, data?.facets.byProvider, filters.source]);

  const filtered =
    Boolean(filters.q || filters.role || filters.source) ||
    filters.status !== 'all' ||
    (!isTeamManager && !isBuAdmin && Boolean(scopeId)) ||
    (isBuAdmin && Boolean(teamId));

  const clearFilters = () =>
    setParams(
      {
        q: undefined,
        role: undefined,
        source: undefined,
        status: undefined,
        scopeType: undefined,
        scopeId: undefined,
      },
      { replace: true },
    );

  const canAdd = canManageUsers && manageableTeams.length > 0 && org !== null;
  const addPerson = () => {
    if (!org) return;
    setPersonDrawer({
      kind: 'user',
      defaultOrgId: org.orgId,
      defaultBuId: unitId || manageableUnits.find((u) => u.active)?.buId || manageableUnits[0]?.buId,
      defaultTeamId:
        teamId ||
        manageableTeams.find((t) => t.active && (!unitId || t.buId === unitId))?.teamId ||
        manageableTeams[0]?.teamId,
    });
  };

  const moreItems: MenuItem[] = [
    ...(canManageUsers
      ? [
          {
            id: 'import-csv',
            label: 'Import from CSV',
            hint: 'Add or update multiple people with a preview',
            icon: Upload,
            onSelect: () => setImportOpen(true),
          },
        ]
      : []),
    {
      id: 'export-csv',
      label: 'Export CSV',
      hint: 'Everyone in the current filter',
      icon: Download,
      href: buildUsersExportCsvUrl(query),
    },
  ];

  const option = (id: string, label: string) => ({ id, label });
  const visibleTeams = useMemo(
    () => teams.filter((t) => !unitId || t.buId === unitId),
    [teams, unitId],
  );

  return (
    <div className="space-y-[18px]" data-testid="people-page">
      <PageBar
        title="People"
        actions={
          <>
            <MenuButton
              label="More"
              items={moreItems}
              align="right"
              testId="people-more-menu"
            />
            {canAdd ? (
              <button
                type="button"
                id="btn-provision-user"
                data-testid="btn-provision-user"
                onClick={addPerson}
                className="ledger-btn-primary"
              >
                <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                Add person
              </button>
            ) : null}
          </>
        }
      />

      <Grid>
        <PeopleDirectoryCharts
          facets={data?.facets ?? null}
          filters={filters}
          buScoped={isBuAdmin || isTeamManager}
          units={units
            .filter((u) => u.active)
            .map((u) => ({ id: u.buId, label: u.name, userCount: u.userCount }))}
          teams={visibleTeams
            .filter((t) => t.active)
            .map((t) => ({ id: t.teamId, label: t.name, userCount: t.userCount }))}
          selectedUnitId={scopeType === 'bu' ? scopeId : ''}
          selectedTeamId={teamId}
          onSelectStatus={(status) =>
            setParams({ status: status === 'all' ? undefined : status }, { replace: true })
          }
          onSelectUnit={(nextBuId) =>
            setParams(
              nextBuId
                ? { scopeType: 'bu', scopeId: nextBuId }
                : { scopeType: undefined, scopeId: undefined },
              { replace: true },
            )
          }
          onSelectTeam={(nextTeamId) => {
            if (isTeamManager) return;
            setParams(
              nextTeamId
                ? { scopeType: 'team', scopeId: nextTeamId }
                : { scopeType: undefined, scopeId: undefined },
              { replace: true },
            );
          }}
          onSelectRole={(nextRole) =>
            setParams({ role: nextRole ?? undefined }, { replace: true })
          }
          onSelectSource={(nextSource) =>
            setParams({ source: nextSource ?? undefined }, { replace: true })
          }
        />

        <Card flush label="People directory">
          <PeopleToolbar
            filters={filters}
            setParams={setParams}
            units={isTeamManager || isBuAdmin ? [] : units.map((u) => option(u.buId, u.name))}
            teams={isTeamManager ? [] : visibleTeams.map((t) => option(t.teamId, t.name))}
            sources={sourceOptions}
            unitId={unitId}
            teamId={teamId}
            fixedUnit={isBuAdmin}
            data={data}
            filtered={filtered}
            onClear={clearFilters}
          />

          {selection && selected.size > 0 ? (
            <PeopleBulkBar
              count={selected.size}
              inactiveCount={inactiveSelectedCount}
              busy={actionBusy}
              isOrgAdmin={isOrgAdmin}
              canManageUsers={canManageUsers}
              units={manageableUnits
                .filter((u) => u.active)
                .map((u) => ({ ...u, teams: u.teams.filter((t) => t.active) }))
                .filter((u) => u.teams.length > 0)}
              onAssign={async (change, done) => {
                await handleBulkAssign(change, done);
              }}
              onStatus={(status) =>
                setConfirmAction({ kind: 'bulk_status', status, count: selected.size })
              }
              onRestore={() => setRehireTarget({ kind: 'bulk', users: selectedUsersList })}
              onClear={clearSelection}
            />
          ) : null}

          {error ? (
            <div className="px-4 pb-4">
              <LoadError
                what={data ? 'Latest people list' : 'People'}
                detail={error}
                onRetry={() => setVersion((v) => v + 1)}
              />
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
                detail={
                  filtered
                    ? 'Remove a filter or try another search.'
                    : 'Add a person or connect your sign-in directory.'
                }
                action={
                  filtered ? (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="ledger-btn-secondary"
                    >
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
            <div
              aria-busy={loading}
              className={
                loading
                  ? 'opacity-60 transition-opacity duration-200'
                  : 'transition-opacity duration-200'
              }
            >
              <PeopleTable
                people={people}
                postureByUserId={postureByUserId}
                teamNameById={teamNameById}
                selection={selection}
                hideTeamColumn={isTeamManager}
                sort={filters.sort}
                onSort={(sort) =>
                  setParams({ action: sort === 'name_asc' ? undefined : sort }, { replace: true })
                }
                actions={(p) => {
                  const { self, canEditProfile, canManage } = rightsOver(p);
                  return {
                    onEdit: canEditProfile
                      ? () => setPersonDrawer({ kind: 'edit-user', user: p })
                      : undefined,
                    items: buildPersonMenu(p, {
                      isSelf: self,
                      canManageThisUser: canManage,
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

      <PersonDrawer
        state={personDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        currentUserId={userId}
        onClose={() => setPersonDrawer(null)}
        onSaved={() => void refresh(false)}
        onRequestDelete={(target) => setDeleteTarget(target)}
        onRequestOffboardUser={(user) => {
          const match = people.find((item) => item.userId === user.userId);
          setOffboardTarget(
            match ?? {
              ...user,
              buName: units.find((u) => u.buId === user.buId)?.name ?? user.buId,
              teamName: teams.find((t) => t.teamId === user.teamId)?.name ?? user.teamId,
            },
          );
        }}
      />
      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={() => {
          clearSelection();
          void refresh(false);
        }}
      />
      <UserIdentitiesDrawer
        user={identitiesUser}
        sources={idpSources}
        allTeamsFlat={teams}
        canManageIdentity={can.canManageIdentityAndSync}
        onClose={() => setIdentitiesUser(null)}
        onChanged={() => refresh(false)}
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
      {confirmAction ? (
        <ConfirmPeopleDialog
          action={confirmAction}
          busy={actionBusy}
          onClose={() => setConfirmAction(null)}
          onConfirm={confirm}
        />
      ) : null}
    </div>
  );
}
