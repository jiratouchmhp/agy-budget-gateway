import { useState } from 'react';
import type { ProviderCredentialTestResponse } from '@agy/shared';
import { CircleCheck, CircleX, Eye, EyeOff } from 'lucide-react';
import { formatLatency } from '../../../utils/format';

/** A secret that is never shown unless the person asks for it. */
export function SecretInput({
  id,
  testId,
  value,
  onChange,
  disabled,
  placeholder = 'sk-…',
}: {
  id: string;
  testId: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className="relative">
      <input
        id={id}
        data-testid={testId}
        type={shown ? 'text' : 'password'}
        required
        disabled={disabled}
        autoComplete="new-password"
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ledger-input pr-11 font-code"
      />
      <button
        type="button"
        aria-label={shown ? 'Hide API key' : 'Show API key'}
        onClick={() => setShown((v) => !v)}
        className="absolute top-1/2 right-1 grid size-9 -translate-y-1/2 place-items-center rounded-lg text-muted hover:text-ink sm:size-7"
      >
        <Icon className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function KeyTestResult({
  result,
  stale,
  testId,
}: {
  result: ProviderCredentialTestResponse;
  /** Something changed after the test. */
  stale: boolean;
  testId: string;
}) {
  const Icon = result.ok && !stale ? CircleCheck : CircleX;
  return (
    <div data-testid={testId} role="status" className="anim-fade rounded-xl border border-line bg-paper p-3.5 text-small">
      <p className="flex items-center gap-1.5 font-semibold text-ink">
        <Icon className={`size-4 ${stale ? 'text-warn' : result.ok ? 'text-good' : 'text-bad'}`} aria-hidden="true" />
        {stale ? 'Settings changed since last check. Re-test required.' : result.ok ? 'Connection verified' : 'Connection failed'}
        <span className="ml-auto font-mono-tabular text-caption font-normal text-muted">{formatLatency(result.latencyMs)}</span>
      </p>
      <p className="mt-1 text-mid">{result.message}</p>
      {result.remediation && !result.ok && !stale ? (
        <p className="mt-2 rounded-lg bg-bad-soft px-2.5 py-1.5 text-caption text-ink">
          <span className="font-semibold">Recommended action: </span>
          {result.remediation}
        </p>
      ) : null}
    </div>
  );
}

export function FormError({ message, testId }: { message: string | null; testId: string }) {
  return message ? (
    <div role="alert" data-testid={testId} className="rounded-xl bg-bad-soft px-3.5 py-2.5 text-body text-bad">
      {message}
    </div>
  ) : null;
}
