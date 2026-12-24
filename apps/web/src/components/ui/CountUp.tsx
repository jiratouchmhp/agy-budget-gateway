import { useLayoutEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from './motion';

const FIRST_MS = 650;
const CHANGE_MS = 350;

/**
 * A figure that counts up once when it first appears, and moves to the new value when it changes.
 * `format` receives numbers in between while it moves; `display` is what stays on screen.
 */
export function CountUp({
  value,
  format,
  display,
  className,
}: {
  value: number;
  format: (value: number) => string;
  /** Final text, when it says more than `format(value)`. */
  display?: string;
  className?: string;
}) {
  const [shown, setShown] = useState<number | null>(() => (prefersReducedMotion() ? null : 0));
  const from = useRef(0);
  const started = useRef(false);

  useLayoutEffect(() => {
    const start = from.current;
    const duration = started.current ? CHANGE_MS : FIRST_MS;
    if (start === value || !Number.isFinite(value) || prefersReducedMotion() || document.visibilityState === 'hidden') {
      from.current = value;
      started.current = true;
      setShown(null);
      return;
    }
    let frame = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, Math.max(0, now - t0) / duration);
      const at = start + (value - start) * (1 - (1 - p) ** 3);
      from.current = at;
      started.current = true;
      if (p < 1) {
        setShown(at);
        frame = requestAnimationFrame(step);
      } else {
        from.current = value;
        setShown(null);
      }
    };
    setShown(start);
    frame = requestAnimationFrame(step);
    // Browsers stop frames in hidden tabs. The figure must be right anyway.
    const safety = window.setTimeout(() => {
      cancelAnimationFrame(frame);
      from.current = value;
      setShown(null);
    }, duration + 400);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(safety);
    };
  }, [value]);

  return (
    <span className={className} style={{ fontVariantNumeric: 'tabular-nums lining-nums' }}>
      {shown === null ? (display ?? format(value)) : format(shown)}
    </span>
  );
}
