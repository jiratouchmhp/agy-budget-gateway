import type { ReactNode } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { cn } from '../../utils/cn';
export { SearchBox } from './SearchBox';

export interface FilterBarProps {
  children: ReactNode;
  /** Optional right-aligned actions slot (refresh, export, clear filters, summary count). */
  actions?: ReactNode;
  className?: string;
  testId?: string;
}

/** Unified horizontal toolbar for search boxes, filter selects, and compact actions. */
export function FilterBar({ children, actions, className, testId }: FilterBarProps) {
  if (!actions) {
    return (
      <div
        data-testid={testId}
        className={cn('flex flex-wrap items-center gap-2.5', className)}
      >
        {children}
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      className={cn('flex flex-wrap items-center justify-between gap-2.5', className)}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
        {children}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {actions}
      </div>
    </div>
  );
}

export type FilterSelectOption =
  | { value: string; label: string; disabled?: boolean }
  | { id: string; label: string; disabled?: boolean };

export interface FilterSelectProps {
  label: string;
  value: string;
  onChange: (next: string) => void;
  options: ReadonlyArray<FilterSelectOption>;
  /** Optional leading option representing the unset / "all" filter mapped to `defaultValue`. */
  allLabel?: string;
  /** Value treated as neutral (defaults to `""`). Any other value shows the active border and tint. */
  defaultValue?: string;
  /** Explicit override for active highlight styling. */
  active?: boolean;
  disabled?: boolean;
  id?: string;
  testId?: string;
  className?: string;
  selectClassName?: string;
}

/** Consistent select control with a custom chevron and active-filter ring. */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
  allLabel,
  defaultValue = '',
  active,
  disabled = false,
  id,
  testId,
  className,
  selectClassName,
}: FilterSelectProps) {
  const isActive = active ?? value !== defaultValue;

  return (
    <div className={cn('relative inline-flex max-w-full items-center', className)}>
      <select
        id={id}
        data-testid={testId}
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        style={{ backgroundImage: 'none' }}
        className={cn(
          'h-10 w-full max-w-full appearance-none rounded-[9px] border py-1 pr-8 pl-2.5 text-small text-ink shadow-[var(--elevation-button)] transition-[border-color,background-color,box-shadow] hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/30 disabled:cursor-not-allowed disabled:bg-well disabled:text-muted sm:h-9',
          isActive
            ? 'border-plot/60 bg-accent-subtle/30 font-medium text-secondary-ink'
            : 'border-line bg-card font-normal',
          selectClassName,
        )}
      >
        {allLabel ? <option value={defaultValue}>{allLabel}</option> : null}
        {options.map((opt) => {
          const optValue = 'value' in opt ? opt.value : opt.id;
          return (
            <option key={optValue} value={optValue} disabled={opt.disabled}>
              {opt.label}
            </option>
          );
        })}
      </select>
      <ChevronDown
        className={cn(
          'pointer-events-none absolute right-2.5 size-3.5 transition-colors',
          isActive ? 'text-plot' : 'text-muted',
        )}
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </div>
  );
}

export interface RefreshButtonProps {
  loading?: boolean;
  disabled?: boolean;
  onClick: () => void;
  label?: string;
  compact?: boolean;
  id?: string;
  testId?: string;
  className?: string;
}

/** Compact refresh action button with a spinning icon while data loads. */
export function RefreshButton({
  loading = false,
  disabled = false,
  onClick,
  label = 'Refresh',
  compact = false,
  id,
  testId,
  className,
}: RefreshButtonProps) {
  return (
    <button
      type="button"
      id={id}
      data-testid={testId}
      onClick={onClick}
      disabled={disabled || loading}
      aria-label={compact ? label : undefined}
      title={compact ? label : undefined}
      className={cn(
        'ledger-btn-secondary h-10 sm:h-9',
        compact && 'px-2.5',
        className,
      )}
    >
      <RefreshCw
        className={cn('size-3.5 shrink-0', loading && 'animate-spin')}
        strokeWidth={1.75}
        aria-hidden="true"
      />
      {compact ? null : <span>{label}</span>}
    </button>
  );
}
