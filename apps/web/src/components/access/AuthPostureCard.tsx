import { useMemo, useState } from 'react';
import {
  countOf,
  type AuthPostureMode,
  type AuthPostureReadinessResponse,
  type IdpRoleManagementMode,
  type IdpSourceConfig,
  type IdpStatusSummary,
} from '@agy/shared';
import {
  ArrowUpRight,
  Building2,
  Check,
  CircleAlert,
  KeyRound,
  Laptop,
  Lock,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  Users,
  X,
} from 'lucide-react';
import { updateAuthPosture } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatDateTime, formatRoleLabel } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Card, InfoButton } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { Notice } from './controls';
import {
  buildFallbackAuthPostureReadiness,
  buildInteractiveSsoTestUrl,
  isLocalProvider,
  resolvePostureStage,
} from './signInData';

const STAGES: ReadonlyArray<{
  stage: 1 | 2 | 3;
  title: string;
  subtitle: string;
  icon: typeof KeyRound;
}> = [
  {
    stage: 1,
    title: 'Platform sign-in',
    subtitle: 'Built-in email, password, and 2FA without an external identity provider',
    icon: KeyRound,
  },
  {
    stage: 2,
    title: 'Hybrid (platform + SSO)',
    subtitle: 'Corporate OIDC or SAML connected alongside platform sign-in',
    icon: Building2,
  },
  {
    stage: 3,
    title: 'SSO-only',
    subtitle: 'Corporate SSO enforced; platform passwords disabled',
    icon: ShieldCheck,
  },
];

const POSTURE_FINDING: Record<AuthPostureMode, string> = {
  platform_only: 'Stage 1 of 3 · **Platform sign-in active** — connect a corporate identity provider anytime.',
  hybrid: 'Stage 2 of 3 · **Hybrid mode** — corporate SSO and platform passwords both work.',
  idp_only: 'Stage 3 of 3 · **SSO-only enforced** — corporate SSO is required for every sign-in.',
  iap_enforced: 'Stage 3 of 3 · **Google IAP enforced** — Google Cloud Identity-Aware Proxy protects every sign-in.',
};

interface ReadinessChecklistItem {
  id: string;
  label: string;
  detail: string;
  passed: boolean;
  severity: 'error' | 'warning';
  action?: 'connect' | 'test_sso';
}

function isMappingBlockerCode(code: string): boolean {
  const upper = code.toUpperCase();
  return upper.includes('MAPPING') || upper.includes('ROLE') || upper.includes('ORG_ADMIN_GROUP');
}

function isExternalIdpBlockerCode(code: string): boolean {
  const upper = code.toUpperCase();
  return upper.includes('NO_ACTIVE_EXTERNAL_IDP') || upper.includes('EXTERNAL_IDP') || upper.includes('NO_EXTERNAL');
}

function isVerifiedAdminBlockerCode(code: string): boolean {
  const upper = code.toUpperCase();
  return upper.includes('SSO_ADMIN_UNVERIFIED') || upper.includes('ADMIN_SSO') || upper.includes('VERIFIED_ADMIN');
}

export interface AuthPostureCardProps {
  readiness: AuthPostureReadinessResponse | null;
  readinessError: string | null;
  status: IdpStatusSummary;
  sources: readonly IdpSourceConfig[];
  activeRoleMode: IdpRoleManagementMode;
  allowBootstrapRecovery: boolean;
  canManageIdentity: boolean;
  onConnectIdp: () => void;
  onRefresh: () => Promise<void>;
}

/**
 * Top-level 3-stage enterprise sign-in posture card on Identity & Access -> Sign-in.
 * Surfaces live cutover readiness, local-user/device impact preview, IdP-only controls,
 * and break-glass recovery visibility without hiding anything inside collapsed panels.
 */
