import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../utils/cn';
import { useClosingCopy } from './motion';

const GAP = 6;
const EDGE = 10;

export interface PopoverProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** The button it belongs to. */
  anchor: RefObject<HTMLElement | null>;
  onClose: (returnFocus: boolean) => void;
  align?: 'left' | 'right' | 'center';
  children: ReactNode;
  panelRef?: RefObject<HTMLDivElement | null>;
}

/**
 * A panel next to a button. It sits above everything and stays inside the window, so a table, card or drawer never
 * cuts it off. Esc, a click elsewhere, and Tab past its last control close it.
 */
export function Popover({ anchor, onClose, align = 'left', className, children, panelRef, style, ...rest }: PopoverProps) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = panelRef ?? ownRef;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [place, setPlace] = useState<CSSProperties>({ visibility: 'hidden' });
  useClosingCopy(ref);

  useLayoutEffect(() => {
    const put = () => {
      const button = anchor.current?.getBoundingClientRect();
      const panel = ref.current;
      if (!button || !panel) return;
      const w = panel.offsetWidth;
      const h = panel.offsetHeight;
      const wanted =
        align === 'right' ? button.right - w : align === 'center' ? button.left + button.width / 2 - w / 2 : button.left;
      const left = Math.max(EDGE, Math.min(document.documentElement.clientWidth - w - EDGE, wanted));
      const below = button.bottom + GAP;
      const fits = below + h <= window.innerHeight - EDGE;
      const above = button.top - GAP - h;
      const top = fits || above < EDGE ? Math.max(EDGE, Math.min(below, window.innerHeight - EDGE - h)) : above;
      setPlace({ left, top, transformOrigin: top < button.top ? 'bottom' : 'top' });
    };
    put();
    const watcher = new ResizeObserver(put);
    if (ref.current) watcher.observe(ref.current);
    window.addEventListener('resize', put);
    document.addEventListener('scroll', put, true);
    return () => {
      watcher.disconnect();
      window.removeEventListener('resize', put);
      document.removeEventListener('scroll', put, true);
    };
  }, [anchor, align, ref]);

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!ref.current?.contains(target) && !anchor.current?.contains(target)) closeRef.current(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Only the panel closes, not a dialog underneath it.
        e.preventDefault();
        e.stopPropagation();
        closeRef.current(true);
      } else if (e.key === 'Tab' && ref.current?.contains(document.activeElement)) {
        const stops = Array.from(
          ref.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select'),
        ).filter((el) => el.tabIndex >= 0 && el.offsetParent !== null);
        const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
        if (stops.length === 0 || document.activeElement === edge || !stops.includes(document.activeElement as HTMLElement)) {
          e.preventDefault();
          e.stopPropagation();
          closeRef.current(true);
        } else {
          e.stopPropagation();
        }
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, ref]);

  return createPortal(
    <div
      {...rest}
      ref={ref}
      style={{ ...style, ...place }}
      className={cn(
        'anim-pop fixed z-[60] rounded-xl border border-line bg-card text-body text-ink shadow-[var(--shadow-popover)]',
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}
