import { useState } from 'react';
import { Link } from '../../router';
import type { RouteInput } from '../../routes';
import { cn } from '../../utils/cn';
import { delay, stagger } from './parts';

export interface BarRow {
  id: string;
  label: string;
  /** The amount on the right. */
  text: string;
  /** Length of the track, 0 to 100. */
  track?: number;
  /** Filled part of the track, 0 to 100. */
  fill: number;
  color: string;
  note?: string;
  alert?: boolean;
  /** Belongs to the row above it. */
  nested?: boolean;
  to?: RouteInput;
}

const FIRST = 8;

/** What a map turns into when it has few items or little room: one bar per row, all of it readable. */
export function BarRows({ rows }: { rows: readonly BarRow[] }) {
  const [all, setAll] = useState(false);
  const long = rows.length > FIRST + 1;
  const shown = all || !long ? rows : rows.slice(0, FIRST);
  return (
    <>
      <ul>
        {shown.map((r, i) => {
          const content = (
            <>
              <div className="flex items-baseline gap-2 text-small">
                <span title={r.label} className={cn('min-w-0 truncate font-medium text-ink', r.to && 'group-hover:text-plot group-hover:underline')}>
                  {r.label}
                </span>
                <b className="ml-auto font-semibold whitespace-nowrap text-secondary-ink">{r.text}</b>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-well" style={{ width: `${r.track ?? 100}%` }}>
                <i
                  className="viz-grow-x block h-full rounded-full"
                  style={{
                    width: `${r.fill > 0 ? Math.max(1.5, r.fill) : 0}%`,
                    background: r.color,
                    ...delay(stagger(i, shown.length, 60, 300)),
                  }}
                />
              </div>
              {r.note && <p className={cn('mt-1 text-caption', r.alert ? 'text-[color:var(--bad)]' : 'text-muted')}>{r.note}</p>}
            </>
          );
          return (
            <li key={r.id} className={cn(r.nested && 'pl-4')}>
              {r.to ? (
                <Link
                  to={r.to}
                  title={r.label}
                  className="group -mx-2 block min-h-10 rounded-lg px-2 py-[7px] transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-plot"
                >
                  {content}
                </Link>
              ) : (
                <div className="py-[7px]">{content}</div>
              )}
            </li>
          );
        })}
      </ul>
      {long && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((v) => !v)}
          className="mt-1 min-h-10 text-small font-medium text-plot hover:underline focus-visible:outline-2 focus-visible:outline-plot sm:min-h-8"
        >
          {all ? 'Show fewer' : `Show all ${rows.length}`}
        </button>
      )}
    </>
  );
}
