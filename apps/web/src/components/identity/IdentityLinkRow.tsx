import { useState } from 'react';
import type { UserIdentityLink } from '@agy/shared';
import { CircleCheck, Unlink } from 'lucide-react';
import { formatDateTime, formatIdpProviderLabel, formatRelativeTime } from '../../utils/format';
import { Chip } from '../ui/Chip';

const STATUS = {
  active: { label: 'Active', tone: 'good' },
  disabled_in_idp: { label: 'Turned off at the source', tone: 'warn' },
  unlinked: { label: 'Unlinked', tone: 'plain' },
} as const;

const GROUPS_SHOWN = 6;

/** One sign-in account that belongs to a person, with an unlink button that asks first. */
export function IdentityLinkRow({
  link,
  sourceName,
  canManage,
  onlyActive,
  onUnlink,
}: {
  link: UserIdentityLink;
  sourceName: string;
  canManage: boolean;
  /** The last account someone can sign in with cannot be removed. */
  onlyActive: boolean;
  onUnlink: (link: UserIdentityLink) => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const status = STATUS[link.status];
  const hidden = link.lastGroups.length - GROUPS_SHOWN;

  async function unlink() {
    setBusy(true);
    await onUnlink(link);
    setBusy(false);
    setAsking(false);
  }

  return (
    <li data-testid={`user-identity-row-${link.identityId}`} className="space-y-2 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5">
            <span className="text-small font-semibold text-ink">{sourceName}</span>
            <Chip tone={status.tone}>{status.label}</Chip>
            {link.isAuthoritative ? <Chip tone="blue">Decides team and role</Chip> : null}
          </p>
          <p className="mt-0.5 flex items-center gap-1 text-caption text-mid">
            {link.externalEmail}
            {link.emailVerified ? <CircleCheck className="size-3 shrink-0 text-positive" strokeWidth={2} aria-label="Verified email" /> : null}
          </p>
          <p className="max-w-[300px] truncate text-caption text-muted" title={link.idpSubject}>
            {formatIdpProviderLabel(link.idpProvider)}, account {link.idpSubject}
          </p>
        </div>
        {!canManage || link.status === 'unlinked' ? null : onlyActive ? (
          <span title="The last active account cannot be unlinked" className="text-caption text-muted">
            Only active account
          </span>
        ) : asking ? (
          <div className="flex items-center gap-1.5">
            <button type="button" data-testid={`confirm-unlink-identity-${link.identityId}`} disabled={busy} onClick={() => void unlink()} className="ledger-btn-danger ledger-btn-sm">
              {busy ? 'Unlinking…' : 'Confirm unlink'}
            </button>
            <button type="button" disabled={busy} onClick={() => setAsking(false)} className="ledger-btn-secondary ledger-btn-sm">
              Cancel
            </button>
          </div>
        ) : (
          <button type="button" data-testid={`btn-unlink-identity-${link.identityId}`} onClick={() => setAsking(true)} className="ledger-btn-secondary ledger-btn-sm">
            <Unlink className="size-3" strokeWidth={1.75} aria-hidden="true" />
            Unlink
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
        <p className="flex flex-wrap items-center gap-1.5">
          {link.lastGroups.length === 0 ? 'No groups' : 'Groups'}
          {link.lastGroups.slice(0, GROUPS_SHOWN).map((g) => (
            <span key={g} className="rounded-md bg-well px-1.5 py-0.5 text-ink">
              {g}
            </span>
          ))}
          {hidden > 0 ? `and ${hidden} more` : null}
        </p>
        <span title={formatDateTime(link.lastSeenAt)}>Last seen {formatRelativeTime(link.lastSeenAt)}</span>
      </div>
    </li>
  );
}
