import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, X, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { InfoButton } from '../ui/Card';
import { IconTile } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { SearchableSelect } from '../ui/SearchableSelect';
import type { SetupTeam } from './types';

/** Label, control, and one line below it. A problem takes the place of the hint. */
export function Field({
  id,
  label,
  mark,
  info,
  hint,
  error,
  errorTestId,
  warn,
  warnTestId,
  className,
  children,
}: {
  id: string;
  label: string;
  /** Colour of what this field sets, when a chart shows it. */
  mark?: string;
  info?: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  errorTestId?: string;
  warn?: string | null;
  warnTestId?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('min-w-0', className)}>
      <div className="mb-1.5 flex min-h-4 items-center gap-1.5">
        {mark ? <span aria-hidden="true" style={{ background: mark }} className="size-[9px] shrink-0 rounded-[3px]" /> : null}
        <label htmlFor={id} className="min-w-0 text-caption font-medium text-mid">
          {label}
        </label>
        {info ? (
          <span className="-my-2">
            <InfoButton label={`About ${label}`} text={info} />
          </span>
        ) : null}
      </div>
      {children}
      {error ? (
        <p role="alert" data-testid={errorTestId} className="mt-1 text-caption font-medium text-bad">
          {error}
        </p>
      ) : warn ? (
        <p data-testid={warnTestId} className="mt-1 text-caption font-medium text-warn">
          {warn}
        </p>
      ) : hint ? (
        <p className="ledger-hint">{hint}</p>
      ) : null}
    </div>
  );
}

type FieldText = Omit<Parameters<typeof Field>[0], 'children'>;

/** A text or number box with its label. `id` is also the test id. */
export function TextField({
  id,
  label,
  mark,
  info,
  hint,
  error,
  errorTestId,
  warn,
  warnTestId,
  className,
  value,
  onChange,
  mono,
  money,
  ...rest
}: FieldText &
  Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'id' | 'className'> & {
    value: string;
    onChange: (value: string) => void;
    /** For IDs and addresses. */
    mono?: boolean;
    /** Dollars: a sign in front, 0 or more. */
    money?: boolean;
  }) {
  return (
    <Field {...{ id, label, mark, info, hint, error, errorTestId, warn, warnTestId, className }}>
      <MoneyFrame on={Boolean(money)}>
        <input
          {...(money ? { type: 'number', min: 0, step: 'any' } : { type: 'text' })}
          {...rest}
          id={id}
          data-testid={id}
          value={value}
          aria-invalid={error ? true : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={cn('ledger-input', (mono || money) && 'font-mono-tabular', money && 'pl-6', error && 'border-status-blocked')}
        />
      </MoneyFrame>
    </Field>
  );
}

/** Puts a dollar sign inside the box it wraps. */
export function MoneyFrame({ on = true, children }: { on?: boolean; children: ReactNode }) {
  if (!on) return children;
  return (
    <span className="relative block">
      <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-small text-muted">
        $
      </span>
      {children}
    </span>
  );
}

export function TeamSelect({
  id,
  testId,
  label,
  value,
  onChange,
  teams,
  info,
  hint,
  className,
}: {
  id: string;
  testId?: string;
  label: string;
  value: string;
  onChange: (teamId: string) => void;
  teams: readonly SetupTeam[];
  info?: ReactNode;
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <Field id={id} label={label} info={info} hint={teams.length ? hint : 'Add a team in the Budgets step first.'} className={className}>
      <SearchableSelect
        id={id}
        testId={testId}
        ariaLabel={label}
        value={value || teams[0]?.teamId || ''}
        disabled={teams.length === 0}
        onChange={onChange}
        options={teams.map((t) => ({
          value: t.teamId,
          label: t.name,
          hint: t.buName,
          searchText: `${t.name} ${t.buName} ${t.teamId}`,
        }))}
        placeholder={teams.length === 0 ? 'No teams yet' : 'Select a team…'}
        searchPlaceholder="Search teams or units…"
        emptyText="No matching teams."
      />
    </Field>
  );
}

/** A yes or no with one line of text. The whole row can be pressed. */
export function CheckRow({
  id,
  checked,
  onChange,
  disabled,
  children,
  detail,
  info,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: string;
  detail?: ReactNode;
  info?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1 rounded-xl border border-line bg-paper pr-2 transition-colors has-[label:hover]:border-line-strong">
      <label className={cn('flex min-h-11 min-w-0 flex-1 items-center gap-3 py-2 pl-3.5', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
        <input
          id={id}
          data-testid={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="size-4 shrink-0"
        />
        <span className="min-w-0 text-small">
          <span className="font-medium text-ink">{children}</span>
          {detail}
        </span>
      </label>
      {info ? <InfoButton label={`About: ${children}`} text={info} /> : null}
    </div>
  );
}

/** Copies a text and says so. Browsers only allow it on secure addresses, so it can also fail. */
export function CopyButton({
  value,
  label,
  id,
  testId,
  className = cn(linkClass, 'inline-flex min-h-10 items-center gap-1.5 text-small sm:min-h-8'),
}: {
  value: string;
  label: string;
  id?: string;
  testId?: string;
  className?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);
  const Icon = state === 'copied' ? Check : state === 'failed' ? X : Copy;
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('failed');
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setState('idle'), 1800);
  }
  return (
    <button type="button" id={id} data-testid={testId} onClick={() => void copy()} className={className}>
      <Icon className={cn('size-3.5 shrink-0', state === 'copied' && 'text-good')} strokeWidth={1.75} aria-hidden="true" />
      <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : label}</span>
    </button>
  );
}

/** A value to take somewhere else, with a copy button. */
export function CopyRow({
  label,
  value,
  shown = value,
  copyLabel,
  copyTestId,
  testId,
  info,
}: {
  label: string;
  value: string | null;
  shown?: string | null;
  copyLabel: string;
  copyTestId: string;
  testId: string;
  info?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line bg-paper px-3.5 py-2.5">
      <div className="flex min-h-8 flex-wrap items-center gap-x-1 text-small">
        <span className="font-medium text-ink">{label}</span>
        {info ? <InfoButton label={`About ${label}`} text={info} /> : null}
        {value ? (
          <span className="ml-auto">
            <CopyButton value={value} label={copyLabel} testId={copyTestId} />
          </span>
        ) : null}
      </div>
      <code data-testid={testId} className="block text-caption break-all text-mid">
        {shown}
      </code>
    </div>
  );
}

/** A card that opens. For things most people skip. */
export function Disclosure({
  icon,
  title,
  finding,
  testId,
  children,
}: {
  icon: LucideIcon;
  title: string;
  finding: string;
  testId?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <details
      data-testid={testId}
      aria-labelledby={id}
      className="anim-rise group rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl px-[18px] py-4 transition-colors hover:bg-row-hover [&::-webkit-details-marker]:hidden">
        <IconTile icon={icon} tone="plain" />
        <span className="min-w-0 flex-1">
          <span id={id} className="block text-body font-semibold text-secondary-ink">
            {title}
          </span>
          <span className="block text-small text-mid">{finding}</span>
        </span>
        <ChevronDown
          className="size-4 shrink-0 text-muted transition-transform duration-200 group-open:rotate-180"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </summary>
      {children}
    </details>
  );
}
