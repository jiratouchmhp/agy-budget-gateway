import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { ChartNoAxesColumn, RotateCw, Table2 } from 'lucide-react';
import { Link } from '../../router';
import type { RouteInput } from '../../routes';
import { useDisplayCurrency } from '../../session';
import { cn } from '../../utils/cn';
import { useColorVersion } from '../ui/colors';
import { useUiWords } from '../ui/words';
import { HoverCard, type HoverPoint } from './HoverCard';
import { NumbersTable, type VizTable } from './NumbersTable';
import { clamp, type Rect } from './scale';
import { onFontsLoaded, type Format } from './text';
import './viz.css';

/** What every chart accepts. */
export interface VizBaseProps {
  /** What the chart shows, for people who use a screen reader. */
  label: string;
  /** Height of the drawing in pixels. The "See the numbers" row comes on top of it. */
  height?: number;
  /** Adds "See the numbers". */
  table?: VizTable;
  /** Shown on the same row as "See the numbers", for example a legend or a view switch. */
  header?: ReactNode;
  className?: string;
  testId?: string;
}

export interface VizValueProps extends VizBaseProps {
  /** How to write a value. Without it, values are US dollars shown in the organization's currency. */
  format?: Format;
  /** How to write an axis number, when it should be shorter than `format`. */
  tickFormat?: Format;
}

/** A place on the drawing that can be read, by pointing at it or with the arrow keys. */
export interface VizPoint extends HoverPoint {
  x: number;
  y: number;
}

/** Makes a place on the drawing a real link or button. */
export interface VizControl {
  rect: Rect;
  to?: RouteInput;
  onSelect?: () => void;
  pressed?: boolean;
  radius?: number;
}

export interface VizDrawing {
  svg?: ReactNode;
  html?: ReactNode;
  /** Height this drawing needs, when it differs from the one asked for. */
  height?: number;
  /** The drawing is ordinary text and controls, which need no pointing or arrow keys. */
  plain?: boolean;
  count: number;
  point: (i: number) => VizPoint;
  /** Which place is under the pointer. */
  hit: (x: number, y: number) => number | null;
  /** Drawn on top while a place is being read. */
  mark?: (i: number) => ReactNode;
  /** Where an arrow key leads. By default the arrows go one back or one on. */
  move?: (i: number, key: string) => number;
  /** Where reading starts from the keyboard. */
  start?: number;
  control?: (i: number) => VizControl;
}

interface Reading {
  i: number;
  via: 'mouse' | 'touch' | 'keys';
  x: number;
  y: number;
}

const KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

const say = (p: HoverPoint) =>
  [p.title, ...p.rows.map((r) => `${r.label} ${r.value}`), p.note].filter(Boolean).join(', ');

export type VizFrameProps = VizBaseProps & {
  name: string;
  /** Nothing to draw at all. */
  empty?: boolean;
  draw: (width: number, height: number) => VizDrawing;
};

interface VizErrorBoundaryProps {
  label: string;
  height: number;
  className?: string;
  children: ReactNode;
}

interface VizErrorBoundaryState {
  hasError: boolean;
}

interface VizErrorBoundaryInstance
  extends React.Component<VizErrorBoundaryProps, VizErrorBoundaryState> {
  state: VizErrorBoundaryState;
}

interface VizErrorBoundaryConstructor {
  new (props: VizErrorBoundaryProps): VizErrorBoundaryInstance;
  (props: VizErrorBoundaryProps): ReactNode;
  prototype: VizErrorBoundaryInstance;
  getDerivedStateFromError: () => VizErrorBoundaryState;
}

/**
 * Isolates unexpected chart rendering errors so the rest of the page stays usable.
 * Implemented as a callable `React.Component` constructor so React instantiates it with `new`
 * as a real error boundary while lightweight function-only test harnesses can still traverse it.
 */
function VizErrorBoundaryImpl(
  this: VizErrorBoundaryInstance | undefined,
  props: VizErrorBoundaryProps,
  context?: unknown,
): ReactNode {
  if (!new.target) {
    return props.children;
  }
  React.Component.call(this, props, context);
  this!.state = { hasError: false };
  return undefined;
}

VizErrorBoundaryImpl.prototype = Object.create(React.Component.prototype) as VizErrorBoundaryInstance;
VizErrorBoundaryImpl.prototype.constructor = VizErrorBoundaryImpl;

VizErrorBoundaryImpl.getDerivedStateFromError = (): VizErrorBoundaryState => ({ hasError: true });

VizErrorBoundaryImpl.prototype.componentDidCatch = function componentDidCatch(
  error: Error,
  info: React.ErrorInfo,
): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error('[VizErrorBoundary]', error, info.componentStack);
  }
};

