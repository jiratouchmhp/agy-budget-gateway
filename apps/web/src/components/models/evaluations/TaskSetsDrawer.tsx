import { useEffect, useMemo, useState } from 'react';
import { Archive, Plus, RotateCcw } from 'lucide-react';
import type { EvalSuite } from '@agy/shared';
import { requestJson } from '../../../api/client';
import { restoreEvalSuite } from '../../../api/evals';
import { formatShortDate, pluralize } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { Callout } from '../../ui/Callout';
import { Chip } from '../../ui/Chip';
import { EmptyArt } from '../../ui/EmptyArt';

const SOURCE: Record<EvalSuite['sourceMode'], string> = {
  scratch: 'Written tasks',
  logs_telemetry: 'Based on usage',
  logs_soc: 'Past prompts',
};

function unwrapSuiteList(raw: unknown): EvalSuite[] {
  if (Array.isArray(raw)) return raw as EvalSuite[];
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.suites)) return rec.suites as EvalSuite[];
    if (Array.isArray(rec.items)) return rec.items as EvalSuite[];
  }
  return [];
}

function unwrapRestoredSuite(raw: unknown, fallback: EvalSuite): EvalSuite {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (rec.suite && typeof rec.suite === 'object') return rec.suite as EvalSuite;
    if (typeof rec.suiteId === 'string' && typeof rec.name === 'string') return rec as unknown as EvalSuite;
  }
  return { ...fallback, archivedAt: null };
}

