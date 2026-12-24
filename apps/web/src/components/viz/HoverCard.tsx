import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface HoverRow {
  label: string;
  value: string;
  color?: string;
}

export interface HoverPoint {
  title: string;
  rows: HoverRow[];
  note?: string;
}

const MAX_ROWS = 8;
const EDGE = 8;

/** A long list of series keeps its first rows and says how many it left out. */
export function trimRows(rows: Array<HoverRow & { sort: number }>): { rows: HoverRow[]; note?: string } {
  if (rows.length <= MAX_ROWS) return { rows };
  const top = [...rows].sort((a, b) => b.sort - a.sort).slice(0, MAX_ROWS);
  return { rows: top, note: `and ${rows.length - MAX_ROWS} more` };
}

/** The small card beside the pointer. It sits on the page itself, so no card or table can cut it off. */
export function HoverCard({ point, x, y }: { point: HoverPoint; x: number; y: number }) {
  const card = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = x + 14;
    if (left + w > window.innerWidth - EDGE) left = x - 14 - w;
    let top = y - h - 12;
    if (top < EDGE) top = y + 20;
    el.style.left = `${Math.max(EDGE, Math.min(window.innerWidth - w - EDGE, left))}px`;
    el.style.top = `${Math.max(EDGE, Math.min(window.innerHeight - h - EDGE, top))}px`;
  }, [point, x, y]);

  return createPortal(
    <div
      ref={card}
      aria-hidden="true"
      data-viz-card=""
      className="viz-card pointer-events-none fixed top-0 left-0 z-[100] w-max max-w-[min(17.5rem,calc(100vw-1rem))] rounded-[11px] border border-line bg-card px-3 py-2 text-caption text-mid shadow-popover font-mono-tabular"
    >
      <p className="text-small font-semibold text-secondary-ink [overflow-wrap:anywhere]">{point.title}</p>
      {point.rows.map((row, i) => (
        <div key={i} className="mt-0.5 flex items-baseline justify-between gap-4">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {row.color && (
              <i className="mr-1.5 inline-block size-[9px] rounded-[3px]" style={{ background: row.color }} />
            )}
            {row.label}
          </span>
          <b className="text-small font-semibold whitespace-nowrap text-secondary-ink">{row.value}</b>
        </div>
      ))}
      {point.note && <p className="mt-0.5 text-muted">{point.note}</p>}
    </div>,
    document.body,
  );
}
