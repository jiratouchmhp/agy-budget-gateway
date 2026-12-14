import { useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { cn } from '../../utils/cn';
import type { Detail } from './details';
import { Grain } from './grain';
import type { Plot, Rect } from './measure';
import { ANNOTATION_GAP, HIFI, schedule, T, TEMPO } from './timeline';

type PlotLayerProps = {
  plot: Plot;
  target?: Plot | null;
  label?: string;
  ready: boolean;
  onDrawn: () => void;
  onDone: () => void;
  onMorphed?: () => void;
  morph?: boolean;
  tempo?: number;
};

const HIDDEN: Keyframe[] = [{ opacity: 0 }, { opacity: 0 }];

const EASE = 'cubic-bezier(0.22, 0.8, 0.24, 1)';
const CHIP_W = 260;

const timing = (a: 'draw' | 'fade' | 'mark' | 'write', t: number, d?: number, out?: number) => ({
  'data-a': a,
  'data-t': Math.round(t),
  ...(d ? { 'data-d': Math.round(d) } : {}),
  ...(out !== undefined && Number.isFinite(out) ? { 'data-out': Math.round(out) } : {}),
});

const KEYFRAMES = {
  draw: [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }],
  fade: [{ opacity: 0 }, { opacity: 1 }],
  mark: [
    { opacity: 0, transform: 'scale(0.4)' },
    { opacity: 1, transform: 'scale(1)' },
  ],
  write: [
    { clipPath: 'inset(-4px 100% -4px -2px)' },
    { clipPath: 'inset(-4px -2px -4px -2px)' },
  ],
} satisfies Record<string, Keyframe[]>;

const ERASE = {
  draw: [{ strokeDashoffset: 0 }, { strokeDashoffset: -1 }],
  write: [
    { clipPath: 'inset(-4px -2px -4px -2px)' },
    { clipPath: 'inset(-4px -2px -4px 100%)' },
  ],
  wipe: [
    { clipPath: 'inset(-3px -3px -3px -3px)' },
    { clipPath: 'inset(-3px -3px -3px 100%)' },
  ],
} satisfies Record<string, Keyframe[]>;

const ERASE_EASE = 'cubic-bezier(0.5, 0, 0.75, 0.6)';

const erasePiece = (el: Element, delay: number, base: number, activeTempo: number) => {
  const node = el as HTMLElement;
  const a = node.dataset.a;
  const frames = a === 'draw' ? ERASE.draw : a === 'write' ? ERASE.write : ERASE.wipe;
  const drawn = Number(node.dataset.d) || base;
  return node.animate(frames, {
    delay,
    duration: Math.max(120, Math.min(380, drawn * 0.6)) * activeTempo,
    easing: ERASE_EASE,
    fill: 'forwards',
  });
};

const DEFAULT_DURATION = { draw: T.draw, fade: 280, mark: 340, write: 360 };

const animatePiece = (el: Element, pace: number) => {
  const node = el as HTMLElement;
  const a = node.dataset.a as keyof typeof KEYFRAMES;
  const t = Number(node.dataset.t);
  const d = Number(node.dataset.d) || DEFAULT_DURATION[a];
  const runs = [
    node.animate(KEYFRAMES[a], {
      delay: t * pace,
      duration: d * pace,
      easing:
        a === 'fade' ? 'ease' : a === 'write' ? 'cubic-bezier(0.45, 0, 0.55, 1)' : EASE,
      fill: 'both',
    }),
  ];
  if (node.dataset.out) {
    runs.push(
      node.animate(ERASE.wipe, {
        delay: Number(node.dataset.out) * pace,
        duration: 280 * pace,
        easing: ERASE_EASE,
        fill: 'forwards',
      }),
    );
  }
  return runs;
};

const MORPH = {
  move: 620,
  sweep: 520,
  handoff: 0.15,
  ease: 'cubic-bezier(0.77, 0, 0.175, 1)',
  draw: 1450,
} as const;
const REPLAY_PACE = 0.5;

