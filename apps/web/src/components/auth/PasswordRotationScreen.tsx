import { useEffect, useState, type FormEvent } from 'react';
import { formatPageTitle } from '@agy/shared';
import { Check, Circle, KeyRound, LogOut, ShieldCheck } from 'lucide-react';
import { changeOwnPassword } from '../../api/client';
import { usePortalLocale } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { TwoStepDialog } from '../AccountDialogs';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';
import { AuthCard, AuthShell } from './AuthShell';
import { PasswordInput } from './PasswordInput';

const MIN_PASSWORD = 10;

export interface PasswordRotationScreenProps {
  email: string;
  displayName?: string | null;
  isAdmin?: boolean;
  mfaEnabled?: boolean;
  onCompleted: () => Promise<void> | void;
  onSignOut: () => Promise<void> | void;
}

/**
 * Full-screen forced password rotation gate rendered when `whoAmI.user.mustChangePassword === true`
 * (e.g. Day-0 bootstrap admin first login or admin-assigned temporary password).
 */
export function PasswordRotationScreen({
  email,
  displayName = null,
  isAdmin = false,
  mfaEnabled = false,
  onCompleted,
  onSignOut,
}: PasswordRotationScreenProps) {
  const { locale, setLocale, copy } = usePortalLocale();
  const th = locale === 'th';

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rotated, setRotated] = useState(false);
  const [twoStepOpen, setTwoStepOpen] = useState(false);
  const [twoStepEnabled, setTwoStepEnabled] = useState(mfaEnabled);

  const hasLength = newPassword.length >= MIN_PASSWORD;
  const hasLetter = /[A-Za-z]/.test(newPassword);
  const hasDigit = /[0-9]/.test(newPassword);
  const matchesConfirm = confirmPassword.length > 0 && newPassword === confirmPassword;
  const score = Number(hasLength) + Number(hasLetter) + Number(hasDigit);

  const title = isAdmin
    ? th
      ? 'ตั้งรหัสผ่านผู้ดูแลระบบองค์กรของคุณ'
      : 'Set your organization admin password'
    : th
      ? 'ตั้งรหัสผ่านใหม่ของคุณ'
      : 'Set a new password';

  useEffect(() => {
    document.title = formatPageTitle(title);
  }, [title]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!currentPassword) {
      setError(
        th
          ? 'กรอกรหัสผ่านชั่วคราวปัจจุบันของคุณ'
          : 'Enter your current temporary password.',
      );
      return;
    }
    if (!hasLength) {
      setError(
        th
          ? `รหัสผ่านใหม่ต้องมีอย่างน้อย ${MIN_PASSWORD} ตัวอักษร`
          : `New password must be at least ${MIN_PASSWORD} characters.`,
      );
      return;
    }
    if (!hasLetter || !hasDigit) {
      setError(
        th
          ? 'รหัสผ่านใหม่ต้องมีตัวอักษรอย่างน้อย 1 ตัวและตัวเลขอย่างน้อย 1 ตัว'
          : 'New password must include at least one letter and one number.',
      );
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(
        th
          ? 'รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน'
          : 'The two new password entries do not match.',
      );
      return;
    }
    if (newPassword === currentPassword) {
      setError(
        th
          ? 'เลือกรหัสผ่านใหม่ที่ต่างจากรหัสผ่านชั่วคราวเดิม'
          : 'Choose a new password that is different from your current password.',
      );
      return;
    }

    setBusy(true);
    try {
      await changeOwnPassword(currentPassword, newPassword);
      if (twoStepEnabled) {
        await onCompleted();
      } else {
        setRotated(true);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : th
            ? 'ไม่สามารถเปลี่ยนรหัสผ่านได้ โปรดตรวจสอบรหัสผ่านปัจจุบันแล้วลองอีกครั้ง'
            : 'Could not update your password. Check your current password and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOutClick() {
    setSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setSigningOut(false);
    }
  }

  const detail = isAdmin
    ? th
      ? 'เปลี่ยนรหัสผ่านเริ่มต้นก่อนเข้าสู่คอนโซลการจัดการ'
      : 'Replace the temporary administrator password with a strong personal password before entering the console.'
    : th
      ? 'ผู้ดูแลระบบกำหนดให้คุณตั้งรหัสผ่านใหม่ก่อนเริ่มใช้งาน'
      : 'Replace your temporary password before continuing to the console.';

  const personName = displayName || email;

  return (
    <AuthShell
      testId="password-rotation-gate"
      locale={locale}
      onLocaleChange={setLocale}
      footer={
        <>
          <span>{copy.authGate.footerSecurity}</span>
          <span>{th ? 'บังคับเปลี่ยนรหัสผ่านครั้งแรก' : 'Required first-login password rotation'}</span>
        </>
      }
    >
      {rotated ? (
        <AuthCard
          testId="password-rotation-complete"
          icon={ShieldCheck}
          tone="good"
          title={th ? 'อัปเดตรหัสผ่านเรียบร้อยแล้ว' : 'Password updated'}
          detail={
            th
              ? 'บัญชีของคุณพร้อมใช้งานแล้ว แนะนำให้เปิดการยืนยันสองขั้นตอนเพื่อความปลอดภัยเพิ่มเติม'
              : isAdmin
                ? 'Your new password is active. Protect your administrator account with two-step verification or continue to the console.'
                : 'Your new password is active. Enable two-step verification for added security or continue to the console.'
          }
          chip={
            twoStepEnabled ? (
              <Chip tone="good">{th ? 'เปิด 2FA แล้ว' : '2FA active'}</Chip>
            ) : (
              <Chip tone="blue">{th ? 'แนะนำ 2FA' : '2FA recommended'}</Chip>
            )
          }
        >
          <div className="flex items-center gap-3 rounded-xl border border-line bg-paper px-3.5 py-3">
            <Face name={personName} size={34} />
            <div className="min-w-0 flex-1">
              {displayName ? (
                <p className="truncate text-small font-semibold text-secondary-ink">{displayName}</p>
              ) : null}
              <p className="truncate text-caption text-mid">{email}</p>
            </div>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              data-testid="btn-rotate-continue"
              onClick={() => void onCompleted()}
              className="ledger-btn-primary min-h-10 w-full"
            >
              {th ? 'เข้าสู่คอนโซล' : 'Continue to console'}
            </button>
            {!twoStepEnabled ? (
              <button
                type="button"
                data-testid="btn-rotate-setup-2fa"
                onClick={() => setTwoStepOpen(true)}
                className="ledger-btn-secondary min-h-10 w-full"
              >
                <ShieldCheck className="size-4" strokeWidth={1.75} aria-hidden="true" />
                {th ? 'ตั้งค่าการยืนยันสองขั้นตอน (2FA)' : 'Set up two-step verification (2FA)'}
              </button>
            ) : null}
          </div>

          {twoStepOpen ? (
            <TwoStepDialog
              locale={locale}
              enabled={false}
              onChange={(nextEnabled) => setTwoStepEnabled(nextEnabled)}
              onClose={() => setTwoStepOpen(false)}
            />
          ) : null}
        </AuthCard>
      ) : (
        <AuthCard
          testId="password-rotation-card"
          icon={KeyRound}
          tone="blue"
          title={title}
          detail={detail}
          chip={<Chip tone="warn">{th ? 'จำเป็นต้องดำเนินการ' : 'Action required'}</Chip>}
        >
          <div className="flex items-center gap-3 rounded-xl border border-line bg-paper px-3.5 py-3">
            <Face name={personName} size={34} />
            <div className="min-w-0 flex-1">
              {displayName ? (
                <p className="truncate text-small font-semibold text-secondary-ink">{displayName}</p>
              ) : null}
              <p data-testid="password-rotation-email" className="truncate text-caption text-mid">
                {email}
              </p>
            </div>
          </div>

          <form onSubmit={handleSubmit} data-testid="password-rotation-form" className="space-y-4">
            {error ? (
              <Callout tone="bad" alert testId="password-rotation-error">
                {error}
              </Callout>
            ) : null}

            <div>
              <label htmlFor="force-rotate-current-password" className="ledger-label">
                {th ? 'รหัสผ่านปัจจุบัน (ชั่วคราว)' : 'Current temporary password'}
              </label>
              <PasswordInput
                id="force-rotate-current-password"
                autoComplete="current-password"
                autoFocus
                required
                placeholder={th ? 'กรอกรหัสผ่านชั่วคราวเดิม' : 'Enter current password'}
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                showLabel={copy.common.showPassword}
                hideLabel={copy.common.hidePassword}
              />
            </div>

            <div>
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor="force-rotate-new-password" className="ledger-label">
                  {th ? 'รหัสผ่านใหม่' : 'New password'}
                </label>
                <span className={cn('font-mono-tabular text-caption', score === 3 ? 'text-good' : 'text-muted')}>
                  {newPassword.length}
                  {copy.authGate.charsCountSuffix}
                </span>
              </div>
              <PasswordInput
                id="force-rotate-new-password"
                autoComplete="new-password"
                required
                minLength={MIN_PASSWORD}
                placeholder={copy.authGate.minCharsHint}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                showLabel={copy.common.showPassword}
                hideLabel={copy.common.hidePassword}
              />
              <span aria-hidden="true" className="mt-1.5 block h-1 overflow-hidden rounded-full bg-well">
                <span
                  style={{ width: `${(score / 3) * 100}%` }}
                  className={cn(
                    'block h-full rounded-full transition-[width,background-color] duration-200',
                    score === 3 ? 'bg-good-fill' : 'bg-viz-1',
                  )}
                />
              </span>
              <ul className="mt-2 space-y-1 text-caption text-mid">
                <StrengthRule
                  met={hasLength}
                  label={th ? `อย่างน้อย ${MIN_PASSWORD} ตัวอักษร` : `At least ${MIN_PASSWORD} characters`}
                />
                <StrengthRule
                  met={hasLetter}
                  label={th ? 'มีตัวอักษรอย่างน้อย 1 ตัว (A–Z)' : 'At least one letter (A–Z)'}
                />
                <StrengthRule
                  met={hasDigit}
                  label={th ? 'มีตัวเลขอย่างน้อย 1 ตัว (0–9)' : 'At least one number (0–9)'}
                />
              </ul>
            </div>

            <div>
              <label htmlFor="force-rotate-confirm-password" className="ledger-label">
                {th ? 'ยืนยันรหัสผ่านใหม่' : 'Confirm new password'}
              </label>
              <PasswordInput
                id="force-rotate-confirm-password"
                autoComplete="new-password"
                required
                placeholder={th ? 'กรอกรหัสผ่านใหม่อีกครั้ง' : 'Re-enter new password'}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                showLabel={copy.common.showPassword}
                hideLabel={copy.common.hidePassword}
              />
              {confirmPassword.length > 0 && !matchesConfirm ? (
                <p className="mt-1 text-caption text-bad">
                  {th ? 'รหัสผ่านไม่ตรงกัน' : 'Passwords do not match.'}
                </p>
              ) : null}
            </div>

            <button
              type="submit"
              id="btn-force-rotate-submit"
              data-testid="btn-force-rotate-submit"
              disabled={busy}
              aria-busy={busy}
              className="ledger-btn-primary min-h-10 w-full"
            >
              {busy
                ? th
                  ? 'กำลังบันทึก…'
                  : 'Updating password…'
                : th
                  ? 'บันทึกรหัสผ่านใหม่'
                  : 'Set password and continue'}
            </button>
          </form>

          <div className="border-t border-line pt-3 text-center">
            <button
              type="button"
              data-testid="btn-rotate-signout"
              disabled={signingOut || busy}
              onClick={() => void handleSignOutClick()}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <LogOut className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {signingOut ? (th ? 'กำลังออกจากระบบ…' : 'Signing out…') : th ? 'ออกจากระบบ' : 'Sign out'}
            </button>
          </div>
        </AuthCard>
      )}
    </AuthShell>
  );
}

function StrengthRule({ met, label }: { met: boolean; label: string }) {
  return (
    <li className={cn('flex items-center gap-1.5', met ? 'text-good' : 'text-muted')}>
      {met ? (
        <Check className="size-3.5 shrink-0" strokeWidth={2.25} aria-hidden="true" />
      ) : (
        <Circle className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      )}
      <span>{label}</span>
    </li>
  );
}
