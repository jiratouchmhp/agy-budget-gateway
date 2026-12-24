import { useState, type FormEvent, type ReactNode } from 'react';
import type { AuthSessionResponse } from '@agy/shared';
import { loginUser } from '../../api/client';
import type { PortalCopy } from '../../i18n/portalCopy';
import { Callout } from '../ui/Callout';
import { PasswordInput } from './PasswordInput';

/** Email and password. Emergency access uses the same form with its own words. */
export function LoginForm({
  copy,
  onAuthenticated,
  primary = false,
  emergency = false,
  children,
}: {
  copy: PortalCopy;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
  /** Only when it is the main thing to do on the screen. */
  primary?: boolean;
  emergency?: boolean;
  children?: ReactNode;
}) {
  const t = copy.authGate;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = email.trim();
    if (!trimmed || !password) {
      setError(t.errEnterCredentials);
      return;
    }
    setBusy(true);
    try {
      await onAuthenticated(await loginUser({ email: trimmed, password }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t.errSignInFailed);
    } finally {
      setBusy(false);
    }
  }

  const idle = emergency ? t.breakGlassSubmitIdle : t.signInIdle;
  const working = emergency ? t.breakGlassSubmitBusy : t.signInBusy;
  return (
    <form onSubmit={submit} data-testid="auth-login-form" className="space-y-4">
      {error ? (
        <Callout tone="bad" alert testId="auth-error-banner">
          {error}
        </Callout>
      ) : null}
      <div>
        <label htmlFor="auth-login-email" className="ledger-label">
          {emergency ? t.breakGlassEmailLabel : t.workEmailLabel}
        </label>
        <input
          id="auth-login-email"
          data-testid="auth-login-email"
          type="email"
          autoComplete="email"
          required
          placeholder={emergency ? 'admin@company.example' : 'you@company.example'}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="ledger-input"
        />
      </div>
      <div>
        <label htmlFor="auth-login-password" className="ledger-label">
          {emergency ? t.breakGlassPasswordLabel : t.passwordLabel}
        </label>
        <PasswordInput
          id="auth-login-password"
          autoComplete="current-password"
          required
          placeholder={emergency ? t.breakGlassPasswordPlaceholder : t.passwordPlaceholder}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          showLabel={copy.common.showPassword}
          hideLabel={copy.common.hidePassword}
        />
      </div>
      <button
        type="submit"
        id="btn-auth-login"
        data-testid="btn-auth-login"
        disabled={busy}
        aria-busy={busy}
        className={`${primary ? 'ledger-btn-primary' : 'ledger-btn-secondary'} min-h-10 w-full`}
      >
        {busy ? working : idle}
      </button>
      {children}
    </form>
  );
}
