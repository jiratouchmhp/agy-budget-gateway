import { useEffect, useState } from 'react';
import { animate, useMotionValue } from 'framer-motion';

export type AnimatedNumberFormat = 'currency' | 'currency4' | 'integer' | 'percent';

interface AnimatedNumberProps {
  value: number;
  format?: AnimatedNumberFormat;
  className?: string;
  prefix?: string;
  suffix?: string;
}

function formatDisplay(val: number, format: AnimatedNumberFormat): string {
  const safe = Number.isFinite(val) ? val : 0;
  switch (format) {
    case 'currency':
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(safe);
    case 'currency4':
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 4,
        maximumFractionDigits: 4,
      }).format(safe);
    case 'percent':
      return `${safe.toFixed(1)}%`;
    case 'integer':
    default:
      return Math.round(safe).toLocaleString('en-US');
  }
}

export function AnimatedNumber({
  value,
  format = 'integer',
  className = '',
  prefix = '',
  suffix = '',
}: AnimatedNumberProps) {
  const safeTarget = Number.isFinite(value) ? value : 0;
  const motionVal = useMotionValue(safeTarget);
  const [rendered, setRendered] = useState(() => formatDisplay(safeTarget, format));

  useEffect(() => {
    const controls = animate(motionVal, safeTarget, {
      duration: 0.42,
      ease: [0.22, 1, 0.36, 1],
      onUpdate: (latest) => {
        setRendered(formatDisplay(latest, format));
      },
    });
    return () => controls.stop();
  }, [safeTarget, format, motionVal]);

  return (
    <span className={`font-mono-tabular ${className}`}>
      {prefix}
      {rendered}
      {suffix}
    </span>
  );
}
