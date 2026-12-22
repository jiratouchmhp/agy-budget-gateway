import React, { useEffect, useRef, useState } from 'react';
import {
  getRoleCapabilities,
  type OpsCapabilities,
  type PortalWhoAmIResponse,
  type TopUpRequest,
} from '@agy/shared';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  HelpCircle,
  KeyRound,
  LogOut,
  Menu,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  changeOwnPassword,
  disableMfa,
  enrollMfa,
  getTopUpsPage,
  verifyMfa,
  type HealthResponse,
  type MfaEnrollResponse,
} from '../api/client';
import { cn } from '../utils/cn';
import {
  formatAuthModeLabel,
  formatCurrency,
  formatRelativeTime,
  formatRoleLabel,
} from '../utils/format';
import { AntigravityLogo } from './icons/BrandIcons';
import type { AppMode, PrimarySection } from './Sidebar';
import { ThemeSegmentedToggle } from './ThemeProvider';

type OpenPopover = 'approvals' | 'help' | 'account' | null;

export interface TopNavbarProps {
  mode: AppMode;
  activeSection?: PrimarySection;
  pendingTopupsCount: number;
  health: HealthResponse | null;
  capabilities?: OpsCapabilities | null;
  whoAmI?: PortalWhoAmIResponse | null;
  onboardingCompleted?: boolean;
  isExternalIdpConnected?: boolean;
  canAccessOpsConsole?: boolean;
  canViewHealth?: boolean;
  signingOut?: boolean;
  onOpenMobileMenu: () => void;
  onOpenSearch: () => void;
  onOpenActivity: () => void;
  onReviewApprovals: () => void;
  onOpenSystemHealth?: () => void;
  onOpenOnboarding?: () => void;
  onSwitchMode?: (mode: AppMode) => void;
  onBrandClick: () => void;
  onSignOut?: () => void;
}

function getInitials(nameOrEmail?: string | null): string {
  if (!nameOrEmail) return 'AG';
  const clean = nameOrEmail.split('@')[0].replace(/[._-]+/g, ' ').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase() || 'AG';
}

function formatAuthSourceLabel(
  authSource: string | null | undefined,
  authMode: string | null | undefined,
): string {
  switch (authSource) {
    case 'iap':
      return 'Google Cloud IAP';
    case 'oidc':
      return 'Enterprise OIDC SSO';
    case 'local_session':
    case 'session':
      return 'Local Session';
    case 'none':
      return authMode === 'dev_open' ? 'Dev Open' : 'Guest';
    default:
      return authSource || 'Session';
  }
}

/**
 * Preline Admin fixed 59px utility top navbar.
 * Sits cleanly to the right of the 260px desktop sidebar on `lg+` and full width below `lg`.
 */
