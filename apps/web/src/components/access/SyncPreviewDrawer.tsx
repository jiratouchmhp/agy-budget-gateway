import { useEffect, useState } from 'react';
import type { IdpSyncPlannedAction } from '@agy/shared';
import { RefreshCw, TriangleAlert, Users } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel, formatRoleLabel, pluralize } from '../../utils/format';
import {
  isCircuitBreakerPausedWarning,
  sanitizeCircuitBreakerWarning,
} from '../people/offboardingMeta';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { SplitBar } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Table, Th } from '../ui/Table';
import { Notice } from './controls';
import { PLANNED_ACTIONS, type DetailedIdpSyncResult } from './signInData';

/** What a sync would change, as one bar and the figures under it. */
export function PlannedChanges({ result, withUnlinks = false }: { result: DetailedIdpSyncResult; withUnlinks?: boolean }) {
  const parts = [
    { id: 'create', label: 'Add', value: result.plannedCreates ?? 0, color: 'var(--good-fill)' },
    { id: 'update', label: 'Update', value: result.plannedUpdates ?? 0, color: 'var(--viz-1)' },
    { id: 'offboard', label: 'Offboard', value: result.plannedOffboards ?? 0, color: 'var(--bad-fill)' },
    ...(withUnlinks ? [{ id: 'unlink', label: 'Unlink', value: result.secondaryIdentitiesUnlinked ?? 0, color: 'var(--viz-0)' }] : []),
    { id: 'conflict', label: 'Conflicts', value: result.conflictsFlagged ?? 0, color: 'var(--warn-fill)' },
  ];
  return (
    <div>
      <SplitBar label="Planned changes" parts={parts.map((p) => ({ ...p, display: String(p.value) }))} />
      <dl className={cn('mt-3 grid grid-cols-2 gap-3', withUnlinks ? 'sm:grid-cols-5' : 'sm:grid-cols-4')}>
        {parts.map((p) => (
          <div key={p.id}>
            <dt className="flex items-center gap-1.5 text-small text-mid">
              <span aria-hidden="true" className="size-[9px] rounded-[3px]" style={{ background: p.color }} />
              {p.label}
            </dt>
            <dd className="font-mono-tabular text-title font-semibold text-secondary-ink">{p.value.toLocaleString('en-US')}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function PlannedActionsTable({
  actions,
  teamName,
  withReason = false,
  testId,
}: {
  actions: readonly IdpSyncPlannedAction[];
  teamName: (id: string) => string;
  withReason?: boolean;
  testId?: string;
}) {
  const change = (from: string | null | undefined, to: string | null | undefined, name: (v: string) => string) => {
    const [a, b] = [from ? name(from) : '–', to ? name(to) : '–'];
    return a === b ? b : `${a} → ${b}`;
  };
  return (
    <Table label="Planned user changes" minWidth={560} testId={testId}>
      <thead>
        <tr>
          <Th>User</Th>
          <Th>Change</Th>
          <Th>Team</Th>
          <Th>Role</Th>
          {withReason ? <Th>Reason</Th> : null}
        </tr>
      </thead>
      <tbody>
        {actions.map((a, i) => {
          const secondaryTeams = (a.secondaryTeamIds ?? []).map((id) => ({ id, name: teamName(id) }));
          return (
            <tr key={`${a.email}-${a.action}-${i}`} title={a.reason}>
              <td className="text-ink">{a.email}</td>
              <td className="whitespace-nowrap">
                <div className="flex flex-wrap items-center gap-1">
                  <Chip tone={PLANNED_ACTIONS[a.action].tone}>{PLANNED_ACTIONS[a.action].label}</Chip>
                  {a.hasAmbiguousTie ? (
                    <Chip
                      tone="warn"
                      icon={TriangleAlert}
                      title={`Matched ${a.matchedRuleCount ?? 2} group rules with the same priority`}
                    >
                      Priority tie
                    </Chip>
                  ) : null}
                </div>
              </td>
              <td className="text-mid">
                <div>{change(a.fromTeam, a.toTeam, teamName)}</div>
                {secondaryTeams.length > 0 ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <span
                      data-testid={`sync-action-secondary-teams-${i}`}
                      title={`Secondary teams: ${secondaryTeams.map((t) => t.name).join(', ')}`}
                      className="inline-flex h-[18px] items-center rounded-full border border-accent-border bg-accent-subtle px-1.5 text-caption font-semibold text-plot"
                    >
                      +{secondaryTeams.length} {secondaryTeams.length === 1 ? 'team' : 'teams'}
                    </span>
                    <span className="text-caption text-muted">
                      {secondaryTeams.map((t) => t.name).join(', ')}
                    </span>
                  </div>
                ) : null}
              </td>
              <td className="whitespace-nowrap text-mid">{change(a.fromRole, a.toRole, formatRoleLabel)}</td>
              {withReason ? <td className="text-caption text-mid">{a.reason}</td> : null}
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

/** Body of the sync preview drawer — exported separately for crisp SSR testing. */
export function SyncPreviewContent({
  result,
  teamName,
  canManageIdentity,
  overrideConfirmed,
  onOverrideConfirmedChange,
}: {
  result: DetailedIdpSyncResult;
  teamName: (id: string) => string;
  canManageIdentity: boolean;
  overrideConfirmed: boolean;
  onOverrideConfirmedChange: (next: boolean) => void;
}) {
  const actions = result.plannedActions ?? [];
  const canOverridePause = isCircuitBreakerPausedWarning(result.offboardSkippedReason);
  const cleanSkipReason = result.offboardSkippedReason
    ? sanitizeCircuitBreakerWarning(result.offboardSkippedReason)
    : null;
  const tieCount =
    result.priorityTieWarnings ?? actions.filter((a) => Boolean(a.hasAmbiguousTie)).length;
  const multiGroupCount =
    result.multiGroupMatches ??
    actions.filter((a) => (a.secondaryTeamIds?.length ?? 0) > 0 || (a.matchedRuleCount ?? 0) > 1)
      .length;

  return (
    <div className="space-y-4">
      <PlannedChanges result={result} />

      {cleanSkipReason ? (
        <div className="space-y-2.5">
          <Notice tone="warn" icon={TriangleAlert} testId="sync-preview-offboard-paused">
            <strong className="font-semibold">Offboarding paused.</strong> {cleanSkipReason}
          </Notice>
          {canOverridePause && canManageIdentity ? (
            <label
              data-testid="sync-override-confirmation-box"
              className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/50 px-3.5 py-3 text-small text-ink"
            >
              <input
                type="checkbox"
                data-testid="checkbox-confirm-force-offboard"
                checked={overrideConfirmed}
                onChange={(e) => onOverrideConfirmedChange(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-plot"
              />
              <span>
                <strong className="block font-semibold">
                  Confirm safety pause override
                </strong>
                <span className="text-caption text-mid">
                  I reviewed the planned offboardings below and want to proceed with automatic
                  offboarding on this sync run.
                </span>
              </span>
            </label>
          ) : null}
        </div>
      ) : null}

      {tieCount > 0 ? (
        <Notice tone="warn" icon={TriangleAlert} testId="sync-preview-tie-warning">
          <strong className="font-semibold">
            Priority tie for {pluralize(tieCount, 'user')}.
          </strong>{' '}
          Multiple group rules share the same priority. Assign distinct priorities in Group rules to
          choose each person&apos;s primary home team explicitly.
        </Notice>
      ) : null}

      {multiGroupCount > 0 ? (
        <Notice tone="info" icon={Users} testId="sync-preview-multigroup-summary">
          <strong className="font-semibold">
            {pluralize(multiGroupCount, 'user')} matched multiple groups.
          </strong>{' '}
          Extra matched teams are added as secondary memberships while keeping one personal spending
          limit.
        </Notice>
      ) : null}

      {result.warning || result.actionRequired ? (
        <Notice tone="warn" icon={TriangleAlert}>
          {[
            result.warning ? sanitizeCircuitBreakerWarning(result.warning) : null,
            result.actionRequired ? sanitizeCircuitBreakerWarning(result.actionRequired) : null,
          ]
            .filter(Boolean)
            .join(' ')}
        </Notice>
      ) : null}

      {actions.length === 0 ? (
        <EmptyArt size="sm" scene="done" title="Everything is up to date" />
      ) : (
        <PlannedActionsTable actions={actions} teamName={teamName} testId="dryrun-planned-actions-table" />
      )}
    </div>
  );
}

/** What the next directory sync would do. Nothing changes until it is applied. */
export function SyncPreviewDrawer({
  open,
  result,
  teamName,
  canManageIdentity,
  syncing,
  onClose,
  onApply,
}: {
  open: boolean;
  result: DetailedIdpSyncResult | null;
  teamName: (id: string) => string;
  canManageIdentity: boolean;
  syncing: boolean;
  onClose: () => void;
  onApply: (sourceId: string | undefined, options?: { forceOffboard?: boolean }) => void;
}) {
  const [overrideConfirmed, setOverrideConfirmed] = useState(false);

  useEffect(() => {
    setOverrideConfirmed(false);
  }, [open, result]);

  const canOverridePause = isCircuitBreakerPausedWarning(result?.offboardSkippedReason);
  const willForceOffboard = canOverridePause && overrideConfirmed;

  return (
    <SlideOverDrawer
      open={open && Boolean(result?.dryRun)}
      onClose={onClose}
      title="Sync preview"
      subtitle={result ? `${result.sourceName ?? formatIdpProviderLabel(result.provider)} · Preview only — no changes have been applied.` : undefined}
      testId="dryrun-sync-drawer"
      widthClass="max-w-2xl"
      footer={
        <>
          <button type="button" onClick={onClose} className="ledger-btn-secondary">
            Close
          </button>
          {canManageIdentity ? (
            <button
              type="button"
              data-testid="btn-apply-sync-from-dryrun"
              disabled={syncing}
              onClick={() => {
                onClose();
                onApply(result?.sourceId ?? undefined, { forceOffboard: willForceOffboard });
              }}
              className={willForceOffboard ? 'ledger-btn-danger' : 'ledger-btn-primary'}
            >
              <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden="true" />
              {syncing
                ? 'Syncing…'
                : willForceOffboard
                  ? 'Override & apply sync'
                  : 'Apply sync'}
            </button>
          ) : null}
        </>
      }
    >
      {result ? (
        <SyncPreviewContent
          result={result}
          teamName={teamName}
          canManageIdentity={canManageIdentity}
          overrideConfirmed={overrideConfirmed}
          onOverrideConfirmedChange={setOverrideConfirmed}
        />
      ) : null}
    </SlideOverDrawer>
  );
}
