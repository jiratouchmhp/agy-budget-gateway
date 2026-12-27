import { useState } from 'react';
import type { BusinessUnitNode, OpsCapabilities, OrgNode, TeamNode, UserRole } from '@agy/shared';
import { Trash2 } from 'lucide-react';
import { EntityDetails } from '../budgets/entity/EntityDetails';
import { EntityPlacement } from '../budgets/entity/EntityPlacement';
import { useEntityForm } from '../budgets/entity/useEntityForm';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../ScopeDeleteModal';
import { SlideOverDrawer } from '../SlideOverDrawer';

export type OrganizationEntityDrawerState =
  | { kind: 'org' }
  | { kind: 'edit-org'; org: OrgNode }
  | { kind: 'bu'; defaultOrgId: string }
  | { kind: 'edit-bu'; bu: BusinessUnitNode }
  | { kind: 'team'; defaultOrgId: string; defaultBuId?: string }
  | { kind: 'edit-team'; team: TeamNode }
  | null;

const WORDS: Record<
  NonNullable<OrganizationEntityDrawerState>['kind'],
  { title: string; subtitle: string }
> = {
  org: {
    title: 'Add organization',
    subtitle: 'Top-level boundary grouping business units, teams, and cost centers.',
  },
  'edit-org': {
    title: 'Edit organization',
    subtitle: 'Update the organization name and finance cost center.',
  },
  bu: {
    title: 'Add business unit',
    subtitle: 'Group teams under a shared cost center and business unit admin.',
  },
  'edit-bu': {
    title: 'Edit business unit',
    subtitle: 'Update name, cost center, business unit admin, and active status.',
  },
  team: {
    title: 'Add team',
    subtitle: 'Create a team inside a business unit with an assigned manager.',
  },
  'edit-team': {
    title: 'Edit team',
    subtitle: 'Rename it, move it to another unit, change its manager, or archive it.',
  },
};

export interface OrganizationEntityDrawerProps {
  state: OrganizationEntityDrawerState;
  organizations: OrgNode[];
  actorRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  onClose: () => void;
  onSaved: () => void;
  onRequestDelete?: (target: NonNullable<ScopeDeleteTarget>) => void;
}