const crossPath = (it: Rect) =>
  `M${it.x} ${it.y} L${it.x + it.w} ${it.y + it.h} M${it.x + it.w} ${it.y} L${it.x} ${it.y + it.h}`;
const measurePath = (it: Rect) =>
  `M${it.x} ${it.y - 13} v8 M${it.x} ${it.y - 9} H${it.x + it.w} M${it.x + it.w} ${it.y - 13} v8`;
const rectFrame = (r: Rect): Keyframe => ({
  x: `${r.x}px`,
  y: `${r.y}px`,
  width: `${r.w}px`,
  height: `${r.h}px`,
});
const moved = (a: Rect, b: Rect) =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h) > 0.5;
const cssMatrix = (m: string) => m.replace(/\s+/g, ', ').replace('(, ', '(');

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;

const countUp = (from: string, to: string) => {
  const a = from.match(NUMBER) ?? [];
  const b = to.match(NUMBER) ?? [];
  if (a.length !== b.length || from.replace(NUMBER, '#') !== to.replace(NUMBER, '#')) return null;
  const parts = to.split(NUMBER);
  const value = (n: string) => parseFloat(n.replace(/,/g, ''));
  return (p: number) =>
    parts.reduce((out, part, i) => {
      if (i === 0) return part;
      const targetStr = b[i - 1];
      const decimals = targetStr.split('.')[1]?.length ?? 0;
      const fromVal = value(a[i - 1]);
      const targetVal = value(targetStr);
      const delta = targetVal - fromVal;
      const v =
        delta >= 0 ? fromVal + ((delta + 1) ** p - 1) : fromVal + delta * p;
      const shown = targetStr.includes(',')
        ? v.toLocaleString('en-US', {
            minimumFractionDigits: decimals,
            maximumFractionDigits: decimals,
          })
        : v.toFixed(decimals);
      return out + shown + part;
    }, '');
};

const pairDetails = (from: Detail[], to: Detail[]) => {
  const byEl = new Map<Element, Detail[]>();
  to.forEach((dt) => byEl.set(dt.el, [...(byEl.get(dt.el) ?? []), dt]));
  const used = new Map<Element, number>();
  return from.map((dt) => {
    const n = used.get(dt.el) ?? 0;
    used.set(dt.el, n + 1);
    return byEl.get(dt.el)?.[n] ?? null;
  });
};

type ChipProps = { x: number; y: number; t: number; align?: 'left' | 'center'; children: ReactNode };

const Chip = ({ x, y, t, align = 'left', children }: ChipProps) => (
  <foreignObject
    x={align === 'center' ? x - CHIP_W / 2 : x}
    y={y - 7}
    width={CHIP_W}
    height={14}
    {...timing('fade', t)}
  >
    <div className={cn('flex h-full items-center gap-1.5', align === 'center' && 'justify-center')}>
      {children}
    </div>
  </foreignObject>
);

const Tag = ({ children }: { children: ReactNode }) => (
  <span className="rounded-[2px] bg-plot px-1 font-mono text-[8.5px] leading-[13px] tracking-[0.08em] whitespace-nowrap text-paper uppercase">
    {children}
  </span>
);

const Note = ({ children }: { children: ReactNode }) => (
  <span className="bg-paper px-0.5 font-mono text-[9px] leading-[13px] tracking-[0.04em] whitespace-nowrap text-plot">
    {children}
  </span>
);

const cropMarks = (w: number, h: number) =>
  [
    [0, 0, -1, -1],
    [w, 0, 1, -1],
    [w, h, 1, 1],
    [0, h, -1, 1],
  ]
    .map(
      ([cx, cy, ox, oy]) =>
        `M${cx + ox * 14} ${cy} H${cx + ox * 5} M${cx} ${cy + oy * 14} V${cy + oy * 5}`,
    )
    .join(' ');

