import { useMemo, useState, type CSSProperties } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  EVAL_CHECK_LABELS,
  EVAL_JOB_TYPES,
  EVAL_JOB_TYPE_LABELS,
  RANKING_MIN_SOLVE_RATE,
  evalWorkPhrase,
  isScoredTrial,
  isStopTask,
  isTestedCase,
  jobTypeFromCategory,
  settingKey,
  workInsight,
  workRows,
  type EvalJobType,
  type EvalSetting,
  type SettingResult,
  type WorkCell,
  type WorkRow,
} from '@agy/shared';
import { useDisplayCurrency } from '../../../session';
import { cn } from '../../../utils/cn';
import {
  formatDisplayCurrency,
  formatUsdSubtitle,
  getActiveDisplayCurrency,
  isLocalDisplayCurrencyActive,
  pluralize,
} from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { Pips } from '../../viz';
import type { AuditStart } from '../EvalTrialAuditDrawer';
import {
  BUDGET_CAPPED_STATE,
  budgetCappedLabel,
  budgetCappedOf,
  effortText,
  isBudgetCappedTrial,
  orderSettings,
  totalBudgetCapped,
  usd,
  type EvalView,
} from './evalModel';
import { ModelDot } from './parts';

const MOST_COLUMNS = 5;
/** Below these thresholds we do not crown a setting as "Best pick". */
const MIN_ROW_RATE = 0.5;
const MIN_PICK_SOLVED = 2;

/** The recommended setting first, then top score, then the ones picked most, in the shared page order. */
export function workColumns(view: EvalView, rows: readonly WorkRow[]): SettingResult[] {
  const ordered = orderSettings(
    view.results.filter((r) => r.attempts > 0 || budgetCappedOf(r) > 0),
    view.best,
    view.answer.top,
  );
  const best = view.best && settingKey(view.best.setting);
  const top = view.answer.top && settingKey(view.answer.top.setting);
  const picked = (r: SettingResult) => rows.filter((row) => row.pick && settingKey(row.pick) === settingKey(r.setting)).length;
  const weight = (r: SettingResult) => {
    const key = settingKey(r.setting);
    if (key === best) return 1000;
    if (r.ruledOutBy.length > 0) return -1;
    if (key === top) return 500;
    return picked(r);
  };
  const chosen = new Set([...ordered].sort((a, b) => weight(b) - weight(a)).slice(0, MOST_COLUMNS));
  return ordered.filter((r) => chosen.has(r));
}

const lower = (phrase: string) => (/^[A-Z][a-z]/.test(phrase) ? phrase.charAt(0).toLowerCase() + phrase.slice(1) : phrase);

/** "Refactoring, SQL and data work, and using internal SDKs" */
export function listWork(jobs: readonly EvalJobType[]): string {
  const [first, ...rest] = jobs.map(evalWorkPhrase);
  const all = [first, ...rest.map(lower)];
  if (all.length < 3 && !all.some((p) => p.includes(' and '))) return all.join(' and ');
  return all.length === 1 ? all[0] : `${all.slice(0, -1).join(', ')}, and ${all[all.length - 1]}`;
}

const twoDecimals = (v: number) =>
  isLocalDisplayCurrencyActive()
    ? v * getActiveDisplayCurrency().rate < 100
      ? formatDisplayCurrency(v, { decimals: 2 })
      : formatDisplayCurrency(v)
    : formatDisplayCurrency(v, { decimals: 2 });

