import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IdpProvider,
  IdpSourceConfig,
  UserIdentityLink,
  UserIdentityLinkStatus,
  UserNode,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Unlink,
  Wallet,
} from 'lucide-react';
import {
  getUserIdentities,
  resolveUserIdentityConflict,
  unlinkUserIdentity,
  type UserIdentitiesResponse,
} from '../../api/client';
import { EmptyState, ErrorBanner } from '../PageState';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  formatCurrency,
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
} from '../../utils/format';

export interface UserIdentitiesTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount?: number;
}

export interface UserIdentitiesDrawerProps {
  user: UserNode | null;
  sources: IdpSourceConfig[];
  allTeamsFlat: UserIdentitiesTeamOption[];
  canManageIdentity: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}

const ASSIGNABLE_ROLES: UserRole[] = [
  'developer',
  'team_manager',
  'bu_admin',
  'finops_viewer',
  'org_admin',
];

function providerTagTone(provider: IdpProvider): 'healthy' | 'cobalt' | 'neutral' {
  if (provider === 'gcp_cloud_identity') return 'healthy';
  if (provider === 'entra_id' || provider === 'generic_oidc') return 'cobalt';
  return 'neutral';
}

function identityStatusSpec(status: UserIdentityLinkStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'neutral';
} {
  switch (status) {
    case 'active':
      return { label: 'Active', tone: 'healthy' };
    case 'disabled_in_idp':
      return { label: 'Disabled in IdP', tone: 'alert' };
    case 'unlinked':
      return { label: 'Unlinked', tone: 'neutral' };
  }
}

