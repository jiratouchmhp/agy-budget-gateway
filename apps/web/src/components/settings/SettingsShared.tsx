import { useEffect } from 'react';
import { Lock } from 'lucide-react';
import { cn } from '../../utils/cn';

/** An on/off switch. The words next to it say what it does; `label` repeats them for screen readers. */
export function ToggleSwitch({
  id,
  checked,
  onChange,
  label,
  describedBy,
  disabled = false,
  testId,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  /** The `id` of a hint next to the switch. */
  describedBy?: string;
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
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 sm:min-w-0"
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex h-[22px] w-[38px] items-center rounded-full transition-colors duration-200',
          checked ? 'bg-[var(--plot-fill)]' : 'bg-subtle',
        )}
      >
        <span
          className={cn(
            'inline-block size-[18px] rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.3)] transition-transform duration-200 ease-smooth',
            checked ? 'translate-x-[18px]' : 'translate-x-0.5',
          )}
        />
      </span>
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

export function ReadOnlyNotice({ message }: { message?: string }) {
  return (
    <p
      data-testid="ops-readonly-banner"
      className="flex items-center gap-2.5 rounded-xl border border-line bg-card px-4 py-3 text-body text-mid shadow-ledger"
    >
      <Lock className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
      {message ?? 'Read-only view. Organization admins can change these settings.'}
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
