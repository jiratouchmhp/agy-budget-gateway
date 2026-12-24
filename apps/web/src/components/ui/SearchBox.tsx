import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '../../utils/cn';

/** A search field that waits until the person stops typing. `value` is the search in use, usually from the address. */
export function SearchBox({
  value,
  onChange,
  label,
  placeholder,
  wait = 220,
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
  const [text, setText] = useState(value);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => setText(value), [value]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function change(next: string, now = false) {
    setText(next);
    window.clearTimeout(timer.current);
    if (now) onChange(next.trim());
    else timer.current = window.setTimeout(() => onChange(next.trim()), wait);
  }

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
