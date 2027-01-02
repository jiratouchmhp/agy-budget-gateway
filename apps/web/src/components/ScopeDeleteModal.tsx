import { useEffect, useState } from 'react';
import type {
  BusinessUnitNode,
  OrgNode,
  ScopeDeleteImpact,
  TeamNode,
  UserNode,
} from '@agy/shared';
import { ShieldCheck, Trash2, TriangleAlert } from 'lucide-react';
import {
  deleteBusinessUnit,
  deleteOrganization,
  deleteTeam,
  deleteUser,
  getBuDeleteImpact,
  getTeamDeleteImpact,
} from '../api/client';
import { cn } from '../utils/cn';
import { formatRoleLabel, pluralize } from '../utils/format';
import { useToast } from './ToastProvider';
import { Dialog } from './ui/Dialog';
import { Skeleton } from './ui/Page';
import { SearchableSelect } from './ui/SearchableSelect';

export type ScopeDeleteTarget =
  | { kind: 'org'; org: OrgNode; totalOrgs?: number; activeOrgsCount?: number }
  | { kind: 'bu'; bu: BusinessUnitNode; alternateBus: BusinessUnitNode[] }
  | {
      kind: 'team';
      team: TeamNode;
      alternateTeams: Array<{ teamId: string; name: string; buName: string }>;
    }
  | { kind: 'user'; user: UserNode }
  | null;

interface ScopeDeleteModalProps {
  target: ScopeDeleteTarget;
  onClose: () => void;
  onDeleted: () => void;
}

/**
 * Returns true whenever deleting a business unit or team has ANY dependent entity
 * (child teams, users, secondary memberships, IdP group rules, or workload service accounts)
 * so the caller always supplies a reassignment target and avoids 409 BU_NOT_EMPTY / TEAM_NOT_EMPTY errors.
 */
export function doesScopeRequireReassignment(impact: ScopeDeleteImpact): boolean {
  return (
    impact.requiresReassignment ||
    impact.childTeamCount > 0 ||
    impact.userCount > 0 ||
    impact.secondaryMembershipCount > 0 ||
    impact.idpMappingCount > 0 ||
    impact.serviceAccountCount > 0
  );
}

function ImpactPill({
  label,
  highlight = false,
  testId,
}: {
  label: string;
  highlight?: boolean;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex items-center rounded-lg border px-2.5 py-1 font-mono-tabular text-caption font-medium',
        highlight
          ? 'border-status-alert-border bg-status-alert-bg/50 text-ink'
          : 'border-line bg-paper text-muted',
      )}
    >
      {label}
    </span>
  );
}

