import { useEffect, type ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { StatusTag } from '../StatusTag';
import { Section } from '../ui/Page';

/** Accessible on/off switch with calm hairline styling. */
export function ToggleSwitch({
  id,
  checked,
  onChange,
  label,
  disabled = false,
  testId,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <button
      type="button"
      id={id}
      data-testid={testId}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 focus-visible:ring-offset-1 disabled:opacity-50',
        checked ? 'border-plot bg-plot' : 'border-line-strong bg-well',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-block size-4 rounded-full bg-white shadow-xs transition-transform',
          checked ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </button>
  );
}

/** Warns before leaving the page when a form section has unsaved changes. */
export function useUnsavedChangesGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);
}

/** A hairline-separated settings section with optional per-section save action. */
export function SettingsSection({
  title,
  hint,
  dirty = false,
  saving = false,
  canEdit = true,
  saveLabel = 'Save changes',
  onSave,
  onReset,
  extraAction,
  testId,
  children,
}: {
  title: string;
  hint?: string;
  dirty?: boolean;
  saving?: boolean;
  canEdit?: boolean;
  saveLabel?: string;
  onSave?: () => void;
  onReset?: () => void;
  extraAction?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <Section
      title={title}
      hint={hint}
      testId={testId}
      className="border-t border-line pt-7 first:border-t-0 first:pt-0"
      action={
        <div className="flex flex-wrap items-center gap-2">
          {extraAction}
          {canEdit && dirty ? <StatusTag label="Unsaved" tone="alert" /> : null}
        </div>
      }
    >
      <div className="space-y-4">
        {children}
        {canEdit && onSave ? (
          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="button"
              disabled={saving || !dirty}
              onClick={onSave}
              className={cn(
                'ledger-btn-secondary',
                dirty && !saving && 'border-plot text-plot',
              )}
            >
              {saving ? 'Saving…' : saveLabel}
            </button>
            {dirty && onReset ? (
              <button
                type="button"
                disabled={saving}
                onClick={onReset}
                className="ledger-btn-secondary text-mid"
              >
                Discard
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Section>
  );
}

/** Clean read-only hairline rows for viewers (never disabled gray inputs). */
export function ReadOnlySettingRows({
  rows,
}: {
  rows: ReadonlyArray<{ label: string; hint?: string; value: ReactNode }>;
}) {
  return (
    <dl className="divide-y divide-line border-y border-line">
      {rows.map((row) => (
        <div
          key={row.label}
          className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3"
        >
          <dt className="min-w-0 flex-1">
            <p className="text-body font-medium text-ink">{row.label}</p>
            {row.hint ? <p className="mt-0.5 text-small text-muted">{row.hint}</p> : null}
          </dt>
          <dd className="text-right text-body font-medium text-ink">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ReadOnlyNotice({ message }: { message?: string }) {
  return (
    <p
      data-testid="ops-readonly-banner"
      className="border-y border-line py-3 text-body text-mid"
    >
      {message ?? 'Read-only view. Organization administrators can change these settings.'}
    </p>
  );
}

/** Triggers a browser file download for JSON or plain-text exports. */
export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'text/plain;charset=utf-8',
) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
