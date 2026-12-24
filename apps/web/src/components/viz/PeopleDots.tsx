import { selectPeopleOutliers } from '@agy/shared';
import { getActiveDisplayCurrency } from '../../utils/format';
import { VizFrame, type VizValueProps } from './VizFrame';
import { Dot, Note, delay, stagger } from './parts';
import { clamp, maxOf, overlaps, roundAbove, roundBelow, safe, type Rect } from './scale';
import { count, money, moneyTick, placeLabels, textWidth } from './text';

export interface PeopleBin {
  fromUsd: number;
  toUsd: number;
  count: number;
}

export interface PeopleDotsProps extends VizValueProps {
  /** Ranges of spend, lowest first. Each step is a fixed ratio. */
  bins: readonly PeopleBin[];
  /** The highest spenders. They are also counted in `bins`. */
  top: ReadonlyArray<{ userId: string; displayName: string; spendUsd: number }>;
  /** Makes each group of dots a button, for example to filter a list. */
  onSelect?: (bin: PeopleBin, index: number) => void;
  /** Index of the chosen bin, or the first and last of several. */
  selected?: number | readonly [first: number, last: number] | null;
}

/** More circles than this only slow the page down, so one dot then stands for several people. */
const MOST_DOTS = 2500;
const FOOT = 24;
const BIG = 7;

type Place = { kind: 'bin'; bin: number; x: number; y: number } | { kind: 'person'; who: number; bin: number; x: number; y: number };

const people = (n: number) => `${count(n)} ${n === 1 ? 'person' : 'people'}`;

