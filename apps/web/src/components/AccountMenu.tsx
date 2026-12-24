import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, KeyRound, LogOut, ShieldCheck } from 'lucide-react';
import type { UserRole } from '@agy/shared';
import { usePortalLocale } from '../i18n/portalCopy';
import { useRouter } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatRoleLabel } from '../utils/format';
import { ChangePasswordDialog, TwoStepDialog } from './AccountDialogs';
import { ThemeSegmentedToggle } from './ThemeProvider';
import { Face } from './ui/Face';

function roleScopeSummary(role: UserRole | null, th: boolean): string {
  if (th) {
    switch (role) {
      case 'org_admin':
        return 'ทั้งองค์กร';
      case 'bu_admin':
        return 'หน่วยงานของคุณ';
      case 'team_manager':
        return 'ทีมของคุณ';
      case 'finops_viewer':
        return 'ทั้งองค์กร (อ่านอย่างเดียว)';
      case 'security_auditor':
        return 'ความปลอดภัยและบันทึกตรวจสอบ';
      default:
        return 'การใช้งานของคุณ';
    }
  }
  switch (role) {
    case 'org_admin':
      return 'Whole organization';
    case 'bu_admin':
      return 'Your business unit';
    case 'team_manager':
      return 'Your team';
    case 'finops_viewer':
      return 'Whole organization, read only';
    case 'security_auditor':
      return 'Security and audit logs';
    default:
      return 'Your own usage';
  }
}

/** How the person signed in, in words they would use themselves. */
function signInLabel(source: string | null | undefined, openDevelopment: boolean, th: boolean): string {
  if (th) {
    switch (source) {
      case 'iap':
        return 'Google';
      case 'oidc':
        return 'เข้าสู่ระบบขององค์กร';
      case 'local_session':
      case 'session':
        return 'อีเมลและรหัสผ่าน';
      default:
        return openDevelopment ? 'โหมดพัฒนา (ไม่ลงชื่อเข้าใช้)' : 'เข้าสู่ระบบแล้ว';
    }
  }
  switch (source) {
    case 'iap':
      return 'Google';
    case 'oidc':
      return 'Company sign-in';
    case 'local_session':
    case 'session':
      return 'Email and password';
    default:
      return openDevelopment ? 'No sign-in (local development)' : 'Signed in';
  }
}

