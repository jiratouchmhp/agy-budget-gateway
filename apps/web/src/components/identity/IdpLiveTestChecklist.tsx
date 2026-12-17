import { useEffect, useRef, useState } from 'react';
import type {
  IdpLiveTestCheck,
  IdpLiveTestCheckStatus,
  IdpLiveTestResponse,
  IdpLiveTestStatus,
  IdpTestUserResolutionPreview,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  MinusCircle,
  RefreshCw,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { StatusTag } from '../StatusTag';
import { formatDateTime, formatRelativeTime, formatRoleLabel } from '../../utils/format';

export interface IdpLiveTestChecklistProps {
  result: IdpLiveTestResponse | null;
  loading: boolean;
  stale?: boolean;
  onRerun?: () => void;
  testUserEmail?: string;
  onTestUserEmailChange?: (val: string) => void;
  sampleGroups?: string;
  onSampleGroupsChange?: (val: string) => void;
  showUserTester?: boolean;
  compact?: boolean;
}

interface CopyableTarget {
  value: string;
  kind: 'email' | 'url';
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const URL_PATTERN = /https:\/\/[^\s"'`<>)\]},;]+/;

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,:;!?]+$/, '');
}

function extractCopyableTarget(
  check: IdpLiveTestCheck,
  serviceAccountEmail?: string | null,
): CopyableTarget | null {
  const remediation = check.remediation ?? '';

  const emailMatch = EMAIL_PATTERN.exec(remediation);
  if (emailMatch) {
    return { value: emailMatch[0], kind: 'email' };
  }

  const urlMatch = URL_PATTERN.exec(remediation);
  if (urlMatch) {
    return { value: trimTrailingPunctuation(urlMatch[0]), kind: 'url' };
  }

  if (check.metadata) {
    const metaEmailKeys = ['serviceAccountEmail', 'service_account_email', 'email'];
    for (const key of metaEmailKeys) {
      const val = check.metadata[key];
      if (typeof val === 'string' && EMAIL_PATTERN.test(val)) {
        return { value: val.trim(), kind: 'email' };
      }
    }
    const metaUrlKeys = ['redirectUri', 'redirect_uri', 'jwksUri', 'jwks_uri', 'issuer', 'url'];
    for (const key of metaUrlKeys) {
      const val = check.metadata[key];
      if (typeof val === 'string' && val.trim().startsWith('https://')) {
        return { value: val.trim(), kind: 'url' };
      }
    }
  }

  if (
    serviceAccountEmail &&
    remediation.toLowerCase().includes('service account') &&
    EMAIL_PATTERN.test(serviceAccountEmail)
  ) {
    return { value: serviceAccountEmail.trim(), kind: 'email' };
  }

  return null;
}

function overallBadgeSpec(status: IdpLiveTestStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'blocked';
} {
  switch (status) {
    case 'passed':
      return { label: 'All Checks Passed', tone: 'healthy' };
    case 'warning':
      return { label: 'Connected with Warnings', tone: 'alert' };
    case 'failed':
      return { label: 'Action Required', tone: 'blocked' };
  }
}

function renderCheckIcon(status: IdpLiveTestCheckStatus) {
  switch (status) {
    case 'pass':
      return <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />;
    case 'warn':
      return (
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" strokeWidth={1.75} />
      );
    case 'fail':
      return <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked" strokeWidth={1.75} />;
    case 'skipped':
      return <MinusCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />;
  }
}

function remediationBoxClasses(status: IdpLiveTestCheckStatus): string {
  switch (status) {
    case 'fail':
      return 'border-status-blocked-border bg-status-blocked-bg/45 text-ink';
    case 'warn':
      return 'border-status-alert-border bg-status-alert-bg/45 text-ink';
    case 'pass':
    case 'skipped':
      return 'border-line bg-paper text-mid';
  }
}

