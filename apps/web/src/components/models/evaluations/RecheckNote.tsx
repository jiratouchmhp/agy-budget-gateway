import { useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import type { EvalRunDetail } from '@agy/shared';

/** Offers to test the saved answers again after the tests got better, and shows how far that is. */
export function RecheckNote({
  run,
  busy = false,
  onRecheck,
}: {
  run: EvalRunDetail;
  /** The request is on its way. */
  busy?: boolean;
  /** Left out for people who may not start it. They still see the progress. */
  onRecheck?: () => void;
}) {
  const left = run.trials.filter((t) => t.recheckState).length;
  // The run does not say how many answers are tested again, so the most that were waiting is the total.
  const seen = useRef({ runId: run.runId, most: 0 });
  if (seen.current.runId !== run.runId || left === 0) seen.current = { runId: run.runId, most: 0 };
  seen.current.most = Math.max(seen.current.most, left);
  const total = seen.current.most;
  const going = left > 0;
  if (!going && !(run.canRecheck && onRecheck)) return null;

  return (
    <div
      data-testid="eval-recheck"
      className="anim-pop flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-accent-border bg-accent-subtle px-4 py-2 text-small text-ink"
    >
      <RefreshCw className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
      {going ? (
        <>
          <p aria-live="polite" className="font-medium">
            Testing again, {total - left} of {total}
          </p>
          <span aria-hidden="true" className="h-1.5 min-w-24 flex-1 overflow-hidden rounded-full bg-plot-fill/15">
            <span
              className="block h-full rounded-full bg-plot-fill transition-[width] duration-700 ease-smooth"
              style={{ width: `${total > 0 ? ((total - left) / total) * 100 : 0}%` }}
            />
          </span>
        </>
      ) : (
        <>
          <p className="min-w-0 flex-1 basis-52">The tests were improved after this run.</p>
          <button
            type="button"
            data-testid="btn-recheck"
            aria-busy={busy}
            disabled={busy}
            onClick={onRecheck}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Test the saved answers again, free
          </button>
        </>
      )}
    </div>
  );
}