VizErrorBoundaryImpl.prototype.render = function render(this: VizErrorBoundaryInstance) {
  if (!this.state.hasError) return this.props.children;
  return (
    <div
      role="alert"
      data-testid="viz-error-boundary"
      aria-label={this.props.label}
      className={cn(
        'flex w-full min-w-0 flex-col items-center justify-center rounded-xl border border-line bg-well/60 px-4 py-6 text-center',
        this.props.className,
      )}
      style={{ minHeight: Math.min(this.props.height, 180) }}
    >
      <p className="text-body font-medium text-ink">This chart could not be displayed.</p>
      <p className="mt-1 max-w-[46ch] text-small text-muted">
        Nothing was changed. Try again or reload the page if the problem continues.
      </p>
      <button
        type="button"
        onClick={() => this.setState({ hasError: false })}
        className="ledger-btn-secondary ledger-btn-sm mt-3"
      >
        <RotateCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        Try again
      </button>
    </div>
  );
};

export const VizErrorBoundary = VizErrorBoundaryImpl as unknown as VizErrorBoundaryConstructor;

/** Measures itself, draws, shows the hover card, listens to the arrow keys and swaps to the table. */
export function VizFrame(props: VizFrameProps) {
  return (
    <VizErrorBoundary
      label={props.label}
      height={props.height ?? 240}
      className={props.className}
    >
      <VizFrameInner {...props} />
    </VizErrorBoundary>
  );
}

