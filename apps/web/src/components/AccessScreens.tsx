import { useEffect, useRef, type ReactNode } from 'react';
import { formatIdpProviderLabel } from '../utils/format';

/** Full-page messages for people who cannot enter the console yet, and the "signed out" dialog. */

function Notice({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <main data-testid={testId} className="flex min-h-screen items-center justify-center bg-canvas px-5 py-10">
      <div className="w-full max-w-md">{children}</div>
    </main>
  );
}

export function IapSignInRequiredScreen({ onRetry }: { onRetry: () => void }) {
  return (
    <Notice testId="gcp-identity-required">
      <h1 className="text-title font-semibold text-ink">Sign in with Google to continue</h1>
      <p className="mt-2 text-body text-mid">
        This console is protected by your organization&apos;s Google sign-in. Open it from its normal address,
        and sign in when Google asks. If you already did, check again.
      </p>
      <button type="button" onClick={onRetry} className="ledger-btn-primary mt-5">
        Check again
      </button>
    </Notice>
  );
}

export function AccessPendingScreen({
  email,
  provider,
  onRetry,
}: {
  email: string | null;
  provider: string;
  onRetry: () => void;
}) {
  return (
    <Notice testId="iap-access-pending">
      <h1 className="text-title font-semibold text-ink">You are signed in, but not set up yet</h1>
      <p className="mt-2 text-body text-mid">
        {formatIdpProviderLabel(provider)} confirmed who you are. An administrator still has to give this
        account access.
      </p>
      <p className="mt-4 border-y border-line py-3 text-body text-mid">
        Account to send them{' '}
        <strong data-testid="iap-pending-email" className="block text-lead font-semibold break-all text-ink">
          {email ?? 'Unknown account'}
        </strong>
      </p>
      <button
        type="button"
        id="btn-recheck-access"
        data-testid="btn-recheck-access"
        onClick={onRetry}
        className="ledger-btn-primary mt-5"
      >
        Check again
      </button>
    </Notice>
  );
}

export function SessionExpiredDialog() {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    buttonRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div
      data-testid="iap-session-expired-modal"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-expired-title"
      aria-describedby="session-expired-body"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 px-4 dark:bg-black/60"
    >
      <div className="w-full max-w-md rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-floating)]">
        <h2 id="session-expired-title" className="text-lead font-semibold text-ink">
          Your Google sign-in has expired
        </h2>
        <p id="session-expired-body" className="mt-1.5 text-body text-mid">
          Sign in again to continue on this page. Anything you had not saved will need to be entered again.
        </p>
        <div className="mt-5 flex justify-end">
          <button
            ref={buttonRef}
            type="button"
            id="btn-iap-signin-again"
            data-testid="btn-iap-signin-again"
            onClick={() => window.location.reload()}
            className="ledger-btn-primary"
          >
            Sign in again
          </button>
        </div>
      </div>
    </div>
  );
}
