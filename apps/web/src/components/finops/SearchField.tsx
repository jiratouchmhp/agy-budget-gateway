import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { cn } from '../../utils/cn';

/** A search field that waits until the person stops typing before it asks for new results. */
export function SearchField({
  value,
  onChange,
  label,
  placeholder,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  className?: string;
}) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  const latest = useRef(onChange);
  latest.current = onChange;

  // Follow the address, for example after "Clear filters" or the back button.
  useEffect(() => {
    if (value !== sent.current) {
      sent.current = value;
      setText(value);
    }
  }, [value]);

  useEffect(() => {
    if (text.trim() === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = text.trim();
      latest.current(text.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [text]);

  return (
    <label className={cn('relative flex items-center', className)}>
      <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted" aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className="ledger-input !pl-8"
      />
    </label>
  );
}
