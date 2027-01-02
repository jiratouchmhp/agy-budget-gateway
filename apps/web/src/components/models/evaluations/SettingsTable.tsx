import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { EVAL_CHECK_LABELS, settingKey, type EvalSetting, type SettingResult } from '@agy/shared';
import { useDisplayCurrency } from '../../../session';
import { cn } from '../../../utils/cn';
import { formatUsdSubtitle } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { Table, Th } from '../../ui/Table';
import {
  BUDGET_CAPPED_STATE,
  budgetCappedLabel,
  budgetCappedOf,
  duration,
  isSolePick,
  percent,
  steps,
  totalBudgetCapped,
  usd,
  type EvalView,
} from './evalModel';
import { ModelDot, fullSetting } from './parts';

interface Column {
  id: string;
  head: string;
  /** Hover text. The page itself does not explain columns. */
  what?: string;
  value: (r: SettingResult) => number | null;
  show: (r: SettingResult) => ReactNode;
  /** Small numbers are the good ones, so the first click puts them on top. */
  low?: boolean;
}

function columnsFor(view: EvalView): Column[] {
  const some = (test: (r: SettingResult) => boolean) => view.results.some(test);
  const hasCrashes = some((r) => r.crashed > 0);
  const hasCapped = some((r) => budgetCappedOf(r) > 0);
  const perSolvedNote =
    hasCrashes && hasCapped
      ? 'What one solved task costs across finished attempts. Spend on crashed and stopped-at-limit attempts is left out.'
      : hasCrashes
        ? 'What one solved task costs across finished attempts. Spend on crashed attempts is left out.'
        : hasCapped
          ? 'What one solved task costs across finished attempts. Spend on attempts stopped at the limit is left out.'
          : 'What one solved task costs, with the money spent on failed attempts included.';
  return [
    {
      id: 'solved',
      head: 'Solved',
      value: (r) => r.solveRate,
      show: (r) => (
        <>
          <span className="font-semibold">{percent(r.solveRate)}</span>{' '}
          <span className="text-muted">
            {r.solved} of {r.attempts}
          </span>
        </>
      ),
    },
    ...(hasCapped
      ? [
          {
            id: 'budgetCapped',
            head: BUDGET_CAPPED_STATE.label,
            what: 'Attempts stopped by the per-attempt spend cap. Kept apart from not solved.',
            value: (r: SettingResult) => budgetCappedOf(r),
            show: (r: SettingResult) => {
              const capped = budgetCappedOf(r);
              return capped > 0 ? (
                <Chip tone="warn" title={BUDGET_CAPPED_STATE.note}>
                  {budgetCappedLabel(capped)}
                </Chip>
              ) : (
                <span className="text-muted">None</span>
              );
            },
            low: true,
          },
        ]
      : []),
    ...(hasCrashes
      ? [{ id: 'crashed', head: 'Crashed', what: 'Attempts that ended without a result. They are not counted.', value: (r: SettingResult) => r.crashed, show: (r: SettingResult) => r.crashed || 'None', low: true }]
      : []),
    {
      id: 'range',
      head: 'Likely range',
      what: 'With many more tasks, the score would most likely be in here.',
      value: (r) => r.range[0],
      show: (r) => `${percent(r.range[0])} to ${percent(r.range[1])}`,
    },
    ...(some((r) => r.everyTry !== null)
      ? [
          {
            id: 'every',
            head: 'Solved on every try',
            what: 'Tasks it solved each time, out of the tasks where every try finished.',
            value: (r: SettingResult) => (r.everyTry ? r.everyTry.solved / r.everyTry.tasks : null),
            show: (r: SettingResult) => (r.everyTry ? `${r.everyTry.solved} of ${r.everyTry.tasks}` : '—'),
          },
        ]
      : []),
    {
      id: 'perSolved',
      head: 'Cost per solved task',
      what: perSolvedNote,
      value: (r) => r.costPerSolvedUsd,
      show: (r) => (
        <span className="font-semibold" title={formatUsdSubtitle(r.costPerSolvedUsd) ?? undefined}>
          {usd(r.costPerSolvedUsd)}
        </span>
      ),
      low: true,
    },
    {
      id: 'cost',
      head: 'Typical cost',
      what: 'Half of the attempts cost less than this.',
      value: (r) => r.costUsd.typical,
      show: (r) => <span title={formatUsdSubtitle(r.costUsd.typical) ?? undefined}>{usd(r.costUsd.typical)}</span>,
      low: true,
    },
    {
      id: 'costHigh',
      head: 'High cost',
      what: 'Only 1 in 20 attempts cost more than this.',
      value: (r) => r.costUsd.high,
      show: (r) => <span title={formatUsdSubtitle(r.costUsd.high) ?? undefined}>{usd(r.costUsd.high)}</span>,
      low: true,
    },
    { id: 'time', head: 'Typical time', what: 'Half of the attempts were faster than this.', value: (r) => r.timeMs.typical, show: (r) => duration(r.timeMs.typical), low: true },
    { id: 'timeHigh', head: 'High time', what: 'Only 1 in 20 attempts took longer than this.', value: (r) => r.timeMs.high, show: (r) => duration(r.timeMs.high), low: true },
    { id: 'cached', head: 'Cached input', what: 'Share of the input that came from the cache, which costs less.', value: (r) => r.cachedShare, show: (r) => percent(r.cachedShare) },
    { id: 'thinking', head: 'Thinking', what: 'Share of the written tokens that went into thinking.', value: (r) => r.thinkingShare, show: (r) => percent(r.thinkingShare), low: true },
    { id: 'steps', head: 'Steps', what: 'Steps the agent took for one task, on average.', value: (r) => r.stepsPerTask, show: (r) => steps(r.stepsPerTask), low: true },
  ];
}

