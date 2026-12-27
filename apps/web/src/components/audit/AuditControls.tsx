import type { ReactNode } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Segmented } from '../ui/KpiTabs';
import { AUDIT_TIME_RANGES, longDay } from './auditUtils';
import { useUnitOptions, type AuditFilters } from './useAuditFilters';

/** The row above the cards: the period, and what can be done with the whole list. */
export function AuditTopRow({ filters, children }: { filters?: AuditFilters; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      {filters ? <Segmented label="Time range" options={AUDIT_TIME_RANGES} value={filters.range} onChange={filters.setRange} /> : null}
      {children}
    </div>
  );
}

export function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} disabled={loading} className="ledger-btn-secondary">
      <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
      Refresh
    </button>
  );
}

export function FilterSelect({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: string;
  /** The first one stands for "all" and has an empty value. */
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (next: string | undefined) => void;
  className?: string;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value || undefined)}
      className={cn(
        'h-10 rounded-[9px] border bg-card px-2.5 text-small text-ink transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 sm:h-9',
        value ? 'border-plot/60 font-medium' : 'border-line',
        className ?? 'max-w-full',
      )}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function UnitFilter({ filters }: { filters: AuditFilters }) {
  const units = useUnitOptions();
  if (units.length === 0) return null;
  return (
    <FilterSelect
      label="Filter by business unit"
      value={filters.unitId}
      options={[{ value: '', label: 'All units' }, ...units]}
      onChange={(id) => filters.set(id ? { scopeType: 'bu', scopeId: id } : { scopeType: undefined, scopeId: undefined })}
      className="max-w-[132px] truncate"
    />
  );
}

/** Custom From / To date inputs shared across all four Audit views. */
export function DateRangeInputs({
  fromDate,
  toDate,
  onFromChange,
  onToChange,
  onClear,
  testIdPrefix,
  itemName = 'records',
}: {
  fromDate: string;
  toDate: string;
  onFromChange: (next: string) => void;
  onToChange: (next: string) => void;
  onClear: () => void;
  testIdPrefix: string;
  itemName?: string;
}) {
  return (
    <div className="inline-flex shrink-0 flex-nowrap items-center gap-2">
      <label className="inline-flex shrink-0 items-center gap-1.5 text-caption text-mid">
        <span>From</span>
        <input
          type="date"
          aria-label={`Filter ${itemName} from date`}
          data-testid={`${testIdPrefix}-from-date`}
          value={fromDate}
          onChange={(e) => onFromChange(e.target.value)}
          className="ledger-input h-9 w-[130px] px-2 font-mono-tabular text-small"
        />
      </label>
      <label className="inline-flex shrink-0 items-center gap-1.5 text-caption text-mid">
        <span>To</span>
        <input
          type="date"
          aria-label={`Filter ${itemName} to date`}
          data-testid={`${testIdPrefix}-to-date`}
          value={toDate}
          onChange={(e) => onToChange(e.target.value)}
          className="ledger-input h-9 w-[130px] px-2 font-mono-tabular text-small"
        />
      </label>
      {fromDate || toDate ? (
        <button
          type="button"
          data-testid={`${testIdPrefix}-clear-dates`}
          onClick={onClear}
          className="ledger-btn-secondary ledger-btn-sm shrink-0"
        >
          Clear dates
        </button>
      ) : null}
    </div>
  );
}

/** Filters of a list, inside its card, or `bare` above several cards. Shows the chosen day and a way to clear everything. */
export function FilterRow({ filters, bare, children }: { filters: AuditFilters; bare?: boolean; children: ReactNode }) {
  return (
    <div className={cn('flex flex-wrap items-center gap-2', !bare && 'px-[18px] pb-3.5')}>
      {children}
      {filters.day ? (
        <button
          type="button"
          onClick={() => filters.setDay(null)}
          aria-label={`Show all days instead of ${longDay(filters.day)}`}
          className="anim-pop inline-flex h-10 items-center gap-1.5 rounded-[9px] bg-accent-subtle px-3 text-small font-medium text-plot transition-colors hover:bg-plot/15 sm:h-9"
        >
          {longDay(filters.day)}
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
      {filters.hasFilters ? (
        <button type="button" onClick={() => filters.clear()} className="ledger-btn-secondary">
          Clear filters
        </button>
      ) : null}
    </div>
  );
}
