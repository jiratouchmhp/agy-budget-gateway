import { useCallback, useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '../../utils/cn';

export const DEFAULT_SEARCH_WAIT_MS = 350;

/**
 * Keeps live input text responsive and commits the trimmed value after typing pauses.
 * Echoes of the last committed value (compared trimmed) are ignored so trailing spaces or
 * characters typed after a commit are not overwritten, while external updates (Clear filters,
 * browser Back/Forward, route navigation) still sync immediately and cancel pending commits.
 */
export function useDebouncedSearch(
  value: string,
  onCommit: (next: string) => void,
  waitMs = DEFAULT_SEARCH_WAIT_MS,
): readonly [text: string, change: (next: string, now?: boolean) => void] {
  const [text, setText] = useState(value);
  const timerRef = useRef<number | undefined>(undefined);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const lastEmittedRef = useRef(value.trim());

  useEffect(() => {
    const incoming = value.trim();
    if (incoming === lastEmittedRef.current) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    lastEmittedRef.current = incoming;
    setText(value);
  }, [value]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const change = useCallback(
    (next: string, now = false) => {
      setText(next);
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      const emit = () => {
        timerRef.current = undefined;
        const trimmed = next.trim();
        if (!now && trimmed === lastEmittedRef.current) return;
        lastEmittedRef.current = trimmed;
        onCommitRef.current(trimmed);
      };
      if (now || waitMs <= 0) emit();
      else timerRef.current = window.setTimeout(emit, waitMs);
    },
    [waitMs],
  );

  return [text, change] as const;
}

/** A search field that waits until the person stops typing. `value` is the search in use, usually from the address. */
export function SearchBox({
  value,
  onChange,
  label,
  placeholder,
  wait = DEFAULT_SEARCH_WAIT_MS,
  id,
  testId,
  className,
}: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  placeholder: string;
  wait?: number;
  id?: string;
  testId?: string;
  className?: string;
}) {
  const [text, change] = useDebouncedSearch(value, onChange, wait);

  return (
    <div className={cn('relative w-full sm:w-60', className)}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
      <input
        type="text"
        id={id}
        data-testid={testId}
        aria-label={label}
        value={text}
        onChange={(e) => change(e.target.value)}
        placeholder={placeholder}
        className="preline-search-soft h-10 w-full py-1 pr-8 pl-8 text-small sm:h-9"
      />
      {text ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => change('', true)}
          className="absolute top-1/2 right-0 grid size-10 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink sm:right-1 sm:size-7"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
