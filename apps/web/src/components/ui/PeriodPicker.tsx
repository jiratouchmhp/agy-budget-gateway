import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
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

/** Chooses a rolling range or a past month. Arrow keys move in all four directions. */
export function PeriodPicker({
  value,
  label,
  ranges,
  months,
  onChange,
  align = 'left',
}: {
  /** A range id, or `YYYY-MM`. */
  value: string;
  /** What the button says. */
  label: string;
  ranges: ReadonlyArray<{ id: UsageTimeRange; label: string }>;
  /** Past months, latest first, as `YYYY-MM`. */
  months: readonly string[];
  onChange: (id: string) => void;
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      (panel?.querySelector<HTMLElement>('[aria-selected="true"]') ?? panel?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent) {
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
        <Popover anchor={buttonRef} panelRef={panelRef} align={align} onClose={close} className="w-[272px] p-2">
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
        </Popover>
      ) : null}
    </>
  );
}
