import React, { useEffect, useState } from 'react';
import type { DeploymentProfile } from '@agy/shared';
import { AlertCircle, AlertTriangle, CheckCircle2 } from 'lucide-react';
import {
  ApiError,
  approveBrokerDevice,
  getPendingDeviceEnrollment,
  type ApproveBrokerDeviceResponse,
  type PendingDeviceEnrollmentResponse,
} from '../api/client';
import {
  PortalLocaleToggle,
  usePortalLocale,
  type PortalCopy,
} from '../i18n/portalCopy';
import { formatDateTime } from '../utils/format';
import { ThemeSegmentedToggle } from './ThemeProvider';
import { useToast } from './ToastProvider';
import { Skeleton } from './ui/Page';

interface DeviceApprovalCardProps {
  initialEnrollmentId?: string | null;
  initialUserCode?: string | null;
  userEmail: string;
  userDisplayName?: string | null;
  deploymentProfile?: DeploymentProfile;
  onDone: () => void;
}

function formatUserCodeInput(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

function formatOsName(os: string): string {
  const lower = os.toLowerCase();
  if (lower === 'darwin' || lower === 'macos') return 'macOS';
  if (lower === 'windows') return 'Windows';
  if (lower === 'linux') return 'Linux';
  return os;
}

function mapApprovalErrorMessage(err: unknown, copy: PortalCopy['deviceApproval']): string {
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
  userEmail,
  userDisplayName = null,
  deploymentProfile = 'enterprise',
  onDone,
}: DeviceApprovalCardProps) {
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const t = copy.deviceApproval;

  const trimmedEnrollmentId = initialEnrollmentId?.trim() ?? '';
  const hasEnrollmentId = trimmedEnrollmentId.length > 0;

  // Never pre-fill userCode from URL when enrollmentId is present so the person must confirm the code on their own screen.
  const [userCode, setUserCode] = useState(
    !hasEnrollmentId && initialUserCode ? formatUserCodeInput(initialUserCode) : '',
  );
  const [pendingMeta, setPendingMeta] = useState<PendingDeviceEnrollmentResponse | null>(null);
  const [loadingPending, setLoadingPending] = useState(hasEnrollmentId);
  const [pendingErrorRaw, setPendingErrorRaw] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvedDevice, setApprovedDevice] = useState<ApproveBrokerDeviceResponse | null>(null);

  useEffect(() => {
    if (!hasEnrollmentId) {
      setPendingMeta(null);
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

  async function handleApprove(e: React.FormEvent) {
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
        description: `${res.deviceName} (${formatOsName(res.os)} / ${res.arch})`,
      });
    } catch (err) {
      setError(mapApprovalErrorMessage(err, t));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      data-testid="device-approval-page"
      className="flex min-h-screen flex-col justify-between bg-canvas text-ink"
    >
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-4 sm:px-8">
          <div className="min-w-0">
            <span className="text-lead font-semibold tracking-[-0.01em] text-ink">
              Antigravity <span className="font-medium text-muted">FinOps</span>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ThemeSegmentedToggle size="sm" />
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[500px] flex-1 flex-col justify-center px-4 py-10 sm:px-6">
        <section data-testid="device-approval-card" className="space-y-6">
          <div>
            <p className="text-small text-muted">
              {deploymentProfile === 'government_citizen' ? t.badgeCitizen : t.eyebrow}
            </p>
            <h1 className="mt-1 text-display font-semibold text-ink">
              {approvedDevice ? t.titleApproved : t.titlePending}
            </h1>
            <p className="mt-1.5 text-body text-mid">
              {approvedDevice ? t.subtitleApproved : t.subtitlePending}
            </p>
          </div>

          {/* Signed-in account line */}
          <div className="border-y border-line py-3">
            <p className="text-caption font-medium text-muted">{t.signedInAs}</p>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
              {userDisplayName ? (
                <span className="text-body font-semibold text-ink">{userDisplayName}</span>
              ) : null}
              <span
                data-testid="device-approval-email"
                className="font-mono-tabular text-small text-mid"
              >
                {userEmail}
              </span>
            </div>
          </div>

          {approvedDevice ? (
            <div data-testid="device-approval-success" className="space-y-5">
              <div className="rounded-lg border border-status-healthy-border bg-positive-soft p-4">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2
                    className="mt-0.5 size-4 shrink-0 text-positive"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <div className="space-y-1 text-small">
                    <p className="font-semibold text-positive">{t.approvedHeading}</p>
                    <p className="text-body text-ink">
                      <strong className="font-semibold">{approvedDevice.deviceName}</strong> ·{' '}
                      <span className="font-mono-tabular text-mid">
                        {formatOsName(approvedDevice.os)} / {approvedDevice.arch}
                      </span>
                    </p>
                    <p className="text-mid">{t.approvedBody}</p>
                  </div>
                </div>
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
            <form onSubmit={handleApprove} className="space-y-5">
              {/* Phishing check warning */}
              <div
                data-testid="device-approval-phishing-warning"
                className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg px-3.5 py-3 text-small"
              >
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <div className="space-y-0.5">
                  <p className="font-semibold text-status-alert">{t.phishingWarningTitle}</p>
                  <p className="text-ink">{t.phishingWarningBody}</p>
                </div>
              </div>

              {/* Pending device details */}
              {hasEnrollmentId ? (
                <div
                  data-testid="device-approval-pending-meta"
                  className="space-y-3 rounded-lg border border-line bg-paper p-4"
                >
                  <p className="text-small font-semibold text-ink">{t.deviceDetailsTitle}</p>

                  {loadingPending ? (
                    <div className="space-y-2 py-1">
                      <p className="text-small text-muted">{t.loadingDeviceDetails}</p>
                      <Skeleton className="h-4 w-3/4" />
                      <Skeleton className="h-4 w-1/2" />
                    </div>
                  ) : pendingError ? (
                    <div
                      role="alert"
                      data-testid="device-approval-pending-error"
                      className="flex items-start gap-2 rounded-md border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
                    >
                      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                      <span>{pendingError}</span>
                    </div>
                  ) : pendingMeta ? (
                    <dl className="divide-y divide-line text-small">
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="text-muted">{t.fieldDeviceName}</dt>
                        <dd
                          data-testid="pending-device-name"
                          className="text-right font-semibold text-ink"
                        >
                          {pendingMeta.deviceName}
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="text-muted">{t.fieldPlatform}</dt>
                        <dd
                          data-testid="pending-device-platform"
                          className="text-right font-mono-tabular text-ink"
                        >
                          {formatOsName(pendingMeta.os)} / {pendingMeta.arch}
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="text-muted">{t.fieldClientVersion}</dt>
                        <dd
                          data-testid="pending-device-version"
                          className="text-right font-mono-tabular text-ink"
                        >
                          {pendingMeta.clientVersion}
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="text-muted">{t.fieldIpPrefix}</dt>
                        <dd
                          data-testid="pending-device-ip"
                          className="text-right font-mono-tabular text-ink"
                        >
                          {pendingMeta.requestIpPrefix ?? t.ipUnavailable}
                        </dd>
                      </div>
                      <div className="flex flex-wrap items-baseline justify-between gap-4 py-2">
                        <dt className="text-muted">{t.fieldRequestedAt}</dt>
                        <dd
                          data-testid="pending-device-requested-at"
                          className="text-right font-mono-tabular text-ink"
                        >
                          {formatDateTime(pendingMeta.createdAt)}
                          {pendingMeta.expiresAt ? (
                            <span className="ml-2 text-caption text-muted">
                              ({t.fieldExpiresAt}: {formatDateTime(pendingMeta.expiresAt)})
                            </span>
                          ) : null}
                        </dd>
                      </div>
                    </dl>
                  ) : null}
                </div>
              ) : null}

              {/* Verification code input */}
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
                  className="ledger-input text-center font-mono-tabular text-lead font-semibold"
                />
                <p className="ledger-hint">{t.codeHint}</p>
              </div>

              {error ? (
                <div
                  role="alert"
                  data-testid="device-approval-error"
                  className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              ) : null}

              <p className="text-small text-mid">{t.infoFooterNote}</p>

              <div className="flex flex-col gap-2.5 pt-1 sm:flex-row-reverse">
                <button
                  type="submit"
                  id="btn-approve-device"
                  data-testid="btn-approve-device"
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
            </form>
          )}
        </section>
      </main>

      <footer className="border-t border-line bg-card py-3.5 text-center text-caption text-muted">
        {t.footerNote}
      </footer>
    </div>
  );
}
