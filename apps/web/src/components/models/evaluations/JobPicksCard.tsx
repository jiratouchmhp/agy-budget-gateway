import type { EvalJobType, EvalSetting, JobPick } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { usd, type EvalView } from './evalModel';
import { EffortTag, ModelDot } from './parts';

/** The cheapest setting that solves each kind of work, or the closest one when none solves it all. */
export function JobPicksCard({
  view,
  jobs,
  onOpen,
}: {
  view: EvalView;
  jobs: readonly JobPick[];
  onOpen: (job: EvalJobType, setting: EvalSetting | null) => void;
}) {
  return (
    <Card
      title={view.best ? 'Cheapest setting for each type of work' : 'Early look by type of work'}
      finding={
        view.best
          ? 'Click one to see the code each model wrote.'
          : 'This run has no winner, so read these as a first hint. Click one to see the code.'
      }
      testId="eval-jobs"
    >
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {jobs.map((job) => (
          <li key={job.jobType} className="min-w-0">
            <button
              type="button"
              data-testid={`eval-job-${job.jobType}`}
              onClick={() => onOpen(job.jobType, job.pick?.setting ?? null)}
              className="flex h-full w-full flex-col rounded-[14px] border border-line bg-card px-3.5 py-3 text-left transition-[border-color,background-color] duration-150 hover:border-line-strong hover:bg-row-hover"
            >
              <span className="text-body font-semibold text-secondary-ink">{job.label}</span>
              {job.pick ? (
                <>
                  {job.bestAvailable ? (
                    <span className="mt-1.5 text-small text-mid">No setting solved all of these. Best so far:</span>
                  ) : null}
                  <span className="mt-1.5 flex w-full items-center gap-2 text-small font-semibold text-ink">
                    <ModelDot color={view.models.colorOf(job.pick.setting.modelId)} />
                    <span className="min-w-0 truncate">{job.pick.displayName}</span>
                    <EffortTag effort={job.pick.setting.effort} />
                    <span className="ml-auto font-mono-tabular">{usd(job.costUsd)}</span>
                  </span>
                  <Attempts solved={job.solved} attempts={job.attempts} />
                </>
              ) : (
                <>
                  <span className="mt-1.5 text-small text-mid">
                    {job.attempts > 1 ? 'No setting solved this' : 'Needs at least two attempts'}
                  </span>
                  <Attempts solved={0} attempts={job.attempts} />
                </>
              )}
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Attempts({ solved, attempts }: { solved: number; attempts: number }) {
  if (attempts === 0) return null;
  return (
    <span className="mt-2 flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-small text-muted">
      <span aria-hidden="true" className="flex max-w-full gap-1" style={{ width: attempts * 19 - 4 }}>
        {Array.from({ length: attempts }, (_, i) => (
          <span
            key={i}
            className={cn(
              'h-2 min-w-0 flex-1 rounded-[3px]',
              i < solved ? 'bg-good-fill' : 'bg-line-strong/60',
            )}
          />
        ))}
      </span>
      <span>
        {solved} of {attempts} solved
      </span>
    </span>
  );
}
