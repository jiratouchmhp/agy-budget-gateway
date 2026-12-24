import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { Eye, EyeOff, type LucideIcon } from 'lucide-react';
import type { ModelProvider } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatProviderLabel } from '../../../utils/format';
import { InfoButton } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import type { Tone } from '../../ui/tones';

/** Title of a step, with one short sentence and room for a button. */
export function StepTitle({ title, info, action }: { title: string; info?: ReactNode; action?: ReactNode }) {
  return (
    <div className="anim-fade flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 items-center gap-1">
        <h3 className="text-lead font-semibold tracking-[-0.01em] text-balance text-secondary-ink">{title}</h3>
        {info ? <InfoButton label={`About: ${title}`} text={info} /> : null}
      </div>
      {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
    </div>
  );
}

/** A label, its field, and a line under it only when there is something to say. */
export function Field({
  id,
  label,
  info,
  optional,
  note,
  className,
  children,
}: {
  id: string;
  label: string;
  info?: ReactNode;
  optional?: boolean;
  note?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('min-w-0', className)}>
      <div className="mb-1.5 flex h-4 items-center gap-0.5">
        <label htmlFor={id} className="ledger-label mb-0">
          {label}
          {optional ? <span className="font-normal text-muted"> (optional)</span> : null}
        </label>
        {info ? <InfoButton label={`About: ${label}`} text={info} /> : null}
      </div>
      {children}
      {note ? <div className="mt-1.5 text-caption text-muted">{note}</div> : null}
    </div>
  );
}

/** Arrow keys move between the choices, as in any group of radio buttons. */
export function ChoiceGroup({
  label,
  id,
  testId,
  className,
  children,
}: {
  label: string;
  id?: string;
  testId?: string;
  className?: string;
  children: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!by) return;
    const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])'));
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    const next = all[(at + by + all.length) % all.length];
    next.focus();
    next.click();
  };
  return (
    <div id={id} data-testid={testId} role="radiogroup" aria-label={label} onKeyDown={onKeyDown} className={className}>
      {children}
    </div>
  );
}

/** Border, background and hover of anything that can be picked. */
export function pickable(selected: boolean, disabled = false): string {
  return cn(
    'rounded-xl border text-left transition-[border-color,background-color,box-shadow] duration-200',
    selected
      ? 'border-plot bg-accent-subtle/60 shadow-[0_0_0_1px_var(--plot)]'
      : disabled
        ? 'cursor-not-allowed border-line bg-paper'
        : 'border-line bg-card shadow-[var(--elevation-button)] hover:border-line-strong hover:bg-row-hover',
  );
}

/** The round mark of a choice. */
export function PickMark({ selected, className }: { selected: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-[18px] shrink-0 place-items-center rounded-full border transition-colors duration-200',
        selected ? 'border-plot-fill bg-plot-fill' : 'border-line-strong bg-card',
        className,
      )}
    >
      <span className={cn('size-1.5 rounded-full bg-white transition-transform duration-200', !selected && 'scale-0')} />
    </span>
  );
}

/** A big choice: picture, name, one sentence, and what comes with it. */
export function ChoiceCard({
  selected,
  disabled,
  onSelect,
  icon,
  tone,
  title,
  text,
  testId,
  order = 0,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  icon: LucideIcon;
  tone?: Tone;
  title: string;
  text: string;
  testId: string;
  order?: number;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      data-testid={testId}
      onClick={onSelect}
      style={{ animationDelay: `${order * 45}ms` }}
      className={cn('anim-rise flex min-w-0 flex-col p-4', pickable(selected, disabled))}
    >
      <span className="flex w-full items-start justify-between gap-2">
        <IconTile icon={icon} tone={disabled ? 'plain' : tone} className={selected && !tone ? 'bg-card!' : undefined} />
        <PickMark selected={selected} />
      </span>
      <span className={cn('mt-3 text-body font-semibold', disabled ? 'text-muted' : 'text-secondary-ink')}>{title}</span>
      <span className={cn('mt-0.5 text-small', disabled ? 'text-muted' : 'text-mid')}>{text}</span>
      {children ? <span className="mt-auto block w-full pt-3.5">{children}</span> : null}
    </button>
  );
}

/** Vendors as cards with their logos. */
export function VendorPicker({
  id,
  testId,
  label,
  options,
  value,
  onChange,
}: {
  id: string;
  testId: string;
  label: string;
  options: readonly ModelProvider[];
  value: ModelProvider;
  onChange: (provider: ModelProvider) => void;
}) {
  return (
    <ChoiceGroup id={id} testId={testId} label={label} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {options.map((provider) => (
        <button
          key={provider}
          type="button"
          role="radio"
          aria-checked={provider === value}
          data-testid={`${testId}-${provider}`}
          onClick={() => onChange(provider)}
          className={cn('flex min-h-[46px] min-w-0 items-center gap-2 px-2 py-1.5', pickable(provider === value))}
        >
          <VendorMark provider={provider} />
          <span className="min-w-0 text-small leading-tight font-medium text-ink">
            {provider === 'custom_openai'
              ? 'Another server'
              : provider === 'google'
                ? 'Google AI Studio'
                : formatProviderLabel(provider)}
          </span>
        </button>
      ))}
    </ChoiceGroup>
  );
}

/** A box for a key: hidden until someone asks to see it. */
export function SecretInput({
  id,
  testId,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  testId: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;
  return (
    <div className="relative">
      <input
        id={id}
        data-testid={testId}
        type={visible ? 'text' : 'password'}
        autoComplete="new-password"
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ledger-input pr-11 font-mono-tabular"
      />
      <button
        type="button"
        aria-label={visible ? 'Hide key' : 'Show key'}
        onClick={() => setVisible((now) => !now)}
        className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r-[9px] text-muted transition-colors hover:text-ink"
      >
        <Icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}

const NOTICE: Record<'bad' | 'warn' | 'good', string> = {
  bad: 'border-status-blocked-border bg-bad-soft text-bad',
  warn: 'border-status-alert-border bg-warn-soft text-warn',
  good: 'border-status-healthy-border bg-good-soft text-good',
};

/** Something that needs attention now. Errors are read out by screen readers. */
export function Notice({
  tone = 'bad',
  icon: Icon,
  title,
  children,
  testId,
}: {
  tone?: keyof typeof NOTICE;
  icon: LucideIcon;
  title?: string;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      data-testid={testId}
      className={cn('anim-fade flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-small', NOTICE[tone])}
    >
      <Icon className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <div className="min-w-0 break-words">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className={title ? 'text-ink' : undefined}>{children}</div> : null}
      </div>
    </div>
  );
}

/** Label and value pairs, one line each. */
export function Facts({ items }: { items: ReadonlyArray<{ label: string; value: ReactNode }> }) {
  return (
    <dl className="divide-y divide-line text-small">
      {items.map((item) => (
        <div key={item.label} className="flex items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0">
          <dt className="shrink-0 text-muted">{item.label}</dt>
          <dd className="min-w-0 text-right font-medium break-words text-ink">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
