import { Plus, Trash2 } from 'lucide-react';
import type { EvalSuite } from '@agy/shared';
import { formatShortDate, pluralize } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { Chip } from '../../ui/Chip';
import { EmptyArt } from '../../ui/EmptyArt';

const SOURCE: Record<EvalSuite['sourceMode'], string> = {
  scratch: 'Written tasks',
  logs_telemetry: 'Based on usage',
  logs_soc: 'Past prompts',
};

/** Saved sets of tasks, to run again or delete. */
export function TaskSetsDrawer({
  open,
  suites,
  canRun,
  loadingSuiteId = null,
  onClose,
  onRun,
  onDelete,
}: {
  open: boolean;
  suites: readonly EvalSuite[];
  canRun: boolean;
  /** Suite currently fetching its full task files before opening the launcher. */
  loadingSuiteId?: string | null;
  onClose: () => void;
  /** Null starts with the starter tasks. */
  onRun: (suite: EvalSuite | null) => void;
  onDelete: (suiteId: string) => void;
}) {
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
      {suites.length === 0 ? (
        <EmptyArt size="sm" scene="list" title="No saved tasks yet" detail="The tasks of your first run are saved here." />
      ) : (
        <ul className="space-y-2.5">
          {suites.map((suite) => (
            <li
              key={suite.suiteId}
              data-testid={`eval-suite-item-${suite.suiteId}`}
              className="flex items-start justify-between gap-3 rounded-xl border border-line bg-card p-3.5"
            >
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
                    disabled={loadingSuiteId !== null}
                    aria-busy={loadingSuiteId === suite.suiteId}
                    onClick={() => onRun(suite)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    {loadingSuiteId === suite.suiteId ? 'Loading…' : 'Run'}
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${suite.name}`}
                    onClick={() => onDelete(suite.suiteId)}
                    className="grid size-8 place-items-center rounded-lg text-muted hover:bg-bad-soft hover:text-bad"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </SlideOverDrawer>
  );
}