/** Consistent 2-decimal prices inside the Best pick column, keeping a third decimal only to break a visible tie below 0.10. */
export function formatPickUsd(v: number, peers: readonly number[]): string {
  if (!Number.isFinite(v) || v <= 0) return usd(0);
  if (isLocalDisplayCurrencyActive()) {
    const local = v * getActiveDisplayCurrency().rate;
    if (local < 0.01) return usd(v);
    const rounded = twoDecimals(v);
    const ties =
      local < 0.1 &&
      peers.some(
        (o) =>
          o !== v &&
          o * getActiveDisplayCurrency().rate >= 0.01 &&
          Math.abs(o - v) >= 0.0005 / getActiveDisplayCurrency().rate &&
          twoDecimals(o) === rounded,
      );
    return ties ? usd(v) : rounded;
  }
  if (v < 0.01) return usd(v);
  const rounded = twoDecimals(v);
  const ties =
    v < 0.1 && peers.some((o) => o !== v && o >= 0.01 && Math.abs(o - v) >= 0.0005 && twoDecimals(o) === rounded);
  return ties ? usd(v) : rounded;
}

const isWeakRun = (view: EvalView) => {
  const usable = view.results.filter((r) => r.attempts > 0 && r.ruledOutBy.length === 0);
  return usable.length > 0 && usable.every((r) => r.solveRate < RANKING_MIN_SOLVE_RATE || r.solved < MIN_PICK_SOLVED);
};

function validPick(row: WorkRow, weak: boolean): { setting: EvalSetting; cell: WorkCell } | null {
  if (weak || !row.pick) return null;
  const cell = row.cells.find((c) => settingKey(c.setting) === settingKey(row.pick!));
  if (!cell || cell.solved < MIN_PICK_SOLVED || cell.rate < MIN_ROW_RATE) return null;
  return { setting: row.pick, cell };
}

const ruledOutReason = (r: SettingResult) =>
  r.ruledOutBy.length > 0 ? `Ruled out: ${r.ruledOutBy.map((id) => EVAL_CHECK_LABELS[id].toLowerCase()).join(', ')}` : undefined;

const noneSolved = (row: WorkRow) => row.cells.some((c) => c.attempts > 0) && row.cells.every((c) => c.solved === 0);

