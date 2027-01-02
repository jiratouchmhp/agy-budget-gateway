import type { ReactNode } from 'react';
import { crashSummary, settingKey, type Certainty, type EvalSetting, type SettingResult } from '@agy/shared';
import { useDisplayCurrency } from '../../../session';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { Card, InfoButton } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import {
  BUDGET_CAPPED_STATE,
  budgetCappedLabel,
  budgetCappedOf,
  duration,
  hasMeasuredOrCapped,
  isSolePick,
  isTooLowToPick,
  isUnbrokenTie,
  percent,
  sideBySide,
  sideBySideRole,
  totalBudgetCapped,
  usd,
  type EvalView,
} from './evalModel';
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
  useDisplayCurrency();
  const { answer } = view;
  const rows = sideBySide(view);
  const totalFinished = view.results.filter((r) => r.attempts > 0).length;
  const totalShown = view.results.filter(hasMeasuredOrCapped).length;
  const totalCrashed = view.results.reduce((sum, r) => sum + r.crashed, 0);
  const totalCapped = totalBudgetCapped(view.results);
  const tooLow = isTooLowToPick(view.best);
  const qualityTied = Boolean(answer.qualityTied);
  const unbrokenTie = isUnbrokenTie(answer);
  const allCapped = answer.state === 'empty' && totalCapped > 0;
  const quiet = tooLow || answer.state === 'none_solved' || answer.state === 'ruled_out';
  const crashed = crashSummary(view.results, view.best, view.names, view.trials, view.cases, view.harness);
  const headline = tooLow
    ? 'Too few solved to pick a winner'
    : allCapped
      ? BUDGET_CAPPED_STATE.label
      : answer.headline;
  const reasonText = allCapped
    ? `${budgetCappedLabel(totalCapped)}. Kept apart from not solved because the per-attempt spend cap ended them early.`
    : answer.reason;
  return (
    <Card label="Answer" testId="eval-answer">
      <div
        data-tied={qualityTied ? 'true' : undefined}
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
              unbrokenTie={unbrokenTie}
              headline={headline}
              showCount={answer.state === 'named'}
              totalTasks={view.codingTasks}
              totalCrashed={totalCrashed}
              finishedCount={totalFinished}
            />
          ) : null}
          {/* Below eight tasks the headline would only repeat the label above it. */}
          {answer.state === 'too_few' ? null : (
            <h2 className="mt-2.5 text-title font-semibold tracking-[-0.028em] text-balance text-secondary-ink sm:text-display">
              {headline}
            </h2>
          )}
          {qualityTied && answer.pickedForCost && view.best && !tooLow ? (
            <p className="mt-1 text-lead font-medium text-plot" data-testid="eval-answer-cost-pick">
              {view.models.labelOf(view.best.setting)} costs less
            </p>
          ) : null}
          <p className={cn('max-w-[40ch] text-pretty text-body text-mid', answer.state === 'too_few' ? 'mt-2.5 text-lead' : 'mt-2')}>
            {reasonText}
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
          {totalCapped > 0 && !allCapped ? (
            <div
              data-testid="eval-budget-capped-note"
              className="mt-1.5 flex w-fit max-w-[44ch] flex-wrap items-center gap-1.5 text-small text-mid"
            >
              <Chip tone="warn" title={BUDGET_CAPPED_STATE.note}>
                {BUDGET_CAPPED_STATE.label}
              </Chip>
              <span className="text-pretty">{budgetCappedLabel(totalCapped)}, kept apart from not solved.</span>
            </div>
          ) : null}
          {action ? <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 empty:hidden">{action}</div> : null}
        </div>
        {rows.length > 0 ? <SideBySide view={view} rows={rows} total={totalShown} tooLow={quiet} qualityTied={qualityTied} unbrokenTie={unbrokenTie} onOpen={onOpen} /> : null}
      </div>
    </Card>
  );
}