function VizFrameInner({
  name,
  label,
  height = 240,
  table,
  header,
  className,
  testId,
  empty = false,
  draw,
}: VizFrameProps) {
  const words = useUiWords();
  const colorVersion = useColorVersion();
  const displayCurrency = useDisplayCurrency();
  const plot = useRef<HTMLDivElement>(null);
  const controls = useRef(new Map<number, HTMLElement>());
  const [width, setWidth] = useState(0);
  const [reading, setReading] = useState<Reading | null>(null);
  const [resting, setResting] = useState<number | null>(null);
  const [numbers, setNumbers] = useState(false);
  const [fonts, setFonts] = useState(0);
  useEffect(() => onFontsLoaded(() => setFonts((n) => n + 1)), []);

  useLayoutEffect(() => {
    const el = plot.current;
    if (!el) return;
    const measure = () => setWidth(Math.floor(el.clientWidth));
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [numbers]);

  // After the first drawing, switch the draw-in motion off for good.
  const outer = useRef<HTMLDivElement>(null);
  const visible = width > 0;
  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => outer.current?.setAttribute('data-drawn', ''), 1200);
    return () => clearTimeout(timer);
  }, [visible]);

  // `fonts`, `colorVersion`, and `displayCurrency` trigger a redraw when fonts, colors, or currency change.
  const drawing = useMemo(
    () => (width > 0 && !empty ? draw(width, height) : null),
    [draw, empty, width, height, fonts, colorVersion, displayCurrency.currency, displayCurrency.rate],
  );
  const active = reading && drawing && reading.i < drawing.count ? reading : null;
  const point = active && drawing ? drawing.point(active.i) : null;
  const home = drawing ? clamp(resting ?? drawing.start ?? 0, 0, Math.max(0, drawing.count - 1)) : 0;

  const close = useCallback(() => setReading(null), []);

  // A touch elsewhere puts the card away. So does scrolling, unless the keyboard is in use.
  const via = active?.via;
  useEffect(() => {
    if (!via) return;
    const outside = (e: PointerEvent) => {
      if (!plot.current?.contains(e.target as Node)) close();
    };
    const scrolled = () => (via === 'keys' ? setReading((r) => r && { ...r }) : close());
    document.addEventListener('pointerdown', outside);
    window.addEventListener('scroll', scrolled, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('scroll', scrolled, true);
    };
  }, [via, close]);

  function readAt(e: ReactPointerEvent) {
    if (!drawing || drawing.plain || !plot.current) return;
    const box = plot.current.getBoundingClientRect();
    const i = drawing.hit(e.clientX - box.left, e.clientY - box.top);
    if (i === null || i < 0 || i >= drawing.count) return close();
    setResting(i);
    setReading({ i, via: e.pointerType === 'touch' ? 'touch' : 'mouse', x: e.clientX, y: e.clientY });
  }

  function readByKey(i: number) {
    setResting(i);
    setReading({ i, via: 'keys', x: 0, y: 0 });
  }

  function onKeyDown(e: KeyboardEvent) {
    if (!drawing || drawing.plain || drawing.count === 0) return;
    if (e.key === 'Escape' && active) {
      e.stopPropagation();
      return close();
    }
    if (!KEYS.has(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const last = drawing.count - 1;
    let next: number;
    if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else if (!active) next = home;
    else if (drawing.move) next = drawing.move(active.i, e.key);
    else next = active.i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1);
    next = clamp(next, 0, last);
    readByKey(next);
    controls.current.get(next)?.focus();
  }

  function onFocus(e: FocusEvent) {
    const el = e.target as HTMLElement;
    if (!drawing || drawing.plain || drawing.count === 0 || !el.matches(':focus-visible')) return;
    const i = Number(el.dataset.vizControl ?? home);
    readByKey(i);
  }

  const makeControl = drawing?.control;
  const pointCount = drawing && !drawing.plain ? drawing.count : 0;
  const readable = pointCount > 0;
  const multiPoint = pointCount > 1;
  const plotHeight = drawing?.plain ? undefined : (drawing?.height ?? height);
  const singleSummary =
    pointCount === 1 && drawing
      ? (() => {
          const p = drawing.point(0);
          const bits = p.rows.map((r) => `${r.label} ${r.value}`).join(', ');
          return bits ? `${label}: ${bits}` : label;
        })()
      : null;
  const browseSummary =
    multiPoint && !table && drawing
      ? (() => {
          const first = drawing.point(0);
          const last = drawing.point(pointCount - 1);
          const fmt = (p: HoverPoint) =>
            `${p.title}: ${p.rows.map((r) => `${r.label} ${r.value}`).join(', ')}`;
          return `${label} (${pointCount} points). First: ${fmt(first)}. Last: ${fmt(last)}.`;
        })()
      : null;

  let anchor = { x: 0, y: 0 };
  if (active && point) {
    if (active.via === 'keys' && plot.current) {
      const box = plot.current.getBoundingClientRect();
      anchor = { x: box.left + point.x, y: box.top + point.y };
    } else anchor = { x: active.x, y: active.y };
  }

  return (
    <div ref={outer} data-viz={name} data-testid={testId} className={cn('w-full min-w-0', className)}>
      {(header || table) && (
        <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
          {header && <div className="min-w-0 flex-[1_1_220px]">{header}</div>}
          {table && (
            <button
              type="button"
              onClick={() => {
                close();
                setNumbers((v) => !v);
              }}
              className="ml-auto inline-flex min-h-10 items-center gap-1.5 rounded-[9px] border border-line bg-card px-3 text-small font-medium whitespace-nowrap text-ink transition-colors hover:border-line-strong hover:bg-well focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-plot sm:min-h-[30px]"
            >
              {numbers ? <ChartNoAxesColumn size={14} aria-hidden="true" /> : <Table2 size={14} aria-hidden="true" />}
              {numbers ? words.seeChart : words.seeNumbers}
            </button>
          )}
        </div>
      )}
      {numbers && table ? (
        <NumbersTable table={table} label={label} height={height} />
      ) : (
        <div
          ref={plot}
          role={multiPoint && !makeControl ? 'application' : readable && !makeControl ? 'img' : 'group'}
          aria-roledescription={multiPoint && !makeControl ? words.chart : undefined}
          aria-label={multiPoint ? `${label}. ${words.arrowKeys}` : (singleSummary ?? label)}
          tabIndex={multiPoint && !makeControl ? 0 : undefined}
          onPointerMove={(e) => (e.pointerType !== 'touch' || e.buttons > 0) && readAt(e)}
          onPointerDown={(e) => e.pointerType === 'touch' && readAt(e)}
          onPointerLeave={(e) => e.pointerType !== 'touch' && active?.via === 'mouse' && close()}
          onPointerCancel={close}
          onKeyDown={onKeyDown}
          onFocus={onFocus}
          onBlur={() => active?.via === 'keys' && close()}
          className={cn(
            'relative w-full font-mono-tabular outline-offset-4 focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-plot',
            readable && 'touch-pan-y select-none',
          )}
          style={{ height: plotHeight }}
        >
          {browseSummary ? <span className="sr-only">{browseSummary}</span> : null}
          {empty && (
            <p className="grid h-full place-items-center rounded-xl bg-well/60 px-4 text-center text-small text-muted">
              {words.nothingToShow}
            </p>
          )}
          {drawing && (
            <>
              {drawing.svg && (
                <svg
                  width={width}
                  height={plotHeight}
                  viewBox={`0 0 ${width} ${plotHeight}`}
                  aria-hidden="true"
                  className="absolute inset-0 block overflow-visible"
                >
                  {drawing.svg}
                </svg>
              )}
              {drawing.html}
              {active && drawing.mark && (
                <svg
                  width={width}
                  height={plotHeight}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 block overflow-visible"
                >
                  {drawing.mark(active.i)}
                </svg>
              )}
              {makeControl &&
                Array.from({ length: drawing.count }, (_, i) => {
                  const { rect, to, onSelect, pressed, radius = 6 } = makeControl(i);
                  const shared = {
                    'data-viz-control': i,
                    ref: (el: HTMLElement | null) => {
                      if (el) controls.current.set(i, el);
                      else controls.current.delete(i);
                    },
                    tabIndex: i === home ? 0 : -1,
                    'aria-label': say(drawing.point(i)),
                    className:
                      'absolute block focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-plot',
                    style: { left: rect.x, top: rect.y, width: rect.w, height: rect.h, borderRadius: radius },
                  };
                  if (to) return <Link key={i} {...shared} to={to} />;
                  if (onSelect)
                    return <button key={i} type="button" {...shared} aria-pressed={pressed} onClick={onSelect} />;
                  return <div key={i} role="img" {...shared} />;
                })}
            </>
          )}
          {readable && !makeControl && (
            <p className="sr-only" aria-live="polite">
              {active?.via === 'keys' && point ? say(point) : ''}
            </p>
          )}
          {point && <HoverCard point={point} x={anchor.x} y={anchor.y} />}
        </div>
      )}
    </div>
  );
}
