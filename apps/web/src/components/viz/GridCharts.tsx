import { VizFrame, type VizDrawing, type VizValueProps } from './VizFrame';
import { delay } from './parts';
import { heatLevel, maxOf, safe } from './scale';
import { count, placeLabels, textWidth } from './text';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LONG_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_MS = 86_400_000;

const heat = (value: number, max: number) => {
  const level = heatLevel(value, max);
  return level === 0 ? 'var(--well)' : `var(--heat-${level})`;
};

/** Explains the shades. Colour is never the only sign: every cell can be read too. */
function HeatKey({ y, right }: { y: number; right: number }) {
  const more = textWidth('More');
  const start = right - more - 6 - 5 * 15;
  return (
    <g>
      <text x={start - 6} y={y} textAnchor="end" className="fill-muted text-caption">
        Less
      </text>
      {[1, 2, 3, 4, 5].map((l, i) => (
        <rect key={l} x={start + i * 15} y={y - 10} width={12} height={12} rx={3} fill={`var(--heat-${l})`} />
      ))}
      <text x={right} y={y} textAnchor="end" className="fill-muted text-caption">
        More
      </text>
    </g>
  );
}

export interface CalendarChartProps extends VizValueProps {
  /** YYYY-MM-DD, one after the other. */
  days: readonly string[];
  /** Counts by default. Pass `format` for anything else. */
  values: readonly number[];
  /** What is counted, for the hover card. */
  valueLabel?: string;
  /** The Less to More key under the days. */
  hideKey?: boolean;
}

/** One square per day, a column per week, Monday on top. */
export function CalendarChart({ days, values, valueLabel = 'Requests', hideKey, format = count, tickFormat: _, ...frame }: CalendarChartProps) {
  const first = Date.parse(`${days[0] ?? ''}T00:00:00Z`);
  const start = Number.isFinite(first) ? first : Date.UTC(2024, 0, 1);
  const dates = days.map((d, i) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return new Date(Number.isFinite(t) ? t : start + i * DAY_MS);
  });
  const offset = (new Date(start).getUTCDay() + 6) % 7;
  const place = dates.map((d) => offset + Math.round((d.getTime() - start) / DAY_MS));
  const max = maxOf(values);

  return (
    <VizFrame
      name="CalendarChart"
      height={196}
      {...frame}
      empty={days.length === 0}
      draw={(width, height) => {
        const top = 18;
        const foot = hideKey ? 0 : 24;
        const weeks = Math.floor(place[place.length - 1] / 7) + 1;
        const left = 32;
        const size = Math.min((width - left) / weeks, (height - top - foot) / 7);
        const gap = Math.min(3, size * 0.16);
        const cell = (i: number) => ({ x: left + Math.floor(place[i] / 7) * size, y: top + (place[i] % 7) * size });
        const byPlace = new Map(place.map((p, i) => [p, i]));
        const months: Array<{ key: number; x: number; text: string }> = [];
        dates.forEach((d, i) => {
          if (i > 0 && d.getUTCDate() !== 1) return;
          const text = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
          months.push({ key: i, x: cell(i).x + textWidth(text) / 2, text });
        });
        // A first month with only a few days gives way to the next one.
        if (months.length > 1 && months[1].x - months[0].x < 34) months.shift();
        const rowsShown = size >= 14 ? [0, 2, 4] : [0, 4];
        return {
          count: days.length,
          start: days.length - 1,
          height: Math.ceil(top + size * 7 + foot),
          hit: (px, py) => {
            const col = Math.floor((px - left) / size);
            const row = Math.floor((py - top) / size);
            return row < 0 || row > 6 || col < 0 ? null : (byPlace.get(col * 7 + row) ?? null);
          },
          move: (i, key) => i + (key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : key === 'ArrowRight' ? 7 : -7),
          point: (i) => ({
            x: cell(i).x + size / 2,
            y: cell(i).y,
            title: `${LONG_DAYS[place[i] % 7]}, ${dates[i].toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })}`,
            rows: [{ label: valueLabel, value: format(safe(values[i])) }],
          }),
          mark: (i) => (
            <rect x={cell(i).x - 1} y={cell(i).y - 1} width={size - gap + 2} height={size - gap + 2} rx={Math.min(5, size / 4)} fill="none" className="stroke-secondary-ink" strokeWidth={1.5} />
          ),
          svg: (
            <>
              {rowsShown.map((r) => (
                <text key={r} x={0} y={top + size * r + (size - gap) / 2 + 4} className="fill-muted text-caption">
                  {DAYS[r]}
                </text>
              ))}
              {placeLabels(months, left, Math.max(width, left + weeks * size), 8).map((m) => (
                <text key={m.key} x={m.x} y={11} textAnchor="middle" className="fill-muted text-caption">
                  {m.text}
                </text>
              ))}
              {days.map((_, i) => (
                <rect
                  key={i}
                  className="viz-fade"
                  style={delay(Math.min(500, Math.floor(place[i] / 7) * 22))}
                  x={cell(i).x}
                  y={cell(i).y}
                  width={size - gap}
                  height={size - gap}
                  rx={Math.min(4, size / 4)}
                  fill={heat(safe(values[i]), max)}
                />
              ))}
              {!hideKey && <HeatKey y={top + size * 7 + 18} right={Math.min(width, Math.max(left + 150, left + weeks * size - gap))} />}
            </>
          ),
        };
      }}
    />
  );
}

