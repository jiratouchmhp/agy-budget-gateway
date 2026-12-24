import type { HTMLInputTypeAttribute, ReactNode } from 'react';
import { cn } from '../../utils/cn';

interface FieldBase {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  testId?: string;
  className?: string;
  disabled?: boolean;
  required?: boolean;
}

/** A labelled text or number field. */
export function Field({
  id,
  label,
  hint,
  testId,
  className,
  value,
  onChange,
  type = 'text',
  look = 'plain',
  rows,
  ...rest
}: FieldBase & {
  value: string;
  onChange: (next: string) => void;
  type?: HTMLInputTypeAttribute;
  /** `code` for addresses and ids, `figures` for numbers. */
  look?: 'plain' | 'code' | 'figures';
  /** Makes it a box for several lines. */
  rows?: number;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number | string;
  minLength?: number;
  maxLength?: number;
  list?: string;
}) {
  const shared = {
    id,
    'data-testid': testId,
    'aria-describedby': hint ? `${id}-hint` : undefined,
    value,
    className: cn('ledger-input', look === 'code' && 'font-code', look === 'figures' && 'font-mono-tabular'),
  };
  return (
    <div className={className}>
      <label htmlFor={id} className="ledger-label">
        {label}
      </label>
      {rows ? (
        <textarea {...shared} rows={rows} placeholder={rest.placeholder} required={rest.required} disabled={rest.disabled} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input {...shared} {...rest} type={type} onChange={(e) => onChange(e.target.value)} />
      )}
      {hint ? (
        <p id={`${id}-hint`} className="ledger-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function SelectField({
  id,
  label,
  hint,
  hintTestId,
  testId,
  className,
  value,
  onChange,
  options,
  ...rest
}: FieldBase & {
  value: string;
  onChange: (next: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
  hintTestId?: string;
}) {
  return (
    <div className={className}>
      <label htmlFor={id} className="ledger-label">
        {label}
      </label>
      <select id={id} data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} className="ledger-input" {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {hint ? (
        <p data-testid={hintTestId} className="ledger-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function CheckField({
  id,
  testId,
  checked,
  onChange,
  disabled,
  children,
  hint,
  hintTestId,
}: {
  id?: string;
  testId?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
  hint?: ReactNode;
  hintTestId?: string;
}) {
  return (
    <label className={cn('flex items-start gap-2.5 text-small text-ink', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
      <input
        id={id}
        data-testid={testId}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-plot disabled:cursor-not-allowed"
      />
      <span>
        <span className="font-medium">{children}</span>
        {hint ? (
          <span data-testid={hintTestId} className="mt-0.5 block text-caption text-muted">
            {hint}
          </span>
        ) : null}
      </span>
    </label>
  );
}

/** A choice between a few big buttons. */
export function ChoiceTile({
  selected,
  disabled,
  onClick,
  title,
  text,
  icon,
  testId,
  note,
}: {
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
  title: string;
  text: string;
  icon?: ReactNode;
  testId?: string;
  note?: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex items-start gap-3 rounded-2xl border p-3.5 text-left transition-[border-color,background-color,box-shadow] duration-200',
        disabled
          ? 'cursor-not-allowed border-line bg-paper opacity-60'
          : selected
            ? 'border-plot bg-accent-subtle/55 shadow-[0_0_0_1px_var(--plot)]'
            : 'border-line bg-card hover:border-line-strong hover:shadow-[var(--elevation-card)]',
      )}
    >
      {icon}
      <span className="min-w-0">
        <span className="block text-body font-semibold text-secondary-ink">{title}</span>
        <span className="mt-0.5 block text-small text-mid">{text}</span>
        {note}
      </span>
    </button>
  );
}
