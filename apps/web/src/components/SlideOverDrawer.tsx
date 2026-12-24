import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useClosingCopy } from './ui/motion';
import { useUiWords } from './ui/words';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface SlideOverDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  widthClass?: string;
  testId?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/** A panel from the right for longer forms and details. It slides in, and slides out again when it closes. */
export function SlideOverDrawer({ open, ...panel }: SlideOverDrawerProps) {
  return open ? createPortal(<DrawerPanel {...panel} />, document.body) : null;
}

function DrawerPanel({
  onClose,
  title,
  subtitle,
  widthClass = 'max-w-lg',
  testId,
  footer,
  children,
}: Omit<SlideOverDrawerProps, 'open'>) {
  const words = useUiWords();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useClosingCopy(rootRef);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      panelRef.current?.focus({ preventScroll: true });
    }, 30);

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first || document.activeElement === panelRef.current)
        ) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKey);
      previouslyFocused?.focus?.();
    };
  }, []);

  return (
    <div
      ref={rootRef}
      data-testid={testId}
      className="fixed inset-0 z-40 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div aria-hidden="true" onClick={onClose} className="anim-scrim fixed inset-0 bg-scrim" />
      <aside
        ref={panelRef}
        tabIndex={-1}
        className={`anim-drawer relative z-10 flex h-full w-full ${widthClass} flex-col border-l border-line bg-card shadow-[var(--shadow-drawer)] focus:outline-none`}
      >
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4 sm:px-6">
          <div className="min-w-0">
            <h2 className="truncate text-lead font-semibold text-secondary-ink" title={title}>
              {title}
            </h2>
            {subtitle ? <p className="mt-0.5 text-small text-muted">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            id={testId ? `${testId}-close` : undefined}
            onClick={onClose}
            aria-label={words.close}
            className="grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink active:scale-95 sm:size-8"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>

        {footer ? (
          <footer className="flex flex-wrap items-center justify-end gap-2.5 border-t border-line bg-paper/60 px-5 py-3.5 sm:px-6">
            {footer}
          </footer>
        ) : null}
      </aside>
    </div>
  );
}