const textClone = (dt: Extract<Detail, { kind: 'text' }>, index: number, t: number, d: number) => {
  const el = document.createElement('span');
  el.dataset.detail = String(index);
  el.className = 'plot-words';
  el.textContent = dt.text;
  Object.assign(el.style, {
    left: `${dt.x}px`,
    top: `${dt.y}px`,
    height: `${dt.h}px`,
    lineHeight: `${dt.h}px`,
    ...dt.type,
  });
  el.style.lineHeight = `${dt.h}px`;
  el.dataset.a = 'write';
  el.dataset.t = String(Math.round(t));
  el.dataset.d = String(Math.round(d));
  return el;
};

const revealTimes = (plot: Plot, at: number[]) => {
  const times = new Map<Element, { t: number; i: number }>();
  plot.details.forEach((dt, i) => {
    const prev = times.get(dt.el);
    if (!prev || at[i] > prev.t) times.set(dt.el, { t: at[i], i });
  });
  return times;
};

export const PlotLayer = ({
  plot,
  target,
  label,
  ready,
  morph = false,
  tempo,
  onDrawn,
  onMorphed,
  onDone,
}: PlotLayerProps) => {
  const activeTempo = tempo ?? TEMPO;
  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const wordsRef = useRef<HTMLDivElement>(null);
  const plan = useMemo(() => schedule(plot), [plot]);
  const mountedAt = useRef(0);
  const { w: W, h: H, radius } = plot.frame;
  const col = W + ANNOTATION_GAP;
  const hasNotes = plan.rows.size > 0;

  useLayoutEffect(() => {
    const svg = svgRef.current;
    const host = wordsRef.current;
    if (!svg || !host) return;

    host.replaceChildren(
      ...plot.details.flatMap((dt, i) =>
        dt.kind === 'text' ? [textClone(dt, i, plan.detailAt[i], plan.detailDraw[i])] : [],
      ),
    );
    const pace = morph ? activeTempo * (MORPH.draw / Math.max(plan.drawnAt, 1)) : activeTempo;
    const runs = [...svg.querySelectorAll('[data-a]'), ...host.children].flatMap((el) =>
      animatePiece(el, pace),
    );
    const real = [plot.surface, ...plot.details.map((dt) => dt.el)].filter(
      (el): el is NonNullable<typeof el> => Boolean(el),
    );
    runs.push(...[...new Set(real)].map((el) => el.animate(HIDDEN, { duration: 1e9, fill: 'both' })));
    mountedAt.current = performance.now();
    const done = setTimeout(onDrawn, plan.drawnAt * pace);

    return () => {
      clearTimeout(done);
      runs.forEach((r) => r.cancel());
      host.replaceChildren();
    };
  }, [plot, plan, onDrawn, morph, activeTempo]);

  useEffect(() => {
    const svg = svgRef.current;
    const host = wordsRef.current;
    if (!ready || !svg || !host) return;
    const elapsed = performance.now() - mountedAt.current;
    const first = plan.revealAt.length > 0 ? Math.min(...plan.revealAt) : 0;
    const at = morph
      ? (t: number) => Math.max(0, (t - first) * activeTempo * REPLAY_PACE)
      : (t: number) => Math.max(0, t * activeTempo - elapsed);
    const runs: Animation[] = [];
    const show = (el: Element, t: number, duration: number) =>
      runs.push(
        el.animate([{ opacity: 0 }, { opacity: 1 }], {
          delay: at(t),
          duration: duration * activeTempo,
          easing: 'ease-out',
          fill: 'forwards',
        }),
      );
    const erased = new Set<Element>();
    const erase = (root: Element, t: number, spread = 80) => {
      const marks = [
        ...(root.matches('[data-a]') ? [root] : []),
        ...root.querySelectorAll('[data-a]'),
      ].filter((m) => !erased.has(m) && !(m as HTMLElement).dataset.out);
      marks.forEach((m, k) => {
        erased.add(m);
        runs.push(
          erasePiece(
            m,
            at(t) + ((k * 37) % 7) * (spread / 7) * activeTempo,
            HIFI.clear,
            activeTempo,
          ),
        );
      });
    };

    if (plot.surface) show(plot.surface, plan.surfaceAt, HIFI.surface);
    const arrives = revealTimes(plot, plan.revealAt);
    arrives.forEach(({ t, i }, el) => show(el, t, plan.revealDur[i]));
    plot.details.forEach((dt, i) => {
      const t = arrives.get(dt.el)?.t ?? plan.revealAt[i];
      for (const el of [
        ...svg.querySelectorAll(`[data-detail="${i}"]`),
        ...host.querySelectorAll(`[data-detail="${i}"]`),
      ]) {
        erase(el, t, 0);
      }
    });
    plot.items.forEach((_, i) =>
      svg.querySelectorAll(`[data-item="${i}"]`).forEach((el) => erase(el, plan.itemOut[i])),
    );
    plan.guides.forEach((_, i) =>
      svg.querySelectorAll(`[data-guide="${i}"]`).forEach((el) => erase(el, plan.guideOut[i], 0)),
    );
    plan.blocks.forEach((_, i) =>
      svg.querySelectorAll(`[data-block="${i}"]`).forEach((el) => erase(el, plan.blockOut[i], 0)),
    );
    erase(svg, plan.restAt, HIFI.rest * 0.6);
    erase(host, plan.restAt, HIFI.rest * 0.6);

    const done = setTimeout(onDone, at(plan.end));
    return () => {
      clearTimeout(done);
      runs.forEach((r) => r.cancel());
    };
  }, [ready, plot, plan, onDone, morph, activeTempo]);

  useEffect(() => {
    const svg = svgRef.current;
    const host = wordsRef.current;
    if (!target || !svg || !host) return;
    const runs: Animation[] = [];
    const counters: Array<{ el: Element; run: Animation; text: (p: number) => string }> = [];
    let end = 0;
    const safeH = Math.max(H, 1);
    const move = (el: Element, from: Keyframe, to: Keyframe, y: number) => {
      const delay = Math.max(0, Math.min(1, y / safeH)) * MORPH.sweep * activeTempo;
      end = Math.max(end, delay + MORPH.move * activeTempo);
      const run = el.animate([from, to], {
        delay,
        duration: MORPH.move * activeTempo,
        easing: MORPH.ease,
        fill: 'forwards',
      });
      runs.push(run);
      return run;
    };

    const items = new Map(target.items.map((it) => [it.el, it]));
    plot.items.forEach((a, i) => {
      const b = items.get(a.el);
      if (!b || !moved(a, b)) return;
      const group = svg.querySelector(`g[data-item="${i}"]`);
      group?.querySelectorAll(':scope > rect').forEach((r) => move(r, rectFrame(a), rectFrame(b), a.y));
      group?.querySelectorAll<SVGPathElement>(':scope > path[data-shape]').forEach((p) => {
        const draw = p.dataset.shape === 'cross' ? crossPath : measurePath;
        move(p, { d: `path("${draw(a)}")` }, { d: `path("${draw(b)}")` }, a.y);
      });
    });

    pairDetails(plot.details, target.details).forEach((b, i) => {
      const a = plot.details[i];
      if (!b || a.kind !== b.kind) return;
      if (a.kind === 'shape' && b.kind === 'shape' && moved(a, b)) {
        svg.querySelectorAll(`rect[data-detail="${i}"]`).forEach((r) =>
          move(r, rectFrame(a), rectFrame(b), a.y),
        );
      } else if (a.kind === 'path' && b.kind === 'path' && (a.d !== b.d || a.transform !== b.transform)) {
        svg.querySelectorAll(`path[data-detail="${i}"]`).forEach((p) =>
          move(
            p,
            { d: `path("${a.d}")`, transform: cssMatrix(a.transform) },
            { d: `path("${b.d}")`, transform: cssMatrix(b.transform) },
            a.y,
          ),
        );
      } else if (a.kind === 'text' && b.kind === 'text' && (moved(a, b) || a.text !== b.text)) {
        host.querySelectorAll(`[data-detail="${i}"]`).forEach((w) => {
          const run = move(
            w,
            { left: `${a.x}px`, top: `${a.y}px` },
            { left: `${b.x}px`, top: `${b.y}px` },
            a.y,
          );
          if (a.text !== b.text) {
            counters.push({
              el: w,
              run,
              text: countUp(a.text, b.text) ?? ((p) => (p < 0.5 ? a.text : b.text)),
            });
          }
        });
      }
    });

    let frame = 0;
    const tick = () => {
      let moving = false;
      counters.forEach(({ el, run, text }) => {
        const p = run.effect?.getComputedTiming().progress ?? (run.playState === 'finished' ? 1 : 0);
        el.textContent = text(p);
        moving ||= p < 1;
      });
      if (moving) frame = requestAnimationFrame(tick);
    };
    if (counters.length) frame = requestAnimationFrame(tick);

    const done = setTimeout(
      () => onMorphed?.(),
      Math.max(0, end - MORPH.move * MORPH.handoff * activeTempo),
    );
    return () => {
      clearTimeout(done);
      cancelAnimationFrame(frame);
      runs.forEach((r) => r.cancel());
    };
  }, [target, plot, H, onMorphed, activeTempo]);

  return (
    <>
      <svg
        ref={svgRef}
        aria-hidden
        className="plot-layer pointer-events-none absolute inset-0 size-full overflow-visible text-plot"
        fill="none"
        stroke="currentColor"
      >
        <defs>
          <pattern
            id={`${uid}-hatch`}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="5"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="1"
            />
          </pattern>
          <Grain
            id={`${uid}-grain`}
            region={{ x: -72, y: -72, w: W + 144 + (hasNotes ? 300 : 0), h: H + 144 }}
          />
        </defs>

        <g filter={`url(#${uid}-grain)`}>
          {plan.guides.map((g, i) => (
            <path
              key={`g${i}`}
              data-guide={i}
              d={g.d}
              pathLength={1}
              strokeDasharray="1"
              strokeOpacity={0.28}
              strokeWidth={0.8}
              {...timing('draw', g.t, g.dur)}
            />
          ))}
          {plan.blocks.map((b, i) => (
            <rect
              key={`b${i}`}
              data-block={i}
              x={b.x}
              y={b.y}
              width={b.w}
              height={b.h}
              pathLength={1}
              strokeDasharray="1"
              strokeOpacity={0.38}
              strokeWidth={0.9}
              {...timing('draw', b.t, b.dur)}
            />
          ))}
          <path d={cropMarks(W, H)} strokeOpacity={0.55} {...timing('fade', 0, 240)} />

          <rect
            x={0}
            y={0}
            width={W}
            height={H}
            rx={radius}
            pathLength={1}
            strokeDasharray="1"
            strokeOpacity={0.75}
            strokeWidth={1.1}
            {...timing('draw', T.frame, T.frameDraw)}
          />

          <path
            d={`M0 -17 v8 M0 -13 H${W} M${W} -17 v8 M-17 0 h8 M-13 0 V${H} M-17 ${H} h8`}
            pathLength={1}
            strokeDasharray="1"
            strokeOpacity={0.55}
            {...timing('draw', T.dims, 500)}
          />

          {plot.items.map((it, i) => {
            const t = plan.itemAt[i];
            const row = plan.rows.get(i);
            return (
              <g key={i} data-item={i}>
                {it.leaf && it.kind !== 'image' && (
                  <rect
                    x={it.x}
                    y={it.y}
                    width={it.w}
                    height={it.h}
                    rx={it.radius}
                    fill={`url(#${uid}-hatch)`}
                    stroke="none"
                    {...timing('fade', t + 180, 280, plan.hatchOut[i])}
                  />
                )}
                <rect
                  x={it.x}
                  y={it.y}
                  width={it.w}
                  height={it.h}
                  rx={it.radius}
                  pathLength={1}
                  strokeDasharray="1"
                  strokeOpacity={it.kind === 'text' ? 0.5 : 0.7}
                  {...timing('draw', t, plan.itemDraw[i])}
                />
                {it.kind === 'image' && (
                  <path
                    data-shape="cross"
                    d={crossPath(it)}
                    pathLength={1}
                    strokeDasharray="1"
                    strokeOpacity={0.4}
                    {...timing('draw', t + 150, 340)}
                  />
                )}
                {it.measure && (
                  <path
                    data-shape="measure"
                    d={measurePath(it)}
                    pathLength={1}
                    strokeDasharray="1"
                    strokeOpacity={0.65}
                    {...timing('draw', t + 240, 380)}
                  />
                )}
                {row !== undefined && (
                  <>
                    <circle
                      cx={it.x + it.w}
                      cy={it.y + it.h / 2}
                      r={1.8}
                      fill="currentColor"
                      stroke="none"
                      className="plot-mark"
                      {...timing('mark', t + 110)}
                    />
                    <path
                      d={`M${it.x + it.w + 3} ${it.y + it.h / 2} H${W}`}
                      strokeOpacity={0.35}
                      strokeWidth={0.8}
                      strokeDasharray="2 3"
                      {...timing('fade', t + 150, 280)}
                    />
                    <path
                      d={`M${W} ${it.y + it.h / 2} H${W + 8} L${W + 18} ${row} H${col - 4}`}
                      pathLength={1}
                      strokeDasharray="1"
                      strokeOpacity={0.5}
                      strokeWidth={0.9}
                      {...timing('draw', t + 150, 340)}
                    />
                  </>
                )}
              </g>
            );
          })}

          {plot.details.map((dt, i) => {
            const t = plan.detailAt[i];
            const d = plan.detailDraw[i];
            if (dt.kind === 'shape') {
              return (
                <rect
                  key={`d${i}`}
                  data-detail={i}
                  x={dt.x}
                  y={dt.y}
                  width={dt.w}
                  height={dt.h}
                  rx={dt.radius}
                  pathLength={1}
                  strokeDasharray="1"
                  strokeOpacity={0.85}
                  {...timing('draw', t, d)}
                />
              );
            }
            if (dt.kind === 'path') {
              return (
                <path
                  key={`d${i}`}
                  data-detail={i}
                  d={dt.d}
                  transform={dt.transform}
                  vectorEffect="non-scaling-stroke"
                  pathLength={1}
                  strokeDasharray="1"
                  strokeOpacity={0.9}
                  strokeWidth={1.2}
                  strokeLinejoin="round"
                  {...timing('draw', t, d)}
                />
              );
            }
            return null;
          })}
        </g>

        <g stroke="none">
          <Chip x={W / 2} y={-13} t={T.dims + 260} align="center">
            <Note>{Math.round(W)}</Note>
          </Chip>
          <Chip x={-13} y={H / 2} t={T.dims + 310} align="center">
            <Note>{Math.round(H)}</Note>
          </Chip>
          {label && (
            <Chip x={0} y={H + 15} t={T.frame + 360}>
              <Tag>{label}</Tag>
              <Note>
                {Math.round(W)}×{Math.round(H)}
                {radius ? ` · r${Math.round(radius)}` : ''}
              </Note>
            </Chip>
          )}
          {plot.items.map((it, i) => {
            const row = plan.rows.get(i);
            const t = plan.itemAt[i];
            return (
              <g key={i} data-item={i}>
                {row !== undefined && (
                  <Chip x={col} y={row} t={t + 340}>
                    <Tag>{it.label}</Tag>
                    <Note>{it.spec}</Note>
                  </Chip>
                )}
                {it.measure && (
                  <Chip x={it.x + it.w / 2} y={it.y - 9} t={t + 460} align="center">
                    <Note>{Math.round(it.w)}</Note>
                  </Chip>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      <div ref={wordsRef} aria-hidden className="plot-layer pointer-events-none absolute inset-0" />
    </>
  );
};