/** Saved sets of tasks, to run again, hide (archive), or restore. */
export function TaskSetsDrawer({
  open,
  suites,
  archivedSuites,
  canRun,
  loadingSuiteId = null,
  onClose,
  onRun,
  onArchive,
  onDelete,
  onRestored,
  onLoadSuites,
}: {
  open: boolean;
  suites: readonly EvalSuite[];
  /** Optional pre-loaded hidden sets. When omitted, toggling "Show hidden sets" loads them from the API. */
  archivedSuites?: readonly EvalSuite[];
  canRun: boolean;
  /** Suite currently fetching its full task files before opening the launcher. */
  loadingSuiteId?: string | null;
  onClose: () => void;
  /** Null starts with the starter tasks. */
  onRun: (suite: EvalSuite | null) => void;
  /** Soft-archives a task set after confirmation. Falls back to `onDelete` for existing callers. */
  onArchive?: (suiteId: string) => void | boolean | Promise<void | boolean>;
  /** Legacy callback name; invoked only after confirmation and backed by soft-archive on the server. */
  onDelete?: (suiteId: string) => void | boolean | Promise<void | boolean>;
  /** Called with the restored suite after `restoreEvalSuite` succeeds. */
  onRestored?: (suite: EvalSuite) => void;
  /** Optional loader used when "Show hidden sets" is toggled on. */
  onLoadSuites?: (includeArchived: boolean) => Promise<readonly EvalSuite[]>;
}) {
  const [pendingArchiveId, setPendingArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [fetchedArchived, setFetchedArchived] = useState<EvalSuite[]>([]);
  const [loadingHidden, setLoadingHidden] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoredIds, setRestoredIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPendingArchiveId(null);
      setShowHidden(false);
      setFetchedArchived([]);
      setRestoredIds(new Set());
      setActionError(null);
      setNotice(null);
    }
  }, [open]);

  const activeSuites = useMemo(() => suites.filter((s) => !s.archivedAt), [suites]);
  const hiddenSuites = useMemo(() => {
    const byId = new Map<string, EvalSuite>();
    for (const s of suites) {
      if (s.archivedAt && !restoredIds.has(s.suiteId)) byId.set(s.suiteId, s);
    }
    for (const s of archivedSuites ?? []) {
      if (!restoredIds.has(s.suiteId)) byId.set(s.suiteId, s);
    }
    for (const s of fetchedArchived) {
      if (s.archivedAt && !restoredIds.has(s.suiteId)) byId.set(s.suiteId, s);
    }
    return [...byId.values()];
  }, [suites, archivedSuites, fetchedArchived, restoredIds]);

  async function loadHidden() {
    setLoadingHidden(true);
    setActionError(null);
    try {
      const list = onLoadSuites
        ? await onLoadSuites(true)
        : unwrapSuiteList(await requestJson<unknown>('/api/v1/evals/suites?includeArchived=1'));
      setFetchedArchived(list.filter((s) => Boolean(s.archivedAt)));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not load hidden task sets.');
    } finally {
      setLoadingHidden(false);
    }
  }

  async function toggleShowHidden(next: boolean) {
    setShowHidden(next);
    setNotice(null);
    if (next && archivedSuites === undefined) {
      await loadHidden();
    }
  }

  async function confirmArchive(suite: EvalSuite) {
    const handler = onArchive ?? onDelete;
    if (!handler) return;
    setArchivingId(suite.suiteId);
    setActionError(null);
    setNotice(null);
    try {
      const outcome = await handler(suite.suiteId);
      if (outcome === false) {
        setActionError('Could not hide this task set.');
        return;
      }
      setPendingArchiveId(null);
      setRestoredIds((prev) => {
        if (!prev.has(suite.suiteId)) return prev;
        const next = new Set(prev);
        next.delete(suite.suiteId);
        return next;
      });
      setNotice(`Hidden "${suite.name}". Past runs and results stay safe.`);
      if (showHidden && archivedSuites === undefined) {
        await loadHidden();
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not hide this task set.');
    } finally {
      setArchivingId(null);
    }
  }

  async function handleRestore(suite: EvalSuite) {
    setRestoringId(suite.suiteId);
    setActionError(null);
    setNotice(null);
    try {
      const raw: unknown = await restoreEvalSuite(suite.suiteId);
      const restored = unwrapRestoredSuite(raw, suite);
      setFetchedArchived((prev) => prev.filter((s) => s.suiteId !== suite.suiteId));
      setRestoredIds((prev) => new Set([...prev, suite.suiteId]));
      setNotice(`Restored "${restored.name}".`);
      onRestored?.(restored);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not restore this task set.');
    } finally {
      setRestoringId(null);
    }
  }

  const canArchive = canRun && Boolean(onArchive || onDelete);

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      title="Tasks"
      subtitle="Sets of coding tasks you can run again."
      widthClass="max-w-xl"
      testId="eval-suites-drawer"
      footer={
        canRun ? (
          <button
            type="button"
            disabled={loadingSuiteId !== null}
            aria-busy={loadingSuiteId === '__starter__'}
            onClick={() => onRun(null)}
            className="ledger-btn-primary"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {loadingSuiteId === '__starter__' ? 'Loading…' : 'New evaluation'}
          </button>
        ) : null
      }
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-2 text-small font-medium text-mid select-none hover:text-ink">
          <input
            type="checkbox"
            data-testid="eval-toggle-show-hidden"
            checked={showHidden}
            onChange={(e) => void toggleShowHidden(e.target.checked)}
            className="size-4 rounded accent-[var(--plot-fill)]"
          />
          <span>Show hidden sets</span>
        </label>
        {loadingHidden ? <span className="text-caption text-muted">Loading…</span> : null}
      </div>

      {actionError ? (
        <Callout tone="bad" alert testId="eval-suites-error" className="mb-3">
          {actionError}
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone="good" testId="eval-suites-notice" className="mb-3">
          {notice}
        </Callout>
      ) : null}

      {activeSuites.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No saved tasks yet" detail="The tasks of your first run are saved here." />
      ) : (
        <ul className="space-y-2.5">
          {activeSuites.map((suite) => {
            const confirming = pendingArchiveId === suite.suiteId;
            const busy = archivingId === suite.suiteId;
            return (
              <li
                key={suite.suiteId}
                data-testid={`eval-suite-item-${suite.suiteId}`}
                className="rounded-xl border border-line bg-card p-3.5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-1.5 text-body font-semibold text-ink">
                      {suite.name}
                      <Chip tone={suite.containsSocPrompt ? 'warn' : 'plain'}>{SOURCE[suite.sourceMode]}</Chip>
                    </p>
                    <p className="mt-1 text-caption text-muted">
                      {pluralize(suite.cases?.length || suite.caseCount || 0, 'task')} · Saved {formatShortDate(suite.updatedAt)}
                    </p>
                  </div>
                  {canRun ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`btn-run-suite-${suite.suiteId}`}
                        disabled={loadingSuiteId !== null || busy}
                        aria-busy={loadingSuiteId === suite.suiteId}
                        onClick={() => onRun(suite)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        {loadingSuiteId === suite.suiteId ? 'Loading…' : 'Run'}
                      </button>
                      {canArchive ? (
                        <button
                          type="button"
                          data-testid={`btn-archive-suite-${suite.suiteId}`}
                          aria-label={`Hide ${suite.name}`}
                          aria-expanded={confirming}
                          disabled={busy}
                          onClick={() => {
                            setActionError(null);
                            setNotice(null);
                            setPendingArchiveId(confirming ? null : suite.suiteId);
                          }}
                          className="grid size-8 place-items-center rounded-lg text-muted hover:bg-warn-soft hover:text-warn disabled:opacity-50"
                        >
                          <Archive className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {confirming ? (
                  <div
                    role="group"
                    aria-label={`Confirm hiding ${suite.name}`}
                    data-testid={`eval-archive-confirm-${suite.suiteId}`}
                    className="anim-pop mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-status-alert-border bg-warn-soft px-3 py-2.5"
                  >
                    <p className="text-small font-medium text-ink">
                      Hide this task set? Past runs and results stay safe.
                    </p>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`btn-cancel-archive-suite-${suite.suiteId}`}
                        disabled={busy}
                        onClick={() => setPendingArchiveId(null)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid={`btn-confirm-archive-suite-${suite.suiteId}`}
                        aria-busy={busy}
                        disabled={busy}
                        onClick={() => void confirmArchive(suite)}
                        className="ledger-btn-danger ledger-btn-sm"
                      >
                        Hide task set
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {showHidden ? (
        <section aria-label="Hidden task sets" data-testid="eval-hidden-suites-section" className="mt-5 space-y-2.5 border-t border-line pt-4">
          <h3 className="text-small font-semibold text-mid">Hidden sets</h3>
          {hiddenSuites.length === 0 && !loadingHidden ? (
            <p className="text-small text-muted">No hidden task sets.</p>
          ) : (
            <ul className="space-y-2.5">
              {hiddenSuites.map((suite) => {
                const restoring = restoringId === suite.suiteId;
                return (
                  <li
                    key={suite.suiteId}
                    data-testid={`eval-suite-archived-${suite.suiteId}`}
                    className="flex items-start justify-between gap-3 rounded-xl border border-dashed border-line-strong bg-paper/60 p-3.5"
                  >
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-1.5 text-body font-semibold text-mid">
                        {suite.name}
                        <Chip tone="plain">Hidden</Chip>
                        <Chip tone={suite.containsSocPrompt ? 'warn' : 'plain'}>{SOURCE[suite.sourceMode]}</Chip>
                      </p>
                      <p className="mt-1 text-caption text-muted">
                        {pluralize(suite.cases?.length || suite.caseCount || 0, 'task')}
                        {suite.archivedAt ? ` · Hidden ${formatShortDate(suite.archivedAt)}` : ''}
                      </p>
                    </div>
                    {canRun ? (
                      <button
                        type="button"
                        data-testid={`btn-restore-suite-${suite.suiteId}`}
                        aria-busy={restoring}
                        disabled={restoringId !== null}
                        onClick={() => void handleRestore(suite)}
                        className="ledger-btn-secondary ledger-btn-sm shrink-0"
                      >
                        <RotateCcw className="size-3.5" aria-hidden="true" />
                        Restore
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : null}
    </SlideOverDrawer>
  );
}
