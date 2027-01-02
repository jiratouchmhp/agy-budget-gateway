import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { IdpSourceConfig, UserNode, UserRole } from '@agy/shared';
import { TriangleAlert } from 'lucide-react';
import { resolveUserIdentityConflict, type UserIdentitiesResponse } from '../../api/client';
import { formatIdpProviderLabel, formatRoleLabel } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { IconTile } from '../ui/Chip';
import { SearchableSelect } from '../ui/SearchableSelect';
import type { UserIdentitiesTeamOption } from './UserIdentitiesDrawer';

const ASSIGNABLE_ROLES: UserRole[] = ['developer', 'team_manager', 'bu_admin', 'finops_viewer', 'org_admin'];

/** Shown when two sign-in sources disagree about someone's team or role. An organization admin picks the one to follow. */
export function IdentityConflictCard({
  user,
  data,
  sources,
  teams,
  canManage,
  onResolved,
}: {
  user: UserNode;
  data: UserIdentitiesResponse;
  sources: readonly IdpSourceConfig[];
  teams: readonly UserIdentitiesTeamOption[];
  canManage: boolean;
  onResolved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const [sourceId, setSourceId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [role, setRole] = useState<UserRole | ''>('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sources this person already signs in with come first, then by priority.
  const options = useMemo(() => {
    const linked = new Set(data.identities.filter((i) => i.status !== 'unlinked').map((i) => i.sourceId));
    const known = [...sources]
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.priority - b.priority)
      .map((s) => ({ id: s.sourceId, name: s.name, label: `${s.name} (${formatIdpProviderLabel(s.provider)}${s.isPrimary ? ', primary' : ''})` }));
    for (const i of data.identities) {
      if (i.sourceId && !known.some((k) => k.id === i.sourceId)) {
        const name = i.sourceName ?? i.sourceId;
        known.push({ id: i.sourceId, name, label: `${name} (${formatIdpProviderLabel(i.idpProvider)})` });
      }
    }
    return known.map((k) => ({ ...k, linked: linked.has(k.id) })).sort((a, b) => Number(b.linked) - Number(a.linked));
  }, [sources, data.identities]);

  useEffect(() => {
    setSourceId(data.authoritativeSourceId ?? data.identities.find((i) => i.isAuthoritative && i.sourceId)?.sourceId ?? options[0]?.id ?? '');
  }, [data, options]);

  async function resolve(e: FormEvent) {
    e.preventDefault();
    if (!canManage) return;
    if (!sourceId) {
      setError('Select an authoritative provider.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await resolveUserIdentityConflict(user.userId, {
        authoritativeSourceId: sourceId,
        ...(role ? { roleOverride: role } : {}),
        ...(teamId ? { teamIdOverride: teamId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      pushToast({
        variant: 'success',
        title: `Resolved identity conflict for ${user.displayName}`,
        description: `${options.find((o) => o.id === sourceId)?.name ?? 'The selected provider'} is now authoritative for team and role assignments.`,
      });
      await onResolved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resolve the conflict. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="user-identity-conflict-card" className="space-y-3.5 rounded-2xl border border-status-alert-border bg-warn-soft/50 p-4">
      <div className="flex items-start gap-3">
        <IconTile icon={TriangleAlert} tone="warn" />
        <div className="min-w-0">
          <h3 className="text-body font-semibold text-ink">Conflicting identity providers</h3>
          <p className="text-small text-mid">{data.identityConflictDetail ?? user.identityConflictDetail ?? 'Multiple identity providers returned different team or role assignments for this user.'}</p>
        </div>
      </div>

      {canManage ? (
        <form onSubmit={resolve} className="space-y-3 rounded-xl border border-line bg-card p-3.5">
          {error ? (
            <p role="alert" className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked">
              {error}
            </p>
          ) : null}
          <div>
            <label htmlFor="resolve-authoritative-source" className="ledger-label">
              Authoritative provider
            </label>
            <select id="resolve-authoritative-source" data-testid="resolve-authoritative-source" required value={sourceId} onChange={(e) => setSourceId(e.target.value)} className="ledger-input">
              {options.length === 0 ? <option value="">No identity provider available</option> : null}
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                  {o.linked ? ', linked' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="resolve-team-override" className="ledger-label">
                Move to team (optional)
              </label>
              <SearchableSelect
                id="resolve-team-override"
                testId="resolve-team-override"
                ariaLabel="Move to team (optional)"
                value={teamId}
                onChange={setTeamId}
                options={[
                  { value: '', label: 'Keep current team' },
                  ...teams.map((t) => ({
                    value: t.teamId,
                    label: t.name,
                    hint: t.buName,
                    searchText: `${t.name} ${t.buName} ${t.teamId}`,
                  })),
                ]}
                placeholder="Keep current team"
                searchPlaceholder="Search teams or units…"
                emptyText="No matching teams."
              />
            </div>
            <div>
              <label htmlFor="resolve-role-override" className="ledger-label">
                Change role (optional)
              </label>
              <select id="resolve-role-override" data-testid="resolve-role-override" value={role} onChange={(e) => setRole(e.target.value as UserRole | '')} className="ledger-input">
                <option value="">Keep current role</option>
                {ASSIGNABLE_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {formatRoleLabel(r)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="resolve-conflict-note" className="ledger-label">
              Note for the audit log (optional)
            </label>
            <input
              id="resolve-conflict-note"
              data-testid="resolve-conflict-note"
              type="text"
              maxLength={500}
              placeholder="Confirmed with IT"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="ledger-input"
            />
          </div>
          <div className="flex justify-end">
            <button type="submit" data-testid="btn-resolve-identity-conflict" disabled={busy || !sourceId} aria-busy={busy} className="ledger-btn-primary">
              {busy ? 'Resolving…' : 'Resolve conflict'}
            </button>
          </div>
        </form>
      ) : (
        <p className="text-small text-mid">An organization admin can resolve this.</p>
      )}
    </section>
  );
}
