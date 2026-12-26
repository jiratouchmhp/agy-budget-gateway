import type { RouteInput } from '../../routes';
import { BarRows, type BarRow } from './BarRows';
import { VizFrame, type VizValueProps } from './VizFrame';
import { delay, stagger, tint } from './parts';
import { clamp, inside, maxOf, safe, squarify, total, type Rect } from './scale';
import { fit, fitOrDrop, money, textWidth, wrap } from './text';

export interface Tile {
  id: string;
  label: string;
  value: number;
  /** Share of its cap that is used. Null when it has no cap. */
  capPct: number | null;
  /** A few words after the share, for example "full 28 Dec". */
  note?: string;
  /** Needs a look: the bar turns red. Say why in `note`. */
  alert?: boolean;
  to?: RouteInput;
}

export interface TileGroup {
  id: string;
  label: string;
  color: string;
  tiles: readonly Tile[];
}

export interface TileMapProps extends VizValueProps {
  groups: readonly TileGroup[];
  /** Always bars, for values that are too uneven for tiles. */
  bars?: boolean;
}

type GroupTile = Tile & { color: string; group: string };

const GAP = 5;

const keepShortDates = (text: string) =>
  text
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\b/gi, '$1\u00A0$2')
    .replace(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/gi, '$1\u00A0$2')
    .replace(/\b(full|exhausts)\s+(\S+)/gi, '$1\u00A0$2');

const capText = (t: Tile) => (t.capPct === null ? '' : `${t.capPct > 0 && t.capPct < 1 ? '<1' : Math.round(safe(t.capPct))}% used`);
const detail = (t: Tile) => keepShortDates([capText(t), t.note].filter(Boolean).join(', '));
const barColor = (t: GroupTile) => (t.alert ? 'var(--bad-fill)' : t.color);

/** What fits inside one tile. The name comes first, then the amount, then the share of the cap. */
function TileFace({ tile, rect, show, ms }: { tile: GroupTile; rect: Rect; show: (v: number) => string; ms: number }) {
  const padX = rect.w < 90 ? 8 : 12;
  const inner = rect.w - padX * 2;
  const amount = show(tile.value);
  const readable = inner >= 40 && rect.h >= 30;
  const wantsBar = tile.capPct !== null && readable && inner >= 56 && rect.h >= 62;
  // Edge above the text and below the bar. The bar is 5 pixels high and keeps 3 away from the text.
  const padY = rect.h < 50 ? 6 : rect.h < 112 ? 8 : 10;
  let left = rect.h - padY * 2 - (wantsBar ? 8 : 0);
  let name = readable ? wrap(tile.label, inner, left >= 17 * 2 + 24 ? 2 : 1, 600, 13) : [];
  if (name.length === 1) name = [fitOrDrop(tile.label, inner, 600, 13)].filter(Boolean);
  const bar = wantsBar && name.length > 0;
  left -= name.length * 17;
  const showAmount = name.length > 0 && left >= 24 && textWidth(amount, 600, 16) <= inner;
  if (showAmount) left -= 24;
  const room = clamp(Math.floor(left / 16), 0, 2);
  // Leave the note out rather than cutting it in the middle. The hover card has all of it.
  const lines = showAmount
    ? ([detail(tile), (tile.alert && tile.note) || capText(tile), capText(tile)].map((t) => wrap(t, inner, room)).find((l) => !l[l.length - 1]?.endsWith('…')) ?? [])
    : [];
  return (
    <div
      className="viz-pop absolute overflow-hidden rounded-xl"
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h,
        background: tint(tile.color, 17),
        padding: name.length > 0 ? `${padY}px ${padX}px` : undefined,
        ...delay(ms),
      }}
    >
      {name.map((t, i) => (
        <span key={i} className="block text-small leading-[17px] font-semibold whitespace-nowrap text-secondary-ink">
          {t}
        </span>
      ))}
      {showAmount && (
        <span className="block text-lead leading-6 font-semibold tracking-tight whitespace-nowrap text-secondary-ink">{amount}</span>
      )}
      {lines.map((t, i) => (
        <span key={i} className="block text-caption whitespace-nowrap text-mid">
          {t}
        </span>
      ))}
      {bar && (
        <span className="absolute h-[5px] overflow-hidden rounded-full bg-card/65" style={{ left: padX, right: padX, bottom: padY }}>
          <i
            className="viz-grow-x block h-full rounded-full"
            style={{ width: `${clamp(safe(tile.capPct), tile.capPct ? 2 : 0, 100)}%`, background: barColor(tile), ...delay(200) }}
          />
        </span>
      )}
    </div>
  );
}

