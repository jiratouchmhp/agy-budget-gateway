import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { useToast } from '../../ToastProvider';

const UPPER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SYMBOL_CHARS = '!@#$%^&*-_=+';
const ALL_PASSWORD_CHARS = `${UPPER_CHARS}${LOWER_CHARS}${DIGIT_CHARS}${SYMBOL_CHARS}`;

/** A random password with at least one character of every kind. */
function generateStrongPassword(length = 16): string {
  const bytes = new Uint32Array(length * 2);
  window.crypto.getRandomValues(bytes);
  const chars = [UPPER_CHARS, LOWER_CHARS, DIGIT_CHARS, SYMBOL_CHARS].map((set, i) => set[bytes[i] % set.length]);
  for (let i = chars.length; i < length; i += 1) chars.push(ALL_PASSWORD_CHARS[bytes[i] % ALL_PASSWORD_CHARS.length]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = bytes[length + i] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** A password that can be typed, or generated and copied. `name` is used in the ids, for example "initial-password". */
export function PasswordField({
  name,
  label,
  placeholder,
  value,
  onChange,
  minLength,
}: {
  name: 'initial-password' | 'reset-password';
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  minLength?: number;
}) {
  const { pushToast } = useToast();
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      pushToast({ variant: 'warning', title: 'Could not copy automatically', description: 'Copy the password directly from the field.' });
    }
  }

  const Shown = shown ? EyeOff : Eye;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={`entity-${name}`} className="text-caption font-medium text-mid">
          {label}
        </label>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            id={`btn-generate-${name}`}
            data-testid={`btn-generate-${name}`}
            onClick={() => {
              onChange(generateStrongPassword());
              setShown(true);
              setCopied(false);
            }}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <RefreshCw className="size-3" strokeWidth={1.8} aria-hidden="true" />
            Generate
          </button>
          <button type="button" id={`btn-copy-${name}`} data-testid={`btn-copy-${name}`} disabled={!value} onClick={() => void copy()} className="ledger-btn-secondary ledger-btn-sm">
            {copied ? <Check className="size-3 text-positive" strokeWidth={2} aria-hidden="true" /> : <Copy className="size-3" strokeWidth={1.8} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <div className="relative">
        <input
          id={`entity-${name}`}
          data-testid={`entity-${name}-input`}
          type={shown ? 'text' : 'password'}
          minLength={minLength}
          autoComplete="new-password"
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="ledger-input pr-10 font-code"
        />
        <button
          type="button"
          aria-label={shown ? 'Hide password' : 'Show password'}
          onClick={() => setShown((v) => !v)}
          className="absolute top-1/2 right-1 grid size-9 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:text-ink sm:right-2 sm:size-7"
        >
          <Shown className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
