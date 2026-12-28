import { useCallback, useEffect, useState } from 'react';
import type { PaginatedUsersFacets } from '@agy/shared';
import { ArrowRight, Plus } from 'lucide-react';
import { getPaginatedUsers, listServiceAccountsPage } from '../api/client';
import { AssignMembersDrawer, type AssignMembersTarget } from '../components/AssignMembersDrawer';
import { useBudgetUnits } from '../components/budgets/useBudgetTree';
import {
  OrganizationEntityDrawer,
  type OrganizationEntityDrawerState,
} from '../components/organization/OrganizationEntityDrawer';
import {
  OrganizationStructureView,
  type OrganizationFocusTarget,
} from '../components/organization/OrganizationStructureView';
import { OrganizationSummaryCharts } from '../components/organization/OrganizationSummaryCharts';
import { TeamMonthsCard } from '../components/organization/TeamMonthsCard';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { ReadOnlyNotice } from '../components/settings/SettingsShared';
import { Card, Grid } from '../components/ui/Card';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { Link } from '../router';
import { useSession } from '../session';

/** Organization units and teams directory. */
export function OrganizationPage() {
  const { role, can, buId, teamId, tree, treeError, reloadTree, capabilities } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const canManageOrgAndBus = can.canManageOrgAndBus;
  const canManageTeams = can.canManageTeams;

  const [showArchived, setShowArchived] = useState(false);
  const [version, setVersion] = useState(0);
  const [facets, setFacets] = useState<PaginatedUsersFacets | null>(null);
  const [serviceAccountCount, setServiceAccountCount] = useState<number | null>(null);
  const [secondaryByBu, setSecondaryByBu] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [secondaryByTeam, setSecondaryByTeam] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [focusTarget, setFocusTarget] = useState<OrganizationFocusTarget | null>(null);

  const [entityDrawer, setEntityDrawer] = useState<OrganizationEntityDrawerState>(null);
  const [assignTarget, setAssignTarget] = useState<AssignMembersTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);

  const { org, archivedCount, drawerOrganizations } = useBudgetUnits(showArchived);

  // Server-computed directory facets in a single bounded request (scales cleanly to 1,000+ users).
  useEffect(() => {
    const controller = new AbortController();
    getPaginatedUsers(
      {
        buId: isBuAdmin && buId ? buId : undefined,
        teamId: isTeamManager && teamId ? teamId : undefined,
        page: 1,
        pageSize: 1,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setFacets(res.facets);
      })
      .catch(() => {
        // Non-fatal: charts fall back cleanly to tree headcount
      });
    return () => controller.abort();
  }, [isBuAdmin, isTeamManager, buId, teamId, version]);

  // Active workload service accounts count for structure coverage (org/unit admins and team managers).
  useEffect(() => {
    if (!isOrgAdmin && !isBuAdmin && !isTeamManager) {
      setServiceAccountCount(null);
      return;
    }
    let cancelled = false;
    listServiceAccountsPage({
      status: 'active',
      buId: isBuAdmin && buId ? buId : undefined,
      teamId: isTeamManager && teamId ? teamId : undefined,
      page: 1,
      pageSize: 1,
    })
      .then((res) => {
        if (!cancelled) setServiceAccountCount(res.total);
      })
      .catch(() => {
        if (!cancelled) setServiceAccountCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOrgAdmin, isBuAdmin, isTeamManager, buId, teamId, version]);

  const handleChanged = useCallback(() => {
    setVersion((v) => v + 1);
    void reloadTree();
  }, [reloadTree]);

  const handleSelectBu = useCallback((targetBuId: string, targetTeamId?: string) => {
    setFocusTarget((prev) => ({
      buId: targetBuId,
      teamId: targetTeamId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const handleSecondaryCountsChange = useCallback(
    (byBu: ReadonlyMap<string, number>, byTeam: ReadonlyMap<string, number>) => {
      setSecondaryByBu(byBu);
      setSecondaryByTeam(byTeam);
    },
    [],
  );

  const primaryAction = canManageOrgAndBus && org ? (
    <button
      type="button"
      data-testid="org-page-add-bu-btn"
      onClick={() => setEntityDrawer({ kind: 'bu', defaultOrgId: org.orgId })}
      className="ledger-btn-primary"
    >
      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
      Add business unit
    </button>
  ) : canManageTeams && org ? (
    <button
      type="button"
      data-testid="org-page-add-team-btn"
      onClick={() =>
        setEntityDrawer({
          kind: 'team',
          defaultOrgId: org.orgId,
          defaultBuId: buId ?? undefined,
        })
      }
      className="ledger-btn-primary"
    >
      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
      Add team
    </button>
  ) : null;

  return (
    <div className="space-y-[18px]" data-testid="organization-page">
      <PageBar
        title="Units & teams"
        actions={
          <>
            <Link to={{ page: 'budgets' }} className="ledger-btn-secondary">
              View budgets
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Link>
            {primaryAction}
          </>
        }
      />

      {!canManageOrgAndBus && !canManageTeams ? (
        <ReadOnlyNotice message="Read-only view. Organization and business unit admins can edit business units, teams, and members." />
      ) : null}

      {!tree ? (
        treeError ? (
          <LoadError what="Organization structure" detail={treeError} onRetry={() => void reloadTree()} />
        ) : (
          <Grid>
            <Card span={7} wide>
              <Skeleton className="h-56 w-full" />
            </Card>
            <Card span={5} wide>
              <Skeleton className="h-56 w-full" />
            </Card>
            <Card span={12}>
              <Skeleton className="h-72 w-full" />
            </Card>
          </Grid>
        )
      ) : (
        <>
          <Grid>
            <OrganizationSummaryCharts
              tree={tree}
              facets={facets}
              role={role}
              currentBuId={buId}
              currentTeamId={teamId}
              serviceAccountCount={serviceAccountCount}
              secondaryByBuId={secondaryByBu}
              secondaryByTeamId={secondaryByTeam}
              onSelectBu={handleSelectBu}
            />
            {can.canViewOrgAndFinops && role !== 'developer' ? (
              <TeamMonthsCard
                scopeType={isTeamManager ? 'team' : isBuAdmin ? 'bu' : undefined}
                scopeId={(isTeamManager ? teamId : isBuAdmin ? buId : null) ?? undefined}
              />
            ) : null}
          </Grid>

          <OrganizationStructureView
            tree={tree}
            role={role}
            currentBuId={buId}
            currentTeamId={teamId}
            canManageOrgAndBus={canManageOrgAndBus}
            canManageTeams={canManageTeams}
            showArchived={showArchived}
            archivedCount={archivedCount}
            version={version}
            focusTarget={focusTarget}
            onSecondaryCountsChange={handleSecondaryCountsChange}
            onToggleShowArchived={() => setShowArchived((v) => !v)}
            onOpenEntityDrawer={setEntityDrawer}
            onOpenDeleteModal={setDeleteTarget}
            onOpenAssignMembers={setAssignTarget}
          />
        </>
      )}

      <OrganizationEntityDrawer
        state={entityDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        onClose={() => setEntityDrawer(null)}
        onSaved={handleChanged}
        onRequestDelete={(target) => setDeleteTarget(target)}
      />

      <AssignMembersDrawer
        target={assignTarget}
        isOrgAdmin={isOrgAdmin}
        isBuAdmin={isBuAdmin}
        currentBuId={buId}
        onClose={() => setAssignTarget(null)}
        onAssigned={handleChanged}
      />

      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={handleChanged}
      />
    </div>
  );
}