export function AuthPostureCard({
  readiness,
  readinessError,
  status,
  sources,
  activeRoleMode,
  allowBootstrapRecovery,
  canManageIdentity,
  onConnectIdp,
  onRefresh,
}: AuthPostureCardProps) {
  const { pushToast } = useToast();
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);
  const [confirmReenableOpen, setConfirmReenableOpen] = useState(false);
  const [updatingPosture, setUpdatingPosture] = useState(false);
  const [updatingAutoRedirect, setUpdatingAutoRedirect] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const effective = useMemo(
    () => readiness ?? buildFallbackAuthPostureReadiness(status, sources, allowBootstrapRecovery),
    [readiness, status, sources, allowBootstrapRecovery],
  );

  const externalEnabledSources = useMemo(
    () => sources.filter((s) => s.enabled && !isLocalProvider(s.provider)),
    [sources],
  );
  const testTargetSource = useMemo(() => {
    const verifiedIds = new Set(effective.verifiedAdminSsoSources.map((v) => v.sourceId));
    return externalEnabledSources.find((s) => !verifiedIds.has(s.sourceId)) ?? externalEnabledSources[0] ?? null;
  }, [externalEnabledSources, effective.verifiedAdminSsoSources]);

  const currentStage = resolvePostureStage(effective.currentPosture);
  const isIap = effective.currentPosture === 'iap_enforced';
  const isIdpOnly = effective.currentPosture === 'idp_only';
  const isHybrid = effective.currentPosture === 'hybrid';
  const isPlatformOnly = effective.currentPosture === 'platform_only';
  const breakGlassActive = Boolean(effective.breakGlassConfigured || allowBootstrapRecovery);

  const checklist = useMemo<ReadinessChecklistItem[]>(() => {
    const items: ReadinessChecklistItem[] = [];
    const hasActiveExternal = effective.enabledExternalSourceCount >= 1;
    const hasVerifiedAdmin = effective.verifiedAdminSsoSources.length >= 1;
    const firstVerified = effective.verifiedAdminSsoSources[0];

    items.push({
      id: 'active-external-idp',
      label: 'Active corporate identity provider',
      detail: hasActiveExternal
        ? `${countOf(effective.enabledExternalSourceCount, 'enabled OIDC or SAML provider', 'enabled OIDC or SAML providers')} ready for sign-in.`
        : 'Connect and enable at least one OIDC or SAML 2.0 identity provider.',
      passed: hasActiveExternal,
      severity: 'error',
      action: !hasActiveExternal && canManageIdentity ? 'connect' : undefined,
    });

    items.push({
      id: 'verified-admin-sso',
      label: 'Verified organization admin SSO login',
      detail:
        hasVerifiedAdmin && firstVerified
          ? `Verified via ${firstVerified.name}${firstVerified.verifiedEmail ? ` by ${firstVerified.verifiedEmail}` : ''} on ${formatDateTime(firstVerified.verifiedAt)}.`
          : 'Run Test live SSO as an organization admin to verify SSO works before disabling passwords.',
      passed: hasVerifiedAdmin,
      severity: 'error',
      action: !hasVerifiedAdmin && hasActiveExternal && canManageIdentity && testTargetSource ? 'test_sso' : undefined,
    });

    const mappingBlocker = effective.blockers.find((b) => isMappingBlockerCode(b.code));
    if (activeRoleMode === 'idp_group_mapped' || mappingBlocker) {
      items.push({
        id: 'role-mapping-readiness',
        label: 'Directory group role mapping',
        detail: mappingBlocker
          ? mappingBlocker.message
          : 'Group rules map at least one directory group to Organization admin.',
        passed: !mappingBlocker,
        severity: mappingBlocker?.severity ?? 'error',
      });
    }

    for (const blocker of effective.blockers) {
      if (
        isExternalIdpBlockerCode(blocker.code) ||
        isVerifiedAdminBlockerCode(blocker.code) ||
        isMappingBlockerCode(blocker.code)
      ) {
        continue;
      }
      items.push({
        id: `blocker-${blocker.code}`,
        label: blocker.severity === 'warning' ? 'Cutover advisory' : 'Cutover requirement',
        detail: blocker.message,
        passed: false,
        severity: blocker.severity ?? 'error',
      });
    }

    return items;
  }, [effective, activeRoleMode, canManageIdentity, testTargetSource]);

  const unlinkedUsersCount = effective.unlinkedLocalUsersCount ?? 0;
  const unlinkedUsersSample = effective.unlinkedLocalUsersSample ?? [];
  const unlinkedDevicesCount = effective.unlinkedLocalDeviceCount ?? 0;
  const extraUnlinkedUsers = Math.max(0, unlinkedUsersCount - unlinkedUsersSample.length);
  const canToggleAutoRedirect = isIdpOnly && effective.enabledExternalSourceCount === 1;

  async function handleConfirmDisableLocalAuth() {
    if (!canManageIdentity || updatingPosture) return;
    setActionError(null);
    setUpdatingPosture(true);
    try {
      const res = await updateAuthPosture({ localAuthEnabled: false });
      setConfirmDisableOpen(false);
      const revokedParts = [
        typeof res.revokedLocalSessionsCount === 'number' && res.revokedLocalSessionsCount > 0
          ? countOf(res.revokedLocalSessionsCount, 'local browser session', 'local browser sessions')
          : '',
        typeof res.revokedLocalDevicesCount === 'number' && res.revokedLocalDevicesCount > 0
          ? countOf(res.revokedLocalDevicesCount, 'device refresh token', 'device refresh tokens')
          : '',
      ].filter(Boolean);
      pushToast({
        variant: 'success',
        title: 'Switched to SSO-only',
        description:
          revokedParts.length > 0
            ? `Revoked ${revokedParts.join(' and ')}. Spend history and budgets were preserved.`
            : 'Corporate single sign-on (SSO) is now required for all users.',
      });
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to switch to SSO-only right now.');
    } finally {
      setUpdatingPosture(false);
    }
  }

  async function handleConfirmReenableLocalAuth() {
    if (!canManageIdentity || updatingPosture) return;
    setActionError(null);
    setUpdatingPosture(true);
    try {
      await updateAuthPosture({ localAuthEnabled: true });
      setConfirmReenableOpen(false);
      pushToast({
        variant: 'success',
        title: 'Platform sign-in re-enabled',
        description: 'Platform email and password sign-in works alongside corporate SSO again.',
      });
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to re-enable platform sign-in.');
    } finally {
      setUpdatingPosture(false);
    }
  }

  async function handleToggleAutoRedirect(next: boolean) {
    if (!canManageIdentity || updatingAutoRedirect || !canToggleAutoRedirect) return;
    setUpdatingAutoRedirect(true);
    try {
      await updateAuthPosture({ autoRedirectSso: next });
      pushToast({
        variant: 'success',
        title: next ? 'Automatic SSO redirect enabled' : 'Automatic SSO redirect disabled',
        description: next
          ? 'Users visiting the sign-in page now redirect automatically to your identity provider.'
          : 'Users see your corporate sign-in button before redirecting.',
      });
      await onRefresh();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update auto-redirect setting',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setUpdatingAutoRedirect(false);
    }
  }

  const headerAction = !canManageIdentity || isIap
    ? undefined
    : isPlatformOnly
      ? (
          <button
            type="button"
            data-testid="btn-posture-connect-idp"
            onClick={onConnectIdp}
            className="ledger-btn-primary"
          >
            <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
            Connect identity provider
          </button>
        )
      : isHybrid
        ? (
            <button
              type="button"
              id="btn-disable-platform-auth"
              data-testid="btn-disable-platform-auth"
              disabled={!effective.canDisableLocalAuth || updatingPosture}
              onClick={() => {
                setActionError(null);
                setConfirmDisableOpen(true);
              }}
              className="ledger-btn-primary"
            >
              <Lock className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
              Switch to SSO-only
            </button>
          )
        : (
            <button
              type="button"
              id="btn-reenable-platform-auth"
              data-testid="btn-reenable-platform-auth"
              disabled={updatingPosture}
              onClick={() => {
                setActionError(null);
                setConfirmReenableOpen(true);
              }}
              className="ledger-btn-secondary"
            >
              <RotateCcw className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
              Re-enable platform sign-in
            </button>
          );

  return (
    <>
      <Card
        id="auth-posture-card"
        testId="auth-posture-card"
        span={12}
        icon={ShieldCheck}
        tone={isIdpOnly || isIap ? 'good' : isHybrid ? 'blue' : 'plain'}
        title="Sign-in posture"
        finding={POSTURE_FINDING[effective.currentPosture]}
        info="Start with built-in platform sign-in, connect and verify your corporate OIDC or SAML identity provider in hybrid mode, then switch to SSO-only when ready."
        action={headerAction}
      >
        <div className="space-y-4">
          {readinessError ? (
            <Notice tone="warn" icon={TriangleAlert} testId="auth-posture-readiness-error">
              Live cutover readiness could not be fetched ({readinessError}). Showing local status summary.
            </Notice>
          ) : null}

          {/* 3-Stage Enterprise Identity Stepper */}
          <ol
            aria-label="Enterprise sign-in lifecycle stages"
            data-testid="auth-posture-stepper"
            className="grid gap-3 md:grid-cols-3"
          >
            {STAGES.map((item) => {
              const active = currentStage === item.stage;
              const completed = currentStage > item.stage;
              const StageIcon = item.icon;
              return (
                <li
                  key={item.stage}
                  data-testid={`auth-posture-stage-${item.stage}`}
                  aria-current={active ? 'step' : undefined}
                  className={cn(
                    'relative flex items-start gap-3 rounded-xl border p-3.5 transition-[border-color,background-color,box-shadow] duration-200',
                    active
                      ? 'border-plot bg-accent-subtle/50 shadow-[0_0_0_1px_var(--plot)]'
                      : completed
                        ? 'border-line bg-paper/70'
                        : 'border-line bg-paper/40 opacity-80',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-8 shrink-0 place-items-center rounded-lg border text-small font-semibold transition-colors',
                      active
                        ? 'border-plot bg-plot-fill text-white'
                        : completed
                          ? 'border-status-healthy-border bg-good-soft text-good'
                          : 'border-line bg-card text-muted',
                    )}
                  >
                    {completed ? (
                      <Check className="size-4" strokeWidth={2.5} />
                    ) : (
                      <StageIcon className="size-4" strokeWidth={1.8} />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-caption font-medium text-muted">Stage {item.stage}</span>
                      {active ? (
                        <Chip tone={isIdpOnly || isIap ? 'good' : 'blue'}>
                          {isIap ? 'IAP enforced' : 'Current'}
                        </Chip>
                      ) : completed ? (
                        <Chip tone="good">Done</Chip>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-body font-semibold text-secondary-ink">{item.title}</p>
                    <p className="mt-0.5 text-small text-mid">{item.subtitle}</p>
                  </div>
                </li>
              );
            })}
          </ol>

          {/* Stage-specific live readiness & posture controls */}
          {isIap ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-4 py-3">
              <div className="min-w-0 flex-1 basis-64">
                <p className="text-small font-semibold text-ink">Google Cloud Identity-Aware Proxy is active</p>
                <p className="text-small text-mid">
                  Requests are authenticated by Google IAP before reaching this console. Local password sign-in is disabled.
                </p>
              </div>
              <BreakGlassChip active={breakGlassActive} />
            </div>
          ) : isIdpOnly ? (
            <div
              data-testid="auth-posture-idp-only-controls"
              className="grid gap-3 rounded-xl border border-line bg-paper p-4 lg:grid-cols-12"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 lg:col-span-7">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="flex items-center gap-1.5 text-small font-semibold text-ink">
                    Automatically redirect sign-in to corporate SSO
                    <InfoButton
                      label="About automatic SSO redirect"
                      text="Skips the sign-in screen and routes users straight to your identity provider. Administrators can append ?no_redirect=1 to the sign-in URL to bypass auto-redirect."
                    />
                  </p>
                  <p className="mt-0.5 text-small text-mid">
                    {canToggleAutoRedirect
                      ? 'Skips the sign-in screen and routes users straight to your identity provider.'
                      : 'Available when exactly one external identity provider is active.'}
                  </p>
                </div>
                {canManageIdentity ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(effective.autoRedirectSso)}
                    aria-label="Automatically redirect sign-in to corporate SSO"
                    data-testid="toggle-auto-redirect-sso"
                    disabled={!canToggleAutoRedirect || updatingAutoRedirect}
                    onClick={() => void handleToggleAutoRedirect(!effective.autoRedirectSso)}
                    className="grid min-h-10 shrink-0 place-items-center px-1 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
                  >
                    <span
                      className={cn(
                        'block h-5 w-9 rounded-full p-0.5 transition-colors duration-200',
                        effective.autoRedirectSso && canToggleAutoRedirect ? 'bg-plot-fill' : 'bg-line-strong',
                      )}
                    >
                      <span
                        className={cn(
                          'block size-4 rounded-full bg-white shadow-sm transition-transform duration-200',
                          effective.autoRedirectSso && canToggleAutoRedirect && 'translate-x-4',
                        )}
                      />
                    </span>
                  </button>
                ) : (
                  <Chip tone={effective.autoRedirectSso ? 'good' : 'plain'}>
                    {effective.autoRedirectSso ? 'On' : 'Off'}
                  </Chip>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 lg:col-span-5 lg:justify-end lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
                <BreakGlassChip active={breakGlassActive} />
              </div>
            </div>
          ) : (
            <div className="grid gap-4 lg:grid-cols-12">
              {/* Prerequisite Checklist */}
              <div
                data-testid="auth-posture-checklist"
                className="rounded-xl border border-line bg-paper p-4 lg:col-span-7"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Prerequisites to switch to SSO-only
                  </h3>
                  <Chip tone={effective.canDisableLocalAuth ? 'good' : 'warn'}>
                    {effective.canDisableLocalAuth ? 'Ready for SSO-only' : 'Action required'}
                  </Chip>
                </div>
                <ul className="mt-3 divide-y divide-line">
                  {checklist.map((item) => (
                    <li
                      key={item.id}
                      data-testid={`posture-check-${item.id}`}
                      className="flex flex-wrap items-start gap-3 py-2.5 first:pt-0 last:pb-0"
                    >
                      <span
                        role="img"
                        aria-label={item.passed ? 'Passed' : item.severity === 'warning' ? 'Warning' : 'Blocked'}
                        className={cn(
                          'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full',
                          item.passed
                            ? 'bg-good-soft text-good'
                            : item.severity === 'warning'
                              ? 'bg-warn-soft text-warn'
                              : 'bg-bad-soft text-bad',
                        )}
                      >
                        {item.passed ? (
                          <Check className="size-3" strokeWidth={2.5} aria-hidden="true" />
                        ) : item.severity === 'warning' ? (
                          <TriangleAlert className="size-3" strokeWidth={2.2} aria-hidden="true" />
                        ) : (
                          <X className="size-3" strokeWidth={2.5} aria-hidden="true" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1 basis-48">
                        <p className="text-small font-semibold text-ink">{item.label}</p>
                        <p className="text-caption text-mid">{item.detail}</p>
                      </div>
                      {item.action === 'connect' ? (
                        <button
                          type="button"
                          onClick={onConnectIdp}
                          className="ledger-btn-secondary ledger-btn-sm shrink-0"
                        >
                          Connect IdP
                        </button>
                      ) : item.action === 'test_sso' && testTargetSource ? (
                        <a
                          href={buildInteractiveSsoTestUrl(testTargetSource, '/access')}
                          data-testid="btn-posture-test-sso"
                          className="ledger-btn-secondary ledger-btn-sm shrink-0"
                        >
                          Test live SSO
                          <ArrowUpRight className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>

              {/* Impact Preview & Break-Glass Status */}
              <div
                data-testid="auth-posture-impact-preview"
                className="flex flex-col justify-between gap-3 rounded-xl border border-line bg-paper p-4 lg:col-span-5"
              >
                <div className="space-y-3">
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Cutover impact preview
                  </h3>
                  <dl className="grid grid-cols-2 gap-2.5">
                    <div className="rounded-lg border border-line bg-card px-3 py-2.5">
                      <dt className="flex items-center gap-1.5 text-caption text-muted">
                        <Users className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                        Unlinked local users
                      </dt>
                      <dd
                        data-testid="posture-unlinked-users-count"
                        className="mt-1 font-mono-tabular text-lead font-semibold text-secondary-ink"
                      >
                        {unlinkedUsersCount.toLocaleString('en-US')}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-line bg-card px-3 py-2.5">
                      <dt className="flex items-center gap-1.5 text-caption text-muted">
                        <Laptop className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                        Unlinked devices
                      </dt>
                      <dd
                        data-testid="posture-unlinked-devices-count"
                        className="mt-1 font-mono-tabular text-lead font-semibold text-secondary-ink"
                      >
                        {unlinkedDevicesCount.toLocaleString('en-US')}
                      </dd>
                    </div>
                  </dl>
                  <p className="text-caption text-mid">
                    {unlinkedUsersCount > 0 || unlinkedDevicesCount > 0
                      ? 'Switching to SSO-only revokes local browser sessions and prompts unlinked devices to re-enroll via corporate SSO. Spend history and budgets stay intact.'
                      : 'No unlinked local-only users or devices will be disrupted. Spend history and budgets stay intact.'}
                  </p>
                  {unlinkedUsersSample.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {unlinkedUsersSample.slice(0, 3).map((u) => (
                        <Chip key={u.userId} title={`${u.displayName} (${formatRoleLabel(u.role)})`}>
                          {u.email}
                        </Chip>
                      ))}
                      {unlinkedUsersCount > Math.min(3, unlinkedUsersSample.length) ? (
                        <Chip tone="plain">
                          +{unlinkedUsersCount - Math.min(3, unlinkedUsersSample.length)} more
                        </Chip>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="border-t border-line pt-3">
                  <BreakGlassChip active={breakGlassActive} />
                </div>
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* Disable Platform Auth Confirmation Modal */}
      {confirmDisableOpen ? (
        <Dialog
          title="Switch to SSO-only?"
          icon={Lock}
          tone="warn"
          size="lg"
          busy={updatingPosture}
          onClose={() => setConfirmDisableOpen(false)}
          testId="disable-platform-auth-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={updatingPosture}
                onClick={() => setConfirmDisableOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-disable-platform-auth"
                disabled={updatingPosture}
                onClick={() => void handleConfirmDisableLocalAuth()}
                className="ledger-btn-primary"
              >
                {updatingPosture ? 'Switching to SSO-only…' : 'Switch to SSO-only'}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            {actionError ? (
              <Notice tone="bad" icon={CircleAlert} role="alert">
                {actionError}
              </Notice>
            ) : null}

            <p className="text-body text-mid">
              Platform email and password sign-in will be turned off across the console and login
              screen. Everyone will sign in through your corporate identity provider.
            </p>

            {/* Impact Summary */}
            <div className="rounded-xl border border-line bg-paper p-3.5">
              <p className="text-small font-semibold text-ink">Impact on existing accounts and devices</p>
              <dl className="mt-2.5 grid gap-2.5 sm:grid-cols-2">
                <div className="rounded-lg border border-line bg-card px-3 py-2">
                  <dt className="text-caption text-muted">Unlinked local-only users</dt>
                  <dd className="font-mono-tabular text-body font-semibold text-ink">
                    {countOf(unlinkedUsersCount, 'account', 'accounts')}
                  </dd>
                  <dd className="text-caption text-mid">Active browser sessions revoked immediately</dd>
                </div>
                <div className="rounded-lg border border-line bg-card px-3 py-2">
                  <dt className="text-caption text-muted">Unlinked devices</dt>
                  <dd className="font-mono-tabular text-body font-semibold text-ink">
                    {countOf(unlinkedDevicesCount, 'device', 'devices')}
                  </dd>
                  <dd className="text-caption text-mid">Will re-enroll via corporate SSO on next refresh</dd>
                </div>
              </dl>

              {unlinkedUsersSample.length > 0 ? (
                <div className="mt-3">
                  <p className="mb-1.5 text-caption font-medium text-mid">
                    Affected local-only accounts{extraUnlinkedUsers > 0 ? ` (showing ${unlinkedUsersSample.length} of ${unlinkedUsersCount})` : ''}
                  </p>
                  <ul
                    data-testid="disable-platform-auth-impact-list"
                    className="max-h-40 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-card"
                  >
                    {unlinkedUsersSample.map((u) => (
                      <li key={u.userId} className="flex items-center justify-between gap-2 px-3 py-2 text-small">
                        <div className="min-w-0">
                          <p className="truncate font-medium text-ink">{u.displayName}</p>
                          <p className="truncate text-caption text-muted">{u.email}</p>
                        </div>
                        <Chip tone={u.role === 'org_admin' ? 'blue' : 'plain'}>
                          {formatRoleLabel(u.role)}
                        </Chip>
                      </li>
                    ))}
                  </ul>
                  {extraUnlinkedUsers > 0 ? (
                    <p className="mt-1.5 text-caption text-muted">
                      And {countOf(extraUnlinkedUsers, 'additional unlinked local account', 'additional unlinked local accounts')}.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            <Notice tone="good" icon={ShieldCheck}>
              All spend history, budget caps, and audit records are preserved. Unlinked users
              automatically relink when they sign in with their matching corporate email.
            </Notice>

            <p className="text-caption text-muted">
              During an identity provider outage, a platform administrator can enable audited
              emergency recovery in deployment configuration.
            </p>
          </div>
        </Dialog>
      ) : null}

      {/* Re-enable Platform Auth Confirmation Modal */}
      {confirmReenableOpen ? (
        <Dialog
          title="Re-enable platform sign-in?"
          icon={RotateCcw}
          tone="blue"
          busy={updatingPosture}
          onClose={() => setConfirmReenableOpen(false)}
          testId="reenable-platform-auth-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={updatingPosture}
                onClick={() => setConfirmReenableOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-reenable-platform-auth"
                disabled={updatingPosture}
                onClick={() => void handleConfirmReenableLocalAuth()}
                className="ledger-btn-primary"
              >
                {updatingPosture ? 'Updating…' : 'Re-enable platform sign-in'}
              </button>
            </>
          }
        >
          <div className="space-y-3">
            {actionError ? (
              <Notice tone="bad" icon={CircleAlert} role="alert">
                {actionError}
              </Notice>
            ) : null}
            <p className="text-body text-mid">
              Platform email and password sign-in will work alongside your corporate identity
              providers again in hybrid mode. This change is recorded in the audit log.
            </p>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

function BreakGlassChip({ active }: { active: boolean }) {
  return (
    <div data-testid="auth-posture-breakglass-status" className="flex flex-wrap items-center gap-1.5">
      <Chip tone={active ? 'warn' : 'plain'} icon={active ? ShieldAlert : Lock}>
        {active ? 'Emergency recovery: Active' : 'Emergency recovery: Off'}
      </Chip>
      <InfoButton
        label="About emergency recovery"
        text="Platform operators can enable audited emergency recovery in deployment configuration during an identity provider outage."
      />
    </div>
  );
}