export function UserIdentitiesDrawer({
  user,
  sources,
  allTeamsFlat,
  canManageIdentity,
  onClose,
  onChanged,
}: UserIdentitiesDrawerProps) {
  const { pushToast } = useToast();

  const [data, setData] = useState<UserIdentitiesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Conflict resolution form state
  const [selectedAuthoritativeSourceId, setSelectedAuthoritativeSourceId] = useState('');
  const [teamIdOverride, setTeamIdOverride] = useState('');
  const [roleOverride, setRoleOverride] = useState<UserRole | ''>('');
  const [resolutionNote, setResolutionNote] = useState('');
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  // Unlink inline confirm state
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);

  const sourceById = useMemo(
    () => new Map(sources.map((s) => [s.sourceId, s])),
    [sources],
  );

  const teamById = useMemo(
    () => new Map(allTeamsFlat.map((t) => [t.teamId, t])),
    [allTeamsFlat],
  );

  const loadIdentities = useCallback(
    async (targetUserId: string, signal?: { cancelled: boolean }) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getUserIdentities(targetUserId);
        if (signal?.cancelled) return;
        setData(res);
      } catch (err) {
        if (signal?.cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to load linked external identities');
      } finally {
        if (!signal?.cancelled) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!user) {
      setData(null);
      setError(null);
      setConfirmUnlinkId(null);
      setResolveError(null);
      return;
    }

    const signal = { cancelled: false };
    setData(null);
    setConfirmUnlinkId(null);
    setResolveError(null);
    setTeamIdOverride('');
    setRoleOverride('');
    setResolutionNote('');
    void loadIdentities(user.userId, signal);

    return () => {
      signal.cancelled = true;
    };
  }, [user, loadIdentities]);

  const authoritativeSourceOptions = useMemo(() => {
    const sorted = [...sources].sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.priority - b.priority;
    });
    const seen = new Set(sorted.map((s) => s.sourceId));
    const options: Array<{ sourceId: string; label: string; isLinked: boolean }> = [];
    const linkedSourceIds = new Set(
      (data?.identities ?? [])
        .filter((i) => i.status !== 'unlinked' && i.sourceId)
        .map((i) => i.sourceId as string),
    );

    for (const s of sorted) {
      options.push({
        sourceId: s.sourceId,
        label: `${s.name} (${formatIdpProviderLabel(s.provider)} · P${s.priority}${s.isPrimary ? ' · Primary' : ''})`,
        isLinked: linkedSourceIds.has(s.sourceId),
      });
    }

    for (const link of data?.identities ?? []) {
      if (link.sourceId && !seen.has(link.sourceId)) {
        seen.add(link.sourceId);
        options.push({
          sourceId: link.sourceId,
          label: `${link.sourceName ?? link.sourceId} (${formatIdpProviderLabel(link.idpProvider)})`,
          isLinked: link.status !== 'unlinked',
        });
      }
    }

    // Prioritize sources currently linked to this user
    return options.sort((a, b) => {
      if (a.isLinked !== b.isLinked) return a.isLinked ? -1 : 1;
      return 0;
    });
  }, [sources, data?.identities]);

  useEffect(() => {
    if (!data) return;
    const preferred =
      data.authoritativeSourceId ??
      data.identities.find((i) => i.isAuthoritative && i.sourceId)?.sourceId ??
      data.identities.find((i) => i.status !== 'unlinked' && i.sourceId)?.sourceId ??
      authoritativeSourceOptions[0]?.sourceId ??
      '';
    setSelectedAuthoritativeSourceId(preferred);
  }, [data, authoritativeSourceOptions]);

  async function handleResolveConflict(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !canManageIdentity) return;
    if (!selectedAuthoritativeSourceId) {
      setResolveError('Select an authoritative IdP source before resolving the conflict.');
      return;
    }

    setResolveError(null);
    setResolvingConflict(true);
    try {
      await resolveUserIdentityConflict(user.userId, {
        authoritativeSourceId: selectedAuthoritativeSourceId,
        ...(roleOverride ? { roleOverride } : {}),
        ...(teamIdOverride ? { teamIdOverride } : {}),
        ...(resolutionNote.trim() ? { note: resolutionNote.trim() } : {}),
      });
      pushToast({
        variant: 'success',
        title: `Resolved identity conflict for ${user.displayName}`,
        description: `Authoritative source locked to ${sourceById.get(selectedAuthoritativeSourceId)?.name ?? selectedAuthoritativeSourceId}.`,
      });
      setTeamIdOverride('');
      setRoleOverride('');
      setResolutionNote('');
      await Promise.all([loadIdentities(user.userId), onChanged()]);
    } catch (err) {
      setResolveError(
        err instanceof Error ? err.message : 'Unable to resolve multi-IdP identity conflict',
      );
    } finally {
      setResolvingConflict(false);
    }
  }

  async function handleUnlinkIdentity(link: UserIdentityLink) {
    if (!user || !canManageIdentity) return;
    setUnlinkingId(link.identityId);
    try {
      await unlinkUserIdentity(user.userId, link.identityId);
      setConfirmUnlinkId(null);
      pushToast({
        variant: 'info',
        title: `Unlinked ${formatIdpProviderLabel(link.idpProvider)} identity`,
        description: `${link.externalEmail} is no longer linked to ${user.displayName}.`,
      });
      await Promise.all([loadIdentities(user.userId), onChanged()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Unlink failed',
        description: err instanceof Error ? err.message : 'Unable to unlink external identity',
      });
    } finally {
      setUnlinkingId(null);
    }
  }

  const identities = data?.identities ?? [];
  const activeIdentitiesCount = identities.filter((id) => id.status === 'active').length;
  const effectiveAuthoritativeSourceId =
    data?.authoritativeSourceId ?? user?.authoritativeSourceId ?? null;
  const authoritativeSourceName = effectiveAuthoritativeSourceId
    ? (sourceById.get(effectiveAuthoritativeSourceId)?.name ??
      user?.authoritativeSourceName ??
      effectiveAuthoritativeSourceId)
    : (user?.authoritativeSourceName ?? null);
  const currentTeam = user ? teamById.get(user.teamId) : undefined;
  const hasConflict = data ? data.identityConflict : Boolean(user?.identityConflict);
  const conflictDetail = data?.identityConflictDetail ?? user?.identityConflictDetail ?? null;

  return (
    <SlideOverDrawer
      open={Boolean(user)}
      onClose={onClose}
      title={user ? `Linked Identities — ${user.displayName}` : 'Linked Identities'}
      subtitle={user ? `${user.email} · Multi-IdP account consolidation & conflict control` : undefined}
      widthClass="max-w-2xl"
      testId="user-identities-drawer"
      footer={
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          Close
        </button>
      }
    >
      {user ? (
        <div className="space-y-5">
          {/* Canonical User Summary & Unified Budget Guarantee */}
          <section
            data-testid="user-identities-summary"
            className="rounded-xl border border-line bg-paper p-4 space-y-3"
          >
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-ink">{user.displayName}</h3>
                  <UserStatusTag status={user.userStatus} />
                  {hasConflict ? <StatusTag label="Identity Conflict" tone="alert" /> : null}
                </div>
                <p className="mt-0.5 font-mono-tabular text-xs text-mid">{user.email}</p>
              </div>
              <div className="text-right text-xs">
                <p className="font-medium text-ink">{formatRoleLabel(user.role)}</p>
                <p className="text-[11px] text-muted">
                  {currentTeam ? `${currentTeam.name} · ${currentTeam.buName}` : user.teamId}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 rounded-lg border border-line bg-card p-3 text-xs sm:grid-cols-3">
              <div>
                <p className="flex items-center gap-1 text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  <Wallet className="h-3 w-3 text-plot" strokeWidth={1.75} />
                  Unified Monthly Cap
                </p>
                <p className="mt-0.5 font-mono-tabular font-semibold text-ink">
                  {formatCurrency(user.monthlySpendUsd, 2)}{' '}
                  <span className="font-normal text-muted">
                    / {user.monthlyUncapped ? 'Uncapped' : formatCurrency(user.effectiveLimitUsd, 2)}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  Daily Cap &amp; Keys
                </p>
                <p className="mt-0.5 font-mono-tabular text-ink">
                  {user.dailyLimitUsd != null
                    ? `${formatCurrency(user.dailyLimitUsd, 2)}/day`
                    : 'No daily cap'}
                  <span className="mx-1.5 text-line">·</span>
                  <span className="inline-flex items-center gap-1 text-mid">
                    <KeyRound className="h-3 w-3 text-plot" strokeWidth={1.75} />
                    {user.activeKeyCount}
                  </span>
                </p>
              </div>
              <div>
                <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  Authoritative Source
                </p>
                <p className="mt-0.5 truncate font-medium text-ink" title={authoritativeSourceName ?? ''}>
                  {authoritativeSourceName ?? formatIdpProviderLabel(user.idpProvider)}
                </p>
              </div>
            </div>

            <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-mid">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={1.75} />
              <span>
                <strong>1 canonical user = 1 unified monthly/daily budget cap</strong> across all
                linked identity providers. Signing in from another IdP shares this exact spend
                ledger and never grants duplicate budget.
              </span>
            </p>
          </section>

          {/* Error Banner */}
          {error ? (
            <ErrorBanner
              title="Unable to load linked identities"
              message={error}
              onRetry={() => void loadIdentities(user.userId)}
            />
          ) : null}

          {/* Amber Conflict Resolution Card */}
          {data?.identityConflict ? (
            <section
              data-testid="user-identity-conflict-card"
              className="rounded-xl border border-status-alert-border bg-status-alert-bg/45 p-4 space-y-3.5"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-xs font-semibold text-ink">
                      Multi-IdP Assignment Conflict Detected
                    </h3>
                    <StatusTag label="Manual Review" tone="alert" />
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-ink">
                    {conflictDetail ||
                      'Multiple linked identity sources resolved different team or role assignments for this user. Choose the authoritative source below to clear the conflict.'}
                  </p>
                </div>
              </div>

              {canManageIdentity ? (
                <form onSubmit={handleResolveConflict} className="space-y-3 rounded-lg border border-status-alert-border/80 bg-card p-3.5">
                  {resolveError ? (
                    <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-xs text-status-blocked">
                      {resolveError}
                    </div>
                  ) : null}

                  <div>
                    <label htmlFor="resolve-authoritative-source" className="ledger-label">
                      Authoritative IdP Source
                    </label>
                    <select
                      id="resolve-authoritative-source"
                      data-testid="resolve-authoritative-source"
                      required
                      value={selectedAuthoritativeSourceId}
                      onChange={(e) => setSelectedAuthoritativeSourceId(e.target.value)}
                      className="ledger-input"
                    >
                      {authoritativeSourceOptions.length === 0 ? (
                        <option value="">No IdP sources available</option>
                      ) : (
                        authoritativeSourceOptions.map((opt) => (
                          <option key={opt.sourceId} value={opt.sourceId}>
                            {opt.isLinked ? '★ ' : ''}
                            {opt.label}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="resolve-team-override" className="ledger-label">
                        Team Override (Optional)
                      </label>
                      <select
                        id="resolve-team-override"
                        data-testid="resolve-team-override"
                        value={teamIdOverride}
                        onChange={(e) => setTeamIdOverride(e.target.value)}
                        className="ledger-input"
                      >
                        <option value="">— Keep current team —</option>
                        {allTeamsFlat.map((t) => (
                          <option key={t.teamId} value={t.teamId}>
                            {t.name} ({t.buName})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="resolve-role-override" className="ledger-label">
                        Role Override (Optional)
                      </label>
                      <select
                        id="resolve-role-override"
                        data-testid="resolve-role-override"
                        value={roleOverride}
                        onChange={(e) => setRoleOverride(e.target.value as UserRole | '')}
                        className="ledger-input"
                      >
                        <option value="">— Keep current role —</option>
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
                      Audit Note (Optional)
                    </label>
                    <input
                      id="resolve-conflict-note"
                      data-testid="resolve-conflict-note"
                      type="text"
                      maxLength={500}
                      placeholder="Confirmed primary directory authority with IT"
                      value={resolutionNote}
                      onChange={(e) => setResolutionNote(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      data-testid="btn-resolve-identity-conflict"
                      disabled={resolvingConflict || !selectedAuthoritativeSourceId}
                      className="ledger-btn-primary"
                    >
                      {resolvingConflict ? 'Resolving…' : 'Resolve Conflict'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="text-[11.5px] font-medium text-status-alert">
                  Organization Administrator permission is required to resolve multi-IdP conflicts.
                </p>
              )}
            </section>
          ) : null}

          {/* Linked External Identities List */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-[13.5px] font-semibold text-ink">
                  Linked External Identities ({identities.length})
                </h3>
                <p className="text-[11.5px] text-muted">
                  External IdP subjects bound to this canonical user record.
                </p>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadIdentities(user.userId)}
                className="ledger-btn-secondary h-8 px-2.5 text-xs"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
                Refresh
              </button>
            </div>

            {loading && !data ? (
              <div
                data-testid="user-identities-loading"
                className="rounded-xl border border-line bg-card px-4 py-8 text-center"
              >
                <RefreshCw
                  className="mx-auto h-4 w-4 animate-spin text-plot"
                  strokeWidth={1.75}
                />
                <p className="mt-2 text-xs text-mid">Loading linked external identities…</p>
              </div>
            ) : identities.length === 0 ? (
              <div className="rounded-xl border border-line bg-card">
                <EmptyState
                  title="No linked external identities recorded"
                  description="This user currently has no external IdP links stored in the multi-IdP registry."
                />
              </div>
            ) : (
              <div
                data-testid="user-identities-list"
                className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card"
              >
                {identities.map((link) => {
                  const sourceName =
                    link.sourceName ??
                    (link.sourceId ? sourceById.get(link.sourceId)?.name : null) ??
                    link.sourceId ??
                    'Legacy / Default Source';
                  const statusSpec = identityStatusSpec(link.status);
                  const isUnlinked = link.status === 'unlinked';
                  const isSoleActiveIdentity =
                    link.status === 'active' && activeIdentitiesCount <= 1;
                  const canUnlinkThis =
                    canManageIdentity && !isUnlinked && !isSoleActiveIdentity;
                  const isConfirmingUnlink = confirmUnlinkId === link.identityId;
                  const visibleGroups = link.lastGroups.slice(0, 6);
                  const hiddenGroups = Math.max(0, link.lastGroups.length - visibleGroups.length);

                  return (
                    <div
                      key={link.identityId}
                      data-testid={`user-identity-row-${link.identityId}`}
                      className="p-4 space-y-2.5 hover:bg-surface-hover/50"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2.5">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusTag
                              label={formatIdpProviderLabel(link.idpProvider)}
                              tone={providerTagTone(link.idpProvider)}
                            />
                            <span className="text-xs font-semibold text-ink">{sourceName}</span>
                            {link.isAuthoritative ? (
                              <StatusTag label="Authoritative" tone="cobalt" />
                            ) : null}
                            <StatusTag label={statusSpec.label} tone={statusSpec.tone} />
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px]">
                            <span className="inline-flex items-center gap-1 font-mono-tabular text-ink">
                              {link.externalEmail}
                              {link.emailVerified ? (
                                <CheckCircle2
                                  className="h-3 w-3 text-positive"
                                  strokeWidth={2}
                                  aria-label="Verified email"
                                />
                              ) : null}
                            </span>
                            <span className="text-line">·</span>
                            <span
                              className="max-w-[260px] truncate font-mono-tabular text-[11px] text-muted"
                              title={link.idpSubject}
                            >
                              sub: {link.idpSubject}
                            </span>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {canUnlinkThis ? (
                            isConfirmingUnlink ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`confirm-unlink-identity-${link.identityId}`}
                                  disabled={unlinkingId === link.identityId}
                                  onClick={() => void handleUnlinkIdentity(link)}
                                  className="rounded-md bg-status-blocked px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                >
                                  {unlinkingId === link.identityId ? 'Unlinking…' : 'Confirm Unlink'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmUnlinkId(null)}
                                  disabled={unlinkingId === link.identityId}
                                  className="rounded-md border border-line bg-card px-2 py-1 text-[11px] text-mid hover:bg-well"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                data-testid={`btn-unlink-identity-${link.identityId}`}
                                onClick={() => setConfirmUnlinkId(link.identityId)}
                                className="ledger-btn-secondary h-7 px-2.5 text-[11.5px] text-mid hover:border-status-blocked-border hover:bg-status-blocked-bg/50 hover:text-status-blocked"
                              >
                                <Unlink className="h-3 w-3" strokeWidth={1.75} />
                                Unlink
                              </button>
                            )
                          ) : canManageIdentity && !isUnlinked ? (
                            <span
                              title="Cannot unlink the user's last active external identity"
                              className="rounded-md border border-line bg-paper px-2 py-1 text-[10.5px] text-muted"
                            >
                              Only active link
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-muted">Groups:</span>
                          {link.lastGroups.length === 0 ? (
                            <span className="text-muted">None recorded</span>
                          ) : (
                            <>
                              {visibleGroups.map((g) => (
                                <span
                                  key={g}
                                  className="rounded border border-line bg-paper px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-ink"
                                >
                                  {g}
                                </span>
                              ))}
                              {hiddenGroups > 0 ? (
                                <span className="font-mono-tabular text-[10.5px] text-muted">
                                  +{hiddenGroups} more
                                </span>
                              ) : null}
                            </>
                          )}
                        </div>
                        <span
                          className="shrink-0 font-mono-tabular text-[10.5px] text-muted"
                          title={formatDateTime(link.lastSeenAt)}
                        >
                          Last seen {formatRelativeTime(link.lastSeenAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}