/** Everything that was measured, for every setting. Closed at first. */
export function SettingsTable({
  view,
  onOpen,
  startOpen = false,
}: {
  view: EvalView;
  onOpen: (setting: EvalSetting) => void;
  startOpen?: boolean;
}) {
  useDisplayCurrency();
  const [open, setOpen] = useState(startOpen);
  const [sort, setSort] = useState<{ id: string; up: boolean } | null>(null);
  const [moreRight, setMoreRight] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const panel = useId();
  const columns = columnsFor(view);
  const by = sort && columns.find((c) => c.id === sort.id);
  const rows = by
    ? [...view.results].sort((a, b) => {
        const [x, y] = [by.value(a), by.value(b)];
        const aMissing = x === null || (a.attempts === 0 && by.id !== 'budgetCapped');
        const bMissing = y === null || (b.attempts === 0 && by.id !== 'budgetCapped');
        // A setting without this number stays at the end, whichever way the column is sorted.
        if (aMissing || bMissing) return Number(aMissing) - Number(bMissing);
        return sort!.up ? x - y : y - x;
      })
    : view.results;
  const totalCapped = totalBudgetCapped(view.results);

  useEffect(() => {
    if (!open) return setMoreRight(false);
    const root = wrap.current;
    const scroller = root?.querySelector<HTMLElement>('.overflow-x-auto, [role="region"]');
    if (!root || !scroller) return;
    const update = () => setMoreRight(scroller.scrollWidth - scroller.scrollLeft - scroller.clientWidth > 2);
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    const watcher = new ResizeObserver(update);
    watcher.observe(root);
    watcher.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', update);
      watcher.disconnect();
    };
  }, [open, columns.length, rows.length]);

  return (
    <Card flush label="All numbers" testId="eval-settings">
      <h2>
        <button
          type="button"
          data-testid="eval-settings-toggle"
          aria-expanded={open}
          aria-controls={panel}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            'flex w-full items-center justify-between gap-3 px-[18px] py-3.5 text-left text-body font-semibold text-secondary-ink transition-colors hover:bg-well/50 focus-visible:-outline-offset-2',
            open ? 'rounded-t-[15px]' : 'rounded-[15px]',
          )}
        >
          <span className="flex flex-wrap items-center gap-2">
            <span>All numbers</span>
            {totalCapped > 0 ? (
              <Chip tone="warn" title={BUDGET_CAPPED_STATE.note}>
                {budgetCappedLabel(totalCapped)}
              </Chip>
            ) : null}
          </span>
          <span className="flex items-center gap-2.5">
            {open && moreRight ? <span className="text-caption font-normal text-muted">Scroll for more columns</span> : null}
            <ChevronDown aria-hidden="true" className={cn('size-4 text-muted transition-transform duration-200', open && 'rotate-180')} />
          </span>
        </button>
      </h2>
      <div id={panel} ref={wrap} hidden={!open} className="relative overflow-hidden rounded-b-[15px]">
        {open ? (
          <Table bare label="All numbers for each setting" minWidth={1180} testId="eval-settings-table">
            <thead>
              <tr>
                <Th className="sticky left-0 z-[3]">Setting</Th>
                {columns.map((c) => (
                  <Th
                    key={c.id}
                    align="right"
                    title={c.what}
                    sorted={sort?.id === c.id ? (sort.up ? 'asc' : 'desc') : null}
                    onSort={() => setSort((was) => (was?.id === c.id ? { id: c.id, up: !was.up } : { id: c.id, up: Boolean(c.low) }))}
                  >
                    {c.head}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const best = isSolePick(view, r);
                const out = r.ruledOutBy.length > 0;
                const capped = budgetCappedOf(r);
                const roleHint = best ? (view.answer.qualityTied && view.answer.pickedForCost ? ', lower cost' : ', recommended') : '';
                return (
                  <tr
                    key={settingKey(r.setting)}
                    data-testid={`eval-row-${settingKey(r.setting)}`}
                    data-selected={best || undefined}
                    onClick={() => onOpen(r.setting)}
                    className={cn('group cursor-pointer font-mono-tabular whitespace-nowrap', out ? 'text-muted' : 'text-ink')}
                  >
                    <td className={cn('sticky left-0 z-[1] transition-colors', best ? 'bg-[color-mix(in_srgb,var(--plot-fill)_8%,var(--card))]' : 'bg-card group-hover:bg-row-hover')}>
                      <span className="flex items-center gap-2">
                        <ModelDot color={out ? 'var(--subtle)' : view.models.shadeOf(r.setting)} />
                        <button
                          type="button"
                          aria-label={`${fullSetting(r)}${roleHint}. See its attempts`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpen(r.setting);
                          }}
                          className="rounded font-semibold hover:underline"
                        >
                          {view.models.labelOf(r.setting)}
                        </button>
                        {out ? (
                          <Chip tone="bad" title={r.ruledOutBy.map((id) => EVAL_CHECK_LABELS[id]).join(', ')}>
                            Ruled out
                          </Chip>
                        ) : null}
                      </span>
                    </td>
                    {r.attempts === 0 ? (
                      <td colSpan={columns.length} className="text-muted">
                        {capped > 0 ? (
                          <span className="inline-flex items-center gap-2">
                            <Chip tone="warn" title={BUDGET_CAPPED_STATE.note}>
                              {BUDGET_CAPPED_STATE.label}
                            </Chip>
                            <span>{budgetCappedLabel(capped)}</span>
                          </span>
                        ) : (
                          'No finished attempts'
                        )}
                      </td>
                    ) : (
                      columns.map((c) => (
                        <td key={c.id} className="text-right">
                          {c.show(r)}
                        </td>
                      ))
                    )}
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ) : null}
        {open && moreRight ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-[4] w-10 bg-gradient-to-l from-card to-transparent"
          />
        ) : null}
      </div>
    </Card>
  );
}
