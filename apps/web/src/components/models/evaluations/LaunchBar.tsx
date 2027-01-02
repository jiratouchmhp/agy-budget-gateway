import { useId, useRef } from 'react';
import { Play } from 'lucide-react';
import { useDisplayCurrency } from '../../../session';
import { cn } from '../../../utils/cn';
import { formatDisplayCurrency, formatUsdSubtitle, pluralize } from '../../../utils/format';
import { Callout } from '../../ui/Callout';
import { CountUp } from '../../ui/CountUp';
import { usdShort } from './evalModel';
import {
  MIN_RUN_BUDGET_USD,
  costAgainstLimit,
  roughUsd,
  savingText,
  type GridModel,
  type RunEstimate,
  type Saving,
} from './launcherModel';

/** How large the run is, what it will cost, what it can prove, and the button that starts it. */
export function LaunchBar({
  models,
  attempts,
  cost,
  mostUsd,
  limit,
  onLimit,
  limitUsd,
  maxUsd,
  ways,
  onWay,
  lines,
  problem,
  starting,
  showAllowPartial = false,
  allowPartial = false,
  onAllowPartial,
  onStart,
}: {
  models: readonly GridModel[];
  attempts: number;
  cost: RunEstimate;
  /** The most this run can cost. Shown when no setting has a past price. */
  mostUsd: number;
  /** As typed. */
  limit: string;
  onLimit: (next: string) => void;
  limitUsd: number;
  maxUsd: number;
  /** What to offer when the run costs more than the limit. */
  ways: readonly Saving[];
  onWay: (way: Saving) => void;
  /** What the run can prove, and what the limit does. */
  lines: readonly string[];
  /** Why the run cannot start yet. Takes the place of `lines`. */
  problem: string | null;
  starting: boolean;
  /** True when the chosen limit does not cover the full estimated run. */
  showAllowPartial?: boolean;
  /** True when the user opted in to start and stop once the limit is reached. */
  allowPartial?: boolean;
  onAllowPartial?: (next: boolean) => void;
  onStart: () => void;
}) {
  const { currency } = useDisplayCurrency();
  const isLocalCurrency = currency !== 'USD';
  const noteId = useId();
  const partialNoteId = useId();
  const bar = useRef<HTMLDivElement>(null);
  const limitOk = limitUsd >= MIN_RUN_BUDGET_USD && limitUsd <= maxUsd;
  const hasPriced = attempts > 0 && cost.priced > 0;
  const { cost: costText, over } = costAgainstLimit(hasPriced ? cost.usd : 0, limitOk ? limitUsd : Number.POSITIVE_INFINITY);
  const prefix = cost.unpriced > 0 ? 'At least' : 'About';
  const unknown = attempts > 0 && cost.priced === 0 && cost.unpriced > 0;
  const finalCost = hasPriced
    ? `${prefix} ${costText}`
    : unknown
      ? `Up to ${roughUsd(mostUsd)}`
      : formatDisplayCurrency(0, { decimals: 0 });

  return (
    <div className="w-full space-y-3" data-testid="eval-launch-bar">
      {over ? (
        <Callout tone="warn" testId="eval-over-limit">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-ink">
              {prefix} {over} over your {usdShort(limitUsd)} limit.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {ways.map((way) => (
                <button
                  key={way.kind}
                  type="button"
                  data-testid={`eval-way-${way.kind}`}
                  onClick={() => {
                    onWay(way);
                    // The button may be gone in a moment. Keyboard users continue at the new numbers.
                    bar.current?.focus();
                  }}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  {savingText(way, models)}
                </button>
              ))}
            </div>
          </div>
        </Callout>
      ) : null}

      {showAllowPartial && onAllowPartial ? (
        <div
          data-testid="eval-allow-partial-row"
          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-line bg-card px-3 py-2 text-small text-ink"
        >
          <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-secondary-ink select-none">
            <input
              type="checkbox"
              data-testid="eval-allow-partial"
              aria-describedby={partialNoteId}
              checked={allowPartial}
              disabled={starting}
              onChange={(e) => onAllowPartial(e.target.checked)}
              className="size-4 shrink-0 rounded accent-[var(--plot-fill)]"
            />
            Run what fits
          </label>
          <span id={partialNoteId} className="text-caption text-mid">
            Starts the run and stops once the limit is reached.
          </span>
        </div>
      ) : null}

      <div
        ref={bar}
        tabIndex={-1}
        className="flex flex-wrap items-center gap-x-5 gap-y-3 focus:outline-none sm:flex-nowrap"
      >
        <div data-testid="eval-attempt-total" className="shrink-0">
          <p className="text-caption text-muted">This run</p>
          <p className={cn(FIGURE, 'text-secondary-ink')}>
            <CountUp value={attempts} format={(n) => pluralize(Math.round(n), 'attempt')} />
          </p>
        </div>
        <div data-testid="eval-cost-estimate" className="shrink-0">
          <p className="text-caption text-muted">{unknown ? 'Cost' : 'Likely cost'}</p>
          <p
            title={hasPriced ? (formatUsdSubtitle(cost.usd) ?? undefined) : undefined}
            className={cn(FIGURE, over ? 'text-bad' : 'text-secondary-ink')}
          >
            {hasPriced ? (
              <CountUp value={cost.usd} format={(n) => `${prefix} ${roughUsd(n)}`} display={finalCost} />
            ) : (
              finalCost
            )}
          </p>
        </div>
        <label
          className="block shrink-0"
          title="No new attempts start once this limit is reached. Attempts already running can finish within their own cap."
        >
          <span className="block text-caption text-muted">
            {isLocalCurrency ? 'Your limit (USD)' : 'Your limit'}
          </span>
          <span
            className={cn(
              'flex h-9 w-[78px] items-center rounded-lg border bg-card px-2 text-body font-semibold text-secondary-ink transition-[border-color,box-shadow] duration-150 sm:h-7',
              'focus-within:border-plot focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--plot)_16%,transparent)]',
              limitOk ? 'border-line-strong hover:border-subtle' : 'border-bad-fill',
            )}
          >
            <span aria-hidden="true">$</span>
            <input
              type="number"
              inputMode="decimal"
              data-testid="eval-budget-cap-input"
              aria-label="Spend limit for this run, in US dollars"
              aria-invalid={!limitOk}
              min={MIN_RUN_BUDGET_USD}
              max={maxUsd}
              step="1"
              value={limit}
              onChange={(e) => onLimit(e.target.value)}
              className="w-full min-w-0 [appearance:textfield] bg-transparent font-mono-tabular outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
          </span>
        </label>
        <p
          id={noteId}
          data-testid="eval-launch-note"
          data-problem={problem !== null}
          className={cn('min-w-0 flex-1 text-small max-sm:basis-full', problem ? 'font-medium text-ink' : 'text-mid')}
        >
          {problem ?? lines.join(' ')}
        </p>
        <button
          type="button"
          data-testid="btn-launch-eval-run"
          aria-busy={starting}
          aria-describedby={noteId}
          disabled={starting || problem !== null || (over !== null && !allowPartial)}
          onClick={onStart}
          className="ledger-btn-primary shrink-0 max-sm:w-full"
        >
          {starting ? null : <Play className="size-3.5" aria-hidden="true" />}
          {starting ? 'Starting…' : 'Start run'}
        </button>
      </div>
      <p role="status" className="sr-only">
        {`${pluralize(attempts, 'attempt')}. ${finalCost}.${over ? ` ${over} over your limit.` : ''}`}
      </p>
    </div>
  );
}

const FIGURE =
  'flex min-h-9 items-center font-mono-tabular text-lead font-semibold tracking-[-0.02em] whitespace-nowrap transition-colors sm:min-h-7 sm:text-title';
