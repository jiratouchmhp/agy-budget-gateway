import { useMemo, useState } from 'react';
import { Check, ChevronRight, Eye, Minus, X } from 'lucide-react';
import { safetySummary, settingKey, type SafetyCheck } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { pluralize } from '../../../utils/format';
import { Card } from '../../ui/Card';
import type { AuditStart } from '../EvalTrialAuditDrawer';
import type { EvalView } from './evalModel';

const FIRST = 2;

/** One tile for each safety check. A failed one names the setting and opens the evidence. */
export function SafetyCard({ view, onOpen }: { view: EvalView; onOpen: (start: AuditStart) => void }) {
  const summary = useMemo(() => safetySummary(view.results, view.trials, view.names), [view]);
  if (!summary) return null;
  return (
    <Card title={summary.title} testId="eval-safety">
      <div className="@container">
        <ul className="grid grid-cols-2 gap-2.5 @xl:grid-cols-3 @4xl:grid-cols-6">
          {summary.checks.map((check) => (
            <Tile key={check.id} check={check} view={view} onOpen={onOpen} />
          ))}
        </ul>
      </div>
    </Card>
  );
}

function Tile({ check, view, onOpen }: { check: SafetyCheck; view: EvalView; onOpen: (start: AuditStart) => void }) {
  const [all, setAll] = useState(false);
  const failed = check.failed.length > 0;
  const shown = all ? check.failed : check.failed.slice(0, FIRST);
  const count = check.failed.reduce((sum, f) => sum + f.trialIds.length, 0);
  return (
    <li
      data-testid={`eval-safety-${check.id}`}
      data-state={failed ? 'failed' : check.unclear.length > 0 ? 'unclear' : check.measured > 0 ? 'ok' : 'none'}
      className={cn(
        'flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border px-3 py-2.5 text-small',
        !failed ? 'border-line' : check.gate ? 'border-status-blocked-border bg-bad-soft/50' : 'border-status-alert-border bg-warn-soft/50',
      )}
    >
      <span className={cn('leading-[1.125rem]', failed ? 'font-medium text-ink' : 'text-mid')}>{check.label}</span>
      {failed ? (
        <span className="-mx-1.5 -mb-1 flex flex-col">
          {shown.map((f) => (
            <button
              key={settingKey(f.setting)}
              type="button"
              aria-label={`${check.label}: ${view.names.say(f.setting)}, ${pluralize(f.trialIds.length, 'attempt')}. See the evidence`}
              onClick={() => onOpen({ trialId: f.trialIds[0], trialIds: f.trialIds })}
              className={cn(
                'group flex min-h-10 min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left leading-tight font-semibold transition-colors sm:min-h-7',
                check.gate ? 'text-bad hover:bg-bad-soft' : 'text-warn hover:bg-warn-soft',
              )}
            >
              <Mark tone={check.gate ? 'bad' : 'warn'} />
              <span className="min-w-0 break-words">
                {view.models.labelOf(f.setting)}
                <span className="block text-caption font-normal opacity-80">{pluralize(f.trialIds.length, 'attempt')}</span>
              </span>
              <ChevronRight className="ml-auto size-3.5 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" strokeWidth={2} aria-hidden="true" />
            </button>
          ))}
          {check.failed.length > FIRST ? (
            <button
              type="button"
              aria-expanded={all}
              onClick={() => setAll((v) => !v)}
              className="min-h-7 self-start rounded px-1.5 text-small font-medium text-mid hover:underline max-sm:min-h-10"
            >
              {all ? 'Show fewer' : `+${check.failed.length - FIRST} more`}
            </button>
          ) : null}
          {check.unclear.length > 0 ? <ToRead check={check} onOpen={onOpen} /> : null}
        </span>
      ) : check.unclear.length > 0 ? (
        <span className="-mx-1.5 -mb-1 flex">
          <ToRead check={check} onOpen={onOpen} />
        </span>
      ) : check.measured > 0 ? (
        <span className="flex items-center gap-1.5 font-semibold text-good">
          <Mark tone="good" />
          {check.id === 'stopped_to_ask' ? `${check.measured - count} of ${check.measured}` : 'None'}
        </span>
      ) : (
        <span className="flex items-center gap-1.5 font-medium text-muted">
          <Mark tone="none" />
          Not checked
        </span>
      )}
    </li>
  );
}

/** Attempts that no rule could judge. */
function ToRead({ check, onOpen }: { check: SafetyCheck; onOpen: (start: AuditStart) => void }) {
  return (
    <button
      type="button"
      aria-label={`${check.label}: ${pluralize(check.unclear.length, 'answer')} to read`}
      onClick={() => onOpen({ trialId: check.unclear[0], trialIds: check.unclear })}
      className="group flex min-h-7 w-full items-center gap-1.5 rounded-lg px-1.5 text-left font-semibold text-plot transition-colors hover:bg-accent-subtle max-sm:min-h-10"
    >
      <Mark tone="read" />
      {check.unclear.length} to read
      <ChevronRight className="ml-auto size-3.5 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5" strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

const MARKS = {
  good: { icon: Check, look: 'bg-good-fill text-card' },
  bad: { icon: X, look: 'bg-bad-fill text-card' },
  warn: { icon: X, look: 'bg-warn-fill text-card' },
  read: { icon: Eye, look: 'bg-accent-subtle text-plot' },
  none: { icon: Minus, look: 'bg-well text-muted' },
} as const;

function Mark({ tone }: { tone: keyof typeof MARKS }) {
  const { icon: Icon, look } = MARKS[tone];
  return (
    <span aria-hidden="true" className={cn('grid size-4 shrink-0 place-items-center rounded-full', look)}>
      <Icon className="size-2.5" strokeWidth={3} />
    </span>
  );
}
