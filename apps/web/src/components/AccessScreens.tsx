import { useEffect, useRef } from 'react';
import { Clock, LogIn, RotateCw, ShieldCheck, UserCheck } from 'lucide-react';
import { formatIdpProviderLabel } from '../utils/format';
import { AuthCard, AuthShell } from './auth/AuthShell';
import { Face } from './ui/Face';
import { IconTile } from './ui/Chip';

/** Full-page messages for people who cannot enter the console yet, and the "signed out" dialog. */

function RetryIcon() {
  return <RotateCw className="size-4" strokeWidth={1.75} aria-hidden="true" />;
}

export function IapSignInRequiredScreen({ onRetry }: { onRetry: () => void }) {
  return (
    <AuthShell testId="gcp-identity-required">
      <AuthCard
        icon={ShieldCheck}
        title="Sign in with Google to continue"
        detail="Open the console from its normal address and sign in when Google asks."
      >
        <button type="button" onClick={onRetry} className="ledger-btn-primary min-h-10 w-full">
          <RetryIcon />
          Check again
        </button>
      </AuthCard>
    </AuthShell>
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
    <AuthShell testId="iap-access-pending">
      <AuthCard
        icon={UserCheck}
        tone="warn"
        title="You are signed in, but not set up yet"
        detail={`${formatIdpProviderLabel(provider)} confirmed who you are. An administrator still has to give you access.`}
      >
        <div className="flex items-center gap-3 rounded-xl border border-line bg-paper px-3.5 py-3">
          <Face name={email ?? '?'} size={34} />
          <p className="min-w-0 text-small text-mid">
            Account to send them
            <strong data-testid="iap-pending-email" className="block text-body font-semibold break-all text-ink">
              {email ?? 'Unknown account'}
            </strong>
          </p>
        </div>
        <button
          type="button"
          id="btn-recheck-access"
          data-testid="btn-recheck-access"
          onClick={onRetry}
          className="ledger-btn-primary min-h-10 w-full"
        >
          <RetryIcon />
          Check again
        </button>
      </AuthCard>
    </AuthShell>
  );
}

/** Cannot be closed: nothing on the page works until the person has signed in again. */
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
      className="anim-scrim fixed inset-0 z-50 flex items-center justify-center bg-scrim px-4"
    >
      <div className="anim-pop w-full max-w-md rounded-2xl border border-line bg-card p-5 shadow-[var(--shadow-floating)]">
        <div className="flex items-start gap-3">
          <IconTile icon={Clock} tone="warn" />
          <div className="min-w-0">
            <h2 id="session-expired-title" className="text-lead font-semibold text-secondary-ink">
              Your Google sign-in has expired
            </h2>
            <p id="session-expired-body" className="mt-1 text-body text-mid">
              Sign in again to continue. Anything you had not saved will need to be entered again.
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end">
          <button
            ref={buttonRef}
            type="button"
            id="btn-iap-signin-again"
            data-testid="btn-iap-signin-again"
            onClick={() => window.location.reload()}
            className="ledger-btn-primary"
          >
            <LogIn className="size-4" strokeWidth={1.75} aria-hidden="true" />
            Sign in again
          </button>
        </div>
      </div>
    </div>
  );
}