export function ScopeDeleteModal({ target, onClose, onDeleted }: ScopeDeleteModalProps) {
  const { pushToast } = useToast();
  const [reassignId, setReassignId] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [impact, setImpact] = useState<ScopeDeleteImpact | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  const [impactError, setImpactError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) {
      setImpact(null);
      setImpactLoading(false);
      setImpactError(null);
      return;
    }
    setError(null);
    setDeleting(false);
    setImpact(null);
    setImpactError(null);

    if (target.kind === 'bu') {
      const initialNeedsReassign = target.bu.teamCount > 0 || target.bu.userCount > 0;
      setReassignId(initialNeedsReassign ? (target.alternateBus[0]?.buId ?? '') : '');
      let cancelled = false;
      setImpactLoading(true);
      getBuDeleteImpact(target.bu.buId)
        .then((res) => {
          if (cancelled) return;
          setImpact(res);
          if (doesScopeRequireReassignment(res)) {
            setReassignId((cur) => cur || target.alternateBus[0]?.buId || '');
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setImpactError(
            err instanceof Error ? err.message : 'Could not load full dependency counts.',
          );
        })
        .finally(() => {
          if (!cancelled) setImpactLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (target.kind === 'team') {
      const initialRequiresReassign = target.team.userCount > 0;
      setReassignId(initialRequiresReassign ? (target.alternateTeams[0]?.teamId ?? '') : '');
      let cancelled = false;
      setImpactLoading(true);
      getTeamDeleteImpact(target.team.teamId)
        .then((res) => {
          if (cancelled) return;
          setImpact(res);
          if (doesScopeRequireReassignment(res)) {
            setReassignId((cur) => cur || target.alternateTeams[0]?.teamId || '');
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setImpactError(
            err instanceof Error ? err.message : 'Could not load full dependency counts.',
          );
        })
        .finally(() => {
          if (!cancelled) setImpactLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setReassignId('');
    setImpactLoading(false);
  }, [target]);

  if (!target) return null;

  const isLastOrg =
    target.kind === 'org' &&
    ((target.totalOrgs ?? 1) <= 1 ||
      (target.org.active && (target.activeOrgsCount ?? 1) <= 1));
  const orgHasBus = target.kind === 'org' && target.org.buCount > 0;
  const orgBlocked = target.kind === 'org' && (isLastOrg || orgHasBus);

  const unitNeedsReassign =
    target.kind === 'bu' &&
    (impact
      ? doesScopeRequireReassignment(impact)
      : target.bu.teamCount > 0 || target.bu.userCount > 0);

  const teamRequiresReassign =
    target.kind === 'team' &&
    (impact ? doesScopeRequireReassignment(impact) : target.team.userCount > 0);

  const isProtected = Boolean(impact?.isLastProtected) || orgBlocked;
  const missingRequiredTarget =
    (unitNeedsReassign && !reassignId) || (teamRequiresReassign && !reassignId);

  async function handleConfirm() {
    if (!target || missingRequiredTarget || isProtected || impactLoading) return;
    setError(null);
    setDeleting(true);

    try {
      if (target.kind === 'org') {
        await deleteOrganization(target.org.orgId);
        pushToast({
          variant: 'success',
          title: `Deleted organization "${target.org.name}"`,
          description: 'Its monthly cap was removed and past spend records were kept.',
        });
      } else if (target.kind === 'bu') {
        const res = await deleteBusinessUnit(
          target.bu.buId,
          unitNeedsReassign || reassignId ? reassignId : undefined,
        );
        const movedParts: string[] = [];
        if (res.reassignedTeams) movedParts.push(pluralize(res.reassignedTeams, 'team'));
        if (res.reassignedUsers) {
          movedParts.push(pluralize(res.reassignedUsers, 'person', 'people'));
        }
        if (res.reassignedMappings) {
          movedParts.push(pluralize(res.reassignedMappings, 'IdP group rule'));
        }
        if (res.reassignedServiceAccounts) {
          movedParts.push(pluralize(res.reassignedServiceAccounts, 'service account'));
        }
        pushToast({
          variant: 'success',
          title: `Deleted business unit "${target.bu.name}"`,
          description:
            movedParts.length > 0
              ? `Moved ${movedParts.join(', ')} to the destination. Historical spend and chargeback labels were preserved.`
              : 'Its monthly cap was removed and past spend records were preserved.',
        });
      } else if (target.kind === 'team') {
        const res = await deleteTeam(target.team.teamId, reassignId || undefined);
        const movedParts: string[] = [];
        if (res.reassignedUsers) {
          movedParts.push(pluralize(res.reassignedUsers, 'person', 'people'));
        }
        if (res.reassignedMappings) {
          movedParts.push(pluralize(res.reassignedMappings, 'IdP group rule'));
        }
        if (res.reassignedServiceAccounts) {
          movedParts.push(pluralize(res.reassignedServiceAccounts, 'service account'));
        }
        pushToast({
          variant: 'success',
          title: `Deleted team "${target.team.name}"`,
          description:
            movedParts.length > 0
              ? `Moved ${movedParts.join(', ')} to the destination. Historical spend records were preserved.`
              : 'Its monthly cap was removed and past spend records were preserved.',
        });
      } else {
        const res = await deleteUser(target.user.userId);
        const revokedParts: string[] = [];
        if (res.keysRevoked) revokedParts.push(pluralize(res.keysRevoked, 'key'));
        if (res.devicesRevoked) revokedParts.push(pluralize(res.devicesRevoked, 'device'));
        pushToast({
          variant: 'success',
          title: `Deleted ${target.user.displayName} permanently`,
          description:
            revokedParts.length > 0
              ? `Revoked ${revokedParts.join(' and ')}. Historical spend and audit records were kept.`
              : 'Account deleted. Historical spend and audit records were kept.',
        });
      }
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not complete deletion. Try again.');
    } finally {
      setDeleting(false);
    }
  }

  const title =
    target.kind === 'org'
      ? `Delete organization "${target.org.name}"?`
      : target.kind === 'bu'
        ? `Delete "${target.bu.name}"?`
        : target.kind === 'team'
          ? `Delete "${target.team.name}"?`
          : `Delete ${target.user.displayName} permanently?`;

  const confirmLabel =
    target.kind === 'org'
      ? 'Delete organization'
      : target.kind === 'bu'
        ? 'Delete business unit'
        : target.kind === 'team'
          ? 'Delete team'
          : 'Delete permanently';

  const buChildTeams = impact?.childTeamCount ?? (target.kind === 'bu' ? target.bu.teamCount : 0);
  const buUsers = impact?.userCount ?? (target.kind === 'bu' ? target.bu.userCount : 0);
  const teamUsers = impact?.userCount ?? (target.kind === 'team' ? target.team.userCount : 0);

  return (
    <Dialog
      title={title}
      icon={Trash2}
      tone="bad"
      size={target.kind === 'bu' || target.kind === 'team' ? 'lg' : 'md'}
      busy={deleting}
      onClose={onClose}
      testId="scope-delete-modal"
      footer={
        <>
          <button
            type="button"
            data-testid="scope-delete-cancel-btn"
            onClick={onClose}
            disabled={deleting}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="scope-delete-confirm-btn"
            disabled={deleting || impactLoading || isProtected || missingRequiredTarget}
            onClick={() => void handleConfirm()}
            className="ledger-btn-danger"
          >
            {deleting ? 'Deleting…' : confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {error ? (
          <div
            role="alert"
            data-testid="scope-delete-error"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2.5 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        {target.kind === 'org' ? (
          <>
            <div
              data-testid="scope-delete-impact-pills"
              className="flex flex-wrap gap-2"
            >
              <ImpactPill
                label={pluralize(target.org.buCount, 'business unit')}
                highlight={target.org.buCount > 0}
              />
              <ImpactPill
                label={pluralize(target.org.teamCount, 'team')}
                highlight={target.org.teamCount > 0}
              />
              <ImpactPill
                label={pluralize(target.org.userCount, 'person', 'people')}
                highlight={target.org.userCount > 0}
              />
            </div>

            {isLastOrg ? (
              <div
                role="alert"
                data-testid="scope-delete-protected-notice"
                className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-3 text-small text-ink"
              >
                <TriangleAlert
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p>
                  This is the only active organization. At least one active organization is
                  required.
                </p>
              </div>
            ) : orgHasBus ? (
              <div
                role="alert"
                data-testid="scope-delete-protected-notice"
                className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-3 text-small text-ink"
              >
                <TriangleAlert
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p>
                  Delete or empty all {pluralize(target.org.buCount, 'business unit')} inside this
                  organization before deleting it.
                </p>
              </div>
            ) : (
              <div className="flex items-start gap-2.5 rounded-xl border border-line bg-paper/70 px-3.5 py-3 text-small text-mid">
                <ShieldCheck
                  className="mt-0.5 size-4 shrink-0 text-plot"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p>
                  This organization has no business units. Deleting it removes its monthly budget
                  cap while preserving historical spend and audit records.
                </p>
              </div>
            )}
          </>
        ) : target.kind === 'bu' ? (
          <>
            {impactLoading ? (
              <div
                data-testid="scope-delete-impact-loading"
                className="space-y-2"
                aria-busy="true"
              >
                <p className="text-small text-muted">Checking linked teams, people, and rules…</p>
                <div className="flex flex-wrap gap-2">
                  <Skeleton className="h-7 w-28" />
                  <Skeleton className="h-7 w-40" />
                  <Skeleton className="h-7 w-36" />
                </div>
              </div>
            ) : (
              <div
                data-testid="scope-delete-impact-pills"
                className="flex flex-wrap gap-2"
              >
                <ImpactPill
                  testId="impact-pill-child-teams"
                  label={pluralize(buChildTeams, 'child team')}
                  highlight={buChildTeams > 0}
                />
                <ImpactPill
                  testId="impact-pill-users"
                  label={
                    impact
                      ? `${pluralize(impact.userCount, 'user')} (${impact.activeUserCount} active, ${impact.offboardedUserCount} offboarded)`
                      : pluralize(buUsers, 'user')
                  }
                  highlight={buUsers > 0}
                />
                <ImpactPill
                  testId="impact-pill-secondary"
                  label={pluralize(impact?.secondaryMembershipCount ?? 0, 'secondary membership')}
                  highlight={(impact?.secondaryMembershipCount ?? 0) > 0}
                />
                <ImpactPill
                  testId="impact-pill-idp-rules"
                  label={pluralize(impact?.idpMappingCount ?? 0, 'IdP group rule')}
                  highlight={(impact?.idpMappingCount ?? 0) > 0}
                />
                <ImpactPill
                  testId="impact-pill-service-accounts"
                  label={pluralize(impact?.serviceAccountCount ?? 0, 'workload service account')}
                  highlight={(impact?.serviceAccountCount ?? 0) > 0}
                />
                {(impact?.pendingTopupCount ?? 0) > 0 ? (
                  <ImpactPill
                    testId="impact-pill-topups"
                    label={pluralize(impact!.pendingTopupCount, 'pending budget request')}
                    highlight
                  />
                ) : null}
              </div>
            )}

            {impactError ? (
              <p className="text-caption text-status-alert">
                Could not verify all linked dependencies ({impactError}). Showing known totals.
              </p>
            ) : null}

            {impact?.isLastProtected ? (
              <div
                role="alert"
                data-testid="scope-delete-protected-notice"
                className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-3 text-small text-ink"
              >
                <TriangleAlert
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p>
                  {impact.protectedReason ||
                    'Cannot delete the only active business unit in this organization.'}
                </p>
              </div>
            ) : unitNeedsReassign ? (
              <div>
                <label htmlFor="scope-delete-reassign-bu" className="ledger-label">
                  Move teams, people, rules, and service accounts to
                </label>
                {target.alternateBus.length > 0 ? (
                  <SearchableSelect
                    id="scope-delete-reassign-bu"
                    testId="scope-delete-reassign-select"
                    ariaLabel="Move teams, people, rules, and service accounts to"
                    value={reassignId}
                    onChange={setReassignId}
                    options={target.alternateBus.map((alt) => ({
                      value: alt.buId,
                      label: alt.name,
                      hint: `${pluralize(alt.teamCount, 'team')} · ${pluralize(alt.userCount, 'person', 'people')}`,
                      searchText: `${alt.name} ${alt.buId}`,
                    }))}
                    placeholder="Select a business unit…"
                    searchPlaceholder="Search business units…"
                    emptyText="No matching business units."
                    disabled={deleting || impactLoading}
                  />
                ) : (
                  <p className="text-small text-status-alert">
                    No other active business unit is available. Add another business unit before
                    deleting this one.
                  </p>
                )}
              </div>
            ) : null}

            <div className="flex items-start gap-2.5 rounded-xl border border-line bg-paper/70 px-3.5 py-3 text-small text-mid">
              <ShieldCheck
                className="mt-0.5 size-4 shrink-0 text-plot"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <ul className="list-disc space-y-1 pl-4">
                <li>
                  <strong className="font-semibold text-ink">
                    Historical spend and chargeback reports are preserved
                  </strong>{' '}
                  with this business unit&apos;s archived name and cost center.
                </li>
                <li>
                  <strong className="font-semibold text-ink">
                    Workload service accounts will move safely to the destination
                  </strong>{' '}
                  along with any child teams, users, secondary memberships, and IdP group rules.
                </li>
                <li>This business unit&apos;s monthly budget cap is removed right away.</li>
              </ul>
            </div>
          </>
        ) : target.kind === 'team' ? (
          <>
            {impactLoading ? (
              <div
                data-testid="scope-delete-impact-loading"
                className="space-y-2"
                aria-busy="true"
              >
                <p className="text-small text-muted">Checking linked people, rules, and workloads…</p>
                <div className="flex flex-wrap gap-2">
                  <Skeleton className="h-7 w-40" />
                  <Skeleton className="h-7 w-36" />
                  <Skeleton className="h-7 w-32" />
                </div>
              </div>
            ) : (
              <div
                data-testid="scope-delete-impact-pills"
                className="flex flex-wrap gap-2"
              >
                <ImpactPill
                  testId="impact-pill-users"
                  label={
                    impact
                      ? `${pluralize(impact.userCount, 'user')} (${impact.activeUserCount} active, ${impact.offboardedUserCount} offboarded)`
                      : pluralize(teamUsers, 'user')
                  }
                  highlight={teamUsers > 0}
                />
                <ImpactPill
                  testId="impact-pill-secondary"
                  label={pluralize(impact?.secondaryMembershipCount ?? 0, 'secondary membership')}
                  highlight={(impact?.secondaryMembershipCount ?? 0) > 0}
                />
                <ImpactPill
                  testId="impact-pill-idp-rules"
                  label={pluralize(impact?.idpMappingCount ?? 0, 'IdP group rule')}
                  highlight={(impact?.idpMappingCount ?? 0) > 0}
                />
                <ImpactPill
                  testId="impact-pill-service-accounts"
                  label={pluralize(impact?.serviceAccountCount ?? 0, 'workload service account')}
                  highlight={(impact?.serviceAccountCount ?? 0) > 0}
                />
                {(impact?.pendingTopupCount ?? 0) > 0 ? (
                  <ImpactPill
                    testId="impact-pill-topups"
                    label={pluralize(impact!.pendingTopupCount, 'pending budget request')}
                    highlight
                  />
                ) : null}
              </div>
            )}

            {impactError ? (
              <p className="text-caption text-status-alert">
                Could not verify all linked dependencies ({impactError}). Showing known totals.
              </p>
            ) : null}

            {impact?.isLastProtected ? (
              <div
                role="alert"
                data-testid="scope-delete-protected-notice"
                className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-3 text-small text-ink"
              >
                <TriangleAlert
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p>
                  {impact.protectedReason || 'Cannot delete the only active team in this scope.'}
                </p>
              </div>
            ) : (
              <div>
                <label htmlFor="scope-delete-reassign-team" className="ledger-label">
                  Move people, rules, and service accounts to
                  {!teamRequiresReassign ? (
                    <span className="ml-1 font-normal text-muted">(optional)</span>
                  ) : null}
                </label>
                {target.alternateTeams.length > 0 ? (
                  <SearchableSelect
                    id="scope-delete-reassign-team"
                    testId="scope-delete-reassign-select"
                    ariaLabel="Move people, rules, and service accounts to"
                    value={reassignId}
                    onChange={setReassignId}
                    options={[
                      ...(!teamRequiresReassign
                        ? [{ value: '', label: 'None, delete without moving' }]
                        : []),
                      ...target.alternateTeams.map((alt) => ({
                        value: alt.teamId,
                        label: alt.name,
                        hint: alt.buName,
                        searchText: `${alt.name} ${alt.buName} ${alt.teamId}`,
                      })),
                    ]}
                    placeholder="Select a team…"
                    searchPlaceholder="Search teams or units…"
                    emptyText="No matching teams."
                    disabled={deleting || impactLoading}
                  />
                ) : teamRequiresReassign ? (
                  <p className="text-small text-status-alert">
                    No other active team is available to receive members or linked rules. Add
                    another team before deleting this one.
                  </p>
                ) : (
                  <p className="ledger-hint">No other teams are available.</p>
                )}
              </div>
            )}

            <div className="flex items-start gap-2.5 rounded-xl border border-line bg-paper/70 px-3.5 py-3 text-small text-mid">
              <ShieldCheck
                className="mt-0.5 size-4 shrink-0 text-plot"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <ul className="list-disc space-y-1 pl-4">
                <li>
                  <strong className="font-semibold text-ink">
                    Historical spend and chargeback reports are preserved
                  </strong>{' '}
                  along with all audit records.
                </li>
                <li>
                  <strong className="font-semibold text-ink">
                    Workload service accounts will move safely to the destination
                  </strong>{' '}
                  together with primary members, secondary memberships, and IdP group rules.
                </li>
                <li>This team&apos;s monthly budget cap is removed right away.</li>
              </ul>
            </div>
          </>
        ) : (
          <>
            <p className="text-body text-mid">
              {target.user.displayName} ({target.user.email}) · {formatRoleLabel(target.user.role)}
            </p>

            <div className="space-y-1.5 border-t border-line pt-3 text-small text-mid">
              <p className="font-medium text-status-blocked">This cannot be undone.</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>
                  Active keys, admin tokens, and connected devices stop working immediately and the
                  account is deleted.
                </li>
                <li>
                  If you may need to restore access later, suspend or offboard the account instead.
                </li>
                <li>Historical spend records and audit log entries are retained.</li>
              </ul>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
