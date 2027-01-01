import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import type { DeploymentProfile } from '@agy/shared';
import { AlertCircle, AlertTriangle, Check, Laptop, MonitorSmartphone, ShieldAlert } from 'lucide-react';
import {
  ApiError,
  approveBrokerDevice,
  getPendingDeviceEnrollment,
  type ApproveBrokerDeviceResponse,
  type PendingDeviceEnrollmentResponse,
} from '../api/client';
import {
  PortalLocaleToggle,
  fill,
  usePortalLocale,
  type PortalCopy,
  type PortalLocale,
} from '../i18n/portalCopy';
import { cn } from '../utils/cn';
import { BrandMark } from './auth/AuthShell';
import { osName } from './me/connect/connection';
import { makeMyFormat } from './me/format';
import { ThemeSegmentedToggle } from './ThemeProvider';
import { useToast } from './ToastProvider';
import { IconTile } from './ui/Chip';
import { Face } from './ui/Face';
import { FactList, Skeleton } from './ui/Page';

interface PendingEvictedDevice {
  deviceId: string;
  deviceName: string;
  os: string;
  arch: string;
  lastSeenAt: string | null;
}

type PendingDeviceMeta = PendingDeviceEnrollmentResponse & {
  maxDevicesPerUser?: number;
  activeDeviceCount?: number;
  willSignOutDevices?: PendingEvictedDevice[];
};

interface DeviceApprovalCardProps {
  initialEnrollmentId?: string | null;
  initialUserCode?: string | null;
  /** Optional preloaded pending metadata (used by server-side/unit rendering tests). */
  initialPendingMeta?: PendingDeviceMeta | null;
  userEmail: string;
  userDisplayName?: string | null;
  deploymentProfile?: DeploymentProfile;
  onDone: () => void;
}

function formatDeviceNames(names: string[], locale: PortalLocale): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) {
    return locale === 'th' ? `${names[0]} และ ${names[1]}` : `${names[0]} and ${names[1]}`;
  }
  const lastSeparator = locale === 'th' ? ' และ ' : ', and ';
  return `${names.slice(0, -1).join(', ')}${lastSeparator}${names[names.length - 1]}`;
}

function formatUserCodeInput(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export function mapApprovalErrorMessage(err: unknown, copy: PortalCopy['deviceApproval']): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'USER_CODE_REQUIRED':
        return copy.errors.USER_CODE_REQUIRED;
      case 'USER_CODE_MISMATCH':
        return copy.errors.USER_CODE_MISMATCH;
      case 'COHORT_EXPIRED':
        return copy.errors.COHORT_EXPIRED;
      case 'ENROLLMENT_EXPIRED':
        return copy.errors.ENROLLMENT_EXPIRED;
      case 'ENROLLMENT_LOCKED':
        return copy.errors.ENROLLMENT_LOCKED;
      case 'ENROLLMENT_ALREADY_PROCESSED':
      case 'ENROLLMENT_CONFLICT':
        return copy.errors.ENROLLMENT_ALREADY_PROCESSED;
      case 'ENROLLMENT_NOT_FOUND':
        return copy.errors.ENROLLMENT_NOT_FOUND;
      case 'BROKER_DISABLED':
        return copy.errors.BROKER_DISABLED;
      case 'USER_INACTIVE':
        return copy.errors.USER_INACTIVE;
      case 'UNAUTHENTICATED':
        return copy.errors.UNAUTHENTICATED;
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : copy.errors.generic;
}

