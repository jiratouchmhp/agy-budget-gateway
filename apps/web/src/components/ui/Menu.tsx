import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { cn } from '../../utils/cn';

export interface MenuItem {
  id: string;
  label: string;
  /** One short line under the label, when the label alone is not enough. */
  hint?: string;
  onSelect?: () => void;
  /** Opens in a new tab. Use for downloads and printable reports. */
  href?: string;
  danger?: boolean;
  disabled?: boolean;
}

/** A button that opens a short list of actions. Arrow keys, Home, End and Esc work as people expect. */
export function MenuButton({
  label,
  items,
  align = 'right',
  icon = false,
  className,
  testId,
}: {
  label: string;
  items: readonly MenuItem[];
  align?: 'left' | 'right';
  /** Shows three dots instead of the label. The label is still read aloud. */
  icon?: boolean;
  className?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    const onPointer = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function onListKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const options = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [],
    );
    const at = options.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      options[(i + options.length) % options.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(options.length - 1);
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') setOpen(false);
  }

  if (items.length === 0) return null;

  const itemClass = (item: MenuItem) =>
    cn(
      'block w-full rounded-md px-2.5 py-2.5 sm:py-1.5 text-left text-body transition-colors focus:bg-well focus:outline-none',
      item.disabled
        ? 'cursor-not-allowed text-muted'
        : item.danger
          ? 'text-status-blocked hover:bg-status-blocked-bg/60'
          : 'text-ink hover:bg-well',
    );
  const body = (item: MenuItem): ReactNode => (
    <>
      <span className="block">{item.label}</span>
      {item.hint ? <span className="block text-small text-muted">{item.hint}</span> : null}
    </>
  );

  return (
    <div ref={rootRef} className={cn('relative inline-block', className)}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={icon ? label : undefined}
        title={icon ? label : undefined}
        onClick={() => setOpen((v) => !v)}
        className={
          icon
            ? 'grid size-10 sm:size-8 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40'
            : 'ledger-btn-secondary'
        }
      >
        {icon ? (
          <MoreHorizontal className="size-4" strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <>
            {label}
            <ChevronDown className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
          </>
        )}
      </button>
      {open ? (
        <div
          ref={listRef}
          id={listId}
          role="menu"
          aria-label={label}
          onKeyDown={onListKeyDown}
          className={cn(
            'absolute z-40 mt-1.5 max-h-80 min-w-56 overflow-y-auto rounded-xl border border-line bg-card p-1.5 shadow-[var(--shadow-popover)]',
            align === 'right' ? 'right-0' : 'left-0',
          )}
        >
          {items.map((item) =>
            item.href && !item.disabled ? (
              <a
                key={item.id}
                role="menuitem"
                tabIndex={-1}
                href={item.href}
                target="_blank"
                rel="noreferrer"
                onClick={() => close(false)}
                className={itemClass(item)}
              >
                {body(item)}
              </a>
            ) : (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={item.disabled || undefined}
                onClick={() => {
                  if (item.disabled) return;
                  close(true);
                  item.onSelect?.();
                }}
                className={itemClass(item)}
              >
                {body(item)}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}
