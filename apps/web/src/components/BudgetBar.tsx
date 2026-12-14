import { motion } from 'framer-motion';
import type { BudgetStatus } from '@agy/shared';

interface BudgetBarProps {
  utilizationPct: number;
  status?: BudgetStatus;
  alertPct1?: number;
  alertPct2?: number;
  downgradePct?: number;
  hardStopPct?: number;
  showTicks?: boolean;
  showTickLabels?: boolean;
  compact?: boolean;
  className?: string;
}

function resolveFillColor(
  pct: number,
  status?: BudgetStatus,
  downgradePct = 90,
  alertPct1 = 70,
): string {
  const effectiveStatus: BudgetStatus =
    status ??
    (pct >= 100
      ? 'blocked'
      : pct >= downgradePct
        ? 'downgraded'
        : pct >= alertPct1
          ? 'alert'
          : 'healthy');

  switch (effectiveStatus) {
    case 'blocked':
      return 'bg-status-blocked hatch';
    case 'downgraded':
      return 'bg-status-downgraded hatch';
    case 'alert':
      return 'bg-status-alert hatch';
    case 'healthy':
    default:
      return 'bg-blue-4 hatch';
  }
}

export function BudgetBar({
  utilizationPct,
  status,
  alertPct1 = 70,
  alertPct2 = 85,
  downgradePct = 90,
  hardStopPct = 100,
  showTicks = true,
  showTickLabels = false,
  compact = false,
  className = '',
}: BudgetBarProps) {
  const safePct = Number.isFinite(utilizationPct) ? Math.max(0, utilizationPct) : 0;
  const clampedWidth = Math.min(safePct, 100);
  const fillClass = resolveFillColor(safePct, status, downgradePct, alertPct1);
  const ticks = [
    { pct: alertPct1, label: `${alertPct1}%` },
    { pct: alertPct2, label: `${alertPct2}%` },
    { pct: downgradePct, label: `${downgradePct}%` },
    { pct: hardStopPct, label: `${hardStopPct}%` },
  ];

  return (
    <div className={`w-full ${className}`}>
      <div
        role="progressbar"
        aria-valuenow={Math.round(safePct)}
        aria-valuemin={0}
        aria-valuemax={100}
        className={`relative w-full overflow-hidden rounded-full bg-well ${
          compact ? 'h-2' : 'h-2.5'
        }`}
      >
        <motion.div
          initial={false}
          animate={{ width: `${clampedWidth}%` }}
          transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
          className={`h-full rounded-full ${fillClass}`}
        />
        {showTicks &&
          ticks
            .filter((t) => t.pct > 0 && t.pct < 100)
            .map((tick) => (
              <span
                key={tick.pct}
                title={`Threshold: ${tick.label}`}
                style={{ left: `${tick.pct}%` }}
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-card/90"
              />
            ))}
      </div>
      {showTickLabels ? (
        <div className="relative mt-1 h-3.5 text-[10px] font-mono-tabular text-muted">
          <span className="absolute left-0">0%</span>
          <span style={{ left: `${alertPct1}%` }} className="absolute -translate-x-1/2">
            {alertPct1}%
          </span>
          <span style={{ left: `${alertPct2}%` }} className="absolute -translate-x-1/2">
            {alertPct2}%
          </span>
          <span
            style={{ left: `${downgradePct}%` }}
            className="absolute -translate-x-1/2 text-status-downgraded"
          >
            {downgradePct}%
          </span>
          <span className="absolute right-0 text-status-blocked">100%</span>
        </div>
      ) : null}
    </div>
  );
}
