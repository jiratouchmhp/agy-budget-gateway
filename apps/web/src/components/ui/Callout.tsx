import type { ReactNode } from 'react';
import { CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { cn } from '../../utils/cn';

export type CalloutTone = 'info' | 'good' | 'warn' | 'bad';

const LOOK = {
  info: { box: 'border-accent-border bg-accent-subtle', mark: 'text-plot', icon: Info },
  good: { box: 'border-status-healthy-border bg-good-soft', mark: 'text-good', icon: CircleCheck },
  warn: { box: 'border-status-alert-border bg-warn-soft', mark: 'text-warn', icon: TriangleAlert },
  bad: { box: 'border-status-blocked-border bg-bad-soft', mark: 'text-bad', icon: TriangleAlert },
} as const;

/** A message inside a card or a form: what happened and, when there is one, what to do about it. */
export function Callout({
  tone = 'info',
  title,
  children,
  action,
  alert = false,
  testId,
  className,
}: {
  tone?: CalloutTone;
  title?: ReactNode;
  children?: ReactNode;
  /** A small button on the right. */
  action?: ReactNode;
  /** Read it out as soon as it appears. For errors. */
  alert?: boolean;
  testId?: string;
  className?: string;
}) {
  const look = LOOK[tone];
  return (
    <div
      role={alert ? 'alert' : undefined}
      data-testid={testId}
      className={cn('anim-pop flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-small text-ink', look.box, className)}
    >
      <look.icon className={cn('mt-0.5 size-4 shrink-0', look.mark)} strokeWidth={1.75} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5 break-words">
        {title ? <p className={cn('font-semibold', look.mark)}>{title}</p> : null}
        {children}
      </div>
      {action}
    </div>
  );
}