export function TopNavbar({
  mode,
  pendingTopupsCount,
  health,
  capabilities,
  whoAmI,
  onboardingCompleted = true,
  isExternalIdpConnected = false,
  signingOut = false,
  onOpenMobileMenu,
  onOpenSearch,
  onOpenActivity,
  onReviewApprovals,
  onOpenOnboarding,
  onBrandClick,
  onSignOut,
}: TopNavbarProps) {
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [pendingPreview, setPendingPreview] = useState<TopUpRequest[]>([]);
  const [loadingPending, setLoadingPending] = useState(false);
  const [changePwOpen, setChangePwOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showCurrentPw, setShowCurrentPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [changingPw, setChangingPw] = useState(false);
  const [changePwError, setChangePwError] = useState<string | null>(null);
  const [changePwSuccess, setChangePwSuccess] = useState<string | null>(null);

  // Local TOTP MFA modal state
  const [mfaModalOpen, setMfaModalOpen] = useState(false);
  const [mfaEnabledOverride, setMfaEnabledOverride] = useState<boolean | null>(null);
  const [mfaEnrollment, setMfaEnrollment] = useState<MfaEnrollResponse | null>(null);
  const [mfaEnrolling, setMfaEnrolling] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaDisablePassword, setMfaDisablePassword] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [mfaSuccess, setMfaSuccess] = useState<string | null>(null);
  const [copiedMfaField, setCopiedMfaField] = useState<'uri' | 'secret' | null>(null);
  const clusterRef = useRef<HTMLDivElement>(null);

  const isMfaEnabled = mfaEnabledOverride ?? Boolean(whoAmI?.user?.mfaEnabled);

  useEffect(() => {
    setMfaEnabledOverride(null);
  }, [whoAmI?.user?.userId, whoAmI?.user?.mfaEnabled]);

  useEffect(() => {
    if (!mfaModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !mfaBusy && !mfaEnrolling) {
        setMfaModalOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mfaModalOpen, mfaBusy, mfaEnrolling]);

  useEffect(() => {
    if (!changePwOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !changingPw) {
        setChangePwOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [changePwOpen, changingPw]);

  useEffect(() => {
    if (!openPopover) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (clusterRef.current && !clusterRef.current.contains(e.target as Node)) {
        setOpenPopover(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenPopover(null);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openPopover]);

  useEffect(() => {
    if (openPopover !== 'approvals' || mode !== 'admin') return;
    if (pendingTopupsCount <= 0) {
      setPendingPreview([]);
      return;
    }
    let active = true;
    setLoadingPending(true);
    getTopUpsPage({ status: 'pending', page: 1, pageSize: 3 })
      .then((res) => {
        if (active) setPendingPreview(res.topups);
      })
      .catch(() => {
        if (active) setPendingPreview([]);
      })
      .finally(() => {
        if (active) setLoadingPending(false);
      });
    return () => {
      active = false;
    };
  }, [openPopover, mode, pendingTopupsCount]);

  const userRole = whoAmI?.user?.role ?? null;
  const canOpenWizard =
    Boolean(onOpenOnboarding) &&
    (userRole === 'org_admin' || capabilities?.authMode === 'dev_open');

  const identityName =
    whoAmI?.user?.displayName ?? whoAmI?.user?.email ?? whoAmI?.email ?? 'Operator';
  const identityEmail = whoAmI?.user?.email ?? whoAmI?.email ?? '';
  const roleLabel = whoAmI?.user ? formatRoleLabel(whoAmI.user.role) : 'Operator';
  const roleScopeLabel = whoAmI?.user
    ? getRoleCapabilities(whoAmI.user.role).scope
    : 'Full Organization';
  const rawAuthSource = whoAmI?.authSource as string | undefined;
  const authSourceLabel = formatAuthSourceLabel(rawAuthSource, capabilities?.authMode);
  const isLocalAuthMode =
    capabilities?.authMode === 'local_pilot' || capabilities?.authMode === 'self_serve';
  const canChangePassword = Boolean(
    whoAmI?.authenticated &&
      !capabilities?.bootstrapAdminRetired &&
      (whoAmI?.user?.hasLocalPassword === true ||
        (whoAmI?.user?.hasLocalPassword !== false &&
          (rawAuthSource === 'local_session' || rawAuthSource === 'session') &&
          isLocalAuthMode)),
  );
  const canSignOut = Boolean(
    (rawAuthSource === 'session' || rawAuthSource === 'local_session') && onSignOut,
  );
  const hasAccountActions = canChangePassword || canSignOut;

  function openChangePasswordModal() {
    setOpenPopover(null);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmNewPassword('');
    setShowCurrentPw(false);
    setShowNewPw(false);
    setShowConfirmPw(false);
    setChangePwError(null);
    setChangePwSuccess(null);
    setChangePwOpen(true);
  }

  async function startMfaEnrollment() {
    setMfaEnrolling(true);
    setMfaError(null);
    try {
      const res = await enrollMfa();
      setMfaEnrollment(res);
    } catch (err) {
      setMfaError(err instanceof Error ? err.message : 'Unable to start TOTP MFA enrollment.');
    } finally {
      setMfaEnrolling(false);
    }
  }

  function openMfaModal() {
    setOpenPopover(null);
    setMfaError(null);
    setMfaSuccess(null);
    setMfaCode('');
    setMfaDisablePassword('');
    setMfaEnrollment(null);
    setCopiedMfaField(null);
    setMfaModalOpen(true);
    if (!isMfaEnabled) {
      void startMfaEnrollment();
    }
  }

  function handleCopyMfaText(kind: 'uri' | 'secret', value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedMfaField(kind);
    window.setTimeout(() => {
      setCopiedMfaField((prev) => (prev === kind ? null : prev));
    }, 1800);
  }

  async function handleVerifyMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMfaError(null);
    setMfaSuccess(null);
    const cleaned = mfaCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleaned)) {
      setMfaError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setMfaBusy(true);
    try {
      const res = await verifyMfa(cleaned);
      setMfaEnabledOverride(res.mfaEnabled);
      setMfaEnrollment(null);
      setMfaCode('');
      setMfaSuccess('Two-factor authentication (TOTP) is now enabled on your account.');
    } catch (err) {
      setMfaError(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleDisableMfaSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMfaError(null);
    setMfaSuccess(null);
    const cleaned = mfaCode.replace(/\s+/g, '');
    if (!mfaDisablePassword) {
      setMfaError('Enter your current password to disable TOTP MFA.');
      return;
    }
    if (!/^\d{6}$/.test(cleaned)) {
      setMfaError('Enter a valid 6-digit authenticator code.');
      return;
    }
    setMfaBusy(true);
    try {
      const res = await disableMfa({
        currentPassword: mfaDisablePassword,
        totpCode: cleaned,
      });
      setMfaEnabledOverride(res.mfaEnabled);
      setMfaDisablePassword('');
      setMfaCode('');
      setMfaSuccess('Two-factor authentication (TOTP) has been disabled.');
    } catch (err) {
      setMfaError(err instanceof Error ? err.message : 'Unable to disable TOTP MFA.');
    } finally {
      setMfaBusy(false);
    }
  }

  async function handleChangePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    setChangePwError(null);
    setChangePwSuccess(null);

    if (!currentPassword) {
      setChangePwError('Enter your current password.');
      return;
    }
    if (newPassword.length < 10) {
      setChangePwError('New password must be at least 10 characters.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setChangePwError('New password and confirmation do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setChangePwError('New password must be different from your current password.');
      return;
    }

    setChangingPw(true);
    try {
      await changeOwnPassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setChangePwSuccess('Your password has been updated.');
    } catch (err) {
      setChangePwError(
        err instanceof Error ? err.message : 'Unable to update password. Please verify your current password.',
      );
    } finally {
      setChangingPw(false);
    }
  }

  const togglePopover = (next: Exclude<OpenPopover, null>) => {
    setOpenPopover((prev) => (prev === next ? null : next));
  };

  return (
    <>
    <header
      data-testid="top-navbar"
      className="sticky top-0 z-30 flex h-[59px] shrink-0 items-center justify-between gap-3 border-b border-line bg-card px-4 sm:px-6"
    >
      {/* Left Cluster: Mobile Hamburger + Brand, Desktop 380px Global Search */}
      <div className="flex min-w-0 items-center gap-2.5">
        <button
          type="button"
          id="mobile-menu-open"
          data-testid="mobile-menu-open"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="grid size-9 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 lg:hidden"
        >
          <Menu className="size-4" strokeWidth={1.8} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={onBrandClick}
          aria-label="Antigravity FinOps home"
          className="flex min-w-0 items-center gap-2 text-[15px] font-semibold tracking-[-0.02em] text-ink lg:hidden"
        >
          <AntigravityLogo size={22} className="shrink-0" />
          <span className="hidden truncate sm:inline">Antigravity</span>
        </button>

        {mode === 'admin' ? (
          <button
            type="button"
            id="btn-global-search"
            data-testid="btn-global-search"
            onClick={onOpenSearch}
            aria-label="Search engineers, teams, models"
            className="hidden h-[38px] w-[380px] max-w-full items-center gap-2.5 rounded-lg border border-line bg-card px-3 text-mid transition-colors hover:border-line-strong hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 lg:flex"
          >
            <Search className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span className="flex-1 truncate text-left text-[13px] text-muted">
              Search engineers, teams, models…
            </span>
            <kbd className="shrink-0 rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-muted">
              ⌘K
            </kbd>
          </button>
        ) : (
          <div className="hidden items-center gap-2 text-xs text-muted lg:flex">
            <span className="font-semibold text-ink">My Workspace</span>
            <span aria-hidden="true" className="text-line-strong">
              /
            </span>
            <span>Developer Self-Serve Portal</span>
          </div>
        )}
      </div>

      {/* Right Quick-Action Cluster */}
      <div ref={clusterRef} className="flex shrink-0 items-center gap-1.5">
        {mode === 'admin' ? (
          <button
            type="button"
            onClick={onOpenSearch}
            aria-label="Search engineers, teams, models"
            className="grid size-[38px] place-items-center rounded-full text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 lg:hidden"
          >
            <Search className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}

        {/* 1. System Pulse / Activity Feed Trigger */}
        {mode === 'admin' ? (
          <button
            type="button"
            id="btn-open-activity"
            data-testid="btn-open-activity"
            onClick={() => {
              setOpenPopover(null);
              onOpenActivity();
            }}
            aria-label="Open recent activity feed"
            title="Recent activity feed"
            className="relative grid size-[38px] place-items-center rounded-full text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <Activity className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
            {health?.status === 'ok' ? (
              <span
                aria-hidden="true"
                className="absolute top-2 right-2 size-2 rounded-full bg-positive ring-2 ring-card"
              />
            ) : null}
          </button>
        ) : null}

        {/* 2. Pending Approvals Bell & Popover */}
        {mode === 'admin' ? (
          <div className="relative">
            <button
              type="button"
              id="btn-approvals-bell"
              data-testid="btn-approvals-bell"
              onClick={() => togglePopover('approvals')}
              aria-label="Pending budget approvals"
              aria-expanded={openPopover === 'approvals'}
              aria-haspopup="true"
              title="Pending budget approvals"
              className={cn(
                'relative grid size-[38px] place-items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                openPopover === 'approvals'
                  ? 'bg-well text-ink'
                  : 'text-mid hover:bg-well hover:text-ink',
              )}
            >
              <Bell className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
              {pendingTopupsCount > 0 ? (
                <span
                  data-testid="navbar-approvals-badge"
                  className="absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#fb2c36] px-1 font-mono-tabular text-[10px] font-semibold leading-none text-white ring-2 ring-card dark:bg-red-500"
                >
                  {pendingTopupsCount > 99 ? '99+' : pendingTopupsCount}
                </span>
              ) : null}
            </button>

            {openPopover === 'approvals' ? (
              <div
                role="dialog"
                aria-label="Pending budget approvals"
                className="absolute right-0 z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-popover)]"
              >
                <div className="flex items-center justify-between border-b border-line px-4 py-3">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[13px] font-semibold text-ink">Budget Approvals</h3>
                    {pendingTopupsCount > 0 ? (
                      <span className="preline-badge-count">{pendingTopupsCount}</span>
                    ) : null}
                  </div>
                  <span className="text-[11px] text-muted">Top-up queue</span>
                </div>

                <div className="max-h-72 overflow-y-auto px-4 py-3">
                  {pendingTopupsCount === 0 ? (
                    <div className="flex flex-col items-center py-5 text-center">
                      <span className="grid size-9 place-items-center rounded-full bg-positive-soft text-positive">
                        <CheckCircle2 className="size-4" strokeWidth={1.8} aria-hidden="true" />
                      </span>
                      <p className="mt-2.5 text-[13px] font-medium text-ink">All caught up</p>
                      <p className="mt-0.5 text-xs text-muted">
                        No pending budget top-up requests require review.
                      </p>
                    </div>
                  ) : loadingPending ? (
                    <div className="space-y-2.5 py-1">
                      {[0, 1].map((i) => (
                        <div key={i} className="space-y-1.5 rounded-lg border border-line p-2.5">
                          <div className="h-3.5 w-2/3 animate-pulse rounded bg-well" />
                          <div className="h-3 w-1/2 animate-pulse rounded bg-well/80" />
                        </div>
                      ))}
                    </div>
                  ) : pendingPreview.length > 0 ? (
                    <ul className="space-y-2">
                      {pendingPreview.map((req) => (
                        <li
                          key={req.requestId}
                          className="rounded-lg border border-line bg-paper/70 px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-semibold text-ink">
                              {req.scopeName}
                            </span>
                            <span className="shrink-0 font-mono-tabular text-xs font-semibold text-plot">
                              +{formatCurrency(req.requestedUsd, 0)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted">
                            <span className="truncate">{req.requesterName || req.requesterEmail}</span>
                            <span className="shrink-0 font-mono-tabular">
                              {formatRelativeTime(req.createdAt)}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="py-3 text-xs text-mid">
                      {pendingTopupsCount}{' '}
                      {pendingTopupsCount === 1
                        ? 'budget top-up request awaits approval.'
                        : 'budget top-up requests await approval.'}
                    </p>
                  )}
                </div>

                <div className="border-t border-line bg-paper/60 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setOpenPopover(null);
                      onReviewApprovals();
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold text-plot transition-colors hover:bg-well focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                  >
                    <span>Review approvals</span>
                    <ArrowRight className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 3. Help & Keyboard Shortcuts Popover */}
        <div className="relative">
          <button
            type="button"
            id="btn-help-shortcuts"
            data-testid="btn-help-shortcuts"
            onClick={() => togglePopover('help')}
            aria-label="Help and keyboard shortcuts"
            aria-expanded={openPopover === 'help'}
            aria-haspopup="true"
            title="Help & keyboard shortcuts"
            className={cn(
              'grid size-[38px] place-items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
              openPopover === 'help'
                ? 'bg-well text-ink'
                : 'text-mid hover:bg-well hover:text-ink',
            )}
          >
            <HelpCircle className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
          </button>

          {openPopover === 'help' ? (
            <div
              role="dialog"
              aria-label="Help and keyboard shortcuts"
              className="absolute right-0 z-50 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-3 shadow-[var(--shadow-popover)]"
            >
              <div className="border-b border-line pb-2.5">
                <p className="text-[12.5px] font-semibold text-ink">Keyboard Shortcuts</p>
                <div className="mt-2 space-y-1.5 text-xs text-mid">
                  <div className="flex items-center justify-between gap-2">
                    <span>Global search</span>
                    <kbd className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-ink">
                      ⌘K
                    </kbd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>Close drawer or modal</span>
                    <kbd className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-ink">
                      Esc
                    </kbd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>Navigate palette results</span>
                    <kbd className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-ink">
                      ↑↓ · ↵
                    </kbd>
                  </div>
                </div>
              </div>

              <div className="mt-2 space-y-1">
                {canOpenWizard ? (
                  <button
                    type="button"
                    id="btn-help-setup-wizard"
                    data-testid="btn-help-setup-wizard"
                    onClick={() => {
                      setOpenPopover(null);
                      onOpenOnboarding?.();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                  >
                    <Sparkles className="size-3.5 shrink-0 text-plot" strokeWidth={1.8} aria-hidden="true" />
                    <span className="flex-1 truncate">Launch Setup Wizard</span>
                    {!onboardingCompleted && !isExternalIdpConnected ? (
                      <span
                        data-testid="help-setup-incomplete-dot"
                        title="Setup incomplete"
                        className="size-2 shrink-0 rounded-full bg-status-alert"
                      />
                    ) : null}
                  </button>
                ) : null}

                <div className="flex items-center justify-between rounded-lg bg-paper/70 px-2.5 py-1.5 text-[11px] text-muted">
                  <span>Control Plane API</span>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 font-mono-tabular font-medium',
                      health?.status === 'ok' ? 'text-positive' : 'text-muted',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 rounded-full',
                        health?.status === 'ok' ? 'bg-positive' : 'bg-previous',
                      )}
                    />
                    {health?.status === 'ok' ? 'Operational' : 'Connecting'}
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* 4. User Avatar Dropdown (with Preline 3-way Theme Toggle) */}
        <div className="relative pl-1">
          <button
            type="button"
            id="btn-account-menu"
            data-testid="sidebar-user-card"
            onClick={() => togglePopover('account')}
            aria-label="Account, theme, and workspace menu"
            aria-expanded={openPopover === 'account'}
            aria-haspopup="true"
            className={cn(
              'relative grid size-[38px] place-items-center rounded-full bg-blue-1 text-[12.5px] font-semibold text-blue-5 ring-1 ring-blue-2 transition-shadow hover:ring-plot/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/50',
              openPopover === 'account' && 'ring-2 ring-plot/50',
            )}
          >
            <span>{getInitials(identityName)}</span>
            <span
              title={health?.status === 'ok' ? 'System online' : 'Connecting'}
              aria-hidden="true"
              className={cn(
                'absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-card',
                health?.status === 'ok' ? 'bg-positive' : 'bg-previous',
              )}
            />
          </button>

          {openPopover === 'account' ? (
            <div
              role="dialog"
              aria-label="Account and appearance menu"
              className="absolute right-0 z-50 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-3 shadow-[var(--shadow-popover)]"
            >
              {/* Identity Summary */}
              <div className="border-b border-line pb-2.5">
                <p className="truncate text-[13px] font-semibold text-ink">{identityName}</p>
                {identityEmail ? (
                  <p className="truncate font-mono-tabular text-[11px] text-muted">
                    {identityEmail}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid="sidebar-user-role"
                    className="rounded-md bg-blue-1 px-1.5 py-0.5 text-[10.5px] font-semibold text-blue-5"
                  >
                    {roleLabel}
                  </span>
                  {capabilities ? (
                    <span
                      data-testid="sidebar-auth-mode-badge"
                      className="rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid"
                    >
                      {formatAuthModeLabel(capabilities.authMode)}
                    </span>
                  ) : null}
                </div>
                <div className="mt-2 space-y-1 text-[11px] text-mid">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted">Scope</span>
                    <span
                      data-testid="account-user-scope"
                      className="truncate font-medium text-ink"
                    >
                      {roleScopeLabel}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted">Auth Source</span>
                    <span
                      data-testid="account-auth-source"
                      className="truncate font-mono-tabular font-medium text-ink"
                    >
                      {authSourceLabel}
                    </span>
                  </div>
                </div>
              </div>

              {/* Preline 3-way Theme Toggle */}
              <div className={cn('pt-2.5', hasAccountActions && 'border-b border-line pb-2.5')}>
                <span className="mb-1.5 block text-[11px] font-medium text-muted">Appearance</span>
                <ThemeSegmentedToggle showLabels size="sm" className="w-full [&>button]:flex-1" />
              </div>

              {/* Actions */}
              {hasAccountActions ? (
                <div className="mt-2 space-y-1">
                  {canChangePassword ? (
                    <>
                      <button
                        type="button"
                        id="btn-account-change-password"
                        data-testid="btn-account-change-password"
                        onClick={openChangePasswordModal}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                      >
                        <KeyRound className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                        <span>Change Password</span>
                      </button>

                      <button
                        type="button"
                        id="btn-account-totp-mfa"
                        data-testid="btn-account-totp-mfa"
                        onClick={openMfaModal}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                      >
                        <span className="flex items-center gap-2">
                          <ShieldCheck
                            className="size-3.5 text-muted"
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          <span>Two-Factor Auth (TOTP)</span>
                        </span>
                        <span
                          data-testid="account-mfa-status-pill"
                          className={cn(
                            'rounded-full px-1.5 py-0.5 text-[10px] font-semibold',
                            isMfaEnabled
                              ? 'bg-positive-soft text-positive'
                              : 'bg-well text-muted',
                          )}
                        >
                          {isMfaEnabled ? 'On' : 'Off'}
                        </span>
                      </button>
                    </>
                  ) : null}

                  {canSignOut ? (
                    <button
                      type="button"
                      id="btn-sidebar-signout"
                      data-testid="btn-sidebar-signout"
                      disabled={signingOut}
                      onClick={() => {
                        setOpenPopover(null);
                        onSignOut?.();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid transition-colors hover:bg-status-blocked-bg/50 hover:text-status-blocked disabled:opacity-50"
                    >
                      <LogOut className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      <span>{signingOut ? 'Signing out…' : 'Sign Out'}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </header>

    {/* Lightweight Change Own Password Modal (Local Auth Users) */}
    {changePwOpen ? (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-password-modal-title"
        data-testid="change-password-modal"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
        onClick={() => !changingPw && setChangePwOpen(false)}
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-line px-5 py-4">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
              <h2
                id="change-password-modal-title"
                className="text-[15px] font-semibold text-ink"
              >
                Change Password
              </h2>
            </div>
            <button
              type="button"
              aria-label="Close change password dialog"
              disabled={changingPw}
              onClick={() => setChangePwOpen(false)}
              className="rounded-md p-1 text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <X className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>

          <form onSubmit={handleChangePasswordSubmit} className="space-y-4 p-5">
            {changePwError ? (
              <div
                role="alert"
                data-testid="change-pw-error"
                className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2.5 text-xs text-status-blocked"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{changePwError}</span>
              </div>
            ) : null}

            {changePwSuccess ? (
              <div
                role="status"
                data-testid="change-pw-success"
                className="flex items-start gap-2 rounded-lg border border-status-healthy-border bg-positive-soft/75 px-3 py-2.5 text-xs text-positive"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="font-medium">{changePwSuccess}</span>
              </div>
            ) : null}

            <div>
              <label htmlFor="change-pw-current" className="ledger-label">
                Current Password
              </label>
              <div className="relative">
                <input
                  id="change-pw-current"
                  data-testid="change-pw-current"
                  type={showCurrentPw ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="Enter current password"
                  className="ledger-input pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowCurrentPw((v) => !v)}
                  aria-label={showCurrentPw ? 'Hide current password' : 'Show current password'}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:bg-well hover:text-ink"
                >
                  {showCurrentPw ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor="change-pw-new" className="ledger-label mb-0">
                  New Password (min 10 chars)
                </label>
                <span
                  className={cn(
                    'font-mono-tabular text-[11px]',
                    newPassword.length >= 10 ? 'text-positive' : 'text-muted',
                  )}
                >
                  {newPassword.length}/10+
                </span>
              </div>
              <div className="relative">
                <input
                  id="change-pw-new"
                  data-testid="change-pw-new"
                  type={showNewPw ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={10}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimum 10 characters"
                  className="ledger-input pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPw((v) => !v)}
                  aria-label={showNewPw ? 'Hide new password' : 'Show new password'}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:bg-well hover:text-ink"
                >
                  {showNewPw ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="change-pw-confirm" className="ledger-label">
                Confirm New Password
              </label>
              <div className="relative">
                <input
                  id="change-pw-confirm"
                  data-testid="change-pw-confirm"
                  type={showConfirmPw ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={10}
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  className="ledger-input pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPw((v) => !v)}
                  aria-label={showConfirmPw ? 'Hide confirm password' : 'Show confirm password'}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:bg-well hover:text-ink"
                >
                  {showConfirmPw ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
              <button
                type="button"
                onClick={() => setChangePwOpen(false)}
                disabled={changingPw}
                className="ledger-btn-secondary"
              >
                {changePwSuccess ? 'Done' : 'Cancel'}
              </button>
              <button
                type="submit"
                id="btn-submit-change-password"
                data-testid="btn-submit-change-password"
                disabled={changingPw}
                className="ledger-btn-primary"
              >
                {changingPw ? 'Updating…' : 'Update Password'}
              </button>
            </div>
          </form>
        </div>
      </div>
    ) : null}
    {/* Compact Two-Factor Auth (TOTP) Enrollment / Disable Modal */}
    {mfaModalOpen ? (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="totp-mfa-modal-title"
        data-testid="totp-mfa-modal"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
        onClick={() => !mfaBusy && !mfaEnrolling && setMfaModalOpen(false)}
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-line px-5 py-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
              <h2 id="totp-mfa-modal-title" className="text-[15px] font-semibold text-ink">
                Two-Factor Auth (TOTP)
              </h2>
            </div>
            <button
              type="button"
              aria-label="Close two-factor authentication dialog"
              disabled={mfaBusy || mfaEnrolling}
              onClick={() => setMfaModalOpen(false)}
              className="rounded-md p-1 text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <X className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>

          <div className="space-y-4 p-5">
            {mfaError ? (
              <div
                role="alert"
                data-testid="mfa-error"
                className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2.5 text-xs text-status-blocked"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{mfaError}</span>
              </div>
            ) : null}

            {mfaSuccess ? (
              <div
                role="status"
                data-testid="mfa-success"
                className="flex items-start gap-2 rounded-lg border border-status-healthy-border bg-positive-soft/75 px-3 py-2.5 text-xs text-positive"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="font-medium">{mfaSuccess}</span>
              </div>
            ) : null}

            {isMfaEnabled ? (
              <form onSubmit={handleDisableMfaSubmit} className="space-y-4">
                <div className="rounded-lg border border-status-healthy-border bg-positive-soft/45 px-3.5 py-2.5 text-xs text-mid">
                  <span className="font-semibold text-positive">Active:</span> Your local account
                  requires a 6-digit RFC 6238 authenticator code at sign-in.
                </div>

                <div>
                  <label htmlFor="mfa-disable-password" className="ledger-label">
                    Current Password
                  </label>
                  <input
                    id="mfa-disable-password"
                    data-testid="mfa-disable-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={mfaDisablePassword}
                    onChange={(e) => setMfaDisablePassword(e.target.value)}
                    placeholder="Confirm current password"
                    className="ledger-input"
                  />
                </div>

                <div>
                  <label htmlFor="mfa-disable-code" className="ledger-label">
                    6-Digit Authenticator Code
                  </label>
                  <input
                    id="mfa-disable-code"
                    data-testid="mfa-disable-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                    placeholder="123456"
                    className="ledger-input font-mono-tabular tracking-[0.2em]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
                  <button
                    type="button"
                    disabled={mfaBusy}
                    onClick={() => setMfaModalOpen(false)}
                    className="ledger-btn-secondary"
                  >
                    Close
                  </button>
                  <button
                    type="submit"
                    id="btn-disable-totp-mfa"
                    data-testid="btn-disable-totp-mfa"
                    disabled={mfaBusy}
                    className="ledger-btn-danger"
                  >
                    {mfaBusy ? 'Disabling…' : 'Disable TOTP MFA'}
                  </button>
                </div>
              </form>
            ) : mfaEnrolling ? (
              <div className="py-6 text-center text-xs text-muted">
                Generating encrypted TOTP secret…
              </div>
            ) : mfaEnrollment ? (
              <form onSubmit={handleVerifyMfaSubmit} className="space-y-4">
                <p className="text-xs leading-relaxed text-mid">
                  Add this key to Google Authenticator, 1Password, or any RFC 6238 TOTP app, then
                  enter the 6-digit code below to activate two-factor protection.
                </p>

                <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3.5">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                        Manual Base32 Key
                      </span>
                      <button
                        type="button"
                        data-testid="btn-copy-mfa-secret"
                        onClick={() => handleCopyMfaText('secret', mfaEnrollment.secretBase32)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-plot hover:underline"
                      >
                        {copiedMfaField === 'secret' ? (
                          <Check className="h-3 w-3 text-positive" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedMfaField === 'secret' ? 'Copied' : 'Copy Key'}
                      </button>
                    </div>
                    <code
                      data-testid="mfa-base32-secret"
                      className="mt-1 block break-all rounded-md border border-line bg-card px-2.5 py-1.5 font-mono-tabular text-xs font-semibold tracking-wider text-ink select-all"
                    >
                      {mfaEnrollment.secretBase32.replace(/(.{4})/g, '$1 ').trim()}
                    </code>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                        Provisioning URI (otpauth://)
                      </span>
                      <button
                        type="button"
                        data-testid="btn-copy-mfa-uri"
                        onClick={() => handleCopyMfaText('uri', mfaEnrollment.otpauthUri)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-plot hover:underline"
                      >
                        {copiedMfaField === 'uri' ? (
                          <Check className="h-3 w-3 text-positive" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedMfaField === 'uri' ? 'Copied' : 'Copy URI'}
                      </button>
                    </div>
                    <code
                      data-testid="mfa-otpauth-uri"
                      className="mt-1 block truncate rounded-md border border-line bg-card px-2.5 py-1.5 font-mono-tabular text-[11px] text-mid select-all"
                      title={mfaEnrollment.otpauthUri}
                    >
                      {mfaEnrollment.otpauthUri}
                    </code>
                  </div>
                </div>

                <div>
                  <label htmlFor="mfa-verify-code" className="ledger-label">
                    6-Digit Verification Code
                  </label>
                  <input
                    id="mfa-verify-code"
                    data-testid="mfa-verify-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                    placeholder="000000"
                    className="ledger-input font-mono-tabular tracking-[0.2em]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
                  <button
                    type="button"
                    disabled={mfaBusy}
                    onClick={() => setMfaModalOpen(false)}
                    className="ledger-btn-secondary"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    id="btn-verify-totp-mfa"
                    data-testid="btn-verify-totp-mfa"
                    disabled={mfaBusy || mfaCode.length !== 6}
                    className="ledger-btn-primary"
                  >
                    {mfaBusy ? 'Verifying…' : 'Verify & Enable MFA'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  onClick={() => setMfaModalOpen(false)}
                  className="ledger-btn-secondary"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => void startMfaEnrollment()}
                  className="ledger-btn-primary"
                >
                  Generate Setup Key
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    ) : null}
    </>
  );
}
