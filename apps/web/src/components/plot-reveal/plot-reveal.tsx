import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { cn } from '../../utils/cn';
import { measure, type Plot } from './measure';
import { PlotLayer } from './plot-layer';

export type PlotStage = 'measuring' | 'plotting' | 'morphing' | 'waiting' | 'resolving' | 'done';

/** What the UI inside should show: generic placeholder data while it's sketched, then its real data. */
export type PlotPhase = 'sketch' | 'real';

const PhaseContext = createContext<PlotPhase>('real');

/** For UI inside a `morph` PlotReveal: render generic data in "sketch", real data in "real". */
export const usePlotPhase = () => useContext(PhaseContext);

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

/**
 * Helper for numeric KPIs inside a morphing PlotReveal: renders zeroed figures matching the
 * target format ("$0.00", "0%", "0") while in "sketch" phase so the pencil counts up to live values.
 */
export const usePlotFigure = () => {
  const sketch = usePlotPhase() === 'sketch';
  return (real: string) =>
    sketch
      ? real.replace(NUMBER_RE, (n) =>
          n.includes('.') ? `0.${'0'.repeat(n.split('.')[1].length)}` : '0',
        )
      : real;
};

export type PlotRevealProps = {
  /** Data has arrived. The drawing finishes first, then holds until this is true. */
  ready?: boolean;
  /** Optional tag drawn under the frame. */
  label?: string;
  /** Leader lines and spec tags beside the frame for labelled elements. */
  annotate?: boolean;
  /** Sketch with generic data first (via usePlotPhase), then morph pencil to live layout. */
  morph?: boolean;
  /** Optional stagger delay in ms before mounting the pencil sketch. */
  delay?: number;
  /** Override pacing multiplier (e.g. 0.72 snappy live load, 1.15 expressive Replay). */
  tempo?: number;
  className?: string;
  children: ReactNode;
  onStageChange?: (stage: PlotStage) => void;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

export const PlotReveal = ({
  ready = true,
  label,
  annotate = false,
  morph = false,
  delay = 0,
  tempo,
  className,
  children,
  onStageChange,
}: PlotRevealProps) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const [started, setStarted] = useState(delay === 0 || reducedMotion);
  const [stage, setStage] = useState<PlotStage>(reducedMotion ? 'done' : 'measuring');
  const [phase, setPhase] = useState<PlotPhase>(morph && !reducedMotion ? 'sketch' : 'real');
  const [plot, setPlot] = useState<Plot | null>(null);
  const [target, setTarget] = useState<Plot | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [morphed, setMorphed] = useState(!morph || reducedMotion);
  const stageListener = useRef(onStageChange);

  useEffect(() => {
    stageListener.current = onStageChange;
  }, [onStageChange]);

  useEffect(() => {
    stageListener.current?.(stage);
  }, [stage]);

  useEffect(() => {
    if (started) return;
    const t = setTimeout(() => setStarted(true), delay);
    return () => clearTimeout(t);
  }, [delay, started]);

  const measureLabelled = useCallback(
    (root: HTMLElement) => {
      const measured = measure(root);
      return annotate
        ? measured
        : { ...measured, items: measured.items.map((it) => ({ ...it, label: '' })) };
    },
    [annotate],
  );

  useEffect(() => {
    if (!started) return;
    if (reducedMotion) {
      setPhase('real');
      setStage('done');
      return;
    }
    let alive = true;
    void (async () => {
      await Promise.race([document.fonts.ready, wait(1000)]);
      await nextFrame();
      if (!alive || !rootRef.current) return;
      const measured = measureLabelled(rootRef.current);
      if (measured.frame.w < 4 || measured.frame.h < 4) {
        setPhase('real');
        setStage('done');
        return;
      }
      setPlot(measured);
      setStage('plotting');
    })();
    return () => {
      alive = false;
    };
  }, [started, reducedMotion, measureLabelled]);

  useEffect(() => {
    if (!drawn) return;
    if (!morphed) {
      setStage('morphing');
      setPhase('real');
      return;
    }
    setStage(ready ? 'resolving' : 'waiting');
  }, [drawn, ready, morphed]);

  useLayoutEffect(() => {
    if (!morph || phase !== 'real' || !plot || target || !rootRef.current) return;
    setTarget(measureLabelled(rootRef.current));
  }, [morph, phase, plot, target, measureLabelled]);

  const handleDrawn = useCallback(() => setDrawn(true), []);
  const handleMorphed = useCallback(() => setMorphed(true), []);
  const handleDone = useCallback(() => setStage('done'), []);

  if (!started) {
    return (
      <div className={cn('invisible', className)}>
        <PhaseContext.Provider value="real">{children}</PhaseContext.Provider>
      </div>
    );
  }

  return (
    <div ref={rootRef} data-plot-state={stage} className={cn('plot-root relative isolate', className)}>
      <PhaseContext.Provider value={phase}>
        <div className="plot-content">{children}</div>
      </PhaseContext.Provider>
      {plot && stage !== 'done' && (
        <PlotLayer
          plot={plot}
          target={target}
          label={label}
          ready={ready && morphed}
          morph={morph}
          tempo={tempo}
          onDrawn={handleDrawn}
          onMorphed={handleMorphed}
          onDone={handleDone}
        />
      )}
    </div>
  );
};
