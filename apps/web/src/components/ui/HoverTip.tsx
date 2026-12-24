import { useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface TipState {
  x: number;
  y: number;
  body: ReactNode;
}

/** A small card that follows the pointer. Everything in it must also be readable without a pointer. */
export function useHoverTip() {
  const [tip, setTip] = useState<TipState | null>(null);
  const bind = (body: ReactNode) => ({
    onPointerMove: (e: PointerEvent) => setTip({ x: e.clientX, y: e.clientY, body }),
    onPointerLeave: () => setTip(null),
  });
  const node = tip
    ? createPortal(
        <div
          aria-hidden="true"
          style={{
            left: Math.min(tip.x + 14, document.documentElement.clientWidth - 230),
            top: Math.max(8, tip.y - 12),
            transform: 'translateY(-100%)',
          }}
          className="pointer-events-none fixed z-[80] max-w-[220px] rounded-[11px] border border-line bg-card px-3 py-2 text-caption text-mid shadow-[var(--shadow-popover)]"
        >
          {tip.body}
        </div>,
        document.body,
      )
    : null;
  return { bind, node };
}

/** One line of a hover card: what it is on the left, how much on the right. */
export function TipRow({ label, value, color }: { label: ReactNode; value: ReactNode; color?: string }) {
  return (
    <span className="flex items-center justify-between gap-4">
      <span className="flex items-center gap-1.5">
        {color ? <span className="size-2 rounded-[3px]" style={{ background: color }} /> : null}
        {label}
      </span>
      <span className="font-mono-tabular font-semibold text-ink">{value}</span>
    </span>
  );
}
