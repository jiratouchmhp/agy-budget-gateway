import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Popover } from './Popover';

export interface SearchableOption {
  value: string;
  label: string;
  hint?: string;
  searchText?: string;
  disabled?: boolean;
}

export interface SearchableSelectProps {
  id?: string;
  testId?: string;
  ariaLabel?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SearchableOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * Searchable combobox styled to match Preline v5 Pro inputs and popovers.
 * Scales smoothly to hundreds of teams, business units, or scopes without unsearchable native `<select>` walls.
 */
export function SearchableSelect({
  id,
  testId,
  ariaLabel,
  value,
  onChange,
  options,
  placeholder = 'Choose an option…',
  searchPlaceholder = 'Search…',
  emptyText = 'No matches found.',
  disabled = false,
  className,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const selected = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      `${opt.label} ${opt.hint ?? ''} ${opt.searchText ?? ''}`.toLowerCase().includes(q),
    );
  }, [options, query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const idx = filtered.findIndex((opt) => opt.value === value && !opt.disabled);
    setActiveIndex(idx >= 0 ? idx : 0);
    window.requestAnimationFrame(() => searchRef.current?.focus());
    // Intentionally reset highlight only when opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, filtered]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function pick(opt: SearchableOption | undefined) {
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    close(true);
  }

  function onSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((idx) => (idx + 1) % filtered.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(filtered[activeIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    }
  }

  const triggerWidth = triggerRef.current?.offsetWidth;

  return (
    <div className={cn('relative', className)}>
      <button
        ref={triggerRef}
        id={id}
        data-testid={testId}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => setOpen((was) => !was)}
        className={cn(
          'ledger-input flex w-full items-center justify-between gap-2 text-left',
          disabled && 'cursor-not-allowed bg-well text-muted opacity-70',
        )}
      >
        <span className={cn('min-w-0 flex-1 truncate', selected ? 'text-ink' : 'text-muted')}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          className={cn(
            'size-4 shrink-0 text-muted transition-transform duration-150',
            open && 'rotate-180',
          )}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <Popover
          anchor={triggerRef}
          onClose={close}
          style={triggerWidth ? { minWidth: Math.max(triggerWidth, 240), maxWidth: 'min(420px, calc(100vw - 20px))' } : undefined}
          className="overflow-hidden p-1.5"
        >
          <div className="relative mb-1.5">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              aria-label={searchPlaceholder}
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
              className="preline-search-soft h-9 w-full py-1 pr-7 pl-8 text-small"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div
            ref={listRef}
            id={listId}
            role="listbox"
            className="max-h-60 overflow-y-auto py-0.5"
          >
            {filtered.length === 0 ? (
              <p className="px-3 py-4 text-center text-small text-muted">{emptyText}</p>
            ) : (
              filtered.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === activeIndex;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    disabled={opt.disabled}
                    onMouseMove={() => {
                      if (idx !== activeIndex) setActiveIndex(idx);
                    }}
                    onClick={() => pick(opt)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-small transition-colors',
                      isHighlighted ? 'bg-accent-subtle text-ink' : 'text-ink hover:bg-row-hover',
                      opt.disabled && 'cursor-not-allowed opacity-50',
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{opt.label}</span>
                      {opt.hint ? (
                        <span className="block truncate text-caption text-muted">{opt.hint}</span>
                      ) : null}
                    </span>
                    {isSelected ? (
                      <Check className="size-4 shrink-0 text-plot" strokeWidth={2} aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
          {options.length > 10 ? (
            <p className="border-t border-line px-2.5 pt-1.5 pb-0.5 text-caption text-muted">
              {filtered.length.toLocaleString('en-US')} of {options.length.toLocaleString('en-US')}
            </p>
          ) : null}
        </Popover>
      ) : null}
    </div>
  );
}
