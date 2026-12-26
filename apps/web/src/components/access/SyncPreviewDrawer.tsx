import type { IdpSyncPlannedAction } from '@agy/shared';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel, formatRoleLabel } from '../../utils/format';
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
        {actions.map((a, i) => (
          <tr key={`${a.email}-${a.action}-${i}`} title={a.reason}>
            <td className="text-ink">{a.email}</td>
            <td className="whitespace-nowrap">
              <Chip tone={PLANNED_ACTIONS[a.action].tone}>{PLANNED_ACTIONS[a.action].label}</Chip>
            </td>
            <td className="text-mid">{change(a.fromTeam, a.toTeam, teamName)}</td>
            <td className="whitespace-nowrap text-mid">{change(a.fromRole, a.toRole, formatRoleLabel)}</td>
            {withReason ? <td className="text-caption text-mid">{a.reason}</td> : null}
          </tr>
        ))}
      </tbody>
    </Table>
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
  onApply: (sourceId: string | undefined) => void;
}) {
  const actions = result?.plannedActions ?? [];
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
                onApply(result?.sourceId ?? undefined);
              }}
              className="ledger-btn-primary"
            >
              <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden="true" />
              {syncing ? 'Syncing…' : 'Apply sync'}
            </button>
          ) : null}
        </>
      }
    >
      {result ? (
        <div className="space-y-4">
          <PlannedChanges result={result} />
          {result.offboardSkippedReason ? (
            <Notice tone="warn" icon={TriangleAlert}>
              <strong className="font-semibold">Offboarding paused.</strong> {result.offboardSkippedReason}
            </Notice>
          ) : null}
          {result.warning || result.actionRequired ? (
            <Notice tone="warn" icon={TriangleAlert}>
              {[result.warning, result.actionRequired].filter(Boolean).join(' ')}
            </Notice>
          ) : null}
          {actions.length === 0 ? (
            <EmptyArt size="sm" scene="done" title="Everything is up to date" />
          ) : (
            <PlannedActionsTable actions={actions} teamName={teamName} testId="dryrun-planned-actions-table" />
          )}
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}