/** Structure-only create and edit drawer for organizations, business units, and teams. */
export function OrganizationEntityDrawer({
  state,
  organizations,
  actorRole = null,
  capabilities = null,
  isOrgAdmin,
  onClose,
  onSaved,
  onRequestDelete,
}: OrganizationEntityDrawerProps) {
  const form = useEntityForm({
    state,
    organizations,
    actorRole,
    capabilities,
    isOrgAdmin,
    omitBudgetCaps: true,
    onClose,
    onSaved,
  });
  const { error, saving, handleSubmit, isEditMode } = form;
  const [localDeleteTarget, setLocalDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const words = state ? WORDS[state.kind] : null;

  const effectiveIsOrgAdmin =
    isOrgAdmin !== undefined ? isOrgAdmin : !actorRole || actorRole === 'org_admin';
  const effectiveIsBuAdmin = actorRole === 'bu_admin';

  function triggerDelete(target: NonNullable<ScopeDeleteTarget>) {
    if (onRequestDelete) {
      onClose();
      onRequestDelete(target);
      return;
    }
    setLocalDeleteTarget(target);
  }

  function renderDangerZone() {
    if (!state || !isEditMode) return null;

    if (state.kind === 'edit-org') {
      if (!effectiveIsOrgAdmin) return null;
      const activeOrgsCount = organizations.filter((o) => o.active).length;
      const cannotDelete =
        organizations.length <= 1 ||
        (state.org.active && activeOrgsCount <= 1) ||
        state.org.buCount > 0;
      const disabledReason =
        organizations.length <= 1 || (state.org.active && activeOrgsCount <= 1)
          ? 'At least one active organization is required.'
          : state.org.buCount > 0
            ? 'Remove or empty all business units before deleting this organization.'
            : undefined;

      return (
        <section
          data-testid="entity-danger-zone"
          className="space-y-3 rounded-xl border border-status-blocked-border/70 bg-status-blocked-bg/35 p-4"
        >
          <div>
            <h3 className="text-body font-semibold text-status-blocked">Danger zone</h3>
            <p className="mt-0.5 text-small text-mid">
              {disabledReason ??
                'Permanently delete this empty organization. Historical spend and audit records are preserved.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="entity-danger-delete-btn"
              disabled={saving || cannotDelete}
              title={disabledReason}
              onClick={() =>
                triggerDelete({
                  kind: 'org',
                  org: state.org,
                  totalOrgs: organizations.length,
                  activeOrgsCount,
                })
              }
              className="ledger-btn-danger ledger-btn-sm"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Delete organization
            </button>
          </div>
        </section>
      );
    }

    if (state.kind === 'edit-bu') {
      if (!effectiveIsOrgAdmin) return null;
      const parentOrg = organizations.find((o) => o.orgId === state.bu.orgId) ?? organizations[0];
      const activeBusInOrg = (parentOrg?.businessUnits ?? []).filter((b) => b.active);
      const cannotDelete = state.bu.active && activeBusInOrg.length <= 1;
      const disabledReason = cannotDelete
        ? 'Cannot delete the only active business unit in this organization.'
        : undefined;

      return (
        <section
          data-testid="entity-danger-zone"
          className="space-y-3 rounded-xl border border-status-blocked-border/70 bg-status-blocked-bg/35 p-4"
        >
          <div>
            <h3 className="text-body font-semibold text-status-blocked">Danger zone</h3>
            <p className="mt-0.5 text-small text-mid">
              {disabledReason ??
                'Delete this business unit and safely move any child teams, people, directory rules, and service accounts to another unit.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="entity-danger-delete-btn"
              disabled={saving || cannotDelete}
              title={disabledReason}
              onClick={() =>
                triggerDelete({
                  kind: 'bu',
                  bu: state.bu,
                  alternateBus: activeBusInOrg.filter((alt) => alt.buId !== state.bu.buId),
                })
              }
              className="ledger-btn-danger ledger-btn-sm"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Delete business unit
            </button>
          </div>
        </section>
      );
    }

    if (state.kind === 'edit-team') {
      if (!effectiveIsOrgAdmin && !effectiveIsBuAdmin) return null;
      const allActiveTeams = organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) =>
          b.teams
            .filter((t) => t.active)
            .map((t) => ({ teamId: t.teamId, name: t.name, buName: b.name, buId: b.buId })),
        ),
      );
      const scopedActiveTeams = effectiveIsBuAdmin
        ? allActiveTeams.filter((t) => t.buId === state.team.buId)
        : allActiveTeams;
      const cannotDelete = state.team.active && scopedActiveTeams.length <= 1;
      const disabledReason = cannotDelete
        ? 'Cannot delete the only active team in this scope.'
        : undefined;

      return (
        <section
          data-testid="entity-danger-zone"
          className="space-y-3 rounded-xl border border-status-blocked-border/70 bg-status-blocked-bg/35 p-4"
        >
          <div>
            <h3 className="text-body font-semibold text-status-blocked">Danger zone</h3>
            <p className="mt-0.5 text-small text-mid">
              {disabledReason ??
                'Delete this team and safely move its members, directory rules, and workload service accounts to another team.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="entity-danger-delete-btn"
              disabled={saving || cannotDelete}
              title={disabledReason}
              onClick={() =>
                triggerDelete({
                  kind: 'team',
                  team: state.team,
                  alternateTeams: scopedActiveTeams
                    .filter((alt) => alt.teamId !== state.team.teamId)
                    .map(({ teamId, name, buName }) => ({ teamId, name, buName })),
                })
              }
              className="ledger-btn-danger ledger-btn-sm"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Delete team
            </button>
          </div>
        </section>
      );
    }

    return null;
  }

  return (
    <>
      <SlideOverDrawer
        open={state !== null}
        onClose={onClose}
        title={words?.title ?? ''}
        subtitle={words?.subtitle}
        testId="organization-entity-drawer"
        footer={
          <>
            <button
              type="button"
              id="org-entity-cancel-btn"
              onClick={onClose}
              className="ledger-btn-secondary"
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="org-entity-form"
              id="org-entity-submit-btn"
              data-testid="entity-submit-btn"
              className="ledger-btn-primary"
              disabled={saving}
              aria-busy={saving}
            >
              {saving ? 'Saving…' : isEditMode ? 'Save changes' : words?.title}
            </button>
          </>
        }
      >
        {state ? (
          <form id="org-entity-form" onSubmit={handleSubmit} className="space-y-5">
            {error ? (
              <div
                role="alert"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
              >
                {error}
              </div>
            ) : null}
            <EntityPlacement form={form} state={state} />
            <EntityDetails form={form} state={state} />
            {!isEditMode ? (
              <p className="rounded-xl border border-line bg-paper px-3.5 py-2.5 text-caption text-muted">
                Monthly budget pools and developer allowance defaults can be configured in Budgets
                after creation.
              </p>
            ) : null}
            {renderDangerZone()}
          </form>
        ) : null}
      </SlideOverDrawer>

      <ScopeDeleteModal
        target={localDeleteTarget}
        onClose={() => setLocalDeleteTarget(null)}
        onDeleted={() => {
          setLocalDeleteTarget(null);
          onSaved();
          onClose();
        }}
      />
    </>
  );
}
