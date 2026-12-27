import { useCallback, useEffect, useState } from 'react';
import type { RevokeUserResponse, UserOffboardImpact, UserRole } from '@agy/shared';
import {
  Bot,
  Building2,
  Clock,
  KeyRound,
  Laptop,
  ShieldAlert,
  ShieldCheck,
  UserX,
  type LucideIcon,
} from 'lucide-react';
import { requestJson } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatRoleLabel, pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { Face } from '../ui/Face';
import { Skeleton } from '../ui/Page';

export interface OffboardUserTarget {
  userId: string;
  displayName: string;
  email: string;
  teamName?: string;
  role?: UserRole;
}

export interface OffboardUserModalProps {
  user: OffboardUserTarget | null;
  /** Optional pre-loaded impact (skips initial fetch when provided). */
  initialImpact?: UserOffboardImpact | null;
  onClose: () => void;
  onOffboarded: (result: RevokeUserResponse) => void | Promise<void>;
}

const DEFAULT_OFFBOARD_REASON = 'Employee departed';

/** Summarizes exact revoked counts returned by `POST /api/v1/identity/users/:id/revoke`. */
export function formatOffboardToastSummary(res: RevokeUserResponse): string {
  const revoked: string[] = [];
  if ((res.revokedDevicesCount ?? 0) > 0) {
    revoked.push(pluralize(res.revokedDevicesCount ?? 0, 'device'));
  }
  if (res.revokedKeysCount > 0) {
    revoked.push(pluralize(res.revokedKeysCount, 'API key'));
  }
  if ((res.revokedAdminTokensCount ?? 0) > 0) {
    revoked.push(pluralize(res.revokedAdminTokensCount ?? 0, 'admin token'));
  }

  const parts: string[] = [];
  if (revoked.length > 0) {
    parts.push(`Revoked ${revoked.join(', ')}`);
  }
  if ((res.canceledTopupRequestsCount ?? 0) > 0) {
    parts.push(`canceled ${pluralize(res.canceledTopupRequestsCount ?? 0, 'pending top-up')}`);
  }
  if (parts.length === 0) {
    return 'Access revoked immediately. Historical spend and audit logs remain intact.';
  }
  const sentence = parts.join(' and ');
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}. Historical spend remains in reports.`;
}

function ImpactChecklistRow({
  icon: Icon,
  label,
  count,
  activeStatus,
  zeroStatus,
  testId,
}: {
  icon: LucideIcon;
  label: string;
  count: number;
  activeStatus: string;
  zeroStatus: string;
  testId: string;
}) {
  const hasItems = count > 0;
  return (
    <li data-testid={testId} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-lg',
            hasItems ? 'bg-bad-soft text-bad' : 'bg-well text-muted',
          )}
        >
          <Icon className="size-3.5" strokeWidth={1.75} />
        </span>
        <span className="text-small font-medium text-ink">{label}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span
          className={cn(
            'font-mono-tabular text-small font-semibold',
            hasItems ? 'text-ink' : 'text-muted',
          )}
        >
          {count.toLocaleString('en-US')}
        </span>
        <Chip tone={hasItems ? 'bad' : 'plain'}>{hasItems ? activeStatus : zeroStatus}</Chip>
      </div>
    </li>
  );
}

/**
 * Guided pre-flight offboarding confirmation dialog.
 * Loads live credential, top-up, service account, and leadership impact before revoking access.
 */
export function OffboardUserModal({
  user,
  initialImpact,
  onClose,
  onOffboarded,
}: OffboardUserModalProps) {
  const { pushToast } = useToast();
  const [impact, setImpact] = useState<UserOffboardImpact | null>(initialImpact ?? null);
  const [loading, setLoading] = useState(Boolean(user) && initialImpact === undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reason, setReason] = useState(DEFAULT_OFFBOARD_REASON);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const loadImpact = useCallback(
    async (userId: string, signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await requestJson<UserOffboardImpact>(
          `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/offboard-impact`,
          { signal },
        );
        if (!signal?.aborted) {
          setImpact(res);
        }
      } catch (err) {
        if (!signal?.aborted) {
          setLoadError(err instanceof Error ? err.message : 'Could not load offboarding impact.');
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!user) return;
    setReason(DEFAULT_OFFBOARD_REASON);
    setSubmitError(null);
    if (initialImpact !== undefined) {
      setImpact(initialImpact);
      setLoading(false);
      setLoadError(null);
      return;
    }
    setImpact(null);
    const controller = new AbortController();
    void loadImpact(user.userId, controller.signal);
    return () => controller.abort();
  }, [user, initialImpact, loadImpact]);

  if (!user) return null;

  const isLastAdmin = Boolean(impact?.isLastActiveOrgAdmin);
  const canConfirm = !loading && !submitting && !isLastAdmin && reason.trim().length > 0;
  const hasManagedScopes =
    (impact?.managedTeams.length ?? 0) > 0 || (impact?.managedBus.length ?? 0) > 0;

  async function handleConfirm() {
    if (!user || !canConfirm) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await requestJson<RevokeUserResponse>(
        `/api/v1/identity/users/${encodeURIComponent(user.userId)}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({
            offboard: true,
            reason: reason.trim(),
          }),
        },
      );
      pushToast({
        variant: 'warning',
        title: `Offboarded ${user.displayName}`,
        description: formatOffboardToastSummary(res),
      });
      await onOffboarded(res);
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not offboard this account.';
      setSubmitError(message);
      pushToast({
        variant: 'error',
        title: `Could not offboard ${user.displayName}`,
        description: message,
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      title={`Offboard ${user.displayName}?`}
      icon={UserX}
      tone="bad"
      size="lg"
      busy={submitting}
      onClose={onClose}
      testId="offboard-user-modal"
      footer={
        <>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-confirm-offboard-user"
            disabled={!canConfirm}
            onClick={() => void handleConfirm()}
            className="ledger-btn-danger"
          >
            {submitting ? 'Offboarding…' : 'Offboard user'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-xl border border-line bg-paper/70 px-3.5 py-2.5">
          <Face name={user.displayName} size={38} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-body font-semibold text-ink">{user.displayName}</p>
              {user.role ? <Chip tone="plain">{formatRoleLabel(user.role)}</Chip> : null}
            </div>
            <p className="truncate text-small text-muted" title={user.email}>
              {user.email}
              {user.teamName ? ` · ${user.teamName}` : ''}
            </p>
          </div>
        </div>

        {loading ? (
          <div data-testid="offboard-impact-loading" className="space-y-2.5" aria-busy="true">
            <Skeleton className="h-11 w-full rounded-xl" />
            <Skeleton className="h-11 w-full rounded-xl" />
            <Skeleton className="h-11 w-full rounded-xl" />
            <Skeleton className="h-11 w-full rounded-xl" />
          </div>
        ) : loadError ? (
          <Callout
            tone="warn"
            title="Could not load pre-flight impact"
            alert
            testId="offboard-impact-error"
            action={
              <button
                type="button"
                onClick={() => void loadImpact(user.userId)}
                className="ledger-btn-secondary ledger-btn-sm shrink-0"
              >
                Retry
              </button>
            }
          >
            <p className="text-mid">{loadError}</p>
          </Callout>
        ) : impact ? (
          <>
            {isLastAdmin ? (
              <Callout
                tone="bad"
                alert
                testId="offboard-last-admin-blocker"
                title="Cannot offboard the last active organization admin"
              >
                <p>
                  Promote another active person to Organization admin before offboarding this
                  account so your workspace never loses administrative access.
                </p>
              </Callout>
            ) : null}

            <div>
              <p className="mb-2 text-small font-semibold text-secondary-ink">
                Access revoked immediately
              </p>
              <ul
                data-testid="offboard-revocation-checklist"
                className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card"
              >
                <ImpactChecklistRow
                  icon={Laptop}
                  label="Enrolled workstations & devices"
                  count={impact.activeDevicesCount}
                  activeStatus="Revoked now"
                  zeroStatus="None active"
                  testId="offboard-impact-devices"
                />
                <ImpactChecklistRow
                  icon={KeyRound}
                  label="Active API & virtual keys"
                  count={impact.activeKeysCount}
                  activeStatus="Revoked now"
                  zeroStatus="None active"
                  testId="offboard-impact-keys"
                />
                <ImpactChecklistRow
                  icon={ShieldAlert}
                  label="Active Admin API tokens"
                  count={impact.activeAdminTokensCount}
                  activeStatus="Revoked now"
                  zeroStatus="None active"
                  testId="offboard-impact-admin-tokens"
                />
                <ImpactChecklistRow
                  icon={Clock}
                  label="Pending budget top-up requests"
                  count={impact.pendingTopupRequestsCount}
                  activeStatus="Auto-canceled"
                  zeroStatus="None pending"
                  testId="offboard-impact-topups"
                />
              </ul>
            </div>

            {impact.ownedServiceAccountsCount > 0 ? (
              <Callout
                tone="warn"
                testId="offboard-service-accounts-warning"
                title={`Owned workload service accounts (${impact.ownedServiceAccountsCount})`}
              >
                <p className="text-mid">
                  Transfer ownership of these service accounts so automated workloads remain
                  accountable:
                </p>
                {impact.ownedServiceAccountNames.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {impact.ownedServiceAccountNames.map((name) => (
                      <Chip key={name} tone="warn" icon={Bot}>
                        {name}
                      </Chip>
                    ))}
                  </div>
                ) : null}
              </Callout>
            ) : null}

            {hasManagedScopes ? (
              <Callout
                tone="warn"
                testId="offboard-managed-scopes-warning"
                title="Managed teams and business units need handoff"
              >
                <p className="text-mid">
                  Assign a replacement manager or admin for the scopes below:
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {impact.managedBus.map((bu) => (
                    <Chip key={`bu-${bu.buId}`} tone="warn" icon={Building2}>
                      Unit: {bu.name}
                    </Chip>
                  ))}
                  {impact.managedTeams.map((team) => (
                    <Chip key={`team-${team.teamId}`} tone="warn" icon={Building2}>
                      Team: {team.name}
                    </Chip>
                  ))}
                </div>
              </Callout>
            ) : null}

            <Callout
              tone="good"
              testId="offboard-history-reassurance"
              title="Historical spend and audit logs remain intact"
            >
              <p className="text-mid">
                Past usage, chargeback statements, and admin audit records stay preserved. You can
                restore access later if this person returns.
              </p>
            </Callout>
          </>
        ) : null}

        <div>
          <label htmlFor="offboard-reason-input" className="ledger-label">
            Reason
          </label>
          <input
            id="offboard-reason-input"
            data-testid="offboard-reason-input"
            type="text"
            maxLength={200}
            value={reason}
            disabled={submitting || isLastAdmin}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Employee departed"
            className="ledger-input w-full"
          />
          <p className="mt-1 text-caption text-muted">
            Recorded on the user profile and in the admin audit log.
          </p>
        </div>

        {submitError ? (
          <Callout tone="bad" alert testId="offboard-submit-error" title="Offboarding failed">
            <p>{submitError}</p>
          </Callout>
        ) : null}

        <div className="flex items-center gap-2 text-caption text-muted">
          <ShieldCheck className="size-3.5 shrink-0 text-good" strokeWidth={1.75} aria-hidden="true" />
          <span>Active sessions and gateway access are invalidated immediately upon confirmation.</span>
        </div>
      </div>
    </Dialog>
  );
}
