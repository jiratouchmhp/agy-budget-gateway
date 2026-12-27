import { useState } from 'react';
import type { OpsCapabilities, OrgNode, UserNode, UserRole } from '@agy/shared';
import { Trash2, UserMinus } from 'lucide-react';
import { formatScopeLabel } from '../utils/format';
import { formatCapMoney, usedPercent } from './budgets/budgetsUtils';
import { EntityDetails } from './budgets/entity/EntityDetails';
import { EntityPlacement } from './budgets/entity/EntityPlacement';
import { EntityStartingCap } from './budgets/entity/EntityStartingCap';
import { useEntityForm, type EntityDrawerState } from './budgets/entity/useEntityForm';
import { PersonSpendSummary } from './budgets/SpendTrendChart';
import { ScopeDeleteModal, type ScopeDeleteTarget } from './ScopeDeleteModal';
import { SlideOverDrawer } from './SlideOverDrawer';
import { CapMeter } from './ui/Bars';
import { formatMoney, formatPercentWhole } from './viz';

export type { EntityDrawerState };

const WORDS: Record<NonNullable<EntityDrawerState>['kind'], { title: string; subtitle: string }> = {
  org: { title: 'Add organization', subtitle: 'A top-level billing boundary with its own monthly cap.' },
  'edit-org': { title: 'Edit organization', subtitle: 'The name and the cost center finance uses.' },
  bu: { title: 'Add business unit', subtitle: 'A group of teams with its own monthly cap.' },
  'edit-bu': { title: 'Edit business unit', subtitle: 'Name, cost center, owner and status.' },
  team: { title: 'Add team', subtitle: 'People who share one monthly cap.' },
  'edit-team': { title: 'Edit team', subtitle: 'Rename it, move it, change its manager or archive it.' },
  user: { title: 'Add person', subtitle: 'Adds someone to a team using team or company allowance defaults.' },
  'edit-user': { title: 'Edit person', subtitle: 'Their primary team, secondary access, role and status.' },
};

interface CreateEntityDrawerProps {
  state: EntityDrawerState;
  organizations: OrgNode[];
  actorRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  currentUserId?: string | null;
  onClose: () => void;
  onSaved: () => void;
  onRequestDelete?: (target: NonNullable<ScopeDeleteTarget>) => void;
  onRequestOffboardUser?: (user: UserNode) => void;
}

/** What is already spent of the cap of the thing being edited. */
function SpendNow({ state }: { state: NonNullable<EntityDrawerState> }) {
  if (state.kind === 'edit-user') return <PersonSpendSummary user={state.user} />;
  const node =
    state.kind === 'edit-org'
      ? state.org
      : state.kind === 'edit-bu'
        ? state.bu
        : state.kind === 'edit-team'
          ? state.team
          : null;
  if (!node) return null;
  const uncapped = Boolean(node.policy.monthlyUncapped);
  const scope = state.kind === 'edit-org' ? 'org' : state.kind === 'edit-bu' ? 'bu' : 'team';
  return (
    <section
      aria-label={`${formatScopeLabel(scope)} spend this month`}
      className="rounded-2xl border border-line bg-paper/60 p-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <p>
          <span className="font-mono-tabular text-title font-semibold text-ink">
            {formatMoney(node.monthlySpendUsd)}
          </span>
          <span className="ml-1.5 text-small text-muted">this month</span>
        </p>
        <p className="text-small text-mid">
          {uncapped
            ? 'No cap'
            : `${formatPercentWhole(usedPercent(node))} of ${formatCapMoney(node.effectiveLimitUsd)}`}
        </p>
      </div>
      <CapMeter
        className="mt-2.5"
        usedPct={uncapped ? null : usedPercent(node)}
        thresholds={{ warn: node.policy.alertPct1, cheaper: node.policy.downgradePct }}
        label={node.name}
      />
    </section>
  );
}

/** Adds or changes an organization, unit, team or person. */
export function CreateEntityDrawer({
  state,
  organizations,
  actorRole = null,
  capabilities = null,
  isOrgAdmin,
  currentUserId = null,
  onClose,
  onSaved,
  onRequestDelete,
  onRequestOffboardUser,
}: CreateEntityDrawerProps) {
  const form = useEntityForm({
    state,
    organizations,
    actorRole,
    capabilities,
    isOrgAdmin,
    onClose,
    onSaved,
  });
  const {
    error,
    saving,
    handleSubmit,
    isEditMode,
    isEditingSyncedUser,
    offboardingQuick,
    handleQuickOffboardUser,
  } = form;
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
                'Delete this business unit and safely move any child teams, people, IdP rules, and service accounts to another business unit.'}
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
                'Delete this team and safely move its members, IdP rules, and workload service accounts to another team.'}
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

    if (state.kind === 'edit-user') {
      const canManageUserLifecycle = effectiveIsOrgAdmin || effectiveIsBuAdmin;
      const isSelf = Boolean(currentUserId && state.user.userId === currentUserId);
      const protectedOrgAdmin = effectiveIsBuAdmin && state.user.role === 'org_admin';
      if (!canManageUserLifecycle || isSelf || protectedOrgAdmin) return null;

      return (
        <section
          data-testid="entity-danger-zone"
          className="space-y-3 rounded-xl border border-status-blocked-border/70 bg-status-blocked-bg/35 p-4"
        >
          <div>
            <h3 className="text-body font-semibold text-status-blocked">Danger zone</h3>
            <p className="mt-0.5 text-small text-mid">
              Offboarding revokes devices, keys, and admin tokens while allowing future reactivation.
              Deleting permanently removes the user record.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {state.user.userStatus !== 'offboarded' ? (
              <button
                type="button"
                data-testid="entity-danger-offboard-btn"
                disabled={saving || offboardingQuick}
                onClick={() => {
                  if (onRequestOffboardUser) {
                    onClose();
                    onRequestOffboardUser(state.user);
                  } else {
                    void handleQuickOffboardUser();
                  }
                }}
                className="ledger-btn-secondary ledger-btn-sm text-status-blocked"
              >
                <UserMinus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                {offboardingQuick ? 'Offboarding…' : 'Offboard person'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="entity-danger-delete-btn"
              disabled={saving || offboardingQuick}
              onClick={() => triggerDelete({ kind: 'user', user: state.user })}
              className="ledger-btn-danger ledger-btn-sm"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Delete person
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
        testId="create-entity-drawer"
        footer={
          <>
            <button
              type="button"
              id="entity-cancel-btn"
              onClick={onClose}
              className="ledger-btn-secondary"
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="entity-crud-form"
              id="entity-submit-btn"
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
          <form id="entity-crud-form" onSubmit={handleSubmit} className="space-y-5">
            <SpendNow state={state} />
            {error ? (
              <div
                role="alert"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
              >
                {error}
              </div>
            ) : null}
            {isEditingSyncedUser ? (
              <p
                data-testid="edit-user-idp-managed-notice"
                className="rounded-xl bg-well/70 px-3.5 py-2.5 text-small text-mid"
              >
                Comes from your company sign-in. Fields marked “Synced” can change with the next
                sync. A suspension or offboard you set here stays.
              </p>
            ) : null}
            <EntityPlacement form={form} state={state} />
            <EntityDetails form={form} state={state} />
            <EntityStartingCap form={form} state={state} />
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