function userPreviewOutcomeSpec(outcome: IdpTestUserResolutionPreview['outcome']): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'blocked';
} {
  switch (outcome) {
    case 'mapped':
      return { label: 'MAPPED', tone: 'healthy' };
    case 'jit_default_team':
      return { label: 'JIT DEFAULT', tone: 'cobalt' };
    case 'denied':
      return { label: 'DENIED', tone: 'blocked' };
  }
}

export function IdpLiveTestChecklist({
  result,
  loading,
  stale = false,
  onRerun,
  testUserEmail = '',
  onTestUserEmailChange,
  sampleGroups = '',
  onSampleGroupsChange,
  showUserTester = false,
  compact = false,
}: IdpLiveTestChecklistProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showAllGroups, setShowAllGroups] = useState(false);
  const [userTesterOpen, setUserTesterOpen] = useState(Boolean(result?.userPreview));
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (result?.userPreview) {
      setUserTesterOpen(true);
    }
  }, [result?.userPreview]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  function handleCopy(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedId(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((prev) => (prev === key ? null : prev));
    }, 1800);
  }

  if (!result && loading) {
    return (
      <div
        data-testid="idp-live-test-loading"
        className={`ledger-surface bg-card ${compact ? 'px-3.5 py-3' : 'px-5 py-4'}`}
        aria-busy="true"
      >
        <div className="flex items-center gap-2.5">
          <RefreshCw className="h-4 w-4 animate-spin text-plot" strokeWidth={1.75} />
          <div>
            <p className="text-xs font-semibold text-ink">Running live IdP verification…</p>
            <p className="text-[11px] text-muted">
              Checking discovery metadata, JWKS signature keys, directory permissions, and group
              resolution.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!result) {
    return null;
  }

  const badge = overallBadgeSpec(result.overallStatus);
  const checks = result.checks ?? [];
  const passCount = checks.filter((c) => c.status === 'pass').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  const discoveredGroups = result.discoveredGroups ?? [];
  const maxVisibleGroups = compact ? 5 : 8;
  const visibleGroups = showAllGroups
    ? discoveredGroups
    : discoveredGroups.slice(0, maxVisibleGroups);
  const hiddenGroupsCount = Math.max(0, discoveredGroups.length - visibleGroups.length);

  const headerPad = compact ? 'px-3.5 py-2.5' : 'px-4 py-3';
  const rowPad = compact ? 'px-3.5 py-2.5' : 'px-4 py-3';

  return (
    <div
      data-testid="idp-live-test-checklist"
      className="ledger-surface overflow-hidden bg-card"
    >
      {/* Header summary bar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2.5 border-b border-line bg-paper ${headerPad}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <StatusTag label={badge.label} tone={badge.tone} />
          {stale ? (
            <span data-testid="idp-live-test-stale-pill">
              <StatusTag label="Config changed — re-test" tone="alert" />
            </span>
          ) : null}
          <span className="font-mono-tabular text-[11px] text-mid">
            {Math.round(result.totalLatencyMs)} ms
          </span>
          <span className="text-line">·</span>
          <span
            className="font-mono-tabular text-[11px] text-muted"
            title={formatDateTime(result.testedAt)}
          >
            Tested {formatRelativeTime(result.testedAt)}
          </span>
          {checks.length > 0 ? (
            <>
              <span className="hidden text-line sm:inline">·</span>
              <span className="hidden font-mono-tabular text-[11px] text-muted sm:inline">
                {passCount} passed
                {warnCount > 0 ? ` · ${warnCount} warn` : ''}
                {failCount > 0 ? ` · ${failCount} failed` : ''}
              </span>
            </>
          ) : null}
        </div>

        {onRerun ? (
          <button
            type="button"
            data-testid="idp-live-test-rerun-btn"
            disabled={loading}
            onClick={onRerun}
            className={`ledger-btn-secondary ${compact ? 'h-7 px-2.5 text-[11.5px]' : 'h-8 px-3 text-xs'}`}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
            />
            {loading ? 'Testing…' : 'Re-run Test'}
          </button>
        ) : null}
      </div>

      {/* Plain-English overall message if helpful */}
      {result.message ? (
        <div className={`border-b border-line bg-card ${compact ? 'px-3.5 py-2' : 'px-4 py-2.5'}`}>
          <p className="text-xs leading-relaxed text-mid">{result.message}</p>
        </div>
      ) : null}

      {/* Diagnostic checklist */}
      {checks.length > 0 ? (
        <ul className="divide-y divide-line" data-testid="idp-live-test-checks">
          {checks.map((check) => {
            const copyTarget = check.remediation
              ? extractCopyableTarget(check, result.controlPlaneServiceAccountEmail)
              : null;
            const isCopied = copiedId === check.id;
            return (
              <li
                key={check.id}
                data-testid={`idp-check-${check.id}`}
                className={`flex items-start gap-2.5 ${rowPad}`}
              >
                {renderCheckIcon(check.status)}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink">{check.label}</span>
                    {typeof check.latencyMs === 'number' ? (
                      <span className="rounded border border-line bg-paper px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-muted">
                        {Math.round(check.latencyMs)} ms
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs leading-relaxed text-mid">{check.detail}</p>

                  {check.remediation ? (
                    <div
                      className={`mt-2 flex flex-wrap items-start justify-between gap-2 rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed ${remediationBoxClasses(check.status)}`}
                    >
                      <p className="min-w-0 flex-1 break-words">{check.remediation}</p>
                      {copyTarget ? (
                        <button
                          type="button"
                          data-testid={`idp-check-copy-${check.id}`}
                          onClick={() => handleCopy(check.id, copyTarget.value)}
                          title={`Copy ${copyTarget.value}`}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-card px-2 py-1 font-mono-tabular text-[10.5px] font-medium text-ink transition-colors hover:border-plot hover:text-plot"
                        >
                          {isCopied ? (
                            <Check className="h-3 w-3 text-positive" strokeWidth={2} />
                          ) : (
                            <Copy className="h-3 w-3 text-mid" strokeWidth={1.75} />
                          )}
                          {isCopied
                            ? 'Copied'
                            : copyTarget.kind === 'email'
                              ? 'Copy email'
                              : 'Copy URL'}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {/* Discovered Live Groups preview row */}
      {discoveredGroups.length > 0 ? (
        <div
          data-testid="idp-live-test-discovered-groups"
          className={`border-t border-line bg-paper ${rowPad}`}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-ink">
              {discoveredGroups.length} live group{discoveredGroups.length === 1 ? '' : 's'}{' '}
              discovered:
            </span>
            {visibleGroups.map((group) => (
              <span
                key={`${group.provider}-${group.groupId}`}
                title={group.groupId}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
              >
                <span className="max-w-[180px] truncate">{group.displayName}</span>
                {typeof group.memberCount === 'number' ? (
                  <span className="text-[10px] text-muted">({group.memberCount})</span>
                ) : null}
              </span>
            ))}
            {hiddenGroupsCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowAllGroups(true)}
                className="rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-plot hover:border-plot"
              >
                +{hiddenGroupsCount} more
              </button>
            ) : showAllGroups && discoveredGroups.length > maxVisibleGroups ? (
              <button
                type="button"
                onClick={() => setShowAllGroups(false)}
                className="rounded-md border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-mid hover:text-ink"
              >
                Show fewer
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Optional collapsible Test User / Group Access Resolution panel */}
      {showUserTester ? (
        <div
          data-testid="idp-live-test-user-tester"
          className="border-t border-line bg-card"
        >
          <button
            type="button"
            data-testid="idp-live-test-user-tester-toggle"
            aria-expanded={userTesterOpen}
            onClick={() => setUserTesterOpen((prev) => !prev)}
            className={`flex w-full items-center justify-between gap-2 text-left transition-colors hover:bg-surface-hover ${rowPad}`}
          >
            <span className="flex items-center gap-2 text-xs font-medium text-ink">
              {userTesterOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-muted" strokeWidth={1.75} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-muted" strokeWidth={1.75} />
              )}
              <UserCheck className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
              Test User / Group Access Resolution
            </span>
            {result.userPreview ? (
              <StatusTag
                label={userPreviewOutcomeSpec(result.userPreview.outcome).label}
                tone={userPreviewOutcomeSpec(result.userPreview.outcome).tone}
                mono
              />
            ) : (
              <span className="text-[11px] text-muted">Preview BU, Team &amp; Role</span>
            )}
          </button>

          {userTesterOpen ? (
            <div className={`border-t border-line bg-paper space-y-3 ${rowPad}`}>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12 sm:items-end">
                <div className="sm:col-span-5">
                  <label htmlFor="idp-test-user-email" className="ledger-label">
                    Test User Email
                  </label>
                  <input
                    id="idp-test-user-email"
                    data-testid="idp-test-user-email"
                    type="email"
                    placeholder="engineer@company.com"
                    value={testUserEmail}
                    onChange={(e) => onTestUserEmailChange?.(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && onRerun && !loading) {
                        e.preventDefault();
                        onRerun();
                      }
                    }}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div className="sm:col-span-5">
                  <label htmlFor="idp-test-sample-groups" className="ledger-label">
                    Sample Groups (Optional, comma-separated)
                  </label>
                  <input
                    id="idp-test-sample-groups"
                    data-testid="idp-test-sample-groups"
                    type="text"
                    placeholder="eng-platform, ai-admins"
                    value={sampleGroups}
                    onChange={(e) => onSampleGroupsChange?.(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && onRerun && !loading) {
                        e.preventDefault();
                        onRerun();
                      }
                    }}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div className="sm:col-span-2">
                  <button
                    type="button"
                    data-testid="idp-test-access-btn"
                    disabled={loading || !onRerun || (!testUserEmail.trim() && !sampleGroups.trim())}
                    onClick={() => onRerun?.()}
                    className="ledger-btn-primary h-9 w-full px-3 text-xs"
                  >
                    {loading ? 'Testing…' : 'Test Access'}
                  </button>
                </div>
              </div>

              {result.userPreview ? (
                <div
                  data-testid="idp-live-test-user-preview"
                  className="rounded-lg border border-line bg-card p-3 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag
                        label={userPreviewOutcomeSpec(result.userPreview.outcome).label}
                        tone={userPreviewOutcomeSpec(result.userPreview.outcome).tone}
                        mono
                      />
                      <span className="font-mono-tabular text-xs font-medium text-ink">
                        {result.userPreview.email}
                      </span>
                    </div>
                    {result.userPreview.resolvedMappingId ? (
                      <span className="font-mono-tabular text-[10.5px] text-muted">
                        rule: {result.userPreview.resolvedMappingId}
                      </span>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-2 rounded-md border border-line bg-paper px-3 py-2 text-xs sm:grid-cols-3">
                    <div>
                      <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                        Business Unit
                      </p>
                      <p className="mt-0.5 font-medium text-ink">
                        {result.userPreview.resolvedBuName ?? '—'}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                        Team
                      </p>
                      <p className="mt-0.5 font-medium text-ink">
                        {result.userPreview.resolvedTeamName ?? '—'}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                        Assigned Role
                      </p>
                      <p className="mt-0.5 font-medium text-ink">
                        {result.userPreview.resolvedRole
                          ? formatRoleLabel(result.userPreview.resolvedRole)
                          : '—'}
                      </p>
                    </div>
                  </div>

                  {result.userPreview.matchedGroups.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-muted">Matched groups:</span>
                      {result.userPreview.matchedGroups.map((g) => (
                        <span
                          key={g}
                          className="rounded border border-blue-2 bg-blue-1/50 px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-blue-5"
                        >
                          {g}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <p className="text-xs leading-relaxed text-mid">{result.userPreview.reason}</p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