/** Three steps from a first look to a firm answer, capped below full when a gap may be luck or crashes affect the pick. */
function Sureness({
  certainty,
  tooLow,
  unbrokenTie,
  headline,
  showCount,
  totalTasks,
  totalCrashed,
  finishedCount,
}: {
  certainty: Certainty;
  tooLow: boolean;
  unbrokenTie: boolean;
  headline: string;
  showCount: boolean;
  totalTasks: number;
  totalCrashed: number;
  finishedCount: number;
}) {
  const warn = tooLow || (!unbrokenTie && certainty.level === 0);
  const calm = !tooLow && unbrokenTie;
  const filled = tooLow ? 0 : certainty.level;
  const allFinished = totalCrashed === 0 && (totalTasks === 0 || certainty.tasks >= totalTasks);
  const countText = allFinished
    ? pluralize(certainty.tasks, 'task')
    : `${pluralize(certainty.tasks, 'task')} finished by all ${finishedCount}`;
  const title =
    certainty.tasks > 0
      ? `Based on ${countText}, whether the score gap could be luck, and whether the pick had crashes.`
      : undefined;
  const label = tooLow
    ? 'Low solve rate'
    : calm && certainty.label === headline
      ? 'Too close to tell'
      : certainty.label;
  return (
    <p
      title={title}
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small font-semibold',
        warn ? 'text-warn' : calm ? 'text-mid' : 'text-plot',
      )}
      data-testid="eval-certainty"
    >
      <span aria-hidden="true" className="flex gap-[3px]">
        {STEPS.map((n) => (
          <span
            key={n}
            className={cn(
              'h-1.5 w-[22px] rounded-full',
              n <= filled ? (calm ? 'bg-viz-0' : 'bg-plot-fill') : 'bg-viz-0/45',
            )}
          />
        ))}
      </span>
      <span>{label}</span>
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
  qualityTied,
  unbrokenTie,
  onOpen,
}: {
  view: EvalView;
  rows: SettingResult[];
  total: number;
  tooLow: boolean;
  qualityTied: boolean;
  unbrokenTie: boolean;
  onOpen: (setting: EvalSetting) => void;
}) {
  // Counts compare directly when every scored setting finished the same number of attempts.
  const scoredRows = rows.filter((r) => r.attempts > 0);
  const counts = scoredRows.length > 0 && new Set(scoredRows.map((r) => r.attempts)).size === 1;
  const multiTry = scoredRows.some((r) => r.everyTry !== null || r.attempts > r.tasks);
  const mostCost = Math.max(0, ...scoredRows.map((r) => r.costPerSolvedUsd ?? 0));
  const mostTime = Math.max(0, ...scoredRows.map((r) => r.timePerTaskMs));
  // Pick column winners among eligible (non-ruled-out) scored settings so the best safe score stays green.
  const eligible = scoredRows.filter((r) => r.ruledOutBy.length === 0);
  const pool = eligible.length > 0 ? eligible : scoredRows;
  const columns = [
    {
      head: counts && multiTry ? 'Solved tries' : 'Solved',
      what: counts ? undefined : 'Average solve rate across tasks, with finished attempt counts beside it.',
      value: (r: SettingResult) => (r.attempts > 0 ? r.solveRate : null),
      text: (r: SettingResult) => (counts ? `${r.solved} of ${r.attempts}` : percent(r.solveRate)),
      sub: (r: SettingResult) => (counts ? null : `${r.solved} of ${r.attempts}`),
      share: (r: SettingResult) => r.solveRate,
      best: pool.length > 0 ? Math.max(...pool.map((r) => r.solveRate)) : 0,
    },
    {
      head: 'Cost per solved task',
      what: 'Model spend across finished attempts divided by solved attempts. Does not include developer time.',
      value: (r: SettingResult) => (r.attempts > 0 ? r.costPerSolvedUsd : null),
      text: (r: SettingResult) => usd(r.costPerSolvedUsd),
      sub: () => null,
      share: (r: SettingResult) => (mostCost > 0 ? (r.costPerSolvedUsd ?? 0) / mostCost : 0),
      best: pool.length > 0 ? Math.min(...pool.map((r) => r.costPerSolvedUsd ?? Infinity)) : Infinity,
    },
    {
      head: 'Average time per task',
      what: 'Mean time per finished attempt. See All numbers for typical (median) time.',
      value: (r: SettingResult) => (r.attempts > 0 ? r.timePerTaskMs : null),
      text: (r: SettingResult) => duration(r.timePerTaskMs),
      sub: () => null,
      share: (r: SettingResult) => (mostTime > 0 ? r.timePerTaskMs / mostTime : 0),
      best: pool.length > 0 ? Math.min(...pool.map((r) => r.timePerTaskMs)) : Infinity,
    },
  ];
  // Compare displayed text so two identical rounded values (such as $0.21 and $0.21) never disagree on colour.
  const bestTexts = columns.map((c) => {
    const winner = pool.find((r) => c.value(r) !== null && c.value(r) === c.best);
    return winner ? c.text(winner) : null;
  });
  const differ = columns.map((c, i) => bestTexts[i] !== null && pool.some((r) => c.text(r) !== bestTexts[i]));
  // When quality is tied and per-task prices match, cost-per-solved only splits on the chance solve count.
  const sameTaskCost = new Set(pool.map((r) => usd(r.costPerTaskUsd))).size === 1;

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
          const best = !tooLow && isSolePick(view, r);
          const out = r.ruledOutBy.length > 0;
          const capped = budgetCappedOf(r);
          const role = sideBySideRole(view, r);
          const cappedOnly = r.attempts === 0 && capped > 0;
          return (
            <li key={settingKey(r.setting)}>
              <button
                type="button"
                data-testid={`eval-pick-${settingKey(r.setting)}`}
                data-best={best ? 'true' : undefined}
                aria-label={
                  cappedOnly
                    ? `${fullSetting(r)}: no scored attempts, ${budgetCappedLabel(capped)}. See its attempts`
                    : `${fullSetting(r)}${role ? `, ${role.toLowerCase()}` : ''}: ${columns
                        .map((c) => `${c.head} ${c.text(r)}${c.sub(r) ? ` (${c.sub(r)})` : ''}`)
                        .join(', ')}${capped > 0 ? `, ${budgetCappedLabel(capped)}` : ''}. See its attempts`
                }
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
                    {capped > 0 && !cappedOnly ? (
                      <span className="mt-0.5 block truncate text-caption leading-tight text-warn" title={BUDGET_CAPPED_STATE.note}>
                        {budgetCappedLabel(capped)}
                      </span>
                    ) : null}
                  </span>
                </span>
                {cappedOnly ? (
                  <span className="col-span-3 flex flex-wrap items-center gap-2 text-small text-muted">
                    <Chip tone={BUDGET_CAPPED_STATE.tone} title={BUDGET_CAPPED_STATE.note}>
                      {budgetCappedLabel(capped)}
                    </Chip>
                    <span>No scored attempts</span>
                  </span>
                ) : (
                  columns.map((c, i) => {
                    const sub = c.sub(r);
                    const isBest =
                      !tooLow &&
                      !(qualityTied && i === 0) &&
                      !(unbrokenTie && sameTaskCost && i === 1) &&
                      differ[i] &&
                      !out &&
                      c.value(r) !== null &&
                      c.text(r) === bestTexts[i];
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
                  })
                )}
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
