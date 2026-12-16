import React, { useEffect, useState } from 'react';
import type { DeploymentProfile } from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Laptop,
  ShieldCheck,
} from 'lucide-react';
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
import { AntigravityLogo } from './icons/BrandIcons';
import { StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';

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

  // Phishing guard (ACC-03 / SEC-04): never pre-fill userCode from URL when enrollmentId is present;
  // user must read and enter the 8-character code displayed on their own terminal/app.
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
      className="flex min-h-screen flex-col justify-between bg-paper text-ink"
    >
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-5 lg:px-8">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-card">
              <AntigravityLogo size={20} />
            </span>
            <div className="leading-tight">
              <span className="block text-[13.5px] font-semibold tracking-tight text-ink">
                Antigravity
              </span>
              <span className="block text-[10.5px] font-medium text-muted">
                {t.headerSubtitle}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <StatusTag
              label={
                deploymentProfile === 'government_citizen' ? t.badgeCitizen : t.badgeEnterprise
              }
              tone="cobalt"
              mono
            />
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[520px] flex-1 flex-col justify-center px-5 py-10">
        <section
          data-testid="device-approval-card"
          className="ledger-surface overflow-hidden"
        >
          <div className="border-b border-line bg-paper px-6 py-4">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-plot uppercase">
                <Laptop className="h-3.5 w-3.5" strokeWidth={1.75} />
                {t.eyebrow}
              </span>
              <StatusTag label={t.zeroKeyTag} tone="healthy" mono />
            </div>
            <h1 className="mt-2 text-[18px] font-semibold tracking-tight text-ink">
              {approvedDevice ? t.titleApproved : t.titlePending}
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-mid">
              {approvedDevice ? t.subtitleApproved : t.subtitlePending}
            </p>
          </div>

          <div className="space-y-4 p-6">
            {/* Signed-in account summary */}
            <div className="rounded-lg border border-line bg-paper px-3.5 py-2.5">
              <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                {t.signedInAs}
              </span>
              {userDisplayName ? (
                <p className="mt-0.5 text-[13px] font-semibold text-ink">{userDisplayName}</p>
              ) : null}
              <code
                data-testid="device-approval-email"
                className="mt-0.5 block font-mono-tabular text-xs text-mid"
              >
                {userEmail}
              </code>
            </div>

            {approvedDevice ? (
              <div data-testid="device-approval-success" className="space-y-4">
                <div className="rounded-lg border border-status-healthy-border bg-status-healthy-bg/60 p-4">
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2
                      className="mt-0.5 h-4 w-4 shrink-0 text-status-healthy"
                      strokeWidth={1.75}
                    />
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold text-status-healthy">{t.approvedHeading}</p>
                      <p className="text-ink">
                        <strong className="font-semibold">{approvedDevice.deviceName}</strong> ·{' '}
                        <span className="font-mono-tabular text-mid">
                          {formatOsName(approvedDevice.os)} / {approvedDevice.arch}
                        </span>
                      </p>
                      <p className="leading-relaxed text-mid">{t.approvedBody}</p>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  id="btn-device-approval-workspace"
                  data-testid="btn-device-approval-workspace"
                  onClick={onDone}
                  className="ledger-btn-primary w-full justify-center py-2.5 text-[13px]"
                >
                  {t.btnOpenWorkspace}
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </div>
            ) : (
              <form onSubmit={handleApprove} className="space-y-4">
                {/* Security / Phishing Guard Warning */}
                <div
                  data-testid="device-approval-phishing-warning"
                  className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/65 px-3.5 py-3 text-xs"
                >
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0 text-status-alert"
                    strokeWidth={1.75}
                  />
                  <div className="space-y-0.5">
                    <p className="font-semibold text-status-alert">{t.phishingWarningTitle}</p>
                    <p className="leading-relaxed text-ink">{t.phishingWarningBody}</p>
                  </div>
                </div>

                {/* Pending Device Metadata Panel (loaded from GET /api/v1/broker/device/pending) */}
                {hasEnrollmentId ? (
                  <div
                    data-testid="device-approval-pending-meta"
                    className="rounded-lg border border-line bg-paper p-3.5 text-xs"
                  >
                    <p className="mb-2.5 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      {t.deviceDetailsTitle}
                    </p>

                    {loadingPending ? (
                      <div className="space-y-2 py-1 text-muted">
                        <p>{t.loadingDeviceDetails}</p>
                        <div className="h-3 w-3/4 animate-pulse rounded bg-well" />
                        <div className="h-3 w-1/2 animate-pulse rounded bg-well" />
                      </div>
                    ) : pendingError ? (
                      <div
                        role="alert"
                        data-testid="device-approval-pending-error"
                        className="flex items-start gap-2 rounded-md border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2 text-status-blocked"
                      >
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                        <span className="leading-relaxed">{pendingError}</span>
                      </div>
                    ) : pendingMeta ? (
                      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
                        <div>
                          <dt className="text-[10.5px] font-medium text-muted">
                            {t.fieldDeviceName}
                          </dt>
                          <dd
                            data-testid="pending-device-name"
                            className="mt-0.5 font-semibold text-ink"
                          >
                            {pendingMeta.deviceName}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[10.5px] font-medium text-muted">
                            {t.fieldPlatform}
                          </dt>
                          <dd
                            data-testid="pending-device-platform"
                            className="mt-0.5 font-mono-tabular text-ink"
                          >
                            {formatOsName(pendingMeta.os)} / {pendingMeta.arch}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[10.5px] font-medium text-muted">
                            {t.fieldClientVersion}
                          </dt>
                          <dd
                            data-testid="pending-device-version"
                            className="mt-0.5 font-mono-tabular text-ink"
                          >
                            {pendingMeta.clientVersion}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[10.5px] font-medium text-muted">
                            {t.fieldIpPrefix}
                          </dt>
                          <dd
                            data-testid="pending-device-ip"
                            className="mt-0.5 font-mono-tabular text-ink"
                          >
                            {pendingMeta.requestIpPrefix ?? t.ipUnavailable}
                          </dd>
                        </div>
                        <div className="sm:col-span-2">
                          <dt className="text-[10.5px] font-medium text-muted">
                            {t.fieldRequestedAt}
                          </dt>
                          <dd
                            data-testid="pending-device-requested-at"
                            className="mt-0.5 font-mono-tabular text-ink"
                          >
                            {formatDateTime(pendingMeta.createdAt)}
                            {pendingMeta.expiresAt ? (
                              <span className="ml-2 text-[11px] text-muted">
                                ({t.fieldExpiresAt}: {formatDateTime(pendingMeta.expiresAt)})
                              </span>
                            ) : null}
                          </dd>
                        </div>
                      </dl>
                    ) : null}
                  </div>
                ) : null}

                {/* Mandatory 8-Character Code Confirmation Input */}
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
                    className="ledger-input text-center font-mono-tabular text-base font-semibold tracking-[0.16em] uppercase"
                  />
                  <p className="ledger-hint">{t.codeHint}</p>
                </div>

                {error ? (
                  <div
                    role="alert"
                    data-testid="device-approval-error"
                    className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                    <span className="leading-relaxed">{error}</span>
                  </div>
                ) : null}

                <div className="flex items-start gap-2 rounded-lg border border-line bg-paper px-3 py-2.5 text-[11.5px] leading-relaxed text-mid">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={1.75} />
                  <span>{t.infoFooterNote}</span>
                </div>

                <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
                  <button
                    type="submit"
                    id="btn-approve-device"
                    data-testid="btn-approve-device"
                    disabled={submitting || !canSubmit}
                    className="ledger-btn-primary flex-1 justify-center py-2.5 text-[13px]"
                  >
                    {submitting ? t.btnApproving : t.btnApprove}
                  </button>
                  <button
                    type="button"
                    id="btn-cancel-device-approval"
                    data-testid="btn-cancel-device-approval"
                    disabled={submitting}
                    onClick={onDone}
                    className="ledger-btn-secondary justify-center py-2.5 text-[13px]"
                  >
                    {copy.common.cancel}
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      </main>

      <footer className="border-t border-line bg-card py-3 text-center text-[11px] text-muted">
        {t.footerNote}
      </footer>
    </div>
  );
}
