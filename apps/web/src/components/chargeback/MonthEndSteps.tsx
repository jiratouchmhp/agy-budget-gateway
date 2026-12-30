import { useEffect, useRef, useState } from 'react';
import type { BillingPeriodClosure, MonthCloseStep } from '@agy/shared';
import { Check, Copy } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatHumanDate } from '../finops/finopsFormat';
import { Card } from '../ui/Card';
import type { ChargebackCurrencyOverride } from './costCentres';

const DAY = 86_400_000;
const ORDER: readonly MonthCloseStep[] = ['collecting', 'review', 'closed'];

/** The four steps from collecting costs to sending the statement, with the real state of the month. */
export function MonthEndSteps({
  step,
  month,
  startDay,
  endsOn,
  today,
  lock,
  lockedCurrency,
  timezone,
}: {
  step: MonthCloseStep;
  /** YYYY-MM */
  month: string;
  startDay: number;
  /** First day after the month. */
  endsOn: string;
  today: string;
  lock: BillingPeriodClosure | null;
  lockedCurrency?: ChargebackCurrencyOverride | null;
  timezone?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);
  const from = `${month}-${String(startDay).padStart(2, '0')}`;
  const lastDay = new Date(Date.parse(endsOn) - DAY).toISOString().slice(0, 10);
  const length = Date.parse(endsOn) - Date.parse(from);
  const passed = Math.min(1, Math.max(0, (Date.parse(today) + DAY - Date.parse(from)) / length));
  const now = step === 'collecting' ? 0 : step === 'review' ? 1 : 3;
  const checksum = lock?.exportSha256 ?? null;

  const steps = [
    {
      label: 'Collecting',
      note:
        startDay === 1
          ? `${formatHumanDate(from)}–${Number(lastDay.slice(8, 10))}`
          : `${formatHumanDate(from)}–${formatHumanDate(lastDay)}`,
    },
    { label: 'Review', note: ORDER.indexOf(step) > 0 ? 'Check figures' : `From ${formatHumanDate(endsOn)}` },
    { label: 'Close month', note: step === 'closed' && lock?.lockedAt ? `Closed ${formatHumanDate(lock.lockedAt, timezone)}` : 'Freezes exchange rate' },
    { label: 'Export', note: 'CSV / FOCUS 1.2' },
  ];

  return (
    <Card label="Month-end steps" testId="period-close-note">
      <ol className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((s, i) => {
          const done = i < now;
          const current = i === now;
          const width = done ? 100 : current ? (i === 0 ? Math.max(3, 100 * passed) : 100) : 0;
          return (
            <li key={s.label} aria-current={current ? 'step' : undefined}>
              <span aria-hidden="true" className="block h-[5px] overflow-hidden rounded-full bg-line">
                {width > 0 ? (
                  <span
                    style={{ width: `${width}%`, background: current && i > 0 ? 'var(--heat-2)' : 'var(--viz-1)' }}
                    className="anim-grow-x block h-full rounded-full"
                  />
                ) : null}
              </span>
              <span className="mt-2.5 flex items-center gap-1.5 text-body font-semibold text-secondary-ink">
                {done ? <Check className="size-4 text-good" strokeWidth={2.25} aria-label="Done" /> : null}
                {i + 1}. {s.label}
                {current ? <span className="rounded-full bg-accent-subtle px-2 text-caption font-semibold text-plot">Current</span> : null}
              </span>
              <span className={cn('block text-small', current ? 'text-mid' : 'text-muted')}>{s.note}</span>
            </li>
          );
        })}
      </ol>
      {step === 'closed' && lock ? (() => {
        const fxCurrency = lockedCurrency?.currency ?? lock.frozenCurrency;
        const fxRate = lockedCurrency?.rate ?? lock.frozenFxRate;
        return (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3 text-small text-mid">
          <span>
            Exchange rate locked ({fxCurrency}
            {fxCurrency !== 'USD' ? ` at ${fxRate}` : ''}).
          </span>
          {checksum ? (
            <button
              type="button"
              data-testid="period-lock-sha256-badge"
              aria-label={`Copy verification checksum ${checksum}`}
              onClick={() => {
                void navigator.clipboard?.writeText(checksum);
                setCopied(true);
                if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
              }}
              className="inline-flex min-h-10 items-center gap-1.5 font-code text-caption text-plot hover:underline sm:min-h-0"
            >
              {copied ? <Check className="size-3.5 text-good" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
              {copied ? 'Checksum copied' : `Checksum ${checksum.slice(0, 12)}…`}
            </button>
          ) : null}
        </div>
        );
      })() : null}
    </Card>
  );
}