/** Not a `Popover`: it stays inside the phone menu, which keeps the focus. */
function AccountPanel({ className, label, children }: { className: string; label: string; children: ReactNode }) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        'anim-pop absolute z-50 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-2 shadow-[var(--shadow-popover)]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function AccountMenu({
  onSignOut,
  signingOut,
  placement,
}: {
  onSignOut: () => void;
  signingOut: boolean;
  /** Where the panel opens, relative to the button. */
  placement: 'top' | 'bottom';
}) {
  const { capabilities, whoAmI, role } = useSession();
  const { route } = useRouter();
  const { locale, copy } = usePortalLocale();
  const th = route?.page === 'me' && locale === 'th';
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<'password' | 'two-step' | null>(null);
  const [twoStepOn, setTwoStepOn] = useState(Boolean(whoAmI.user?.mfaEnabled));
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => setTwoStepOn(Boolean(whoAmI.user?.mfaEnabled)), [whoAmI.user?.mfaEnabled]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const source = whoAmI.authSource as string | undefined;
  const localSession = source === 'session' || source === 'local_session';
  const name = whoAmI.user?.displayName ?? whoAmI.user?.email ?? whoAmI.email ?? (th ? 'ผู้ดูแลระบบ' : 'Local administrator');
  const email = whoAmI.user?.email ?? whoAmI.email ?? null;
  const roleLabel = role ? (th ? (copy.portal.roles[role] ?? formatRoleLabel(role)) : formatRoleLabel(role)) : (th ? 'ยังไม่มีบทบาท' : 'No role yet');
  const hasPassword =
    whoAmI.authenticated &&
    !capabilities.bootstrapAdminRetired &&
    (whoAmI.user?.hasLocalPassword === true ||
      (whoAmI.user?.hasLocalPassword !== false &&
        localSession &&
        (capabilities.authMode === 'local_pilot' || capabilities.authMode === 'self_serve')));

  const rowClass =
    'flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-small font-medium text-ink transition-colors hover:bg-well focus-visible:-outline-offset-2 disabled:opacity-50 sm:min-h-0 sm:py-[7px]';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="account-menu"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 w-full items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left transition-colors hover:bg-well/70 focus-visible:-outline-offset-2 active:bg-well aria-expanded:bg-well/70"
      >
        <Face name={name} />
        <span className={cn('min-w-0 flex-1', placement === 'bottom' && 'max-sm:sr-only')}>
          <span className="block truncate text-small font-semibold text-secondary-ink" title={name}>{name}</span>
          <span className="block truncate text-caption text-mid" title={roleLabel}>{roleLabel}</span>
        </span>
        <ChevronDown
          className={cn('size-4 shrink-0 text-muted transition-transform duration-200', open && 'rotate-180')}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <AccountPanel
          label={th ? copy.portal.identityAria : 'Account'}
          className={
            placement === 'top' ? 'bottom-full left-1.5 mb-2 origin-bottom-left' : 'top-full right-0 mt-2 origin-top-right'
          }
        >
          <dl className="space-y-1.5 px-2.5 pt-1.5 pb-3 text-small">
            {email ? (
              <div>
                <dt className="sr-only">{th ? 'อีเมล' : 'Email'}</dt>
                <dd className="font-medium break-all text-ink">{email}</dd>
              </div>
            ) : null}
            <div className="flex justify-between gap-4">
              <dt className="text-muted">{th ? 'สิทธิ์การดู' : 'Can see'}</dt>
              <dd className="text-right text-ink">{roleScopeSummary(role, th)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted">{th ? 'เข้าสู่ระบบด้วย' : 'Signed in with'}</dt>
              <dd className="text-right text-ink">
                {signInLabel(source, capabilities.authMode === 'dev_open', th)}
              </dd>
            </div>
          </dl>
          <div className="border-t border-line px-2.5 py-3">
            <ThemeSegmentedToggle showLabels size="sm" locale={th ? 'th' : 'en'} className="w-full [&>button]:flex-1" />
          </div>
          {hasPassword || localSession ? (
            <div className="border-t border-line pt-2">
              {hasPassword ? (
                <>
                  <button
                    type="button"
                    data-testid="btn-account-change-password"
                    className={rowClass}
                    onClick={() => {
                      setOpen(false);
                      setDialog('password');
                    }}
                  >
                    <KeyRound className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                    {th ? 'เปลี่ยนรหัสผ่าน' : 'Change password'}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-account-totp-mfa"
                    className={rowClass}
                    onClick={() => {
                      setOpen(false);
                      setDialog('two-step');
                    }}
                  >
                    <ShieldCheck className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                    {th ? 'การยืนยันสองขั้นตอน' : 'Two-step verification'}
                    <span className="ml-auto text-caption text-muted">{twoStepOn ? (th ? 'เปิด' : 'On') : (th ? 'ปิด' : 'Off')}</span>
                  </button>
                </>
              ) : null}
              {localSession ? (
                <button
                  type="button"
                  data-testid="btn-signout"
                  className={rowClass}
                  disabled={signingOut}
                  onClick={() => {
                    setOpen(false);
                    onSignOut();
                  }}
                >
                  <LogOut className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  {signingOut ? (th ? 'กำลังออกจากระบบ…' : 'Signing out…') : (th ? 'ออกจากระบบ' : 'Sign out')}
                </button>
              ) : null}
            </div>
          ) : null}
        </AccountPanel>
      ) : null}

      {dialog === 'password' ? <ChangePasswordDialog locale={th ? 'th' : 'en'} onClose={() => setDialog(null)} /> : null}
      {dialog === 'two-step' ? (
        <TwoStepDialog locale={th ? 'th' : 'en'} enabled={twoStepOn} onChange={setTwoStepOn} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}
