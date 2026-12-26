import type { RouteInput } from '../../routes';
import { BarRows, type BarRow } from './BarRows';
import { VizFrame, type VizValueProps } from './VizFrame';
import { delay, stagger, tint } from './parts';
import { clamp, inside, safe, total as addUp, type Rect } from './scale';
import { fitOrDrop, money, shortMoney, textWidth } from './text';

export interface BudgetBlock {
  id: string;
  label: string;
  /** Null when there is no cap. */
  capUsd: number | null;
  usedUsd: number;
  color: string;
  /** The block in the row above that this one belongs to. */
  parentId?: string;
  to?: RouteInput;
}

export interface BudgetMapProps extends VizValueProps {
  total: { label: string; capUsd: number | null; usedUsd: number; color?: string };
  /** One row of blocks per level, from units down to teams. */
  levels: ReadonlyArray<readonly BudgetBlock[]>;
}

interface Cell {
  id: string;
  kind: 'cap' | 'over' | 'free';
  label: string;
  /** Second line. */
  text: string;
  cap: number | null;
  used: number;
  color: string;
  rect: Rect;
  to?: RouteInput;
  group?: string;
}

const GAP = 4;

/** Caps drawn to scale, one row per level, with the part already spent filled in. */
export function BudgetMap({ total, levels, format, tickFormat: _, ...frame }: BudgetMapProps) {
  const show = format ?? money;
  const short = format ?? shortMoney;

  /** With little room: one row per cap, the length of the track is the cap and the filled part is what was spent. */
  const barRows = (): BarRow[] => {
    const widest = Math.max(safe(total.capUsd), ...levels.flat().map((b) => safe(b.capUsd)), 1e-9);
    const given = addUp((levels[0] ?? []).map((b) => safe(b.capUsd)));
    const row = (b: Omit<BudgetBlock, 'color'> & { color?: string }, nested: boolean, under: number): BarRow => {
      const over = b.capUsd !== null && under > b.capUsd ? under - b.capUsd : 0;
      return {
        id: b.id,
        label: b.label,
        text: b.capUsd === null ? show(safe(b.usedUsd)) : `${show(safe(b.usedUsd))} of ${show(b.capUsd)}`,
        track: b.capUsd === null ? 100 : Math.max(4, (100 * b.capUsd) / widest),
        fill: b.capUsd === null ? 0 : clamp((100 * safe(b.usedUsd)) / (b.capUsd || 1), 0, 100),
        color: b.color ?? 'var(--viz-1)',
        note: over > 0 ? `Child limits exceed parent budget by ${show(over)}` : b.capUsd === null ? 'Uncapped' : undefined,
        alert: over > 0,
        nested,
        to: b.to,
      };
    };
    const walk = (blocks: readonly BudgetBlock[], level: number): BarRow[] =>
      blocks.flatMap((b) => {
        const below = (levels[level + 1] ?? []).filter((c) => c.parentId === b.id);
        return [row(b, level > 0, addUp(below.map((c) => safe(c.capUsd)))), ...walk(below, level + 1)];
      });
    const loose = levels.slice(1).flatMap((l) => l.filter((b) => b.parentId === undefined));
    return [row({ ...total, id: 'total' }, false, given), ...walk(levels[0] ?? [], 0), ...loose.map((b) => row(b, false, 0))];
  };

  return (
    <VizFrame
      name="BudgetMap"
      height={(levels.length + 1) * 56 - GAP}
      {...frame}
      empty={levels.every((l) => l.length === 0) && !total.capUsd}
      draw={(width, height) => {
        if (width < 560) {
          return { plain: true, html: <BarRows rows={barRows()} />, count: 0, hit: () => null, point: () => ({ x: 0, y: 0, title: '', rows: [] }) };
        }
        const rows = levels.length + 1;
        const h = clamp((height + GAP) / rows - GAP, 40, 72);
        const top = (row: number) => row * (h + GAP);
        const allCaps = addUp([total.capUsd, ...levels.flat().map((b) => b.capUsd)].map((v) => safe(v)));
        // Something without a cap still gets a place, sized by what it spent.
        const own = (b: { capUsd: number | null; usedUsd: number }) => b.capUsd ?? Math.max(safe(b.usedUsd), allCaps * 0.02, 1e-6);
        const children = (row: number, id: string | null) =>
          (levels[row] ?? []).filter((b) => id === null || b.parentId === undefined || b.parentId === id);
        const grouped = (row: number) => (levels[row] ?? []).some((b) => b.parentId !== undefined);
        /** Room for a block: its own cap, or its children when they add up to more. */
        const need = (b: BudgetBlock, row: number): number =>
          Math.max(own(b), grouped(row + 1) ? addUp(children(row + 1, b.id).map((c) => need(c, row + 1))) : 0);

        const full = Math.max(own(total), addUp((levels[0] ?? []).map((b) => need(b, 0))));
        const scale = (width + GAP) / (full || 1);
        const cells: Cell[] = [];
        const put = (cell: Omit<Cell, 'rect'>, from: number, size: number, row: number) => {
          const w = size * scale - GAP;
          // Too narrow to read or to point at, so it would only look like a stray line.
          if (cell.kind === 'free' && w < 10) return;
          if (w > 0.5) cells.push({ ...cell, rect: { x: from * scale, y: top(row), w, h } });
          else if (cell.kind === 'cap') cells.push({ ...cell, rect: { x: from * scale, y: top(row), w: 1, h } });
        };
        const rest = (label: string, over: boolean, from: number, size: number, row: number) => {
          if (size < full * 1e-6) return;
          put(
            {
              id: `${label}-${row}-${from}`,
              kind: over ? 'over' : 'free',
              label: over ? `+${short(size)}` : 'Unallocated',
              text: over ? 'over-allocated' : show(size),
              cap: size,
              used: 0,
              color: over ? 'var(--bad-fill)' : 'var(--line-strong)',
              group: label,
            },
            from,
            size,
            row,
          );
        };

        put(
          {
            id: 'total',
            kind: 'cap',
            label: total.capUsd === null ? `${total.label} (uncapped)` : `${total.label} ${show(total.capUsd)}`,
            text: `${show(total.usedUsd)} used`,
            cap: total.capUsd,
            used: safe(total.usedUsd),
            color: total.color ?? 'color-mix(in srgb, var(--viz-1) 70%, var(--secondary-ink))',
          },
          0,
          own(total),
          0,
        );
        if (total.capUsd !== null) rest(total.label, true, own(total), full - own(total), 0);

        const lay = (blocks: readonly BudgetBlock[], from: number, size: number, row: number, group: string, capped: boolean) => {
          let x = from;
          for (const b of blocks) {
            const wide = need(b, row);
            put(
              { id: b.id, kind: 'cap', label: b.label, text: b.capUsd === null ? 'Uncapped' : show(b.capUsd), cap: b.capUsd, used: safe(b.usedUsd), color: b.color, to: b.to, group },
              x,
              own(b),
              row,
            );
            if (b.capUsd !== null) rest(b.label, true, x + own(b), wide - own(b), row);
            if (grouped(row + 1)) lay(children(row + 1, b.id), x, wide, row + 1, b.label, b.capUsd !== null);
            x += wide;
          }
          if (blocks.length > 0 && capped) rest(group, false, x, from + size - x, row);
        };
        if (levels.length > 0) lay(levels[0], 0, full, 0, total.label, total.capUsd !== null);
        for (let row = 1; row < levels.length; row++) if (!grouped(row)) lay(levels[row], 0, full, row, '', false);
        // The total takes the first row, so every level moves down by one.
        const moved = cells.map((c) => (c.id === 'total' || (c.kind === 'over' && c.group === total.label) ? c : { ...c, rect: { ...c.rect, y: c.rect.y + h + GAP } }));
        const order = moved.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
        const pct = (c: Cell) => (c.cap && c.cap > 0 ? (100 * c.used) / c.cap : 0);

        return {
          count: order.length,
          start: 0,
          height: rows * (h + GAP) - GAP,
          hit: (px, py) => {
            const i = order.findIndex((c) => inside({ ...c.rect, w: Math.max(3, c.rect.w + GAP) }, px, py));
            return i < 0 ? null : i;
          },
          move: (i, key) => {
            if (key === 'ArrowLeft') return i - 1;
            if (key === 'ArrowRight') return i + 1;
            const from = order[i].rect;
            const y = from.y + (key === 'ArrowDown' ? 1 : -1) * (h + GAP);
            const middle = from.x + from.w / 2;
            const row = order.map((c, k) => ({ k, c })).filter(({ c }) => Math.abs(c.rect.y - y) < 1);
            const under = row.find(({ c }) => middle >= c.rect.x && middle <= c.rect.x + c.rect.w + GAP) ?? row[0];
            return under ? under.k : i;
          },
          point: (i) => {
            const c = order[i];
            const at = { x: c.rect.x + c.rect.w / 2, y: c.rect.y + c.rect.h / 2 };
            if (c.kind === 'over')
              return { ...at, title: `${c.group}: over-allocated by ${show(safe(c.cap))}`, rows: [], note: 'Child limits exceed this parent budget.' };
            if (c.kind === 'free') return { ...at, title: `${c.group}: unallocated`, rows: [{ label: 'Unallocated budget', value: show(safe(c.cap)) }] };
            const p = pct(c);
            return {
              ...at,
              title: c.id === 'total' ? total.label : c.label,
              rows: [
                { label: 'Limit', value: c.cap === null ? 'Uncapped' : show(c.cap) },
                { label: 'Used', value: show(c.used), color: c.color },
                ...(c.cap === null ? [] : [{ label: 'Utilization', value: p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%` }]),
              ],
            };
          },
          mark: (i) => {
            const { rect: r, color } = order[i];
            return <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={Math.min(10, r.w / 2)} fill="none" stroke={color} strokeWidth={1.5} />;
          },
          control: order.some((c) => c.to) ? (i) => ({ rect: order[i].rect, to: order[i].to, radius: 10 }) : undefined,
          html: (
            <div aria-hidden="true">
              {order.map((c, i) => {
                const compactOver = c.kind === 'over' && c.rect.w < 68;
                const padX = compactOver ? 3 : c.rect.w < 70 ? 5 : 11;
                const inner = c.rect.w - padX * 2;
                const labelSize = compactOver ? 12 : 13;
                const label =
                  fitOrDrop(c.label, inner, 600, labelSize) ||
                  (c.kind === 'cap' ? fitOrDrop(c.text, inner, 600, labelSize) : fitOrDrop(c.kind === 'free' ? 'Unalloc.' : 'Over', inner, 600, labelSize));
                const text = label && label !== c.text && label !== 'Over' && textWidth(c.text, 400, 12) <= inner ? c.text : '';
                const p = pct(c);
                return (
                  <div
                    key={c.id}
                    className={`absolute overflow-hidden rounded-[10px] ${c.kind === 'free' ? 'border border-dashed border-line-strong' : 'bg-well'}`}
                    style={{ left: c.rect.x, top: c.rect.y, width: c.rect.w, height: c.rect.h, background: c.kind === 'over' ? 'var(--bad-soft)' : undefined }}
                  >
                    {c.kind === 'cap' && c.used > 0 && (
                      <i
                        className="viz-grow-x absolute inset-y-0 left-0"
                        style={{ width: `${c.cap === null ? 100 : clamp(p, 0.5, 100)}%`, background: tint(c.color, c.id === 'total' ? 34 : 38), ...delay(stagger(i, order.length, 40, 300)) }}
                      />
                    )}
                    {label && (
                      <span
                        className="absolute inset-0 flex flex-col justify-center text-caption whitespace-nowrap"
                        style={{ paddingInline: padX, color: c.kind === 'over' ? 'var(--bad)' : 'var(--ink)' }}
                      >
                        <b className={`${compactOver ? 'text-caption' : 'text-small'} leading-4 font-semibold`} style={{ color: c.kind === 'over' ? 'var(--bad)' : c.kind === 'free' ? 'var(--muted)' : 'var(--secondary-ink)' }}>
                          {label}
                        </b>
                        {text && <span className={c.kind === 'free' ? 'text-muted' : undefined}>{text}</span>}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ),
        };
      }}
    />
  );
}
