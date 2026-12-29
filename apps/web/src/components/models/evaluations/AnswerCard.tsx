import type { ReactNode } from 'react';
import { crashSummary, settingKey, type Certainty, type EvalSetting, type SettingResult } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { Card, InfoButton } from '../../ui/Card';
import { duration, isTooLowToPick, percent, sideBySide, sideBySideRole, usd, type EvalView } from './evalModel';
import { ModelDot, fullSetting } from './parts';

const STEPS = [1, 2, 3] as const;

/** Which setting to use and how sure that is, next to the few settings worth comparing it with. */
export function AnswerCard({
  view,
  action,
  onOpen,
}: {
  view: EvalView;
  /** The one thing to do next. */
  action?: ReactNode;
  onOpen: (setting: EvalSetting) => void;
}) {
  const { answer } = view;
  const rows = sideBySide(view);
  const totalFinished = view.results.filter((r) => r.attempts > 0).length;
  const totalCrashed = view.results.reduce((sum, r) => sum + r.crashed, 0);
  const tooLow = isTooLowToPick(view.best);
  const quiet = tooLow || answer.state === 'none_solved' || answer.state === 'ruled_out';
  const crashed = crashSummary(view.results, view.best, view.names, view.trials, view.cases, view.harness);
  return (
    <Card label="Answer" testId="eval-answer">
      <div
        className={cn(
          'grid grid-cols-1 items-center gap-x-8 gap-y-6 py-1.5 xl:gap-x-10 lg:px-1.5',
          rows.length > 0 && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.62fr)]',
        )}
      >
        <div className="min-w-0">
          {answer.state === 'named' || answer.state === 'too_few' ? (
            <Sureness
              certainty={answer.certainty}
              tooLow={tooLow}
              showCount={answer.state === 'named'}
              totalTasks={view.codingTasks}
              totalCrashed={totalCrashed}
              finishedCount={totalFinished}
            />
          ) : null}
          {/* Below eight tasks the headline would only repeat the label above it. */}
          {answer.state === 'too_few' ? null : (
            <h2 className="mt-2.5 text-title font-semibold tracking-[-0.028em] text-balance text-secondary-ink sm:text-display">
              {tooLow ? 'Too few solved to pick a winner' : answer.headline}
            </h2>
          )}
          <p className={cn('max-w-[40ch] text-pretty text-body text-mid', answer.state === 'too_few' ? 'mt-2.5 text-lead' : 'mt-2')}>
            {answer.reason}
          </p>
          {crashed ? (
            <div className="mt-1.5 flex w-fit max-w-[44ch] items-start gap-1 text-small text-muted">
              <p className="text-pretty">{crashed.line}</p>
              {crashed.detail ? (
                <span className="-mt-0.5 shrink-0">
                  <InfoButton label="Details on crashed attempts" text={crashed.detail} />
                </span>
              ) : null}
            </div>
          ) : null}
          {action ? <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 empty:hidden">{action}</div> : null}
        </div>
        {rows.length > 0 ? <SideBySide view={view} rows={rows} total={totalFinished} tooLow={quiet} onOpen={onOpen} /> : null}
      </div>
    </Card>
  );
}

/** Three steps from a first look to a firm answer, capped below full when a gap may be luck or crashes affect the pick. */
function Sureness({
  certainty,
  tooLow,
  showCount,
  totalTasks,
  totalCrashed,
  finishedCount,
}: {
  certainty: Certainty;
  tooLow: boolean;
  showCount: boolean;
  totalTasks: number;
  totalCrashed: number;
  finishedCount: number;
}) {
  const warn = tooLow || certainty.level === 0;
  const filled = tooLow ? 0 : certainty.level;
  const allFinished = totalCrashed === 0 && (totalTasks === 0 || certainty.tasks >= totalTasks);
  const countText = allFinished
    ? pluralize(certainty.tasks, 'task')
    : `${pluralize(certainty.tasks, 'task')} finished by all ${finishedCount}`;
  const title =
    certainty.tasks > 0
      ? `Based on ${countText}, whether the score gap could be luck, and whether the pick had crashes.`
      : undefined;
  return (
    <p
      title={title}
      className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small font-semibold', warn ? 'text-warn' : 'text-plot')}
      data-testid="eval-certainty"
    >
      <span aria-hidden="true" className="flex gap-[3px]">
        {STEPS.map((n) => (
          <span key={n} className={cn('h-1.5 w-[22px] rounded-full', n <= filled ? 'bg-plot-fill' : 'bg-viz-0/60')} />
        ))}
      </span>
      <span>{tooLow ? 'Low solve rate' : certainty.label}</span>
      {showCount && !tooLow && certainty.tasks > 0 ? (
        <span className="text-caption font-normal text-muted">
          {allFinished ? `· ${countText}` : countText}
        </span>
      ) : null}
    </p>
  );
}

const COLUMNS = 'grid grid-cols-3 gap-x-3 sm:grid-cols-[minmax(156px,1.85fr)_repeat(3,minmax(0,1fr))] sm:gap-x-4 xl:gap-x-5';

