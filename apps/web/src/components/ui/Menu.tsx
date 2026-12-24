import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, MoreHorizontal, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Popover } from './Popover';

export interface MenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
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
  leadIcon: LeadIcon,
  className,
  testId,
}: {
  label: string;
  items: readonly MenuItem[];
  align?: 'left' | 'right';
  /** Shows three dots instead of the label. The label is still read aloud. */
  icon?: boolean;
  /** Shown before the label. */
  leadIcon?: LucideIcon;
  className?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() =>
      listRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus(),
    );
    return () => cancelAnimationFrame(frame);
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
  }

  if (items.length === 0) return null;

  const itemClass = (item: MenuItem) =>
    cn(
      'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-small transition-colors focus:bg-well focus:outline-none sm:py-[7px]',
      item.disabled
        ? 'cursor-not-allowed text-muted'
        : item.danger
          ? 'text-status-blocked hover:bg-status-blocked-bg/60'
          : 'text-ink hover:bg-well',
    );
  const body = (item: MenuItem): ReactNode => (
    <>
      {item.icon ? <item.icon className="mt-[3px] size-3.5 shrink-0 opacity-75" strokeWidth={1.75} aria-hidden="true" /> : null}
      <span className="min-w-0">
        <span className="block font-medium">{item.label}</span>
        {item.hint ? <span className="block text-caption text-muted">{item.hint}</span> : null}
      </span>
    </>
  );

  return (
    <div className={cn('inline-block', className)}>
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
            ? 'grid size-10 sm:size-8 place-items-center rounded-lg text-mid transition-[color,background-color,transform] hover:bg-well hover:text-ink active:scale-95 aria-expanded:bg-well aria-expanded:text-ink'
            : 'ledger-btn-secondary'
        }
      >
        {icon ? (
          <MoreHorizontal className="size-4" strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <>
            {LeadIcon ? <LeadIcon className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" /> : null}
            {label}
            <ChevronDown
              className={cn('size-3.5 text-muted transition-transform duration-200', open && 'rotate-180')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </>
        )}
      </button>
      {open ? (
        <Popover
          anchor={triggerRef}
          panelRef={listRef}
          align={align}
          onClose={close}
          id={listId}
          role="menu"
          aria-label={label}
          onKeyDown={onListKeyDown}
          className="max-h-80 min-w-52 max-w-[320px] overflow-y-auto p-1.5"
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
        </Popover>
      ) : null}
    </div>
  );
}