export interface HourGridProps extends VizValueProps {
  /** Seven rows from Monday, each with 24 hours. Counts by default. */
  grid: ReadonlyArray<readonly number[]>;
  /** The time zone the hours are in, for example "Asia/Bangkok". */
  timezone: string;
  valueLabel?: string;
  /** Optional custom formatter for cell values (e.g. spend, tokens, or p95 latency). */
  metricFormat?: (v: number) => string;
  /** Optional metric label shown in the hover card (overrides `valueLabel`). */
  unitLabel?: string;
}

const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** Pure geometry builder for HourGrid (exported for unit tests). */
export function buildHourGridDrawing(
  width: number,
  height: number,
  {
    grid,
    timezone,
    valueLabel = 'Requests',
    metricFormat,
    unitLabel,
    format = count,
  }: Pick<HourGridProps, 'grid' | 'timezone' | 'valueLabel' | 'metricFormat' | 'unitLabel' | 'format'>,
): VizDrawing {
  const show = metricFormat ?? format;
  const rowLabel = unitLabel ?? valueLabel;
  const max = maxOf(grid.flat());
  const zone = timezone.replace(/_/g, ' ');
  const left = 34;
  const bottom = height - 40;
  const w = (width - left) / 24;
  const h = bottom / 7;
  const gapX = Math.min(3, w * 0.16);
  const value = (i: number) => safe(grid[Math.floor(i / 24)]?.[i % 24]);
  // A handful of stray requests should not look like a working hour.
  const shade = (v: number) => (v < max * 0.02 ? 'var(--well)' : heat(v, max));
  const cell = (i: number) => ({ x: left + (i % 24) * w, y: Math.floor(i / 24) * h });
  let busiest = 0;
  for (let i = 1; i < 168; i++) if (value(i) > value(busiest)) busiest = i;
  return {
    count: 168,
    start: busiest,
    hit: (px, py) => {
      const c = Math.floor((px - left) / w);
      const r = Math.floor(py / h);
      return c < 0 || c > 23 || r < 0 || r > 6 ? null : r * 24 + c;
    },
    move: (i, key) => {
      const next = i + (key === 'ArrowDown' ? 24 : key === 'ArrowUp' ? -24 : key === 'ArrowRight' ? 1 : -1);
      return next < 0 || next > 167 ? i : next;
    },
    point: (i) => ({
      x: cell(i).x + w / 2,
      y: cell(i).y,
      title: `${LONG_DAYS[Math.floor(i / 24)]}, ${hour(i % 24)} to ${hour((i % 24) + 1)}`,
      rows: [{ label: rowLabel, value: show(value(i)) }],
      note: zone,
    }),
    mark: (i) => (
      <rect x={cell(i).x} y={cell(i).y} width={w} height={h} rx={5} fill="none" className="stroke-secondary-ink" strokeWidth={1.5} />
    ),
    svg: (
      <>
        {DAYS.map((d, r) => (
          <text key={d} x={0} y={r * h + h / 2 + 4} className="fill-muted text-caption">
            {d}
          </text>
        ))}
        {Array.from({ length: 168 }, (_, i) => (
          <rect
            key={i}
            className="viz-fade"
            style={delay((i % 24) * 12)}
            x={cell(i).x + gapX / 2}
            y={cell(i).y + 1.5}
            width={w - gapX}
            height={Math.max(1, h - 3)}
            rx={Math.min(4, w / 4)}
            fill={shade(value(i))}
          />
        ))}
        {placeLabels([0, 6, 12, 18, 23].map((x) => ({ key: x, x: left + (x + 0.5) * w, text: hour(x).slice(0, 2) })), left, width).map((l) => (
          <text key={l.key} x={l.x} y={bottom + 15} textAnchor="middle" className="fill-muted text-caption">
            {l.text}
          </text>
        ))}
        <text x={left} y={height - 4} className="fill-muted text-caption">
          {`Hours in ${zone}`}
        </text>
        {width >= 330 && <HeatKey y={height - 4} right={width} />}
      </>
    ),
  };
}

/** When things happen: weekdays down, hours across. */
export function HourGrid({
  grid,
  timezone,
  valueLabel = 'Requests',
  metricFormat,
  unitLabel,
  format = count,
  tickFormat: _,
  ...frame
}: HourGridProps) {
  return (
    <VizFrame
      name="HourGrid"
      height={214}
      {...frame}
      empty={grid.length === 0}
      draw={(width, height) =>
        buildHourGridDrawing(width, height, {
          grid,
          timezone,
          valueLabel,
          metricFormat,
          unitLabel,
          format,
        })
      }
    />
  );
}