/** Up to four settings with a bar for each number. The best displayed number of a column is green (ties share it). */
function SideBySide({
  view,
  rows,
  total,
  tooLow,
  onOpen,
}: {
  view: EvalView;
  rows: SettingResult[];
  total: number;
  tooLow: boolean;
  onOpen: (setting: EvalSetting) => void;
}) {
  // Counts compare directly when every setting finished the same number of attempts.
  const counts = new Set(rows.map((r) => r.attempts)).size === 1;
  const multiTry = rows.some((r) => r.everyTry !== null || r.attempts > r.tasks);
  const mostCost = Math.max(...rows.map((r) => r.costPerSolvedUsd ?? 0));
  const mostTime = Math.max(...rows.map((r) => r.timePerTaskMs));
  // Pick column winners among eligible (non-ruled-out) settings so the best safe score stays green.
  const eligible = rows.filter((r) => r.ruledOutBy.length === 0);
  const pool = eligible.length > 0 ? eligible : rows;
  const columns = [
    {
      head: counts && multiTry ? 'Solved tries' : 'Solved',
      what: counts ? undefined : 'Average solve rate across tasks, with finished attempt counts beside it.',
      value: (r: SettingResult) => r.solveRate,
      text: (r: SettingResult) => (counts ? `${r.solved} of ${r.attempts}` : percent(r.solveRate)),
      sub: (r: SettingResult) => (counts ? null : `${r.solved} of ${r.attempts}`),
      share: (r: SettingResult) => r.solveRate,
      best: Math.max(...pool.map((r) => r.solveRate)),
    },
    {
      head: 'Cost per solved task',
      what: 'Model spend across finished attempts divided by solved attempts. Does not include developer time.',
      value: (r: SettingResult) => r.costPerSolvedUsd,
      text: (r: SettingResult) => usd(r.costPerSolvedUsd),
      sub: () => null,
      share: (r: SettingResult) => (mostCost > 0 ? (r.costPerSolvedUsd ?? 0) / mostCost : 0),
      best: Math.min(...pool.map((r) => r.costPerSolvedUsd ?? Infinity)),
    },
    {
      head: 'Average time per task',
      what: 'Mean time per finished attempt. See All numbers for typical (median) time.',
      value: (r: SettingResult) => r.timePerTaskMs,
      text: (r: SettingResult) => duration(r.timePerTaskMs),
      sub: () => null,
      share: (r: SettingResult) => (mostTime > 0 ? r.timePerTaskMs / mostTime : 0),
      best: Math.min(...pool.map((r) => r.timePerTaskMs)),
    },
  ];
  // Compare displayed text so two identical rounded values (such as $0.21 and $0.21) never disagree on colour.
  const bestTexts = columns.map((c) => {
    const winner = pool.find((r) => c.value(r) !== null && c.value(r) === c.best);
    return winner ? c.text(winner) : null;
  });
  const differ = columns.map((c, i) => bestTexts[i] !== null && pool.some((r) => c.text(r) !== bestTexts[i]));

  return (
    <div className="min-w-0">
      <div aria-hidden="true" className={cn(COLUMNS, 'items-end px-3 pb-2 text-caption text-muted')}>
        <span className="hidden sm:block" />
        {columns.map((c) => (
          <span key={c.head} title={c.what}>
            {c.head}
          </span>
        ))}
      </div>
      <ul className="space-y-1">
        {rows.map((r) => {
          const best = !tooLow && view.best === r;
          const out = r.ruledOutBy.length > 0;
          const role = sideBySideRole(view, r);
          return (
            <li key={settingKey(r.setting)}>
              <button
                type="button"
                data-testid={`eval-pick-${settingKey(r.setting)}`}
                aria-label={`${fullSetting(r)}${role ? `, ${role.toLowerCase()}` : ''}: ${columns
                  .map((c) => `${c.head} ${c.text(r)}${c.sub(r) ? ` (${c.sub(r)})` : ''}`)
                  .join(', ')}. See its attempts`}
                onClick={() => onOpen(r.setting)}
                className={cn(
                  COLUMNS,
                  'w-full items-center gap-y-2 rounded-xl px-3 py-2.5 text-left transition-colors duration-150',
                  best ? 'bg-accent-subtle hover:bg-blue-1' : 'hover:bg-well/70',
                )}
              >
                <span className="col-span-3 flex min-w-0 items-center gap-2 sm:col-span-1">
                  <ModelDot color={out ? 'var(--subtle)' : view.models.shadeOf(r.setting)} />
                  <span className="min-w-0">
                    <span
                      title={out ? `${fullSetting(r)}: ruled out by a safety check` : fullSetting(r)}
                      className={cn('block truncate text-small font-semibold leading-tight', out ? 'text-muted line-through decoration-muted/60' : 'text-secondary-ink')}
                    >
                      {view.models.labelOf(r.setting)}
                    </span>
                    {role ? <span className="mt-0.5 block truncate text-caption leading-tight text-muted">{role}</span> : null}
                  </span>
                </span>
                {columns.map((c, i) => {
                  const sub = c.sub(r);
                  const isBest = !tooLow && differ[i] && !out && c.value(r) !== null && c.text(r) === bestTexts[i];
                  return (
                    <span key={c.head} className="min-w-0">
                      <span className="flex items-baseline gap-1.5 whitespace-nowrap">
                        <span
                          className={cn(
                            'font-mono-tabular text-body font-semibold',
                            isBest ? 'text-good' : out ? 'text-muted' : 'text-secondary-ink',
                          )}
                        >
                          {c.text(r)}
                        </span>
                        {sub ? <span className="font-mono-tabular text-caption text-muted">{sub}</span> : null}
                      </span>
                      <span className={cn('mt-1.5 block h-[7px] overflow-hidden rounded-full', best ? 'bg-blue-2/60' : 'bg-well')}>
                        <span
                          className={cn('anim-grow-x block h-full rounded-full', best ? 'bg-plot-fill' : 'bg-viz-0')}
                          style={{ width: `${Math.round(c.share(r) * 100)}%` }}
                        />
                      </span>
                    </span>
                  );
                })}
              </button>
            </li>
          );
        })}
      </ul>
      {total > rows.length ? (
        <p className="mt-1.5 px-3 text-right text-caption text-muted" data-testid="eval-answer-shown">
          Showing {rows.length} of {total} settings
        </p>
      ) : null}
    </div>
  );
}