export function DeviceApprovalCard({
  initialEnrollmentId = null,
  initialUserCode = null,
  initialPendingMeta = null,
  userEmail,
  userDisplayName = null,
  deploymentProfile = 'enterprise',
  onDone,
}: DeviceApprovalCardProps) {
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const t = copy.deviceApproval;
  const format = useMemo(() => makeMyFormat(locale, Intl.DateTimeFormat().resolvedOptions().timeZone), [locale]);

  const trimmedEnrollmentId = initialEnrollmentId?.trim() ?? '';
  const hasEnrollmentId = trimmedEnrollmentId.length > 0;

  // Never pre-fill userCode from URL when enrollmentId is present so the person must confirm the code on their own screen.
  const [userCode, setUserCode] = useState(
    !hasEnrollmentId && initialUserCode ? formatUserCodeInput(initialUserCode) : '',
  );
  const [pendingMeta, setPendingMeta] = useState<PendingDeviceMeta | null>(initialPendingMeta);
  const [loadingPending, setLoadingPending] = useState(hasEnrollmentId && !initialPendingMeta);
  const [pendingErrorRaw, setPendingErrorRaw] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvedDevice, setApprovedDevice] = useState<ApproveBrokerDeviceResponse | null>(null);

  useEffect(() => {
    if (!hasEnrollmentId) {
      setPendingMeta(initialPendingMeta);
      setLoadingPending(false);
      setPendingErrorRaw(null);
      return;
    }
    if (initialPendingMeta) {
      setPendingMeta(initialPendingMeta);
      setLoadingPending(false);
      setPendingErrorRaw(null);
      return;
    }
    let active = true;
    setLoadingPending(true);
    setPendingErrorRaw(null);
    void getPendingDeviceEnrollment(trimmedEnrollmentId)
      .then((meta) => {
        if (!active) return;
        setPendingMeta(meta);
      })
      .catch((err) => {
        if (!active) return;
        setPendingMeta(null);
        setPendingErrorRaw(err);
      })
      .finally(() => {
        if (active) {
          setLoadingPending(false);
        }
      });
    return () => {
      active = false;
    };
  }, [hasEnrollmentId, trimmedEnrollmentId]);

  const pendingError = pendingErrorRaw ? mapApprovalErrorMessage(pendingErrorRaw, t) : null;

  const normalizedChars = userCode.replace(/[^A-Z0-9]/g, '');
  const hasCompleteCode = normalizedChars.length === 8;
  const canSubmit = hasCompleteCode && !loadingPending && !pendingError;

  async function handleApprove(e: FormEvent) {
    e.preventDefault();
    if (!hasCompleteCode) {
      setError(t.errors.USER_CODE_REQUIRED);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const normalizedFormatted = formatUserCodeInput(userCode);
      const payload = hasEnrollmentId
        ? { enrollmentId: trimmedEnrollmentId, userCode: normalizedFormatted }
        : { userCode: normalizedFormatted };
      const res = await approveBrokerDevice(payload);
      setApprovedDevice(res);
      pushToast({
        variant: 'success',
        title: t.titleApproved,
        description: `${res.deviceName} (${osName(res.os)} / ${res.arch})`,
      });
    } catch (err) {
      setError(mapApprovalErrorMessage(err, t));
    } finally {
      setSubmitting(false);
    }
  }

  const person = userDisplayName || userEmail;
  const cell = (testId: string, value: ReactNode) => <span data-testid={testId}>{value}</span>;
  const willSignOutDevices = pendingMeta?.willSignOutDevices ?? [];
  const evictionMessage =
    willSignOutDevices.length > 0
      ? (() => {
          const devices = formatDeviceNames(
            willSignOutDevices.map((device) => device.deviceName.trim() || osName(device.os)),
            locale,
          );
          if (typeof pendingMeta?.maxDevicesPerUser === 'number') {
            const limit =
              pendingMeta.maxDevicesPerUser === 1
                ? t.evictionLimitOne
                : fill(t.evictionLimitMany, { max: pendingMeta.maxDevicesPerUser });
            return fill(t.evictionWarning, { devices, limit });
          }
          return fill(t.evictionWarningNoLimit, { devices });
        })()
      : null;

  return (
    <div data-testid="device-approval-page" className="flex min-h-screen flex-col bg-canvas text-ink">
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-4 sm:px-8">
          <BrandMark size={22} hideNameOnMobile={false} subTone="muted" />
          <div className="flex shrink-0 items-center gap-2">
            <ThemeSegmentedToggle size="sm" />
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[520px] flex-1 flex-col justify-center px-4 py-8 sm:px-6">
        <section
          data-testid="device-approval-card"
          className="anim-rise overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]"
        >
          {/* The laptop, and the person whose budget it will use. */}
          <div aria-hidden="true" className="flex items-center justify-center gap-3 border-b border-line bg-paper px-6 py-6">
            <IconTile icon={Laptop} size="lg" tone={approvedDevice ? 'good' : 'blue'} />
            <span className={cn('w-14 border-t-2', approvedDevice ? 'border-solid border-[var(--good-fill)]' : 'border-dashed border-line-strong')} />
            <span
              className={cn(
                'grid size-7 place-items-center rounded-full',
                approvedDevice ? 'bg-good-soft text-good' : 'bg-well text-muted',
              )}
            >
              {approvedDevice ? <Check className="size-4" strokeWidth={2.25} /> : <MonitorSmartphone className="size-4" strokeWidth={1.75} />}
            </span>
            <span className={cn('w-14 border-t-2', approvedDevice ? 'border-solid border-[var(--good-fill)]' : 'border-dashed border-line-strong')} />
            <Face name={person} size={44} />
          </div>

          <div className="space-y-5 px-5 py-5 sm:px-6">
            <div className="text-center">
              <p className="text-small text-muted">{deploymentProfile === 'government_citizen' ? t.badgeCitizen : t.eyebrow}</p>
              <h1 className="mt-0.5 text-title font-semibold tracking-[-0.02em] text-secondary-ink">
                {approvedDevice ? t.titleApproved : t.titlePending}
              </h1>
              <p className="mt-1 text-small text-mid">
                {t.signedInAs} {userDisplayName ? <span className="font-semibold text-ink">{userDisplayName}</span> : null}{' '}
                <span data-testid="device-approval-email" className="break-all">
                  {userEmail}
                </span>
              </p>
            </div>

            {approvedDevice ? (
              <div data-testid="device-approval-success" className="space-y-5">
                <div className="rounded-xl border border-status-healthy-border bg-good-soft p-4 text-small">
                  <p className="font-semibold text-good">{t.approvedHeading}</p>
                  <p className="mt-1 text-body text-ink">
                    <strong className="font-semibold">{approvedDevice.deviceName}</strong> · {osName(approvedDevice.os)} / {approvedDevice.arch}
                  </p>
                  <p className="mt-1 text-mid">{t.approvedBody}</p>
                </div>
                <button
                  type="button"
                  id="btn-device-approval-workspace"
                  data-testid="btn-device-approval-workspace"
                  onClick={onDone}
                  className="ledger-btn-primary w-full py-2.5 text-body"
                >
                  {t.btnOpenWorkspace}
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleApprove(e)} className="space-y-5">
                <div
                  data-testid="device-approval-phishing-warning"
                  className="flex items-start gap-3 rounded-xl border border-status-alert-border bg-warn-soft px-3.5 py-3 text-small"
                >
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-warn">{t.phishingWarningTitle}</p>
                    <p className="text-ink">{t.phishingWarningBody}</p>
                  </div>
                </div>

                {hasEnrollmentId ? (
                  <div data-testid="device-approval-pending-meta" aria-busy={loadingPending} className="rounded-xl border border-line px-4 py-3">
                    <p className="text-small font-semibold text-ink">{t.deviceDetailsTitle}</p>
                    {loadingPending ? (
                      <div className="space-y-2.5 py-2">
                        <span className="sr-only">{t.loadingDeviceDetails}</span>
                        {[0, 1, 2, 3, 4].map((i) => (
                          <Skeleton key={i} className="h-7 w-full" />
                        ))}
                      </div>
                    ) : pendingError ? (
                      <p
                        role="alert"
                        data-testid="device-approval-pending-error"
                        className="mt-2 flex items-start gap-2 rounded-lg bg-bad-soft px-3 py-2 text-small text-bad"
                      >
                        <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                        <span>{pendingError}</span>
                      </p>
                    ) : pendingMeta ? (
                      <FactList
                        className="mt-1"
                        items={[
                          { label: t.fieldDeviceName, value: cell('pending-device-name', pendingMeta.deviceName) },
                          { label: t.fieldPlatform, value: cell('pending-device-platform', `${osName(pendingMeta.os)} / ${pendingMeta.arch}`) },
                          { label: t.fieldClientVersion, value: cell('pending-device-version', pendingMeta.clientVersion) },
                          { label: t.fieldIpPrefix, value: cell('pending-device-ip', pendingMeta.requestIpPrefix ?? t.ipUnavailable) },
                          { label: t.fieldRequestedAt, value: cell('pending-device-requested-at', format.time(pendingMeta.createdAt)) },
                          ...(pendingMeta.expiresAt ? [{ label: t.fieldExpiresAt, value: format.time(pendingMeta.expiresAt) }] : []),
                        ]}
                      />
                    ) : null}
                  </div>
                ) : null}

                {pendingMeta?.ipPrefixMismatch ? (
                  <div
                    role="alert"
                    data-testid="device-approval-ip-mismatch"
                    className="flex items-start gap-3 rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-3 text-small"
                  >
                    <ShieldAlert className="mt-0.5 size-4 shrink-0 text-bad" strokeWidth={2} aria-hidden="true" />
                    <div className="space-y-0.5">
                      <p className="font-semibold text-bad">{t.ipMismatchTitle}</p>
                      <p className="text-ink">
                        {fill(t.ipMismatchBody, {
                          requestIp: pendingMeta.requestIpPrefix ?? t.ipUnavailable,
                          approverIp: pendingMeta.approverIpPrefix ?? t.ipUnavailable,
                        })}
                      </p>
                    </div>
                  </div>
                ) : null}

                <div>
                  <label htmlFor="device-approval-code" className="ledger-label">
                    {t.codeLabel}
                  </label>
                  <input
                    id="device-approval-code"
                    data-testid="device-approval-code"
                    type="text"
                    required
                    autoFocus={!pendingError}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={9}
                    disabled={loadingPending || Boolean(pendingError)}
                    placeholder="XXXX-XXXX"
                    value={userCode}
                    onChange={(e) => {
                      setUserCode(formatUserCodeInput(e.target.value));
                      if (error) setError(null);
                    }}
                    className="ledger-input h-12 text-center font-mono-tabular text-title font-semibold tracking-[0.12em]"
                  />
                  <p className="ledger-hint">{t.codeHint}</p>
                </div>

                {error ? (
                  <p
                    role="alert"
                    data-testid="device-approval-error"
                    className="flex items-start gap-2.5 rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-2.5 text-small text-bad"
                  >
                    <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{error}</span>
                  </p>
                ) : null}

                {evictionMessage ? (
                  <div
                    role="status"
                    data-testid="device-approval-eviction-warning"
                    className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/45 px-3.5 py-2.5 text-small text-ink"
                  >
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
                    <span>{evictionMessage}</span>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2.5 sm:flex-row-reverse">
                  <button
                    type="submit"
                    id="btn-approve-device"
                    data-testid="btn-approve-device"
                    aria-busy={submitting || undefined}
                    disabled={submitting || !canSubmit}
                    className="ledger-btn-primary flex-1 py-2.5 text-body"
                  >
                    {submitting ? t.btnApproving : t.btnApprove}
                  </button>
                  <button
                    type="button"
                    id="btn-cancel-device-approval"
                    data-testid="btn-cancel-device-approval"
                    disabled={submitting}
                    onClick={onDone}
                    className="ledger-btn-secondary py-2.5 text-body"
                  >
                    {copy.common.cancel}
                  </button>
                </div>
                <p className="text-small text-muted">{t.infoFooterNote}</p>
              </form>
            )}
          </div>
        </section>
      </main>

      <footer className="px-4 py-4 text-center text-caption text-muted">{t.footerNote}</footer>
    </div>
  );
}
