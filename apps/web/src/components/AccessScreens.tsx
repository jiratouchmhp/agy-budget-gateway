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
import { usePortalLocale, type PortalLocale } from '../i18n/portalCopy';
import { formatIdpProviderLabel } from '../utils/format';
import { lockBodyScroll, trapFocusTab } from '../utils/overlay';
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
  locale: localeOverride,
}: {
  /** Retained for backwards compatibility; top-level navigation is always used to trigger IAP. */
  onRetry?: () => void;
  breakGlassAvailable?: boolean;
  onOpenBreakGlass?: () => void;
  locale?: PortalLocale;
}) {
  const { locale: storedLocale, setLocale } = usePortalLocale({
    syncDocumentLang: localeOverride === undefined,
    loadThai: false,
  });
  const locale = localeOverride ?? storedLocale;
  const th = locale === 'th';

  return (
    <AuthShell testId="gcp-identity-required" locale={locale} onLocaleChange={setLocale}>
      <AuthCard
        icon={ShieldCheck}
        title={th ? 'ลงชื่อเข้าใช้ด้วย Google เพื่อดำเนินการต่อ' : 'Sign in with Google to continue'}
        detail={
          th
            ? 'คอนโซลนี้ได้รับการปกป้องโดย Google Cloud Identity-Aware Proxy ดำเนินการต่อด้านล่างเพื่อลงชื่อเข้าใช้ด้วยบัญชี Google ของที่ทำงาน'
            : 'This console is protected by Google Cloud Identity-Aware Proxy. Continue below to sign in with your work Google account.'
        }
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
            {th ? 'ลงชื่อเข้าใช้ด้วย Google' : 'Sign in with Google'}
          </button>
          <a
            href="/_gcp_iap/clear_login_cookie"
            id="btn-iap-switch-account"
            data-testid="btn-iap-switch-account"
            className="ledger-btn-secondary min-h-10 w-full"
          >
            <RefreshCw className="size-4" strokeWidth={1.75} aria-hidden="true" />
            {th ? 'สลับบัญชี Google' : 'Switch Google account'}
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
              {th ? 'การกู้คืนผู้ดูแลระบบฉุกเฉิน' : 'Emergency admin recovery'}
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
  locale: localeOverride,
}: {
  email: string | null;
  provider: string;
  onRetry: () => void;
  locale?: PortalLocale;
}) {
  const { locale: storedLocale, setLocale } = usePortalLocale({
    syncDocumentLang: localeOverride === undefined,
    loadThai: false,
  });
  const locale = localeOverride ?? storedLocale;
  const th = locale === 'th';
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
    <AuthShell testId="iap-access-pending" locale={locale} onLocaleChange={setLocale}>
      <AuthCard
        icon={UserCheck}
        tone="warn"
        title={th ? 'รอการอนุมัติสิทธิ์การเข้าถึง' : 'Access pending'}
        detail={
          th
            ? `${formatIdpProviderLabel(provider)} ยืนยันตัวตนของคุณแล้ว แต่บัญชีของคุณยังไม่มีสิทธิ์เข้าถึงคอนโซลนี้ โปรดติดต่อผู้ดูแลระบบเพื่อขอสิทธิ์`
            : `${formatIdpProviderLabel(provider)} verified your identity, but your account does not have access to this console yet. Contact an administrator to request access.`
        }
      >
        <div className="flex items-center gap-3 rounded-xl border border-line bg-paper px-3.5 py-3">
          <Face name={email ?? '?'} size={34} />
          <p className="min-w-0 flex-1 text-small text-mid">
            {th ? 'บัญชีที่ลงชื่อเข้าใช้' : 'Signed-in account'}
            <strong data-testid="iap-pending-email" className="block text-body font-semibold break-all text-ink">
              {email ?? (th ? 'ไม่ทราบบัญชี' : 'Unknown account')}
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
                  {th ? 'คัดลอกแล้ว' : 'Copied'}
                </>
              ) : (
                <>
                  <Copy className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  {th ? 'คัดลอกอีเมล' : 'Copy email'}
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
            {th ? 'ตรวจสอบสิทธิ์อีกครั้ง' : 'Retry access check'}
          </button>
          <a
            href="/_gcp_iap/clear_login_cookie"
            data-testid="btn-pending-switch-account"
            className="ledger-btn-secondary min-h-10 w-full"
          >
            <RefreshCw className="size-4" strokeWidth={1.75} aria-hidden="true" />
            {th ? 'สลับบัญชี' : 'Switch account'}
          </a>
        </div>
      </AuthCard>
    </AuthShell>
  );
}

/** Cannot be closed: nothing on the page works until the person has signed in again. */
export function SessionExpiredDialog({ locale: localeOverride }: { locale?: PortalLocale }) {
  const { locale: storedLocale } = usePortalLocale({ syncDocumentLang: false });
  const locale = localeOverride ?? storedLocale;
  const th = locale === 'th';
  const dialogRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const unlockScroll = lockBodyScroll();
    buttonRef.current?.focus?.();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        trapFocusTab(e, dialogRef.current);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      unlockScroll();
    };
  }, []);

  return (
    <div
      ref={dialogRef}
      lang={locale}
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
              {th ? 'เซสชันของคุณหมดอายุแล้ว' : 'Your session has expired'}
            </h2>
            <p id="session-expired-body" className="mt-1 text-body text-mid">
              {th
                ? 'ลงชื่อเข้าใช้อีกครั้งเพื่อดำเนินการต่อ การเปลี่ยนแปลงที่ยังไม่ได้บันทึกจะหายไป'
                : 'Sign in again to continue. Any unsaved changes will be lost.'}
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <a
            href="/_gcp_iap/clear_login_cookie"
            data-testid="btn-iap-switch-account-expired"
            className="ledger-btn-secondary"
          >
            {th ? 'สลับบัญชี' : 'Switch account'}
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
            {th ? 'ลงชื่อเข้าใช้อีกครั้ง' : 'Sign in again'}
          </button>
        </div>
      </div>
    </div>
  );
}
