import { useEffect, useState } from 'react';
import type { AdminApiToken, OpsCapabilities, OrgNode, UserNode, UserRole } from '@agy/shared';
import { ArrowRight, KeyRound, ShieldCheck, Trash2, TriangleAlert, UserMinus } from 'lucide-react';
import { listAdminApiTokensPage } from '../../api/client';
import { Link } from '../../router';
import { formatIdpProviderLabel } from '../../utils/format';
import { EntityDetails } from '../budgets/entity/EntityDetails';
import { EntityPlacement } from '../budgets/entity/EntityPlacement';
import { useEntityForm } from '../budgets/entity/useEntityForm';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../ScopeDeleteModal';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { UserStatusTag } from '../StatusTag';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';

export type PersonDrawerState =
  | { kind: 'user'; defaultOrgId: string; defaultBuId?: string; defaultTeamId?: string }
  | { kind: 'edit-user'; user: UserNode }
  | null;

const WORDS: Record<NonNullable<PersonDrawerState>['kind'], { title: string; subtitle: string }> = {
  user: {
    title: 'Add person',
    subtitle: 'Create a directory profile, team placement, role, and sign-in method.',
  },
  'edit-user': {
    title: 'Edit person',
    subtitle: 'Update profile details, primary and secondary teams, role, sign-in, and status.',
  },
};

const MAX_VISIBLE_ROLE_CHANGE_TOKENS = 5;
const ROLE_CHANGE_TOKEN_PAGE_SIZE = 200;

const ROLE_PRIVILEGE_RANK: Record<UserRole, number> = {
  developer: 1,
  finops_viewer: 2,
  security_auditor: 3,
  team_manager: 4,
  bu_admin: 5,
  org_admin: 6,
};

/** Returns true when changing from `currentRole` to `nextRole` reduces privilege rank. */
export function isRoleDowngrade(currentRole: UserRole, nextRole: UserRole): boolean {
  return currentRole !== nextRole && ROLE_PRIVILEGE_RANK[nextRole] < ROLE_PRIVILEGE_RANK[currentRole];
}

/** Returns active admin API tokens owned by the given user ID. */
export function filterActiveTokensForOwner(
  tokens: readonly AdminApiToken[],
  userId: string,
): AdminApiToken[] {
  return tokens.filter((token) => token.ownerUserId === userId && token.status === 'active');
}