/** Which setting for which job: every try as a small mark, and the one to use. */
export function WorkCard({ view, onOpen }: { view: EvalView; onOpen: (start: AuditStart) => void }) {
  useDisplayCurrency();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [showAllCols, setShowAllCols] = useState(false);
  const rows = useMemo(() => {
    const base = workRows(view.results, view.trials, view.cases, view.harness);
    const present = new Set(base.map((r) => r.jobType));
    const visibleKeys = new Set(view.results.map((r) => settingKey(r.setting)));
    const tested = view.cases.filter((c) => isTestedCase(c, view.harness) && !isStopTask(c));
    const cappedRows: WorkRow[] = [];
    for (const jobType of EVAL_JOB_TYPES) {
      if (present.has(jobType)) continue;
      const own = tested.filter((c) => (c.jobType ?? jobTypeFromCategory(c.category)) === jobType);
      if (own.length === 0) continue;
      const ownIds = new Set(own.map((c) => c.caseId));
      const hasCapped = view.trials.some(
        (t) => ownIds.has(t.caseId) && visibleKeys.has(settingKey(t)) && isBudgetCappedTrial(t),
      );
      if (!hasCapped) continue;
      cappedRows.push({
        jobType,
        label: EVAL_JOB_TYPE_LABELS[jobType],
        tasks: own.map((c) => ({ caseId: c.caseId, title: c.title, tries: [] })),
        cells: view.results.map((r) => ({
          setting: r.setting,
          solved: 0,
          attempts: 0,
          rate: 0,
          costPerSolvedUsd: null,
        })),
        pick: null,
        spread: 0,
        everythingSolved: false,
      });
    }
    return cappedRows.length > 0 ? [...base, ...cappedRows] : base;
  }, [view]);
  const finishedList = useMemo(
    () =>
      orderSettings(
        view.results.filter((r) => r.attempts > 0 || budgetCappedOf(r) > 0),
        view.best,
        view.answer.top,
      ),
    [view.results, view.best, view.answer.top],
  );
  const topColumns = useMemo(() => workColumns(view, rows), [view, rows]);
  const columns = showAllCols ? finishedList : topColumns;
  if (rows.length === 0 || columns.length === 0) return null;

  const solved = rows.filter((r) => r.everythingSolved);
  const unsolvedRaw = rows.filter((r) => !r.everythingSolved && noneSolved(r));
  const foldUnsolved = unsolvedRaw.length >= 2;
  const unsolved = foldUnsolved ? unsolvedRaw : [];
  const apart = foldUnsolved
    ? rows.filter((r) => !r.everythingSolved && !noneSolved(r))
    : rows.filter((r) => !r.everythingSolved);
  const weak = isWeakRun(view);
  const compared = columns.length > 1;
  const picks = compared && rows.some((r) => validPick(r, weak) !== null);
  const peerCosts = rows.flatMap((r) => {
    const p = validPick(r, weak);
    return p?.cell.costPerSolvedUsd != null ? [p.cell.costPerSolvedUsd] : [];
  });
  const visibleKeys = new Set(columns.map((r) => settingKey(r.setting)));
  const hasVisibleRows = apart.length > 0 || (open.has('solved') && solved.length > 0) || (open.has('none') && unsolved.length > 0);
  const crashed = view.results.reduce((sum, r) => sum + r.crashed, 0);
  const cappedTotal = totalBudgetCapped(view.results);
  const finding = [
    crashed > 0 ? `${pluralize(crashed, 'crashed attempt')} not counted.` : '',
    cappedTotal > 0 ? `${budgetCappedLabel(cappedTotal)}, kept apart from not solved.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const toggle = (key: string) =>
    setOpen((now) => {
      const next = new Set(now);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const dense = columns.length >= 4;
  const pipWidth = columns.length >= 5 ? 48 : columns.length === 4 ? 60 : 80;
  const table: TableProps = { view, columns, visibleKeys, peerCosts, weak, picks, dense, pipWidth, onOpen };

  const scoredRows = rows.filter((r) => r.cells.some((c) => c.attempts > 0));
  const title = scoredRows.length > 0 ? workInsight(scoredRows, view.names) : BUDGET_CAPPED_STATE.label;

  return (
    <Card
      title={title}
      finding={finding || undefined}
      testId="eval-work"
      action={
        finishedList.length > topColumns.length ? (
          <div className="flex items-center gap-2 text-small">
            <span className="text-muted">
              {columns.length} of {finishedList.length} settings
            </span>
            <button
              type="button"
              data-testid="eval-work-toggle-cols"
              aria-expanded={showAllCols}
              onClick={() => setShowAllCols((v) => !v)}
              className="min-h-10 font-medium text-plot hover:underline sm:min-h-8"
            >
              {showAllCols ? `Show ${topColumns.length}` : `Show all ${finishedList.length}`}
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="@container">
        <div className={cn('-mx-1 overflow-x-auto px-1', showAllCols && 'pb-1')}>
          <div
            role="table"
            aria-label="Tries solved for each kind of work"
            className={cn('min-w-full text-small @2xl:grid @2xl:grid-cols-(--work-columns)', dense ? 'gap-x-1' : 'gap-x-2')}
            style={{ '--work-columns': gridColumns(columns.length, picks) } as CSSProperties}
          >
            {hasVisibleRows ? (
              <div role="rowgroup" className={cn(ROW, 'hidden')}>
                <div role="row" className={cn(ROW, 'pb-2 text-caption font-medium text-muted')}>
                  <span role="columnheader" className={cn('self-start', dense ? 'px-1.5' : 'px-2')}>
                    Kind of work
                  </span>
                  {columns.map((r) => {
                    const out = r.ruledOutBy.length > 0;
                    const why = ruledOutReason(r);
                    return (
                      <span key={settingKey(r.setting)} role="columnheader" className={cn('flex items-start gap-1.5 self-start', dense ? 'px-1.5' : 'px-2')}>
                        <ModelDot color={out ? 'var(--subtle)' : view.models.shadeOf(r.setting)} className="mt-1 size-2" />
                        <span className="min-w-0 leading-tight">
                          <span title={why} className={cn(out && 'text-muted line-through decoration-muted/60')}>
                            {view.models.labelOf(r.setting)}
                          </span>
                          {out ? <span className="block font-normal text-muted">Ruled out</span> : null}
                        </span>
                      </span>
                    );
                  })}
                  {picks ? (
                    <span role="columnheader" className={cn('self-start leading-tight', dense ? 'px-1.5' : 'px-2')}>
                      Best pick
                      <span className="block font-normal text-muted">per solved task</span>
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
            <div role="rowgroup" className={ROW}>
              {apart.map((row) => (
                <Work key={row.jobType} row={row} open={open.has(row.jobType)} onToggle={() => toggle(row.jobType)} {...table} />
              ))}
              {solved.length > 0 ? (
                <>
                  <Folded
                    kind="solved"
                    rows={solved}
                    everything={apart.length === 0 && unsolved.length === 0}
                    open={open.has('solved')}
                    onToggle={() => toggle('solved')}
                    testId="eval-work-solved"
                    {...table}
                  />
                  {open.has('solved')
                    ? solved.map((row) => (
                        <Work key={row.jobType} row={row} open={open.has(row.jobType)} onToggle={() => toggle(row.jobType)} {...table} />
                      ))
                    : null}
                </>
              ) : null}
              {unsolved.length > 0 ? (
                <>
                  <Folded
                    kind="none"
                    rows={unsolved}
                    everything={apart.length === 0 && solved.length === 0}
                    open={open.has('none')}
                    onToggle={() => toggle('none')}
                    testId="eval-work-none"
                    {...table}
                  />
                  {open.has('none')
                    ? unsolved.map((row) => (
                        <Work key={row.jobType} row={row} open={open.has(row.jobType)} onToggle={() => toggle(row.jobType)} {...table} />
                      ))
                    : null}
                </>
              ) : null}
            </div>
          </div>
        </div>
        {showAllCols ? (
          <p className="mt-1.5 hidden px-1.5 text-caption text-muted @2xl:block">Scroll sideways to see all columns.</p>
        ) : null}
        {picks ? (
          <p className="mt-2 px-2 text-caption text-muted @2xl:hidden">Pick prices are per solved task for that kind of work.</p>
        ) : null}
      </div>
    </Card>
  );
}

/** Rows share the columns of the table, so the widest name decides. On a phone everything stands in one column. */
const ROW = '@2xl:col-span-full @2xl:grid @2xl:grid-cols-subgrid';

const gridColumns = (settings: number, picks: boolean) =>
  `${settings >= 5 ? 'minmax(7.25rem, 1.15fr)' : 'minmax(8.25rem, 1.3fr)'} repeat(${settings}, minmax(min-content, 1fr))${picks ? ' max-content' : ''}`;

interface TableProps {
  view: EvalView;
  columns: readonly SettingResult[];
  visibleKeys: ReadonlySet<string>;
  peerCosts: readonly number[];
  weak: boolean;
  picks: boolean;
  dense: boolean;
  pipWidth: number;
  onOpen: (start: AuditStart) => void;
}

/** A kind of work. It opens to its tasks. */
function Work({ row, open, onToggle, view, columns, visibleKeys, peerCosts, weak, picks, dense, pipWidth, onOpen }: TableProps & { row: WorkRow; open: boolean; onToggle: () => void }) {
  const attemptsOf = (setting: EvalSetting) =>
    view.trials.filter(
      (t) => settingKey(t) === settingKey(setting) && row.tasks.some((task) => task.caseId === t.caseId) && isScoredTrial(t),
    );
  const cappedOf = (setting: EvalSetting) =>
    view.trials.filter(
      (t) => settingKey(t) === settingKey(setting) && row.tasks.some((task) => task.caseId === t.caseId) && isBudgetCappedTrial(t),
    );
  const pad = dense ? 'px-1.5' : 'px-2';
  return (
    <>
      <div role="row" data-testid={`eval-work-${row.jobType}`} className={cn(ROW, 'items-center border-t border-line py-2 @2xl:py-1.5')}>
        <div role="rowheader" className="min-w-0">
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className={cn('group flex min-h-10 w-full items-center gap-1.5 rounded-lg text-left font-semibold text-secondary-ink transition-colors hover:bg-row-hover', pad)}
          >
            <span className="min-w-0">{row.label}</span>
            <Chevron open={open} />
          </button>
        </div>
        {columns.map((r) => {
          const cell = row.cells.find((c) => settingKey(c.setting) === settingKey(r.setting));
          const own = attemptsOf(r.setting);
          const capped = cappedOf(r.setting);
          const combined = [...own, ...capped];
          const first = own.find((t) => t.status === 'failed') ?? own[0] ?? capped[0];
          return (
            <Tries
              key={settingKey(r.setting)}
              view={view}
              setting={r.setting}
              tries={own.map((t) => t.status === 'passed').sort((a, b) => Number(b) - Number(a))}
              text={cell && cell.attempts > 0 ? `${cell.solved} of ${cell.attempts}` : ''}
              cappedCount={capped.length}
              what={row.label}
              ruledOut={r.ruledOutBy.length > 0}
              why={ruledOutReason(r)}
              dense={dense}
              pipWidth={pipWidth}
              onOpen={first ? () => onOpen({ trialId: first.trialId, trialIds: combined.map((t) => t.trialId) }) : undefined}
            />
          );
        })}
        {picks ? <Pick view={view} row={row} weak={weak} visibleKeys={visibleKeys} peerCosts={peerCosts} dense={dense} /> : null}
      </div>
      {open
        ? row.tasks.map((task) => (
            <div key={task.caseId} role="row" className={cn(ROW, 'anim-fade items-center border-t border-line/70 bg-paper/60 py-1.5 @2xl:py-0.5')}>
              <span role="rowheader" className={cn('min-w-0 py-1 break-words text-mid @2xl:pl-4', pad)}>
                {task.title}
              </span>
              {columns.map((r) => {
                const tries = task.tries.find((t) => settingKey(t.setting) === settingKey(r.setting))?.outcomes ?? [];
                const capped = view.trials.filter(
                  (t) => settingKey(t) === settingKey(r.setting) && t.caseId === task.caseId && isBudgetCappedTrial(t),
                );
                return (
                  <Tries
                    key={settingKey(r.setting)}
                    view={view}
                    setting={r.setting}
                    tries={tries}
                    text={tries.length > 0 ? `${tries.filter(Boolean).length} of ${tries.length}` : ''}
                    cappedCount={capped.length}
                    what={task.title}
                    ruledOut={r.ruledOutBy.length > 0}
                    why={ruledOutReason(r)}
                    dense={dense}
                    pipWidth={pipWidth}
                    onOpen={
                      tries.length > 0 || capped.length > 0
                        ? () => onOpen({ caseId: task.caseId, setting: r.setting })
                        : undefined
                    }
                  />
                );
              })}
              {picks ? <span role="cell" className="hidden @2xl:block" /> : null}
            </div>
          ))
        : null}
    </>
  );
}

/** One line for work that every setting solved, or that no setting solved. */
function Folded({
  kind,
  rows,
  everything,
  open,
  onToggle,
  testId,
  view,
  peerCosts,
  weak,
  picks,
  dense,
}: TableProps & { kind: 'solved' | 'none'; rows: readonly WorkRow[]; everything: boolean; open: boolean; onToggle: () => void; testId: string }) {
  const rowPicks = kind === 'solved' ? rows.map((r) => validPick(r, weak)?.setting ?? null) : [];
  const keys = new Set(rowPicks.map((p) => (p ? settingKey(p) : '')));
  const same = kind === 'solved' && keys.size === 1 && rowPicks[0] ? rowPicks[0] : null;
  const sameCost = (() => {
    if (!same) return null;
    const sameKey = settingKey(same);
    const taskIds = new Set(rows.flatMap((r) => r.tasks.map((t) => t.caseId)));
    const scored = view.trials.filter((t) => settingKey(t) === sameKey && taskIds.has(t.caseId) && isScoredTrial(t));
    const solvedCount = scored.filter((t) => t.status === 'passed').length;
    if (solvedCount === 0) return null;
    const total = scored.reduce((sum, t) => sum + (Number.isFinite(t.costUsd) && t.costUsd > 0 ? t.costUsd : 0), 0);
    return total / solvedCount;
  })();
  const pad = dense ? 'px-1.5' : 'px-2';
  const suffix = kind === 'solved' ? 'all solved' : 'none solved';
  const label = everything
    ? rows.length === 1
      ? 'See 1 kind of work'
      : `See all ${rows.length} kinds of work`
    : rows.length > 3
      ? `${rows.length} other kinds of work: ${suffix}`
      : `${listWork(rows.map((r) => r.jobType))}: ${suffix}`;
  return (
    <div role="row" className={cn(ROW, 'items-center py-2 @2xl:py-1.5', (!everything || open) && 'border-t border-line')}>
      <div role="rowheader" className={cn(picks ? '@2xl:[grid-column:1/-2]' : '@2xl:col-span-full')}>
        <button
          type="button"
          aria-expanded={open}
          data-testid={testId}
          onClick={onToggle}
          className={cn('group flex min-h-10 w-full items-center gap-1.5 rounded-lg text-left font-medium text-mid transition-colors hover:bg-row-hover', pad)}
        >
          <span className="min-w-0">{label}</span>
          <Chevron open={open} />
        </button>
      </div>
      {picks ? (
        <div role="cell" className={cn('min-w-0', pad, same ? 'flex min-h-10 items-center justify-between gap-3 @2xl:min-h-0 @2xl:justify-start' : 'hidden @2xl:block')}>
          {same ? (
            <>
              <span className="shrink-0 whitespace-nowrap text-mid @2xl:hidden">Best pick</span>
              <PickPill
                view={view}
                setting={same}
                costUsd={sameCost}
                costText={sameCost != null ? formatPickUsd(sameCost, peerCosts) : undefined}
              />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronDown
      aria-hidden="true"
      strokeWidth={1.75}
      className={cn('ml-auto size-4 shrink-0 text-muted transition-transform duration-150 @2xl:ml-0', open && 'rotate-180')}
    />
  );
}

/** The tries of one setting. A click opens the attempts. */
function Tries({
  view,
  setting,
  tries,
  text,
  cappedCount = 0,
  what,
  ruledOut,
  why,
  dense,
  pipWidth,
  onOpen,
}: {
  view: EvalView;
  setting: EvalSetting;
  tries: readonly boolean[];
  text: string;
  cappedCount?: number;
  what: string;
  ruledOut: boolean;
  why?: string;
  dense: boolean;
  pipWidth: number;
  onOpen?: () => void;
}) {
  const cappedText = cappedCount === 1 ? BUDGET_CAPPED_STATE.label : budgetCappedLabel(cappedCount);
  const summary = text
    ? `${text} solved${cappedCount > 0 ? `, ${budgetCappedLabel(cappedCount)}` : ''}`
    : cappedCount > 0
      ? cappedText
      : 'Not run';
  const content = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-mid @2xl:hidden">
        <ModelDot color={ruledOut ? 'var(--subtle)' : view.models.shadeOf(setting)} className="size-2" />
        <span className={cn('truncate', ruledOut && 'text-muted line-through decoration-muted/60')}>
          {view.models.labelOf(setting)}
        </span>
        {ruledOut ? <span className="shrink-0 text-caption text-muted">Ruled out</span> : null}
      </span>
      {text ? (
        <>
          <Pips tries={tries} width={pipWidth} />
          <span className="font-mono-tabular whitespace-nowrap text-muted">{text}</span>
          {cappedCount > 0 ? (
            <span className="font-mono-tabular whitespace-nowrap text-caption text-warn" title={BUDGET_CAPPED_STATE.note}>
              {budgetCappedLabel(cappedCount)}
            </span>
          ) : null}
        </>
      ) : cappedCount > 0 ? (
        <Chip tone={BUDGET_CAPPED_STATE.tone} title={BUDGET_CAPPED_STATE.note}>
          {cappedText}
        </Chip>
      ) : (
        <span className="text-muted">Not run</span>
      )}
    </>
  );
  const box = cn(
    'flex min-h-9 w-full min-w-0 items-center rounded-lg @2xl:min-h-10',
    dense ? 'gap-1.5 px-1.5' : 'gap-2.5 px-2',
    ruledOut && 'opacity-55',
  );
  return (
    <div role="cell" className="min-w-0">
      {onOpen ? (
        <button
          type="button"
          title={why}
          aria-label={`${view.names.say(setting)}, ${what}: ${summary}${ruledOut ? ', ruled out by a safety check' : ''}. See the attempts`}
          onClick={onOpen}
          className={cn(box, 'text-left transition-colors hover:bg-row-hover')}
        >
          {content}
        </button>
      ) : (
        <div title={why} className={box}>{content}</div>
      )}
    </div>
  );
}

function Pick({
  view,
  row,
  weak,
  visibleKeys,
  peerCosts,
  dense,
}: {
  view: EvalView;
  row: WorkRow;
  weak: boolean;
  visibleKeys: ReadonlySet<string>;
  peerCosts: readonly number[];
  dense: boolean;
}) {
  const chosen = validPick(row, weak);
  const anyScored = row.cells.some((c) => c.attempts > 0);
  const nobody = anyScored && row.cells.every((c) => c.solved === 0);
  const hidden = chosen !== null && !visibleKeys.has(settingKey(chosen.setting));
  return (
    <div role="cell" className={cn('flex min-h-10 min-w-0 items-center justify-between gap-3 @2xl:min-h-0 @2xl:justify-start', dense ? 'px-1.5' : 'px-2')}>
      <span className="shrink-0 whitespace-nowrap text-mid @2xl:hidden">Best pick</span>
      {chosen ? (
        <PickPill
          view={view}
          setting={chosen.setting}
          score={hidden ? `${chosen.cell.solved} of ${chosen.cell.attempts}` : undefined}
          costUsd={chosen.cell.costPerSolvedUsd}
          costText={chosen.cell.costPerSolvedUsd != null ? formatPickUsd(chosen.cell.costPerSolvedUsd, peerCosts) : undefined}
        />
      ) : (
        <span className="whitespace-nowrap text-muted">
          {!anyScored ? 'No scored attempts' : nobody ? 'Nobody solved it' : row.pick ? 'No clear pick' : 'Too few tries'}
        </span>
      )}
    </div>
  );
}

function PickPill({
  view,
  setting,
  score,
  costUsd,
  costText,
}: {
  view: EvalView;
  setting: EvalSetting;
  /** Shown when the picked setting is not among the visible columns. */
  score?: string;
  costUsd?: number | null;
  costText?: string;
}) {
  const effort = effortText(setting.effort);
  const label = `${view.models.shortOf(setting.modelId)}${effort ? ` · ${effort}` : ''}`;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-accent-border bg-accent-subtle py-1 pr-2.5 pl-2 font-semibold text-ink">
      <ModelDot color={view.models.shadeOf(setting)} className="size-2.5" />
      <span title={label} className="min-w-0 truncate">
        {label}
      </span>
      {score ? (
        <span
          title={`Solved ${score.replace('/', ' of ')} tries (column not shown)`}
          className="shrink-0 font-mono-tabular font-medium whitespace-nowrap text-mid"
        >
          {score}
        </span>
      ) : null}
      {costUsd != null ? (
        <span
          title={
            formatUsdSubtitle(costUsd)
              ? `${usd(costUsd)} (${formatUsdSubtitle(costUsd)}) per solved task`
              : `${usd(costUsd)} per solved task`
          }
          className="shrink-0 font-mono-tabular font-medium whitespace-nowrap text-muted"
        >
          {costText ?? usd(costUsd)}
        </span>
      ) : null}
    </span>
  );
}