/** One dot per person, further right for more spend. The highest spenders are large dots with a name. */
export function PeopleDots({ bins, top, onSelect, selected, format, tickFormat, ...frame }: PeopleDotsProps) {
  const show = format ?? money;
  const known = bins.filter((b) => safe(b.toUsd) > 0);
  const [first, last] = typeof selected === 'number' ? [selected, selected] : (selected ?? [0, bins.length - 1]);
  const isChosen = (b: PeopleBin) => {
    const i = bins.indexOf(b);
    return i >= first && i <= last;
  };
  const hasChoice = selected !== undefined && selected !== null;
  const everyone = known.reduce((a, b) => a + Math.max(0, Math.round(safe(b.count))), 0);

  return (
    <VizFrame
      name="PeopleDots"
      height={184}
      {...frame}
      empty={everyone === 0 && top.length === 0}
      draw={(width, height) => {
        const ratio = known.length > 0 && known[0].fromUsd > 0 ? known[0].toUsd / known[0].fromUsd : 1.18;
        const spends = top.map((t) => safe(t.spendUsd)).filter((v) => v > 0);
        const smallest = known[0] ? (known[0].fromUsd > 0 ? known[0].fromUsd : known[0].toUsd / Math.max(1.05, ratio)) : Math.min(...spends, 1) / 2;
        const widest = Math.max(known[known.length - 1]?.toUsd ?? 0, ...spends, smallest);
        // A narrow range, for example one person, is widened so that the scale still says something.
        const widen = widest / smallest < 10 ? 3 : 1;
        const lowest = smallest / widen;
        const highest = widest * widen;
        const base = height - FOOT;
        const span = Math.log(highest / lowest);
        const edge = 10;
        const xOf = (v: number) => edge + (width - edge * 2) * clamp(Math.log(Math.max(v, lowest) / lowest) / span, 0, 1);

        // Use the shared outlier selector so the chart dots match describePeopleSpread / describeTopSpenders.
        const rawRest = known.map((b) => Math.max(0, Math.round(safe(b.count))));
        const promoted = selectPeopleOutliers({ bins: known, top });
        const promotedSpends = promoted.map((t) => safe(t.spendUsd)).filter((v) => v > 0);

        // People drawn as large dots leave the small ones, so nobody is drawn twice.
        const rest = rawRest.slice();
        const binOf = (v: number) => {
          const i = known.findIndex((b) => v < b.toUsd);
          return i < 0 ? known.length - 1 : i;
        };
        const homes = promoted.map((t) => {
          const b = binOf(safe(t.spendUsd));
          if (b >= 0 && rest[b] > 0) rest[b] -= 1;
          return b;
        });
        const crowd = rest.reduce((a, b) => a + b, 0);
        const each = crowd <= MOST_DOTS ? 1 : [2, 5, 10, 20, 50, 100, 200, 500, 1000].find((k) => crowd / k <= MOST_DOTS) ?? Math.ceil(crowd / MOST_DOTS);
        const dots = rest.map((c) => (c > 0 ? Math.max(1, Math.round(c / each)) : 0));
        const most = maxOf(dots);

        const slot = known.length > 0 ? Math.min(...known.map((b) => xOf(b.toUsd) - xOf(b.fromUsd)).filter((w) => w > 0), width) : width;
        const room = base - 36;
        const biggest = crowd <= 12 ? 7 : crowd <= 120 ? 4.5 : 3.1;
        let across = 1;
        let r = biggest;
        for (; across < 12; across++) {
          r = Math.max(0.6, Math.min(biggest, slot / across / 2 - 0.25));
          if (Math.ceil(most / across) * (2 * r + 0.6) <= room) break;
        }
        const rise = Math.min(2 * r + 0.6, room / Math.max(1, Math.ceil(most / across)));
        const middle = (b: PeopleBin) => (xOf(b.fromUsd) + xOf(b.toUsd)) / 2;
        const tall = (i: number) => Math.ceil(dots[i] / across) * rise;
        const shade = (i: number) => {
          const at = dots.length > 1 ? (middle(known[i]) - edge) / (width - edge * 2) : 1;
          return `var(--heat-${at > 0.4 ? 5 : at > 0.2 ? 4 : 3})`;
        };

        // Large dots stack upwards until they stop touching.
        const largest = promoted.map((t, i) => ({ i, x: xOf(safe(t.spendUsd)) })).sort((a, b) => a.x - b.x);
        const set: Array<{ i: number; x: number; y: number }> = [];
        for (const d of largest) {
          const nearCrowd = Math.max(0, ...known.map((b, k) => (Math.abs(middle(b) - d.x) < BIG + slot / 2 ? tall(k) : 0)));
          let y = base - 10 - (nearCrowd > 0 ? nearCrowd + 4 : 0);
          while (set.some((s) => Math.hypot(s.x - d.x, s.y - y) < BIG * 2 + 1) && y > 26) y -= 4;
          set.push({ i: d.i, x: d.x, y: Math.max(20, y) });
        }

        const places: Place[] = [
          ...known.flatMap((b, i): Place[] => (rest[i] > 0 ? [{ kind: 'bin', bin: i, x: middle(b), y: base - tall(i) }] : [])),
          ...set.map((s): Place => ({ kind: 'person', who: s.i, bin: homes[s.i], x: s.x, y: s.y })),
        ].sort((a, b) => a.x - b.x);

        const ticks: Array<{ key: number; x: number; text: string }> = [];
        const { rate } = getActiveDisplayCurrency();
        const scale = format ? 1 : rate;
        const steps = highest / lowest < 100 ? [1, 2, 5] : [1];
        for (let p = Math.floor(Math.log10(lowest * scale)); 10 ** p <= highest * scale; p++) {
          for (const s of steps) {
            const v = (s * 10 ** p) / scale;
            if (v < lowest * 0.999 || v > highest * 1.001) continue;
            ticks.push({ key: p * 10 + s, x: xOf(v), text: tickFormat ? tickFormat(v) : format ? format(v) : moneyTick(v, v) });
          }
        }

        // Two short notes: how many are in the crowd, and how many stand apart.
        const notes: Array<{ x: number; y: number; text: string }> = [];
        const lastBin = rest.reduce((a, c, i) => (c > 0 ? i : a), -1);
        const place = (x: number, y: number, text: string) => {
          const w = textWidth(text, 600);
          const at = clamp(x, w / 2, width - w / 2);
          const box: Rect = { x: at - w / 2, y: y - 12, w, h: 15 };
          if (w > width || notes.some((n) => overlaps(box, { x: n.x - textWidth(n.text, 600) / 2, y: n.y - 12, w: textWidth(n.text, 600), h: 15 }, 6))) return;
          notes.push({ x: at, y, text });
        };
        let underUsd = 0;
        if (lastBin >= 0) {
          let lo = lastBin;
          let hi = 0;
          let peak = 0;
          rest.forEach((c, i) => {
            if (c === 0) return;
            lo = Math.min(lo, i);
            hi = Math.max(hi, i);
            peak = Math.max(peak, tall(i));
          });
          underUsd = roundAbove(known[lastBin].toUsd * scale) / scale;
          place((middle(known[lo]) + middle(known[hi])) / 2, base - peak - 9, set.length > 0 ? `${people(crowd)} under ${show(underUsd)}` : people(crowd));
        }
        if (set.length > 1 && lastBin >= 0 && promotedSpends.length > 0) {
          const minPromoted = Math.min(...promotedSpends);
          const over = roundBelow(minPromoted * scale) / scale;
          const height = Math.min(...set.map((s) => s.y));
          const x = (Math.min(...set.map((s) => s.x)) + Math.max(...set.map((s) => s.x))) / 2;
          // Only say "over" when every promoted dot sits strictly above the crowd and the rounded labels agree.
          const clearGap = known[lastBin].toUsd <= minPromoted && underUsd <= over;
          place(x, height - 14, clearGap ? `${people(set.length)} over ${show(over)}` : `The ${set.length} highest`);
        } else if (set.length > 0 && set.length <= 3) {
          for (const s of set) place(s.x, s.y - 14, `${promoted[s.i].displayName}, ${show(promoted[s.i].spendUsd)}`);
        }

        const range = (b: PeopleBin) => `${show(b.fromUsd)} to ${show(b.toUsd)}`;
        return {
          count: places.length,
          start: places.length - 1,
          hit: (px, py) => {
            let best = -1;
            let least = Infinity;
            places.forEach((p, i) => {
              if (p.kind === 'person' && Math.hypot(p.x - px, p.y - py) <= BIG + 4) {
                const d = Math.hypot(p.x - px, p.y - py) - 1000;
                if (d < least) [best, least] = [i, d];
              } else if (p.kind === 'bin' && Math.abs(p.x - px) < Math.max(slot, 6)) {
                const d = Math.abs(p.x - px);
                if (d < least) [best, least] = [i, d];
              }
            });
            return best < 0 ? null : best;
          },
          point: (i) => {
            const p = places[i];
            if (p.kind === 'person') return { x: p.x, y: p.y, title: promoted[p.who].displayName, rows: [{ label: 'Spend', value: show(promoted[p.who].spendUsd) }] };
            return { x: p.x, y: p.y, title: people(rest[p.bin]), rows: [{ label: 'Spend each', value: range(known[p.bin]) }] };
          },
          mark: (i) => {
            const p = places[i];
            if (p.kind === 'person') return <circle cx={p.x} cy={p.y} r={BIG + 3} fill="none" className="stroke-secondary-ink" strokeWidth={1.5} />;
            const w = Math.max(slot, 4) + 3;
            return <rect x={p.x - w / 2} y={p.y - 3} width={w} height={base - p.y + 3} rx={4} fill="var(--plot)" opacity={0.18} />;
          },
          control:
            onSelect && width >= 440
              ? (i) => {
                  const p = places[i];
                  const w = Math.max(slot, 4);
                  return {
                    rect: p.kind === 'person' ? { x: p.x - 12, y: p.y - 12, w: 24, h: 24 } : { x: p.x - w / 2, y: 20, w, h: base - 20 },
                    radius: p.kind === 'person' ? 12 : 4,
                    onSelect: () => onSelect(known[p.bin], bins.indexOf(known[p.bin])),
                    pressed: hasChoice && isChosen(known[p.bin]),
                  };
                }
              : undefined,
          svg: (
            <>
              <line x1={0} x2={width} y1={base} y2={base} className="stroke-line-strong" />
              {placeLabels(ticks, 0, width).map((t) => (
                <text key={t.key} x={t.x} y={height - 6} textAnchor="middle" className="fill-muted text-caption">
                  {t.text}
                </text>
              ))}
              {known.map((b, i) => {
                if (dots[i] === 0) return null;
                const wide = Math.min(slot / across, 2 * biggest + 1);
                const x0 = middle(b) - (wide * across) / 2;
                // One path per group: a line of no length with round ends is a dot, and costs far less than a circle.
                let d = '';
                for (let k = 0; k < dots[i]; k++) {
                  d += `M${(x0 + ((k % across) + 0.5) * wide).toFixed(1)} ${(base - 2 - r - Math.floor(k / across) * rise).toFixed(1)}h0`;
                }
                return (
                  <path
                    key={i}
                    className="viz-fade"
                    style={delay(stagger(i, known.length, 12, 450))}
                    d={d}
                    stroke={shade(i)}
                    strokeWidth={r * 2}
                    strokeLinecap="round"
                    fill="none"
                    opacity={isChosen(b) ? undefined : 0.3}
                  />
                );
              })}
              {set.map((s) => (
                <g key={promoted[s.i].userId} className="viz-fade" style={delay(450 + stagger(s.i, set.length, 40, 300))}>
                  <g opacity={homes[s.i] < 0 || isChosen(known[homes[s.i]]) ? undefined : 0.3}>
                    <Dot x={s.x} y={s.y} color="var(--viz-1)" r={BIG} />
                  </g>
                </g>
              ))}
              {notes.map((n) => (
                <g key={n.text} className="viz-fade">
                  <Note x={n.x} y={Math.max(12, n.y)}>
                    {n.text}
                  </Note>
                </g>
              ))}
              {each > 1 && (
                <text x={width} y={11} textAnchor="end" className="viz-halo fill-muted text-caption">
                  {`One small dot is about ${each} people`}
                </text>
              )}
            </>
          ),
        };
      }}
    />
  );
}
