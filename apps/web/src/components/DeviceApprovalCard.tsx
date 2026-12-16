import React, { useState } from 'react';
import type { DeploymentProfile } from '@agy/shared';
import { AlertCircle, ArrowRight, CheckCircle2, Laptop, ShieldCheck } from 'lucide-react';
import {
  ApiError,
  approveBrokerDevice,
  type ApproveBrokerDeviceResponse,
} from '../api/client';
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

function mapApprovalErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'COHORT_EXPIRED':
        return 'Your program cohort grant has expired. Contact your program administrator to renew access.';
      case 'ENROLLMENT_EXPIRED':
        return 'This device sign-in link has expired (10-minute limit). Run agy-connect login again in your terminal.';
      case 'ENROLLMENT_ALREADY_PROCESSED':
      case 'ENROLLMENT_CONFLICT':
        return 'This device enrollment request has already been approved or completed.';
      case 'ENROLLMENT_NOT_FOUND':
        return 'No pending device enrollment matched that code. Check the 8-character code shown in your terminal.';
      case 'BROKER_DISABLED':
        return 'Zero-key-exposure device enrollment is currently disabled by organization policy.';
      case 'USER_INACTIVE':
        return 'Your account is currently suspended or offboarded and cannot authorize new devices.';
      case 'UNAUTHENTICATED':
        return 'Your browser session could not be verified. Sign in again to authorize this device.';
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : 'Unable to approve device enrollment';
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
  const [userCode, setUserCode] = useState(
    initialUserCode ? formatUserCodeInput(initialUserCode) : '',
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvedDevice, setApprovedDevice] = useState<ApproveBrokerDeviceResponse | null>(null);

  const hasEnrollmentId = Boolean(initialEnrollmentId?.trim());
  const canSubmit = hasEnrollmentId || userCode.replace(/[^A-Z0-9]/g, '').length >= 4;

  async function handleApprove(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) {
      setError('Enter the 8-character device code displayed in your terminal.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const payload = hasEnrollmentId
        ? { enrollmentId: initialEnrollmentId!.trim() }
        : { userCode: userCode.trim() };
      const res = await approveBrokerDevice(payload);
      setApprovedDevice(res);
      pushToast({
        variant: 'success',
        title: 'Device authorized',
        description: `${res.deviceName} (${formatOsName(res.os)}/${res.arch}) can now complete key-free sign-in.`,
      });
    } catch (err) {
      setError(mapApprovalErrorMessage(err));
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
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between px-5 lg:px-8">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-card">
              <AntigravityLogo size={20} />
            </span>
            <div className="leading-tight">
              <span className="block text-[13.5px] font-semibold tracking-tight text-ink">
                Antigravity
              </span>
              <span className="block text-[10.5px] font-medium text-muted">
                Zero-Key-Exposure Device Authorization
              </span>
            </div>
          </div>
          <StatusTag
            label={
              deploymentProfile === 'government_citizen'
                ? 'CITIZEN ZERO-EXPOSURE'
                : 'DPOP HARDWARE-BOUND'
            }
            tone="cobalt"
            mono
          />
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[480px] flex-1 flex-col justify-center px-5 py-10">
        <section
          data-testid="device-approval-card"
          className="ledger-surface overflow-hidden"
        >
          <div className="border-b border-line bg-paper px-6 py-4">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-plot uppercase">
                <Laptop className="h-3.5 w-3.5" strokeWidth={1.75} />
                Workstation Sign-In
              </span>
              <StatusTag label="ZERO STATIC KEY" tone="healthy" mono />
            </div>
            <h1 className="mt-2 text-[18px] font-semibold tracking-tight text-ink">
              {approvedDevice ? 'Workstation approved' : 'Approve this laptop for Antigravity'}
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-mid">
              {approvedDevice
                ? 'Your laptop has received authorization and is finishing local setup automatically.'
                : 'Confirm that you started agy-connect login on your laptop. A hardware-bound P-256 DPoP key will authenticate your requests without saving any API key to disk.'}
            </p>
          </div>

          <div className="space-y-5 p-6">
            <div className="rounded-lg border border-line bg-paper px-3.5 py-3">
              <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                Signed-In Account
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
              <div
                data-testid="device-approval-success"
                className="space-y-4"
              >
                <div className="rounded-lg border border-status-healthy-border bg-status-healthy-bg/60 p-4">
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2
                      className="mt-0.5 h-4 w-4 shrink-0 text-status-healthy"
                      strokeWidth={1.75}
                    />
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold text-status-healthy">
                        Authorization confirmed
                      </p>
                      <p className="text-ink">
                        <strong className="font-semibold">{approvedDevice.deviceName}</strong> ·{' '}
                        <span className="font-mono-tabular text-mid">
                          {formatOsName(approvedDevice.os)} / {approvedDevice.arch}
                        </span>
                      </p>
                      <p className="leading-relaxed text-mid">
                        You can close this tab and return to your terminal —{' '}
                        <code className="font-mono-tabular text-ink">agy-connect</code> will finish
                        configuring Antigravity within a few seconds.
                      </p>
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
                  Open My Workspace
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </div>
            ) : (
              <form onSubmit={handleApprove} className="space-y-4">
                {hasEnrollmentId ? (
                  <div className="rounded-lg border border-line bg-well/50 px-3.5 py-2.5">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      Enrollment Session
                    </span>
                    <code
                      data-testid="device-approval-enrollment-id"
                      className="mt-0.5 block truncate font-mono-tabular text-xs font-medium text-ink"
                    >
                      {initialEnrollmentId}
                    </code>
                    {userCode ? (
                      <p className="mt-1 font-mono-tabular text-[11px] text-mid">
                        Code: <strong className="text-ink">{userCode}</strong>
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <div>
                    <label htmlFor="device-approval-code" className="ledger-label">
                      8-Character Verification Code
                    </label>
                    <input
                      id="device-approval-code"
                      data-testid="device-approval-code"
                      type="text"
                      required
                      autoFocus
                      placeholder="ABCD-1234"
                      value={userCode}
                      onChange={(e) => setUserCode(formatUserCodeInput(e.target.value))}
                      className="ledger-input text-center font-mono-tabular text-base font-semibold tracking-[0.14em] uppercase"
                    />
                    <p className="ledger-hint">
                      Match the code shown in your terminal after running{' '}
                      <code className="font-mono-tabular">agy-connect login</code>.
                    </p>
                  </div>
                )}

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
                  <span>
                    Short-lived ES256 tokens rotate automatically in memory. You can revoke this
                    device anytime from <strong className="font-medium text-ink">My Workspace</strong>.
                  </span>
                </div>

                <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
                  <button
                    type="submit"
                    id="btn-approve-device"
                    data-testid="btn-approve-device"
                    disabled={submitting || !canSubmit}
                    className="ledger-btn-primary flex-1 justify-center py-2.5 text-[13px]"
                  >
                    {submitting ? 'Approving Device…' : 'Approve This Device'}
                  </button>
                  <button
                    type="button"
                    id="btn-cancel-device-approval"
                    data-testid="btn-cancel-device-approval"
                    disabled={submitting}
                    onClick={onDone}
                    className="ledger-btn-secondary justify-center py-2.5 text-[13px]"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      </main>

      <footer className="border-t border-line bg-card py-3 text-center text-[11px] text-muted">
        RFC 9449 DPoP sender-constrained authentication · Original local config backed up automatically
      </footer>
    </div>
  );
}
