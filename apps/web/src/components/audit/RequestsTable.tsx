import { useMemo } from 'react';
import type { TopUpRequest, UserRole } from '@agy/shared';
import { Building2, Users } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
import { TopUpStatusTag } from '../StatusTag';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { IconTile } from '../ui/Chip';
import { Face } from '../ui/Face';
import { Table, Th } from '../ui/Table';
import { nameFromEmail, splitScopeName } from './auditUtils';

/** Budget requests with their answer. Waiting ones can be decided or withdrawn, active ones revoked. */
export function RequestsTable({
  rows,
  timeZone,
  userRoleById,
  rolesLoading = false,
  onCancelOrRevoke,
}: {
  rows: readonly TopUpRequest[];
  timeZone: string;
  userRoleById?: ReadonlyMap<string, UserRole>;
  rolesLoading?: boolean;
  onCancelOrRevoke: (request: TopUpRequest) => void;
}) {
  const { role, can, userId, email, tree } = useSession();
  const isReadOnly = role === 'finops_viewer' || role === 'security_auditor';
  const isOrgAdmin = role === 'org_admin' || role === null;
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  const resolvedRoleById = useMemo(() => {
    const map = new Map<string, UserRole>();
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        for (const tm of bu.teams) {
          for (const u of tm.users ?? []) {
            map.set(u.userId, u.role);
          }
        }
      }
    }
    if (userRoleById) {
      for (const [uid, r] of userRoleById.entries()) {
        map.set(uid, r);
      }
    }
    return map;
  }, [tree, userRoleById]);

  return (
    <Table label="Budget requests" minWidth={860} bare>
      <thead>
        <tr>
          <Th>Scope</Th>
          <Th align="right">Amount</Th>
          <Th>Reason</Th>
          <Th>Decision</Th>
          <Th align="right">Action</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((req) => {
          const isActive = req.status === 'approved' && (!req.expiresAt || Date.parse(req.expiresAt) > Date.now());
          const isOwn =
            (userId && req.requesterUserId === userId) ||
            (email && req.requesterEmail.trim().toLowerCase() === email.trim().toLowerCase());
          const targetRole = req.scopeType === 'user' ? resolvedRoleById.get(req.scopeId) : undefined;
          const isHigherRoleTarget =
            req.scopeType === 'user' &&
            ((isTeamManager && (targetRole === 'org_admin' || targetRole === 'bu_admin')) ||
              (isBuAdmin && targetRole === 'org_admin'));
          const waitingForRoleCheck =
            rolesLoading && req.scopeType === 'user' && (isTeamManager || isBuAdmin);
          const canCancel =
            req.status === 'pending' &&
            !isReadOnly &&
            (isOwn ||
              isOrgAdmin ||
              (isBuAdmin && req.scopeType !== 'bu' && !isHigherRoleTarget && !waitingForRoleCheck));
          const canRevoke =
            isActive &&
            !isReadOnly &&
            !waitingForRoleCheck &&
            (isOrgAdmin
              ? can.canIssueEmergencyTopUp || can.canApproveTopUps || role === null
              : isBuAdmin
                ? req.scopeType !== 'bu' && !isHigherRoleTarget
                : isTeamManager
                  ? req.scopeType === 'user' && !isHigherRoleTarget && can.canApproveTopUps
                  : false);
          const canReview =
            !isOwn &&
            !(isTeamManager && (req.scopeType === 'team' || req.scopeType === 'bu')) &&
            !(isBuAdmin && req.scopeType === 'bu') &&
            req.canDecide !== false;
          const { name } = splitScopeName(req.scopeName);
          const granted = req.approvedUsd ?? req.requestedUsd;
          const isForSelf = req.scopeType === 'user' && req.scopeId === req.requesterUserId;
          const asked = formatHumanDateTime(req.createdAt, timeZone);
          return (
            <tr key={req.requestId} data-testid={`topup-row-${req.requestId}`}>
              <td>
                <div className="flex items-center gap-3">
                  {req.scopeType === 'user' ? <Face name={name} size={34} /> : <IconTile icon={req.scopeType === 'team' ? Users : Building2} />}
                  <div className="min-w-0">
                    <p className="font-semibold text-ink" title={req.scopeName}>
                      {name}
                    </p>
                    <p className="text-caption text-muted" title={req.requesterEmail}>
                      {isForSelf ? `Requested ${asked}` : `${req.requesterName} requested ${asked}`}
                    </p>
                  </div>
                </div>
              </td>
              <td className="text-right font-mono-tabular whitespace-nowrap">
                <p className="font-semibold text-ink">+{formatDisplayCurrency(granted)}</p>
                <p className="text-caption text-muted">
                  for {req.durationDays} {req.durationDays === 1 ? 'day' : 'days'}
                </p>
                {granted !== req.requestedUsd ? (
                  <p className="text-caption text-muted">requested {formatDisplayCurrency(req.requestedUsd)}</p>
                ) : null}
              </td>
              <td className="min-w-[200px] text-small">
                <p className="text-ink">{req.justification}</p>
                {req.decisionNote ? <p className="mt-0.5 text-caption text-muted">Note: {req.decisionNote}</p> : null}
              </td>
              <td className="text-small whitespace-nowrap">
                <div className="flex items-center gap-1.5">
                  <TopUpStatusTag status={req.status} />
                  {req.expiresAt ? (
                    <span className="font-mono-tabular text-caption text-mid">until {formatHumanDateTime(req.expiresAt, timeZone)}</span>
                  ) : null}
                </div>
                {req.decidedAt ? (
                  <p className="mt-0.5 text-caption text-muted" title={req.approverEmail ?? undefined}>
                    {req.approverEmail ? nameFromEmail(req.approverEmail) : 'Admin'}, {formatHumanDateTime(req.decidedAt, timeZone)}
                  </p>
                ) : null}
              </td>
              <td className="text-right whitespace-nowrap">
                {req.status === 'pending' && !isReadOnly ? (
                  <div className="inline-flex items-center gap-2">
                    <Link
                      to={{ page: 'inbox', params: { kind: 'request', item: `request:${req.requestId}` } }}
                      className={canReview ? 'ledger-btn-secondary ledger-btn-sm text-plot max-sm:min-h-10' : 'ledger-btn-secondary ledger-btn-sm max-sm:min-h-10'}
                    >
                      {canReview ? 'Review' : 'View'}
                    </Link>
                    {canCancel ? (
                      <button
                        type="button"
                        data-testid={`topup-cancel-${req.requestId}`}
                        onClick={() => onCancelOrRevoke(req)}
                        className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10"
                      >
                        Cancel
                      </button>
                    ) : null}
                  </div>
                ) : canRevoke ? (
                  <button
                    type="button"
                    data-testid={`topup-revoke-${req.requestId}`}
                    onClick={() => onCancelOrRevoke(req)}
                    className="ledger-btn-secondary ledger-btn-sm text-status-blocked max-sm:min-h-10"
                  >
                    Revoke
                  </button>
                ) : (
                  <span className="text-small text-muted">—</span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
