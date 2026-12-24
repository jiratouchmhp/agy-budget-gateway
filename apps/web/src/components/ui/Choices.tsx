import { useRef, type KeyboardEvent } from 'react';
import { Check, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Chip, IconTile } from './Chip';

export interface Choice<T extends string> {
  id: T;
  label: string;
  /** One short line. */
  detail: string;
  icon: LucideIcon;
  /** For the one we recommend. */
  badge?: string;
  /** Why it cannot be chosen. The choice is switched off while this is set. */
  unavailable?: string | null;
  unavailableTestId?: string;
  testId?: string;
}

/** One choice out of a few, each with an icon and one line. Arrow keys move between them. */
export function Choices<T extends string>({
  label,
  options,
  value,
  onChange,
  columns = 2,
}: {
  label: string;
  options: ReadonlyArray<Choice<T>>;
  value: T | null;
  onChange: (id: T) => void;
  columns?: 2 | 3;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const open = options.flatMap((o, i) => (o.unavailable ? [] : [i]));
  const current = options.findIndex((o) => o.id === value && !o.unavailable);
  const tabStop = current >= 0 ? current : open[0];

  function onKeyDown(e: KeyboardEvent, index: number) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || open.length < 2) return;
    e.preventDefault();
    const next = open[(open.indexOf(index) + step + open.length) % open.length];
    buttons.current[next]?.focus();
    onChange(options[next].id);
  }

  return (
    <div role="radiogroup" aria-label={label} className={cn('grid grid-cols-1 gap-3 sm:grid-cols-2', columns === 3 && 'xl:grid-cols-3')}>
      {options.map((o, i) => {
        const selected = o.id === value;
        const off = Boolean(o.unavailable);
        return (
          <button
            key={o.id}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            type="button"
            role="radio"
            id={o.testId}
            data-testid={o.testId}
            aria-checked={selected}
            disabled={off}
            tabIndex={i === tabStop ? 0 : -1}
            onClick={() => onChange(o.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              'relative flex items-start gap-3 rounded-xl border p-3.5 pr-10 text-left transition-[background-color,border-color,box-shadow] duration-200',
              off
                ? 'cursor-not-allowed border-dashed border-line-strong bg-well/50'
                : selected
                  ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]'
                  : 'border-line bg-card hover:border-line-strong hover:bg-row-hover hover:shadow-[var(--elevation-card)]',
            )}
          >
            <IconTile icon={o.icon} tone={selected && !off ? 'blue' : 'plain'} className={cn('transition-colors', selected && !off && 'bg-card!')} />
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={cn('text-body font-semibold', off ? 'text-mid' : 'text-ink')}>{o.label}</span>
                {o.badge && !off ? <Chip tone="good">{o.badge}</Chip> : null}
              </span>
              <span className="mt-0.5 block text-small text-mid">{o.detail}</span>
              {o.unavailable ? (
                <span data-testid={o.unavailableTestId} className="mt-1.5 block text-caption font-medium text-warn">
                  {o.unavailable}
                </span>
              ) : null}
            </span>
            <span
              aria-hidden="true"
              className={cn(
                'absolute top-3.5 right-3.5 grid size-[18px] place-items-center rounded-full border transition-colors duration-200',
                selected ? 'border-plot-fill bg-plot-fill text-white' : 'border-line-strong bg-card',
                off && 'opacity-50',
              )}
            >
              {selected ? <Check className="anim-pop size-3" strokeWidth={3} /> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
