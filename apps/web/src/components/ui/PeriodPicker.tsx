import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CalendarDays, Check, ChevronDown } from 'lucide-react';
import type { UsageTimeRange } from '@agy/shared';
import { cn } from '../../utils/cn';
import { Popover } from './Popover';

export interface PeriodOption {
  id: string;
  label: string;
}

const optionClass =
  'flex min-h-10 items-center justify-between gap-2 rounded-lg px-2.5 text-left text-small transition-colors focus:outline-none focus-visible:bg-well focus-visible:outline-none sm:min-h-8';

const YMD_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DAY_MS = 86_400_000;

function todayIsoYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

function offsetIsoYmd(daysAgo: number): string {
  const dt = new Date(Date.now() - daysAgo * DAY_MS);
  return dt.toISOString().slice(0, 10);
}

export function validateCustomDateRange(from: string, to: string): string | null {
  if (!YMD_RE.test(from) || !YMD_RE.test(to)) {
    return 'Select both a start and end date.';
  }
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return 'Enter valid calendar dates.';
  }
  if (fromMs > toMs) {
    return 'Start date must be on or before end date.';
  }
  if ((toMs - fromMs) / DAY_MS > 365) {
    return 'Custom ranges can span up to 365 days.';
  }
  return null;
}

/** Chooses a rolling range, a past month, or an optional custom date range. Arrow keys move in all four directions. */
export function PeriodPicker({
  value,
  label,
  ranges,
  months,
  onChange,
  align = 'left',
  allowCustomRange = false,
  customFrom = null,
  customTo = null,
  onCustomRangeApply,
}: {
  /** A range id, `'custom'`, or `YYYY-MM`. */
  value: string;
  /** What the button says. */
  label: string;
  ranges: ReadonlyArray<{ id: UsageTimeRange; label: string }>;
  /** Past months, latest first, as `YYYY-MM`. */
  months: readonly string[];
  onChange: (id: string) => void;
  align?: 'left' | 'right';
  /** Show the custom date-range picker inside the popover (`scope="all"` pages). */
  allowCustomRange?: boolean;
  /** Active custom start date (`YYYY-MM-DD`). */
  customFrom?: string | null;
  /** Active custom end date (`YYYY-MM-DD`). */
  customTo?: string | null;
  /** Called when the user applies a validated custom date range. */
  onCustomRangeApply?: (from: string, to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState(() => customFrom ?? offsetIsoYmd(13));
  const [draftTo, setDraftTo] = useState(() => customTo ?? todayIsoYmd());
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const fromId = useId();
  const toId = useId();

  useEffect(() => {
    if (!open) return;
    setDraftFrom(customFrom ?? offsetIsoYmd(13));
    setDraftTo(customTo ?? todayIsoYmd());
    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      (
        panel?.querySelector<HTMLElement>('[aria-selected="true"]') ??
        panel?.querySelector<HTMLElement>('[role="option"]')
      )?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, customFrom, customTo]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    if (target?.tagName === 'INPUT' || target?.closest('[data-custom-range]')) return;
    const options = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    const from = options.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    if (e.key === 'Home') next = options[0];
    else if (e.key === 'End') next = options[options.length - 1];
    else if (/^Arrow/.test(e.key) && from >= 0) {
      const at = options[from].getBoundingClientRect();
      const across = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
      const sign = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
      let best = Infinity;
      for (const option of options) {
        const box = option.getBoundingClientRect();
        const along = sign * (across ? box.left - at.left : box.top - at.top);
        if (along < 4) continue;
        const aside = Math.abs(across ? box.top - at.top : box.left - at.left);
        const distance = along + aside * 3;
        if (distance < best) {
          best = distance;
          next = option;
        }
      }
    } else return;
    e.preventDefault();
    next?.focus();
  }

  const years = [...new Set(months.map((m) => m.slice(0, 4)))];
  const choose = (id: string) => {
    close(true);
    if (id !== value) onChange(id);
  };

  const showCustom = Boolean(allowCustomRange && onCustomRangeApply);
  const customError = showCustom ? validateCustomDateRange(draftFrom, draftTo) : null;
  const maxDate = todayIsoYmd();

  function handleApplyCustom(e: FormEvent) {
    e.preventDefault();
    if (!onCustomRangeApply || customError) return;
    close(true);
    onCustomRangeApply(draftFrom, draftTo);
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="period-select"
        data-value={value}
        aria-label={`Period: ${label}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="ledger-btn-secondary"
      >
        <CalendarDays className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
        {label}
        <ChevronDown
          className={cn('size-3.5 shrink-0 text-muted transition-transform duration-200', open && 'rotate-180')}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <Popover
          anchor={buttonRef}
          panelRef={panelRef}
          align={align}
          onClose={close}
          className={cn('p-2', showCustom ? 'w-[288px]' : 'w-[272px]')}
        >
          <div role="listbox" aria-label="Period" onKeyDown={onKeyDown}>
            <div role="group" aria-label="Ranges" className={cn('grid gap-0.5', ranges.length > 1 && 'grid-cols-2')}>
              {ranges.map((r) => {
                const selected = r.id === value;
                return (
                  <button
                    key={r.id}
                    type="button"
                    role="option"
                    data-value={r.id}
                    tabIndex={-1}
                    aria-selected={selected}
                    onClick={() => choose(r.id)}
                    className={cn(optionClass, selected ? 'bg-accent-subtle font-semibold text-plot' : 'text-ink hover:bg-well')}
                  >
                    {r.label}
                    {selected ? <Check className="size-3.5" strokeWidth={2} aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
            {years.map((year) => (
              <div key={year} role="group" aria-label={year} className="mt-2 border-t border-line pt-2">
                <p className="px-2.5 pb-1 text-caption font-medium text-muted">{year}</p>
                <div className="grid grid-cols-4 gap-0.5">
                  {months
                    .filter((m) => m.startsWith(year))
                    .reverse()
                    .map((m) => {
                      const selected = m === value;
                      const date = new Date(`${m}-01T00:00:00Z`);
                      return (
                        <button
                          key={m}
                          type="button"
                          role="option"
                          data-value={m}
                          tabIndex={-1}
                          aria-selected={selected}
                          aria-label={date.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}
                          onClick={() => choose(m)}
                          className={cn(
                            optionClass,
                            'justify-center px-1',
                            selected ? 'bg-accent-subtle font-semibold text-plot' : 'text-ink hover:bg-well',
                          )}
                        >
                          {date.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}
                        </button>
                      );
                    })}
                </div>
              </div>
            ))}
          </div>

          {showCustom ? (
            <form
              data-custom-range=""
              onSubmit={handleApplyCustom}
              className="mt-2 border-t border-line px-1.5 pt-2.5 pb-1"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-caption font-semibold text-mid">Custom range</span>
                {value === 'custom' ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-caption font-medium text-plot">
                    <Check className="size-3" strokeWidth={2} aria-hidden="true" />
                    Active
                  </span>
                ) : null}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="min-w-0">
                  <label htmlFor={fromId} className="ledger-label">
                    From
                  </label>
                  <input
                    id={fromId}
                    type="date"
                    data-testid="period-custom-from"
                    value={draftFrom}
                    max={draftTo || maxDate}
                    onChange={(e) => setDraftFrom(e.target.value)}
                    className="ledger-input font-mono-tabular px-2 text-caption"
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor={toId} className="ledger-label">
                    To
                  </label>
                  <input
                    id={toId}
                    type="date"
                    data-testid="period-custom-to"
                    value={draftTo}
                    min={draftFrom || undefined}
                    max={maxDate}
                    onChange={(e) => setDraftTo(e.target.value)}
                    className="ledger-input font-mono-tabular px-2 text-caption"
                  />
                </div>
              </div>
              {customError ? (
                <p role="alert" className="mt-1.5 text-caption text-bad">
                  {customError}
                </p>
              ) : null}
              <button
                type="submit"
                data-testid="period-custom-apply"
                disabled={Boolean(customError)}
                className="ledger-btn-primary ledger-btn-sm mt-2.5 w-full"
              >
                Apply custom range
              </button>
            </form>
          ) : null}
        </Popover>
      ) : null}
    </>
  );
}
