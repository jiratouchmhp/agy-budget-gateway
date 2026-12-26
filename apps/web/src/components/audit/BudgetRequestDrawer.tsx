import { useEffect, useMemo, useState } from 'react';
import type { PaginatedUsersResponse, ScopeType, TopUpScopeType } from '@agy/shared';
import { applyEmergencyTopUp, createTopUp, getPaginatedUsers } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
import { AsyncScopePicker, type ScopeSelection } from '../AsyncScopePicker';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';

/** Asks for more budget, or grants emergency budget at once. Mounted only while it is open. */
export function BudgetRequestDrawer({ mode, onClose, onSaved }: { mode: 'request' | 'emergency'; onClose: () => void; onSaved: () => void }) {
  const { role, userId, email, buId, teamId, tree, reloadTree, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  /** The first team this person may choose, so that the form starts with something sensible. */
  function firstTarget(): ScopeSelection {
    const units = (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => !isBuAdmin || !buId || b.buId === buId);
    const team = isTeamManager && teamId ? units.flatMap((b) => b.teams).find((t) => t.teamId === teamId) : units[0]?.teams[0];
    return team
      ? { scopeType: 'team', scopeId: team.teamId, label: team.name }
      : { scopeType: 'user', scopeId: '', label: 'Search user or team…' };
  }

  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>(firstTarget);
  const [buEmergencyTab, setBuEmergencyTab] = useState<'team' | 'user'>('team');
  const [buEmergencyQuery, setBuEmergencyQuery] = useState('');
  const [buEmergencyUsers, setBuEmergencyUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [buEmergencyLoadingUsers, setBuEmergencyLoadingUsers] = useState(false);
  const [amountUsd, setAmountUsd] = useState(mode === 'emergency' ? '200' : '125');
  const [durationDays, setDurationDays] = useState('7');
  const [justification, setJustification] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Unit-scoped teams for unit admin emergency picker (separation of duties)
  const buEmergencyTeams = useMemo(() => {
    const out: Array<{ teamId: string; name: string; buName: string; userCount: number }> = [];
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        if (buId && bu.buId !== buId) continue;
        for (const tm of bu.teams) {
          out.push({
            teamId: tm.teamId,
            name: tm.name,
            buName: bu.name,
            userCount: tm.userCount,
          });
        }
      }
    }
    const q = buEmergencyQuery.trim().toLowerCase();
    return q
      ? out.filter(
          (t) =>
            t.name.toLowerCase().includes(q) ||
            t.buName.toLowerCase().includes(q) ||
            t.teamId.toLowerCase().includes(q),
        )
      : out;
  }, [tree, buId, buEmergencyQuery]);

  // Async server-backed people search for unit admin emergency grants (excludes self & org_admin)
  useEffect(() => {
    if (mode !== 'emergency' || !isBuAdmin || buEmergencyTab !== 'user') return;
    let active = true;
    setBuEmergencyLoadingUsers(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: buEmergencyQuery.trim() || undefined,
        buId: buId || undefined,
        userStatus: 'active',
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 20,
      })
        .then((res) => {
          if (!active) return;
          setBuEmergencyUsers(
            res.items.filter(
              (u) =>
                u.userId !== userId &&
                (!email || u.email.trim().toLowerCase() !== email.trim().toLowerCase()) &&
                u.role !== 'org_admin',
            ),
          );
        })
        .catch(() => {
          if (active) setBuEmergencyUsers([]);
        })
        .finally(() => {
          if (active) setBuEmergencyLoadingUsers(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [mode, isBuAdmin, buEmergencyTab, buEmergencyQuery, buId, userId, email]);

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!scopeSelection.scopeId) {
      setFormError('Select a target user, team, or business unit first.');
      return;
    }
    if (mode === 'emergency' && isBuAdmin) {
      if (scopeSelection.scopeType === 'org' || scopeSelection.scopeType === 'bu') {
        setFormError('Business unit admins cannot grant budget top-ups to organization or business unit limits.');
        return;
      }
      if (
        scopeSelection.scopeType === 'user' &&
        ((userId && scopeSelection.scopeId === userId) ||
          scopeSelection.user?.role === 'org_admin')
      ) {
        setFormError('Business unit admins cannot grant budget top-ups to themselves or organization admins.');
        return;
      }
    }
    setFormError(null);
    setSubmitting(true);
    try {
      const parsedUsd = Number(amountUsd);
      const parsedDays = Math.round(Number(durationDays));
      if (mode === 'emergency') {
        await applyEmergencyTopUp({
          scopeType: scopeSelection.scopeType,
          scopeId: scopeSelection.scopeId,
          amountUsd: parsedUsd,
          durationDays: parsedDays,
          reason: justification.trim(),
        });
        pushToast({
          variant: 'success',
          title: `Granted ${formatDisplayCurrency(parsedUsd)} to ${scopeSelection.label}`,
          description: `Active immediately for ${pluralize(parsedDays, 'day')}.`,
        });
        void reloadTree();
      } else {
        const reqScopeType: TopUpScopeType =
          scopeSelection.scopeType === 'org'
            ? 'bu'
            : (scopeSelection.scopeType as TopUpScopeType);
        await createTopUp({
          scopeType: reqScopeType,
          scopeId: scopeSelection.scopeId,
          requestedUsd: parsedUsd,
          durationDays: parsedDays,
          justification: justification.trim(),
        });
        pushToast({
          variant: 'success',
          title: 'Budget request submitted',
          description: 'Added to the Inbox for review.',
        });
      }
      onSaved();
      refreshInbox();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to submit request.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SlideOverDrawer
      open
      onClose={() => !submitting && onClose()}
      title={
        mode === 'emergency' ? 'Grant budget top-up' : 'Request budget top-up'
      }
      subtitle={
        mode === 'emergency'
          ? 'Adds temporary headroom immediately and lifts active spending blocks.'
          : 'Submits a request for approval in Inbox.'
      }
      testId="topups-create-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="topups-create-form"
            data-testid="topups-create-submit"
            className="ledger-btn-primary"
            disabled={submitting}
          >
            {submitting
              ? 'Saving…'
              : mode === 'emergency'
                ? 'Grant budget'
                : 'Submit request'}
          </button>
        </>
      }
    >
      <form id="topups-create-form" onSubmit={handleCreateSubmit} className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {formError}
          </div>
        ) : null}

        <div>
          <span className="ledger-label">Target user, team, or business unit</span>
          {mode === 'emergency' && isBuAdmin ? (
            <div
              data-testid="bu-admin-emergency-target-picker"
              className="space-y-2.5 rounded-xl border border-line bg-paper p-3"
            >
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-well p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setBuEmergencyTab('team');
                    setBuEmergencyQuery('');
                  }}
                  className={cn(
                    'rounded-md py-1.5 text-small font-medium transition-colors',
                    buEmergencyTab === 'team' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                  )}
                >
                  Team in your business unit
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBuEmergencyTab('user');
                    setBuEmergencyQuery('');
                  }}
                  className={cn(
                    'rounded-md py-1.5 text-small font-medium transition-colors',
                    buEmergencyTab === 'user' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                  )}
                >
                  User in your business unit
                </button>
              </div>

              <input
                type="text"
                aria-label="Filter budget top-up targets"
                value={buEmergencyQuery}
                onChange={(e) => setBuEmergencyQuery(e.target.value)}
                placeholder={
                  buEmergencyTab === 'user' ? 'Search users in your business unit…' : 'Filter teams…'
                }
                className="ledger-input"
              />

              <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-card p-1">
                {buEmergencyTab === 'team' ? (
                  buEmergencyTeams.length === 0 ? (
                    <p className="px-2.5 py-4 text-center text-small text-muted">
                      No teams found in your business unit.
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {buEmergencyTeams.map((tm) => (
                        <li key={tm.teamId}>
                          <button
                            type="button"
                            onClick={() =>
                              setScopeSelection({
                                scopeType: 'team',
                                scopeId: tm.teamId,
                                label: tm.name,
                              })
                            }
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                              scopeSelection.scopeType === 'team' &&
                                scopeSelection.scopeId === tm.teamId
                                ? 'bg-accent-subtle font-medium text-ink'
                                : 'hover:bg-well',
                            )}
                          >
                            <span className="truncate">{tm.name}</span>
                            <span className="shrink-0 font-mono-tabular text-caption text-muted">
                              {pluralize(tm.userCount, 'user')}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                ) : buEmergencyLoadingUsers ? (
                  <p className="px-2.5 py-4 text-center text-small text-muted">Searching…</p>
                ) : buEmergencyUsers.length === 0 ? (
                  <p className="px-2.5 py-4 text-center text-small text-muted">
                    No eligible users found.
                  </p>
                ) : (
                  <ul className="space-y-0.5">
                    {buEmergencyUsers.map((u) => (
                      <li key={u.userId}>
                        <button
                          type="button"
                          onClick={() =>
                            setScopeSelection({
                              scopeType: 'user',
                              scopeId: u.userId,
                              label: u.displayName,
                              user: u,
                            })
                          }
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                            scopeSelection.scopeType === 'user' &&
                              scopeSelection.scopeId === u.userId
                              ? 'bg-accent-subtle font-medium text-ink'
                              : 'hover:bg-well',
                          )}
                        >
                          <div className="min-w-0">
                            <p className="truncate font-medium text-ink">{u.displayName}</p>
                            <p className="truncate text-caption text-muted">
                              {u.email} · {u.teamName}
                            </p>
                          </div>
                          <span className="shrink-0 font-mono-tabular text-caption text-mid">
                            {formatDisplayCurrency(u.monthlySpendUsd)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : (
            <AsyncScopePicker
              tree={tree}
              value={scopeSelection}
              allowedScopeTypes={
                mode === 'emergency'
                  ? (['user', 'team', 'bu', 'org'] as ScopeType[])
                  : isTeamManager
                    ? (['user', 'team'] as ScopeType[])
                    : (['user', 'team', 'bu'] as ScopeType[])
              }
              userTeamId={isTeamManager ? teamId : null}
              onChange={setScopeSelection}
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="tu-amount" className="ledger-label">
              Budget top-up (USD)
            </label>
            <input
              id="tu-amount"
              data-testid="tu-amount"
              type="number"
              min="1"
              step="1"
              required
              value={amountUsd}
              onChange={(e) => setAmountUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="tu-days" className="ledger-label">
              Duration (days)
            </label>
            <input
              id="tu-days"
              type="number"
              min="1"
              max="31"
              required
              value={durationDays}
              onChange={(e) => setDurationDays(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div>
          <label htmlFor="tu-justification" className="ledger-label">
            Reason
          </label>
          <textarea
            id="tu-justification"
            data-testid="tu-justification"
            rows={3}
            required
            minLength={5}
            placeholder="Explain why temporary headroom is needed."
            value={justification}
            onChange={(e) => setJustification(e.target.value)}
            className="ledger-input"
          />
        </div>
      </form>
    </SlideOverDrawer>
  );
}
