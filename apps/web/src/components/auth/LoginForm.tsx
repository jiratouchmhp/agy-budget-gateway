import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { AuthSessionResponse } from '@agy/shared';
import { ArrowLeft, KeyRound, ShieldCheck } from 'lucide-react';
import { ApiError, loginUser } from '../../api/client';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { Callout } from '../ui/Callout';
import { linkClass } from '../ui/Page';
import { PasswordInput } from './PasswordInput';

type LoginStep = 'credentials' | 'mfa';
type MfaInputMode = 'totp' | 'recovery';

/** Email and password sign-in with built-in 2-step TOTP / backup recovery code challenge. */
export function LoginForm({
  copy,
  locale = 'en',
  onAuthenticated,
  primary = false,
  emergency = false,
  initialEmail = '',
  onBack,
  children,
}: {
  copy: PortalCopy;
  locale?: PortalLocale;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
  /** Only when it is the main thing to do on the screen. */
  primary?: boolean;
  emergency?: boolean;
  /** Optional pre-filled email (e.g. handed off from Home Realm Discovery). */
  initialEmail?: string;
  /** Optional back callback (e.g. return to Home Realm Discovery). */
  onBack?: () => void;
  children?: ReactNode;
}) {
  const t = copy.authGate;
  const th = locale === 'th';

  const [step, setStep] = useState<LoginStep>('credentials');
  const [mfaMode, setMfaMode] = useState<MfaInputMode>('totp');
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (step === 'credentials' && initialEmail) {
      setEmail(initialEmail);
    }
  }, [initialEmail, step]);

  async function submitCredentials(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = email.trim();
    if (!trimmed || !password) {
      setError(t.errEnterCredentials);
      return;
    }
    setBusy(true);
    try {
      const session = await loginUser({ email: trimmed, password });
      await onAuthenticated(session);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'MFA_REQUIRED') {
        setStep('mfa');
        setMfaMode('totp');
        setTotpCode('');
        setRecoveryCode('');
        setError(null);
      } else if (
        err instanceof ApiError &&
        (err.code === 'LOCAL_AUTH_DISABLED' || err.code === 'BOOTSTRAP_ADMIN_RETIRED')
      ) {
        setError(
          th
            ? 'ปิดการเข้าสู่ระบบด้วยรหัสผ่านแล้ว กรุณาเข้าสู่ระบบผ่านผู้ให้บริการยืนยันตัวตนองค์กร'
            : err.message || 'Password sign-in is disabled. Use your corporate identity provider.',
        );
      } else {
        setError(err instanceof Error ? err.message : t.errSignInFailed);
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitMfa(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedEmail = email.trim();
    const cleanedTotp = totpCode.replace(/\D/g, '').trim();
    const cleanedRecovery = recoveryCode.trim();

    if (mfaMode === 'totp' && cleanedTotp.length !== 6) {
      setError(
        th
          ? 'กรอกรหัส 6 หลักจากแอปยืนยันตัวตนให้ครบถ้วน'
          : 'Enter the 6-digit code from your authenticator app.',
      );
      return;
    }
    if (mfaMode === 'recovery' && cleanedRecovery.length < 6) {
      setError(
        th
          ? 'กรอกรหัสสำรองฉุกเฉินที่คุณบันทึกไว้'
          : 'Enter one of your saved single-use backup recovery codes.',
      );
      return;
    }

    setBusy(true);
    try {
      const session = await loginUser({
        email: trimmedEmail,
        password,
        ...(mfaMode === 'totp' ? { totpCode: cleanedTotp } : { recoveryCode: cleanedRecovery }),
      });
      await onAuthenticated(session);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'INVALID_CREDENTIALS') {
        setStep('credentials');
        setTotpCode('');
        setRecoveryCode('');
        setError(err.message);
      } else {
        setError(
          err instanceof Error
            ? err.message
            : th
              ? 'รหัสยืนยันไม่ถูกต้องหรือหมดอายุแล้ว โปรดลองอีกครั้ง'
              : 'That verification code was not accepted. Try again.',
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function handleBackToCredentials() {
    setStep('credentials');
    setTotpCode('');
    setRecoveryCode('');
    setError(null);
  }

  if (step === 'mfa') {
    const isRecovery = mfaMode === 'recovery';
    return (
      <form onSubmit={submitMfa} data-testid="auth-mfa-form" className="anim-rise space-y-4">
        <div className="flex items-start gap-3 rounded-xl border border-line bg-paper px-3.5 py-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-accent-subtle text-plot">
            {isRecovery ? (
              <KeyRound className="size-4" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ShieldCheck className="size-4" strokeWidth={1.75} aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-small font-semibold text-secondary-ink">
              {isRecovery
                ? th
                  ? 'ใช้รหัสสำรองฉุกเฉิน'
                  : 'Enter a backup recovery code'
                : th
                  ? 'การยืนยันตัวตนสองขั้นตอน'
                  : 'Two-step verification'}
            </p>
            <p className="truncate text-caption text-mid" title={email.trim()}>
              {email.trim()}
            </p>
          </div>
          <button
            type="button"
            data-testid="btn-mfa-back"
            onClick={handleBackToCredentials}
            disabled={busy}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption font-medium text-mid transition-colors hover:bg-well hover:text-ink"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            {th ? 'กลับ' : 'Back'}
          </button>
        </div>

        {error ? (
          <Callout tone="bad" alert testId="auth-error-banner">
            {error}
          </Callout>
        ) : null}

        {isRecovery ? (
          <div>
            <label htmlFor="auth-login-recovery-code" className="ledger-label">
              {th ? 'รหัสสำรองแบบใช้ครั้งเดียว' : 'Single-use backup recovery code'}
            </label>
            <input
              id="auth-login-recovery-code"
              data-testid="auth-login-recovery-code"
              type="text"
              autoComplete="off"
              autoFocus
              spellCheck={false}
              required
              maxLength={64}
              placeholder="XXXX-XXXX"
              value={recoveryCode}
              onChange={(e) => {
                setRecoveryCode(e.target.value);
                if (error) setError(null);
              }}
              className="ledger-input font-code tracking-[0.06em]"
            />
            <p className="ledger-hint">
              {th
                ? 'รหัสสำรองแต่ละรหัสใช้เข้าสู่ระบบได้เพียงครั้งเดียว'
                : 'Each backup code can only be used once.'}
            </p>
          </div>
        ) : (
          <div>
            <label htmlFor="auth-login-totp" className="ledger-label">
              {th ? 'รหัส 6 หลักจากแอปยืนยันตัวตน' : '6-digit code from your authenticator app'}
            </label>
            <input
              id="auth-login-totp"
              data-testid="auth-login-totp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
              maxLength={6}
              placeholder="000000"
              value={totpCode}
              onChange={(e) => {
                setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                if (error) setError(null);
              }}
              className="ledger-input h-11 text-center font-mono-tabular text-lead font-semibold tracking-[0.25em]"
            />
          </div>
        )}

        <button
          type="submit"
          id="btn-auth-mfa-verify"
          data-testid="btn-auth-mfa-verify"
          disabled={busy}
          aria-busy={busy}
          className="ledger-btn-primary min-h-10 w-full"
        >
          {busy
            ? th
              ? 'กำลังตรวจสอบ…'
              : 'Verifying…'
            : th
              ? 'ยืนยันและเข้าสู่ระบบ'
              : 'Verify and sign in'}
        </button>

        <div className="flex items-center justify-center pt-1 text-small">
          {isRecovery ? (
            <button
              type="button"
              data-testid="btn-mfa-use-totp"
              onClick={() => {
                setMfaMode('totp');
                setError(null);
              }}
              className={linkClass}
            >
              {th ? 'ใช้รหัส 6 หลักจากแอปยืนยันตัวตน' : 'Use 6-digit authenticator code'}
            </button>
          ) : (
            <button
              type="button"
              data-testid="btn-mfa-use-recovery"
              onClick={() => {
                setMfaMode('recovery');
                setError(null);
              }}
              className={linkClass}
            >
              {th ? 'ใช้รหัสสำรองฉุกเฉินแทน' : 'Use a backup recovery code'}
            </button>
          )}
        </div>
      </form>
    );
  }

  const idle = emergency ? t.breakGlassSubmitIdle : t.signInIdle;
  const working = emergency ? t.breakGlassSubmitBusy : t.signInBusy;
  return (
    <form onSubmit={submitCredentials} data-testid="auth-login-form" className="space-y-4">
      {error ? (
        <Callout tone="bad" alert testId="auth-error-banner">
          {error}
        </Callout>
      ) : null}
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="auth-login-email" className="ledger-label">
            {emergency ? t.breakGlassEmailLabel : t.workEmailLabel}
          </label>
          {onBack ? (
            <button
              type="button"
              data-testid="btn-login-change-email"
              onClick={onBack}
              className={linkClass}
            >
              {th ? 'เปลี่ยนอีเมล' : 'Change email'}
            </button>
          ) : null}
        </div>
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
