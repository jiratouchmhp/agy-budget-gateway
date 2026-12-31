import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Card, InfoButton, type CardProps } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { FactList } from '../ui/Page';
import type { Tone } from '../ui/tones';
import { ToggleSwitch } from './SettingsShared';
import type { SettingsCardState } from './settingsStore';

export interface Fact {
  label: ReactNode;
  value: ReactNode;
  /** Stacks value full-width below the label for URLs, email lists, and long identifiers. */
  stacked?: boolean;
}

/**
 * One group of settings. It shows the current values and changes to a form in place. `children` stay visible in both
 * and may hold switches that work without opening the form. Give them `order-1` to sit below the values.
 * Save appears as soon as something can be saved.
 */
export function SettingsCard({
  state,
  title,
  facts,
  form,
  onSave,
  saveLabel = 'Save',
  children,
  ...card
}: Omit<CardProps, 'title' | 'action'> & {
  /** Leave out for a card that only shows things. */
  state?: SettingsCardState;
  title: string;
  facts?: readonly Fact[];
  form?: ReactNode;
  onSave?: () => void;
  saveLabel?: string;
}) {
  const editing = Boolean(state?.editing && form);
  const active = editing || Boolean(state?.dirty);
  const formRef = useRef<HTMLFormElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);

  // Follow the person who pressed Edit, Save or Cancel, but do not take the focus when a tab opens.
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    if (editing) formRef.current?.querySelector<HTMLElement>('[data-form] :is(input, select)')?.focus();
    else editRef.current?.focus();
  }, [editing]);

  return (
    <Card
      span={4}
      {...card}
      title={title}
      action={
        <>
          {state?.dirty ? <Chip tone="warn">Unsaved</Chip> : null}
          {state?.canEdit && form && !editing ? (
            <button
              ref={editRef}
              type="button"
              aria-label={`Edit ${title}`}
              onClick={() => {
                moveFocus.current = true;
                state.edit();
              }}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Edit
            </button>
          ) : null}
        </>
      }
    >
      <form
        ref={formRef}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!state?.dirty || state.saving) return;
          moveFocus.current = editing;
          onSave?.();
        }}
        className="flex flex-1 flex-col gap-4"
      >
        {children}
        {editing ? (
          <div data-form="" className="anim-fade space-y-4">
            {form}
          </div>
        ) : facts ? (
          facts.some((f) => f.stacked) ? (
            <dl className="-my-2 divide-y divide-line">
              {facts.map((it, i) =>
                it.stacked ? (
                  <div key={i} className="space-y-1 py-2">
                    <dt className="text-small text-mid">{it.label}</dt>
                    <dd className="min-w-0 font-mono-tabular text-body font-semibold text-ink">{it.value}</dd>
                  </div>
                ) : (
                  <div key={i} className="flex items-baseline justify-between gap-6 py-2">
                    <dt className="min-w-0 shrink-0 text-small text-mid">{it.label}</dt>
                    <dd className="min-w-0 text-right font-mono-tabular text-body font-semibold text-ink">{it.value}</dd>
                  </div>
                ),
              )}
            </dl>
          ) : (
            <FactList items={facts} className="-my-2 [&_dd]:min-w-0 [&_dt]:shrink-0" />
          )
        ) : null}
        {state && active ? (
          <div className="anim-fade order-2 mt-auto space-y-3 border-t border-line pt-3.5">
            {state.error ? (
              <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
                {state.error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={!state.dirty || state.saving}
                aria-busy={state.saving || undefined}
                className={cn(state.leading ? 'ledger-btn-primary' : 'ledger-btn-secondary', 'ledger-btn-sm')}
              >
                {saveLabel}
              </button>
              <button
                type="button"
                disabled={state.saving}
                onClick={() => {
                  moveFocus.current = editing;
                  state.cancel();
                }}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

/** A label, its control and at most one short hint. */
export function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="ledger-label whitespace-normal">
        {label}
      </label>
      {children}
      {hint ? <p className="ledger-hint">{hint}</p> : null}
    </div>
  );
}

/** A switch with its name on the left. People who may not change it see On or Off instead. */
export function SwitchRow({
  id,
  label,
  name,
  info,
  hint,
  mark,
  checked,
  onChange,
  canEdit = true,
}: {
  /** Also the `data-testid`. */
  id: string;
  label: string;
  /** The full name for screen readers, when the label alone is not clear. */
  name?: string;
  info?: string;
  /** One short line below the label. */
  hint?: string;
  /** A small picture in front of the label. */
  mark?: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  canEdit?: boolean;
}) {
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="flex min-h-8 items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        {mark}
        <div className="min-w-0">
          <span className="flex min-w-0 items-center gap-1 text-small text-ink">
            {label}
            {info ? <InfoButton label={`About ${name ?? label}`} text={info} /> : null}
          </span>
          {hint ? (
            <p id={hintId} className="text-caption text-muted">
              {hint}
            </p>
          ) : null}
        </div>
      </div>
      {canEdit ? (
        <ToggleSwitch
          id={id}
          testId={id}
          label={name ?? label}
          describedBy={hintId}
          checked={checked}
          onChange={onChange}
        />
      ) : (
        <OnOff on={checked} />
      )}
    </div>
  );
}

export function OnOff({ on, off = 'Off' }: { on: boolean; off?: string }) {
  return <Chip tone={on ? 'good' : 'plain'}>{on ? 'On' : off}</Chip>;
}

/** An address or a table name. Pass `truncate` for single-line stacked URLs with a full hover tooltip. */
export function Code({ children, truncate = false }: { children: string; truncate?: boolean }) {
  return (
    <span
      title={truncate ? children : undefined}
      className={cn(
        'font-code text-caption font-medium',
        truncate ? 'block truncate' : 'break-all',
      )}
    >
      {children}
    </span>
  );
}

export interface Choice<T extends string> {
  id: T;
  label: string;
  hint?: string;
  icon: LucideIcon;
  /** Also the `id` of the button. */
  testId: string;
  disabled?: boolean;
}

/** One of a few, as tiles with an icon. */
export function ChoiceTiles<T extends string>({
  label,
  options,
  value,
  onChange,
  testId,
  className,
}: {
  label: string;
  options: ReadonlyArray<Choice<T>>;
  value: T;
  onChange: (id: T) => void;
  testId?: string;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} data-testid={testId} className={cn('grid gap-2.5', className)}>
      {options.map(({ icon: Icon, ...o }) => {
        const selected = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            id={o.testId}
            data-testid={o.testId}
            role="radio"
            aria-checked={selected}
            disabled={o.disabled}
            onClick={() => onChange(o.id)}
            className={cn(
              'flex min-h-10 items-start gap-2.5 rounded-xl border p-3 text-left transition-[background-color,border-color,box-shadow] disabled:cursor-not-allowed disabled:opacity-50',
              selected
                ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]'
                : 'border-line bg-card enabled:hover:border-line-strong enabled:hover:bg-well',
            )}
          >
            <Icon
              className={cn('mt-0.5 size-4 shrink-0', selected ? 'text-plot' : 'text-muted')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <span className="min-w-0">
              <span className="block text-small font-semibold text-ink">{o.label}</span>
              {o.hint ? <span className="mt-0.5 block text-caption text-mid">{o.hint}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Copies a text and says so for a moment. */
export function CopyButton({ text, label, copied = 'Copied' }: { text: string; label: string; copied?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 1600);
    return () => window.clearTimeout(timer);
  }, [done]);
  const Icon = done ? Check : Copy;
  return (
    <button
      type="button"
      onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true), () => undefined)}
      className="ledger-btn-secondary ledger-btn-sm"
    >
      <Icon className={cn('size-3.5', done && 'text-good')} aria-hidden="true" />
      {done ? copied : label}
    </button>
  );
}

/** What a test answered, in words. */
export function TestResult({ ok, children, testId }: { ok: boolean; children: ReactNode; testId?: string }) {
  return (
    <div
      role="status"
      data-testid={testId}
      className={cn(
        'anim-fade rounded-lg px-3 py-2 text-small break-words',
        ok ? 'bg-good-soft text-good' : 'bg-warn-soft text-warn',
      )}
    >
      {children}
    </div>
  );
}

/** Asks before something with consequences. */
export function ConfirmDialog({
  title,
  children,
  confirm,
  confirmId,
  onConfirm,
  onClose,
  icon,
  tone = 'warn',
  danger = false,
  busy = false,
  blocked = false,
  testId,
}: {
  title: string;
  children: ReactNode;
  confirm: string;
  /** `id` and `data-testid` of the button that goes ahead. */
  confirmId?: string;
  onConfirm: () => void;
  onClose: () => void;
  icon?: LucideIcon;
  tone?: Tone;
  danger?: boolean;
  busy?: boolean;
  blocked?: boolean;
  testId?: string;
}) {
  const bodyId = useId();
  return (
    <Dialog
      title={title}
      icon={icon}
      tone={danger ? 'bad' : tone}
      busy={busy}
      testId={testId}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            id={confirmId}
            data-testid={confirmId}
            aria-describedby={bodyId}
            aria-busy={busy || undefined}
            disabled={busy || blocked}
            onClick={onConfirm}
            className={danger ? 'ledger-btn-danger' : 'ledger-btn-primary'}
          >
            {confirm}
          </button>
        </>
      }
    >
      <div id={bodyId} className="space-y-3 text-body text-mid">
        {children}
      </div>
    </Dialog>
  );
}