/** Compact inline notice listing active API tokens owned by a user whose role is being lowered. */
export function RoleChangeOwnedTokensNotice({
  tokens,
  truncated = false,
}: {
  tokens: ReadonlyArray<Pick<AdminApiToken, 'tokenId' | 'name'>>;
  truncated?: boolean;
}) {
  if (tokens.length === 0) return null;
  const visible = tokens.slice(0, MAX_VISIBLE_ROLE_CHANGE_TOKENS);
  const remaining = tokens.length - visible.length;
  return (
    <div
      role="status"
      data-testid="person-role-change-tokens-warning"
      className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-2.5 text-small text-ink"
    >
      <TriangleAlert
        className="mt-0.5 size-4 shrink-0 text-status-alert"
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="font-medium text-ink">
          Tokens that need the old role will stop working after this change.
        </p>
        <div className="space-y-1">
          <p className="text-caption text-mid">Active API tokens owned by this person:</p>
          <ul className="flex flex-wrap gap-1.5">
            {visible.map((token) => (
              <li
                key={token.tokenId}
                title={token.name}
                className="max-w-[200px] truncate rounded-md border border-status-alert-border bg-card px-2 py-0.5 text-caption font-medium text-ink"
              >
                {token.name}
              </li>
            ))}
            {remaining > 0 ? (
              <li className="inline-flex items-center rounded-md bg-well px-2 py-0.5 text-caption text-mid">
                +{remaining} more
              </li>
            ) : null}
          </ul>
          {truncated ? (
            <p className="text-caption text-muted">
              Checked the first {ROLE_CHANGE_TOKEN_PAGE_SIZE} active tokens.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export interface PersonDrawerProps {
  state: PersonDrawerState;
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

/** Pure directory profile & lifecycle drawer for adding or editing a person (zero FinOps spend/cap forms). */
export function PersonDrawer({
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
}: PersonDrawerProps) {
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
  const [ownedTokensState, setOwnedTokensState] = useState<{
    userId: string;
    tokens: AdminApiToken[];
    truncated: boolean;
  } | null>(null);
  const words = state ? WORDS[state.kind] : null;

  const effectiveIsOrgAdmin =
    isOrgAdmin !== undefined ? isOrgAdmin : !actorRole || actorRole === 'org_admin';
  const effectiveIsBuAdmin = actorRole === 'bu_admin';
  const canInspectAdminTokens = effectiveIsOrgAdmin || effectiveIsBuAdmin;
  const editUserId = state?.kind === 'edit-user' ? state.user.userId : null;
  const shouldWarnOwnedTokens = Boolean(
    editUserId &&
      canInspectAdminTokens &&
      state?.kind === 'edit-user' &&
      form.status !== 'offboarded' &&
      isRoleDowngrade(state.user.role, form.role),
  );
  const ownedTokensLoadedForUser =
    editUserId !== null && ownedTokensState?.userId === editUserId;

  useEffect(() => {
    if (!editUserId) {
      setOwnedTokensState(null);
      return;
    }
    if (!shouldWarnOwnedTokens || ownedTokensLoadedForUser) return;
    let active = true;
    listAdminApiTokensPage({
      status: 'active',
      page: 1,
      pageSize: ROLE_CHANGE_TOKEN_PAGE_SIZE,
    })
      .then((res) => {
        if (!active) return;
        setOwnedTokensState({
          userId: editUserId,
          tokens: filterActiveTokensForOwner(res.tokens, editUserId),
          truncated: res.totalPages > 1,
        });
      })
      .catch(() => {
        if (!active) return;
        setOwnedTokensState({ userId: editUserId, tokens: [], truncated: false });
      });
    return () => {
      active = false;
    };
  }, [editUserId, shouldWarnOwnedTokens, ownedTokensLoadedForUser]);

  function triggerDelete(target: NonNullable<ScopeDeleteTarget>) {
    if (onRequestDelete) {
      onClose();
      onRequestDelete(target);
      return;
    }
    setLocalDeleteTarget(target);
  }

  function renderDangerZone() {
    if (!state || state.kind !== 'edit-user') return null;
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

  return (
    <>
      <SlideOverDrawer
        open={state !== null}
        onClose={onClose}
        title={words?.title ?? ''}
        subtitle={words?.subtitle}
        testId="person-drawer"
        footer={
          <>
            <button
              type="button"
              id="person-cancel-btn"
              onClick={onClose}
              className="ledger-btn-secondary"
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="person-crud-form"
              id="person-submit-btn"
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
          <form id="person-crud-form" onSubmit={handleSubmit} className="space-y-5">
            {state.kind === 'edit-user' ? (
              <section
                data-testid="person-drawer-profile-header"
                className="flex items-center gap-3 rounded-2xl border border-line bg-paper/60 p-3.5"
              >
                <Face name={state.user.displayName} size={42} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-body font-semibold text-ink">
                      {state.user.displayName}
                    </span>
                    <UserStatusTag status={state.user.userStatus} />
                    {state.user.mfaEnabled ? (
                      <Chip tone="good" icon={ShieldCheck}>
                        2FA
                      </Chip>
                    ) : null}
                    {state.user.identityConflict ? (
                      <Chip tone="warn" icon={KeyRound}>
                        Sign-in conflict
                      </Chip>
                    ) : null}
                  </div>
                  <p className="mt-0.5 truncate text-caption text-muted">
                    {state.user.email} · {formatIdpProviderLabel(state.user.idpProvider)}
                  </p>
                </div>
              </section>
            ) : null}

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

            {shouldWarnOwnedTokens && ownedTokensLoadedForUser && ownedTokensState ? (
              <RoleChangeOwnedTokensNotice
                tokens={ownedTokensState.tokens}
                truncated={ownedTokensState.truncated}
              />
            ) : null}

            <section
              data-testid="person-drawer-default-allowance-note"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3.5 py-2.5 text-caption text-muted"
            >
              <span>Follows team or company default allowance — customize in Budgets.</span>
              <Link
                to={{
                  page: 'budgets',
                  view: 'users',
                  params: state.kind === 'edit-user' ? { q: state.user.email } : undefined,
                }}
                onClick={onClose}
                className="inline-flex items-center gap-1 font-medium text-plot hover:underline"
              >
                Open Budgets
                <ArrowRight className="size-3" strokeWidth={2} aria-hidden="true" />
              </Link>
            </section>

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
