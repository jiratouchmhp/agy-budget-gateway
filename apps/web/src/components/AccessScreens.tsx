import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  LifeBuoy,
  LogIn,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import { formatIdpProviderLabel } from '../utils/format';
import { AuthCard, AuthShell } from './auth/AuthShell';
import { IconTile } from './ui/Chip';
import { Face } from './ui/Face';

/** Full-page messages for people who cannot enter the console yet, and the "signed out" dialog. */

function RetryIcon() {
  return <RotateCw className="size-4" strokeWidth={1.75} aria-hidden="true" />;
}

export function IapSignInRequiredScreen({
  breakGlassAvailable = false,
  onOpenBreakGlass,
}: {
  /** Retained for backwards compatibility; top-level navigation is always used to trigger IAP. */
  onRetry?: () => void;
  breakGlassAvailable?: boolean;
  onOpenBreakGlass?: () => void;
}) {
  return (
    <AuthShell testId="gcp-identity-required">
      <AuthCard
        icon={ShieldCheck}
        title="Sign in with Google to continue"
        detail="This console is protected by Google Cloud Identity-Aware Proxy. Continue below to sign in with your work Google account."
      >
        <div className="space-y-2.5">
          <button
            type="button"
            id="btn-iap-signin"
            data-testid="btn-iap-signin"
            onClick={() => window.location.assign(window.location.href)}
            className="ledger-btn-primary min-h-10 w-full"
          >
            <LogIn className="size-4" strokeWidth={1.75} aria-hidden="true" />
            Sign in with Google
          </button>
          <a
            href="/_gcp_iap/clear_login_cookie"
            id="btn-iap-switch-account"
            data-testid="btn-iap-switch-account"
            className="ledger-btn-secondary min-h-10 w-full"
          >
            <RefreshCw className="size-4" strokeWidth={1.75} aria-hidden="true" />
            Switch Google account
          </a>
        </div>
        {breakGlassAvailable ? (
          <div className="border-t border-line pt-3 text-center">
            <button
              type="button"
              data-testid="btn-iap-breakglass"
              onClick={() => {
                if (onOpenBreakGlass) {
                  onOpenBreakGlass();
                } else {
                  window.location.assign('/login?breakglass=1');
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink"
            >
              <LifeBuoy className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              Emergency admin recovery
            </button>
          </div>
        ) : null}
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
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  function handleCopyEmail() {
    if (!email) return;
    void navigator.clipboard
      ?.writeText(email)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1800);
      })
      .catch(() => {});
  }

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
          <p className="min-w-0 flex-1 text-small text-mid">
            Account to send them
            <strong data-testid="iap-pending-email" className="block text-body font-semibold break-all text-ink">
              {email ?? 'Unknown account'}
            </strong>
          </p>
          {email ? (
            <button
              type="button"
              data-testid="btn-copy-pending-email"
              onClick={handleCopyEmail}
              className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-caption"
            >
              {copied ? (
                <>
                  <Check className="size-3.5 text-good" strokeWidth={2} aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Copy email
                </>
              )}
            </button>
          ) : null}
        </div>
        <div className="space-y-2.5">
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
          <a
            href="/_gcp_iap/clear_login_cookie"
            data-testid="btn-pending-switch-account"
            className="ledger-btn-secondary min-h-10 w-full"
          >
            <RefreshCw className="size-4" strokeWidth={1.75} aria-hidden="true" />
            Switch Google account
          </a>
        </div>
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
        <div className="mt-5 flex justify-end gap-2">
          <a
            href="/_gcp_iap/clear_login_cookie"
            className="ledger-btn-secondary"
          >
            Switch account
          </a>
          <button
            ref={buttonRef}
            type="button"
            id="btn-iap-signin-again"
            data-testid="btn-iap-signin-again"
            onClick={() => window.location.assign(window.location.href)}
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