/** The same values as plain bars, for few teams or a narrow screen. */
function barRows(tiles: readonly GroupTile[], show: (v: number) => string): BarRow[] {
  const max = maxOf(tiles.map((t) => t.value)) || 1;
  return [...tiles]
    .sort((a, b) => b.value - a.value)
    .map((t) => ({
      id: t.id,
      label: t.label,
      text: show(t.value),
      fill: (100 * t.value) / max,
      color: barColor(t),
      note: detail(t),
      alert: t.alert,
      to: t.to,
    }));
}

/** Tiles sized by value, next to the others of their group. Becomes bars under 4 tiles or 480 pixels. */
export function TileMap({ groups, bars, format, tickFormat: _, ...frame }: TileMapProps) {
  const show = format ?? money;
  const tiles: GroupTile[] = groups.flatMap((g) => g.tiles.map((t) => ({ ...t, value: Math.max(0, safe(t.value)), color: g.color, group: g.label })));
  const used = tiles.filter((t) => t.value > 0);
  const idle = tiles.length - used.length;

  return (
    <VizFrame
      name="TileMap"
      height={252}
      {...frame}
      empty={tiles.length === 0}
      draw={(width, height) => {
        if (bars || width < 480 || used.length < 4) {
          return { plain: true, html: <BarRows rows={barRows(tiles, show)} />, count: 0, hit: () => null, point: () => ({ x: 0, y: 0, title: '', rows: [] }) };
        }
        const room = height - (idle > 0 ? 22 : 0);
        const placed = squarify(
          groups.map((g) => ({ id: g.id, value: total(g.tiles.map((t) => Math.max(0, safe(t.value)))) })),
          { x: 0, y: 0, w: width + GAP, h: room + GAP },
        ).flatMap(({ item, rect }) => squarify(used.filter((t) => groups.find((g) => g.id === item.id)?.tiles.some((x) => x.id === t.id)), rect));
        const cells = placed.map(({ item, rect }) => ({
          tile: item,
          rect: { x: rect.x, y: rect.y, w: Math.max(1, rect.w - GAP), h: Math.max(1, rect.h - GAP) },
        }));
        const middle = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
        return {
          count: cells.length,
          hit: (px, py) => {
            const i = cells.findIndex((c) => inside(c.rect, px, py));
            return i < 0 ? null : i;
          },
          move: (i, key) => {
            // Go to the nearest tile that lies in the direction of the arrow.
            const from = middle(cells[i].rect);
            const flat = key === 'ArrowLeft' || key === 'ArrowRight';
            const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
            let best = i;
            let least = Infinity;
            cells.forEach((c, k) => {
              const m = middle(c.rect);
              const along = sign * (flat ? m.x - from.x : m.y - from.y);
              if (k === i || along < 2) return;
              const cost = along + 2 * Math.abs(flat ? m.y - from.y : m.x - from.x);
              if (cost < least) [best, least] = [k, cost];
            });
            return best;
          },
          point: (i) => {
            const { tile, rect } = cells[i];
            return {
              ...middle(rect),
              title: tile.label,
              rows: [
                { label: tile.group, value: show(tile.value), color: tile.color },
                ...(tile.capPct !== null ? [{ label: 'Budget used', value: capText(tile).replace(' used', '') }] : []),
              ],
              note: tile.note && tile.note[0].toUpperCase() + tile.note.slice(1),
            };
          },
          mark: (i) => {
            const r = cells[i].rect;
            return (
              <rect x={r.x + 0.75} y={r.y + 0.75} width={Math.max(0, r.w - 1.5)} height={Math.max(0, r.h - 1.5)} rx={Math.min(11, r.h / 2)} fill={cells[i].tile.color} fillOpacity={0.08} stroke={cells[i].tile.color} strokeWidth={1.5} />
            );
          },
          control: (i) => ({ rect: cells[i].rect, to: cells[i].tile.to, radius: 12 }),
          html: (
            <div aria-hidden="true">
              {cells.map((c, i) => (
                <TileFace key={c.tile.id} tile={c.tile} rect={c.rect} show={show} ms={stagger(i, cells.length, 45, 300)} />
              ))}
              {idle > 0 && (
                <p className="absolute inset-x-0 bottom-0 text-caption text-muted">
                  {fit(`${idle} additional ${idle === 1 ? 'item' : 'items'} with no spend`, width)}
                </p>
              )}
            </div>
          ),
        };
      }}
    />
  );
}
