import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { IconTile } from './Chip';
import { useClosingCopy } from './motion';
import type { Tone } from './tones';
import { useUiWords } from './words';

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A centred dialog for a short task or a confirmation. Longer forms belong in `SlideOverDrawer`.
 * Focus moves in when it opens, stays in while it is open, and returns to where it was.
 */
export function Dialog({
  title,
  children,
  footer,
  onClose,
  busy = false,
  testId,
  icon,
  tone = 'blue',
  size = 'md',
  top,
  closeTestId,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  /** While true the dialog cannot be dismissed, so a request in flight is not lost. */
  busy?: boolean;
  testId?: string;
  icon?: LucideIcon;
  tone?: Tone;
  /** `xl` is for a task in several steps. */
  size?: 'md' | 'lg' | 'xl';
  /** Stays in view between the title and the content, for example the steps of a longer task. */
  top?: ReactNode;
  closeTestId?: string;
}) {
  const titleId = useId();
  const words = useUiWords();
  const panelRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useClosingCopy(rootRef);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const field = panel?.querySelector<HTMLElement>('input:not([disabled]), select, textarea');
    (field ?? panel)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) {
        e.stopPropagation();
        closeRef.current();
      }
      if (e.key !== 'Tab' || !panel) return;
      const stops = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, []);

  const content = (
    <div
      ref={rootRef}
      className="anim-scrim fixed inset-0 z-50 flex items-end justify-center bg-scrim p-3 sm:items-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
        data-testid={testId}
        className={cn(
          'anim-pop flex max-h-[90vh] w-full flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--shadow-floating)] focus:outline-none',
          { md: 'max-w-md', lg: 'max-w-xl', xl: 'max-w-4xl' }[size],
        )}
      >
        <div className="flex items-start gap-3 px-5 pt-5">
          {icon ? <IconTile icon={icon} tone={tone} /> : null}
          <h2 id={titleId} className={cn('min-w-0 flex-1 text-lead font-semibold text-secondary-ink', icon && 'pt-[5px]')}>
            {title}
          </h2>
          <button
            type="button"
            aria-label={words.close}
            data-testid={closeTestId}
            disabled={busy}
            onClick={onClose}
            className="-mt-1 -mr-1 grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink active:scale-95 disabled:opacity-50 sm:size-8"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        {top ? <div className="border-b border-line px-5 pt-3 pb-4">{top}</div> : null}
        <div className={cn('overflow-y-auto px-5 pb-5', top ? 'pt-4' : 'pt-2')}>{children}</div>
        {footer ? (
          <div className="flex flex-wrap justify-end gap-2 border-t border-line bg-paper/60 px-5 py-3">{footer}</div>
        ) : null}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
