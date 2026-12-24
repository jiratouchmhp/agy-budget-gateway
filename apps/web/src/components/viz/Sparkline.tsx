import { useEffect, useId, useRef } from 'react';
import { cn } from '../../utils/cn';
import { Fade, svgId } from './parts';
import { maxOf, minOf, safe, smoothPath, type Pt } from './scale';
import { money, type Format } from './text';
import './viz.css';

export interface SparklineProps {
  values: readonly number[];
  color?: string;
  /** What it shows. The first, highest and last values are added for people who use a screen reader. */
  label: string;
  height?: number;
  format?: Format;
  className?: string;
}

const W = 110;

/**
 * A small line for a table row or a figure. It has no hover card and no tab stop, because a table can hold fifty of
 * them. The page should show the same numbers in full somewhere else.
 */
export function Sparkline({ values, color = 'var(--viz-1)', label, height = 28, format = money, className }: SparklineProps) {
  const id = svgId(useId());
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => root.current?.setAttribute('data-drawn', ''), 1200);
    return () => clearTimeout(timer);
  }, []);

  const n = values.length;
  const high = maxOf(values);
  const low = minOf(values);
  const span = (high - low) * 1.05 || 1;
  const points: Pt[] = values.map((v, i) => [
    n === 1 ? W - 4 : 2 + ((W - 6) * i) / (n - 1),
    height - 3 - ((height - 7) * (safe(v) - low)) / span,
  ]);
  const line = smoothPath(points);
  const end = points[n - 1];
  const words =
    n === 0
      ? `${label}: no data`
      : `${label}: from ${format(safe(values[0]))} to ${format(safe(values[n - 1]))}, highest ${format(maxOf(values, -Infinity))}`;

  return (
    <span
      ref={root}
      data-viz="Sparkline"
      role="img"
      aria-label={words}
      className={cn('relative block w-full', className)}
      style={{ height, maxWidth: W }}
    >
      {end && (
        <>
          <svg width="100%" height={height} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden="true" className="block overflow-visible">
            <Fade id={id} color={color} from={0.28} />
            <g className="viz-reveal">
              {n > 1 && high > low && <path d={`${line}L${end[0]} ${height}L2 ${height}Z`} fill={`url(#${id})`} />}
              {n > 1 && (
                <path d={line} fill="none" stroke={color} strokeWidth={1.75} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              )}
            </g>
          </svg>
          <i
            className="viz-fade absolute size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full"
            style={{ left: `${(100 * end[0]) / W}%`, top: end[1], background: color }}
          />
        </>
      )}
    </span>
  );
}
