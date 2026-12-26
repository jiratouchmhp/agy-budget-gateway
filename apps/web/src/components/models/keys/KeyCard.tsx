import type { CSSProperties, ReactNode } from 'react';
import type { ModelCatalogEntry, ModelProvider, ProviderCredential } from '@agy/shared';
import { formatHumanDate } from '../../finops/finopsFormat';
import { cn } from '../../../utils/cn';
import { formatRelativeTime, pluralize } from '../../../utils/format';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import type { Tone } from '../../ui/tones';
import { DonutChart } from '../../viz';
import { daysInTotal, daysLeft } from './keyRules';

/** The frame of one key: logo, name, state, a few facts, diagnostic note, and what can be done. */
export function KeyFrame({
  testId,
  provider,
  name,
  detail,
  state,
  expiryBadge,
  message,
  messageTone = 'plain',
  ring,
  facts,
  models,
  children,
}: {
  testId: string;
  provider: ModelProvider;
  name: string;
  detail: string;
  state: { tone: Tone; label: string };
  expiryBadge?: { tone: Tone; label: string } | null;
  message?: string | null;
  messageTone?: Tone;
  ring: ReactNode;
  facts: ReadonlyArray<{ label: string; value: ReactNode }>;
  models: readonly ModelCatalogEntry[] | null;
  children?: ReactNode;
}) {
  return (
    <article
      data-testid={testId}
      data-span={4}
      style={{ '--span': 4 } as CSSProperties}
      className="anim-rise flex flex-col rounded-2xl border border-line bg-card p-[18px] shadow-[var(--elevation-card)]"
    >
      <div className="flex items-start gap-3">
        <VendorMark provider={provider} size={42} className="rounded-xl" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-body font-semibold text-secondary-ink" title={name}>
            {name}
          </h2>
          <p className="truncate text-small text-muted" title={detail}>
            {detail}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Chip tone={state.tone}>{state.label}</Chip>
          {expiryBadge ? <Chip tone={expiryBadge.tone}>{expiryBadge.label}</Chip> : null}
        </div>
      </div>
      <div className="mt-4 flex flex-1 items-center gap-4">
        <div className="w-[84px] shrink-0">{ring}</div>
        <dl className="min-w-0 flex-1 space-y-1.5 text-small">
          {facts.map((f) => (
            <div key={f.label} className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-muted">{f.label}</dt>
              <dd className="min-w-0 truncate text-right font-medium text-ink">{f.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      {message ? (
        <p
          title={message}
          className={cn(
            'mt-3 line-clamp-2 rounded-lg px-2.5 py-1.5 text-caption',
            messageTone === 'bad'
              ? 'bg-bad-soft text-bad'
              : messageTone === 'warn'
                ? 'bg-warn-soft text-warn'
                : 'bg-paper text-mid',
          )}
        >
          {message}
        </p>
      ) : null}
      <div className="mt-4 flex min-h-10 flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <span className="min-w-0 text-small text-mid" title={models?.map((m) => m.displayName).join(', ')}>
          {models === null ? '' : models.length === 0 ? 'Not bound to any model' : `Used by ${pluralize(models.length, 'model')}`}
        </span>
        {children ? <span className="flex items-center gap-1.5">{children}</span> : null}
      </div>
    </article>
  );
}

/** Days left as a ring that empties. */
export function DaysRing({ credential }: { credential: ProviderCredential }) {
  const left = daysLeft(credential.expiresAt);
  const total = daysInTotal(credential);
  if (left === null || total === null) return <EndlessRing text="No expiry" label={`${credential.name} has no expiry date`} />;
  const color = left < 0 ? 'var(--bad-fill)' : left <= 30 ? 'var(--warn-fill)' : 'var(--viz-1)';
  return (
    <DonutChart
      label={`${credential.name}: ${left < 0 ? 'expired' : pluralize(left, 'day')}${left < 0 ? '' : ' left'}`}
      height={84}
      thickness={8}
      total={Math.max(total, 1)}
      parts={[{ id: 'left', label: 'Days left', value: left < 0 ? total : Math.max(left, total * 0.01), color, display: left < 0 ? 'Expired' : pluralize(left, 'day') }]}
      centre={
        <>
          <span className="font-mono-tabular text-lead leading-5 font-semibold">{Math.abs(left)}</span>
          <span className="text-caption text-muted">{left < 0 ? (left === -1 ? 'day ago' : 'days ago') : left === 1 ? 'day left' : 'days left'}</span>
        </>
      }
    />
  );
}

export function EndlessRing({ text, label }: { text: string; label: string }) {
  return (
    <div
      role="img"
      aria-label={label}
      className="grid size-[84px] place-content-center rounded-full border-[8px] border-well text-center text-caption leading-4 text-muted"
    >
      {text}
    </div>
  );
}

const STATES: Record<ProviderCredential['status'], { tone: Tone; label: string }> = {
  verified: { tone: 'good', label: 'Verified' },
  error: { tone: 'bad', label: 'Failed' },
  unverified: { tone: 'warn', label: 'Not tested' },
  disabled: { tone: 'plain', label: 'Disabled' },
};

export function stateOf(c: ProviderCredential): { tone: Tone; label: string } {
  const left = daysLeft(c.expiresAt);
  if (left !== null && left < 0) return { tone: 'bad', label: 'Expired' };
  return STATES[c.status];
}

export function expiryBadgeOf(c: ProviderCredential): { tone: Tone; label: string } | null {
  const left = daysLeft(c.expiresAt);
  if (left === null) return null;
  if (left < 0) return null; // Already shown as primary Expired state chip
  if (left <= 30) {
    return { tone: 'warn', label: left === 0 ? 'Expires today' : `Expires in ${left}d` };
  }
  return null;
}

export const checkedText = (c: ProviderCredential): string => (c.lastTestedAt ? formatRelativeTime(c.lastTestedAt) : 'Never');
export const expiresText = (c: ProviderCredential): string => (c.expiresAt ? formatHumanDate(c.expiresAt) : 'No date set');
