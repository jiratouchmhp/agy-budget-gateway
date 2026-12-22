import { useEffect, useRef, useState } from 'react';
import { ChevronsUpDown } from 'lucide-react';
import type { UserRole } from '@agy/shared';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatRoleLabel } from '../utils/format';
import { ChangePasswordDialog, TwoStepDialog } from './AccountDialogs';
import { ThemeSegmentedToggle } from './ThemeProvider';

function roleScopeSummary(role: UserRole | null): string {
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
function signInLabel(source: string | null | undefined, openDevelopment: boolean): string {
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
  const name = whoAmI.user?.displayName ?? whoAmI.user?.email ?? whoAmI.email ?? 'Local administrator';
  const email = whoAmI.user?.email ?? whoAmI.email ?? null;
  const roleLabel = role ? formatRoleLabel(role) : 'No role yet';
  const hasPassword =
    whoAmI.authenticated &&
    !capabilities.bootstrapAdminRetired &&
    (whoAmI.user?.hasLocalPassword === true ||
      (whoAmI.user?.hasLocalPassword !== false &&
        localSession &&
        (capabilities.authMode === 'local_pilot' || capabilities.authMode === 'self_serve')));

  const rowClass =
    'flex min-h-10 sm:min-h-0 w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 sm:py-1.5 text-left text-body text-ink transition-colors hover:bg-well focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:opacity-50';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="account-menu"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 sm:min-h-0 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-well/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
      >
        <span className="min-w-0">
          <span className="block truncate text-body font-medium text-ink" title={name}>{name}</span>
          <span className="block truncate text-small text-muted" title={roleLabel}>{roleLabel}</span>
        </span>
        <ChevronsUpDown className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {open ? (
        <div
          role="group"
          aria-label="Account"
          className={cn(
            'absolute z-50 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-2 shadow-[var(--shadow-popover)]',
            placement === 'top' ? 'bottom-full left-0 mb-2' : 'top-full right-0 mt-2',
          )}
        >
          <dl className="space-y-1.5 px-2.5 pt-1.5 pb-3 text-small">
            {email ? (
              <div>
                <dt className="sr-only">Email</dt>
                <dd className="font-medium break-all text-ink">{email}</dd>
              </div>
            ) : null}
            <div className="flex justify-between gap-4">
              <dt className="text-muted">Can see</dt>
              <dd className="text-right text-ink">{roleScopeSummary(role)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted">Signed in with</dt>
              <dd className="text-right text-ink">
                {signInLabel(source, capabilities.authMode === 'dev_open')}
              </dd>
            </div>
          </dl>
          <div className="border-t border-line px-2.5 py-3">
            <ThemeSegmentedToggle showLabels size="sm" className="w-full [&>button]:flex-1" />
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
                    Change password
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
                    Two-step verification
                    <span className="text-small text-muted">{twoStepOn ? 'On' : 'Off'}</span>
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
                  {signingOut ? 'Signing out…' : 'Sign out'}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {dialog === 'password' ? <ChangePasswordDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'two-step' ? (
        <TwoStepDialog enabled={twoStepOn} onChange={setTwoStepOn} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}
