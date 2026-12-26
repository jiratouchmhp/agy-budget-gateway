import { useEffect, useState } from 'react';
import type { IdpLiveTestCheck, IdpLiveTestCheckStatus, IdpLiveTestResponse, IdpTestUserResolutionPreview } from '@agy/shared';
import { Check, ChevronDown, Minus, RefreshCw, TriangleAlert, UserCheck, X, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatLatency, formatRelativeTime, formatRoleLabel, pluralize } from '../../utils/format';
import { CopyChip, useCopy } from '../access/controls';
import { Field } from '../access/fields';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';
import { TONE_SOFT, type Tone } from '../ui/tones';
import { DonutChart, formatCount } from '../viz';

export interface IdpLiveTestChecklistProps {
  result: IdpLiveTestResponse | null;
  loading: boolean;
  /** The settings have changed since this test. */
  stale?: boolean;
  onRerun?: () => void;
  testUserEmail?: string;
  onTestUserEmailChange?: (val: string) => void;
  sampleGroups?: string;
  onSampleGroupsChange?: (val: string) => void;
  showUserTester?: boolean;
  compact?: boolean;
}

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const URL_IN_TEXT = /https:\/\/[^\s"'`<>)\]},;]+/;

/** An address in the advice that someone will want to paste somewhere else. */
function copyableIn(check: IdpLiveTestCheck, serviceAccount?: string | null): { value: string; name: string } | null {
  const advice = check.remediation ?? '';
  const email = EMAIL.exec(advice)?.[0];
  if (email) return { value: email, name: 'Copy email' };
  const url = URL_IN_TEXT.exec(advice)?.[0];
  if (url) return { value: url.replace(/[.,:;!?]+$/, ''), name: 'Copy URL' };
  const meta = (keys: string[], ok: (v: string) => boolean) =>
    keys.map((k) => check.metadata?.[k]).find((v): v is string => typeof v === 'string' && ok(v.trim()))?.trim();
  const metaEmail = meta(['serviceAccountEmail', 'service_account_email', 'email'], (v) => EMAIL.test(v));
  if (metaEmail) return { value: metaEmail, name: 'Copy email' };
  const metaUrl = meta(['redirectUri', 'redirect_uri', 'jwksUri', 'jwks_uri', 'issuer', 'url'], (v) => v.startsWith('https://'));
  if (metaUrl) return { value: metaUrl, name: 'Copy URL' };
  if (serviceAccount && EMAIL.test(serviceAccount) && advice.toLowerCase().includes('service account')) {
    return { value: serviceAccount.trim(), name: 'Copy email' };
  }
  return null;
}

const CHECK: Record<IdpLiveTestCheckStatus, { icon: LucideIcon; tone: Tone; label: string; color: string }> = {
  pass: { icon: Check, tone: 'good', label: 'Passed', color: 'var(--good-fill)' },
  warn: { icon: TriangleAlert, tone: 'warn', label: 'Warning', color: 'var(--warn-fill)' },
  fail: { icon: X, tone: 'bad', label: 'Failed', color: 'var(--bad-fill)' },
  skipped: { icon: Minus, tone: 'plain', label: 'Skipped', color: 'var(--viz-0)' },
};

/** What each check is about, in the words of the person who runs it. */
const CHECK_NAMES: Record<string, string> = {
  auth_mode_compatibility: 'Deployment compatibility',
  oidc_discovery: 'OIDC discovery endpoint',
  jwks_keys: 'Signing keys',
  client_credentials: 'Client ID and secret',
  saml_config: 'SAML 2.0 configuration',
  saml_sso_url: 'SAML SSO endpoint',
  saml_certificate: 'SAML X.509 signing certificate',
  saml_metadata: 'SAML IdP metadata',
  directory_api: 'Directory read access',
  admin_lockout_safety: 'Admin lockout protection',
  session_secret: 'Session signing secret',
  active_admin: 'Active organization administrator',
};

const OVERALL = {
  passed: { title: 'All checks passed', tone: 'good' },
  warning: { title: 'Passed with warnings', tone: 'warn' },
  failed: { title: 'Preflight checks failed', tone: 'bad' },
} as const;

const OUTCOME: Record<IdpTestUserResolutionPreview['outcome'], { label: string; tone: Tone }> = {
  mapped: { label: 'Matched group rule', tone: 'good' },
  jit_default_team: { label: 'Assigned to default team', tone: 'blue' },
  denied: { label: 'Access denied', tone: 'bad' },
};

/** What a test of a sign-in source found, check by check. */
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
  const { copied, copy } = useCopy();
  const [allGroups, setAllGroups] = useState(false);
  const [showPassed, setShowPassed] = useState(false);

  if (!result) {
    return loading ? (
      <div data-testid="idp-live-test-loading" aria-busy="true" className="flex items-center gap-4 rounded-2xl border border-line bg-card p-[18px]">
        <span className="grid size-11 shrink-0 place-items-center rounded-full bg-accent-subtle text-plot">
          <RefreshCw className="size-5 animate-spin" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <div>
          <p className="text-body font-semibold text-secondary-ink">Running preflight checks</p>
          <p className="text-small text-mid">Checking endpoint reachability, signing keys, permissions, and directory groups.</p>
        </div>
      </div>
    ) : null;
  }

  const checks = result.checks ?? [];
  const groups = result.discoveredGroups ?? [];
  const maxGroups = compact ? 5 : 8;
  const overall = OVERALL[result.overallStatus];
  const parts = (['pass', 'warn', 'fail', 'skipped'] as const).map((s) => {
    const n = checks.filter((c) => c.status === s).length;
    return { id: s, label: CHECK[s].label, value: n, color: CHECK[s].color, display: formatCount(n) };
  });

  return (
    <div data-testid="idp-live-test-checklist" className="overflow-hidden rounded-2xl border border-line bg-card">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-[18px] py-4">
        {checks.length > 0 ? (
          <div className="w-[76px] shrink-0">
            <DonutChart
              label="Checks by result"
              height={76}
              thickness={8}
              format={formatCount}
              parts={parts}
              centre={
                <b className="text-small font-semibold text-secondary-ink">
                  {parts[0].value}/{checks.length}
                </b>
              }
            />
          </div>
        ) : null}
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex flex-wrap items-center gap-2 text-lead font-semibold text-secondary-ink">
            {overall.title}
            {stale ? (
              <span data-testid="idp-live-test-stale-pill">
                <Chip tone="warn">Settings changed — re-test</Chip>
              </span>
            ) : null}
          </p>
          {result.message ? <p className="text-small text-mid">{result.message}</p> : null}
          <p className="mt-0.5 text-caption text-muted">
            Tested {formatRelativeTime(result.testedAt)} in {formatLatency(result.totalLatencyMs)}
          </p>
        </div>
        {onRerun ? (
          <button type="button" data-testid="idp-live-test-rerun-btn" disabled={loading} onClick={onRerun} className="ledger-btn-secondary">
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
            {loading ? 'Running…' : 'Re-run checks'}
          </button>
        ) : null}
      </div>

      {checks.length > 0 ? (
        <ul className="divide-y divide-line border-t border-line" data-testid="idp-live-test-checks">
          {checks.map((check) => {
            const look = CHECK[check.status];
            const target = check.remediation ? copyableIn(check, result.controlPlaneServiceAccountEmail) : null;
            return (
              <li key={check.id} data-testid={`idp-check-${check.id}`} className="flex items-start gap-3 px-[18px] py-3">
                <span role="img" aria-label={look.label} className={cn('mt-px grid size-[22px] shrink-0 place-items-center rounded-full', TONE_SOFT[look.tone])}>
                  <look.icon className="size-3" strokeWidth={2.5} aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex items-baseline justify-between gap-3 text-small font-semibold text-ink">
                    <span title={check.label}>{CHECK_NAMES[check.id] ?? check.label}</span>
                    {typeof check.latencyMs === 'number' ? (
                      <span className="shrink-0 font-mono-tabular text-caption font-normal text-muted">{formatLatency(check.latencyMs)}</span>
                    ) : null}
                  </p>
                  {check.status === 'pass' && !showPassed ? null : <p className="text-small break-words text-mid">{check.detail}</p>}
                  {check.remediation ? (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-paper px-3 py-2 text-small text-ink">
                      <p className="min-w-0 flex-1 basis-56 break-words">{check.remediation}</p>
                      {target ? (
                        <CopyChip
                          testId={`idp-check-copy-${check.id}`}
                          name={target.name}
                          value={target.value}
                          copied={copied === check.id}
                          onCopy={() => copy(check.id, target.value)}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
          {parts[0].value > 0 ? (
            <li className="px-[18px] py-2">
              <button
                type="button"
                aria-expanded={showPassed}
                onClick={() => setShowPassed((v) => !v)}
                className="min-h-8 rounded text-small font-medium text-plot underline-offset-2 hover:underline"
              >
                {showPassed ? 'Hide details of passed checks' : 'Show details of passed checks'}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}

      {groups.length > 0 ? (
        <div data-testid="idp-live-test-discovered-groups" className="flex flex-wrap items-center gap-1.5 border-t border-line px-[18px] py-3">
          <span className="mr-1 text-small font-semibold text-ink">{pluralize(groups.length, 'group')} found</span>
          {(allGroups ? groups : groups.slice(0, maxGroups)).map((g) => (
            <Chip key={`${g.provider}-${g.groupId}`} title={g.groupId}>
              {g.displayName}
              {typeof g.memberCount === 'number' ? ` ${g.memberCount}` : ''}
            </Chip>
          ))}
          {groups.length > maxGroups ? (
            <button type="button" onClick={() => setAllGroups((v) => !v)} className="rounded px-1 text-small font-medium text-plot underline-offset-2 hover:underline">
              {allGroups ? 'Show fewer' : `${groups.length - maxGroups} more`}
            </button>
          ) : null}
        </div>
      ) : null}

      {showUserTester ? (
        <PersonTester
          preview={result.userPreview ?? null}
          loading={loading}
          onRerun={onRerun}
          email={testUserEmail}
          onEmail={onTestUserEmailChange}
          groups={sampleGroups}
          onGroups={onSampleGroupsChange}
        />
      ) : null}
    </div>
  );
}

/** Tries one person: would they get in, and as what? */
function PersonTester({
  preview,
  loading,
  onRerun,
  email,
  onEmail,
  groups,
  onGroups,
}: {
  preview: IdpTestUserResolutionPreview | null;
  loading: boolean;
  onRerun?: () => void;
  email: string;
  onEmail?: (next: string) => void;
  groups: string;
  onGroups?: (next: string) => void;
}) {
  const [open, setOpen] = useState(Boolean(preview));
  useEffect(() => {
    if (preview) setOpen(true);
  }, [preview]);
  const ready = !loading && onRerun && (email.trim() || groups.trim());

  return (
    <div data-testid="idp-live-test-user-tester" className="border-t border-line">
      <button
        type="button"
        data-testid="idp-live-test-user-tester-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center gap-2 px-[18px] py-2.5 text-left text-small font-semibold text-ink transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
      >
        <UserCheck className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
        Simulate user sign-in
        {preview ? <Chip tone={OUTCOME[preview.outcome].tone}>{OUTCOME[preview.outcome].label}</Chip> : null}
        <ChevronDown className={cn('ml-auto size-4 text-muted transition-transform duration-200', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open ? (
        <div className="space-y-4 px-[18px] pt-1 pb-[18px]">
          {/* Not a form: the setup page puts this inside its own form. */}
          <div
            role="group"
            aria-label="Simulate user sign-in"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
              e.preventDefault();
              if (ready) onRerun?.();
            }}
            className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]"
          >
            <Field
              id="idp-test-user-email"
              testId="idp-test-user-email"
              label="Email"
              type="email"
              placeholder="engineer@company.example.com"
              value={email}
              onChange={(next) => onEmail?.(next)}
            />
            <Field
              id="idp-test-sample-groups"
              testId="idp-test-sample-groups"
              label="Sample groups (optional)"
              placeholder="eng-platform, ai-admins"
              value={groups}
              onChange={(next) => onGroups?.(next)}
            />
            <button type="button" data-testid="idp-test-access-btn" disabled={!ready} onClick={() => onRerun?.()} className="ledger-btn-secondary">
              {loading ? 'Simulating…' : 'Simulate'}
            </button>
          </div>
          {preview ? (
            <div data-testid="idp-live-test-user-preview" className="rounded-xl bg-paper p-3.5">
              <div className="flex flex-wrap items-center gap-3">
                <Face name={preview.email} size={34} />
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-body font-semibold break-all text-ink">{preview.email}</p>
                  <p className="text-small text-mid">
                    {[preview.resolvedRole ? formatRoleLabel(preview.resolvedRole) : '', preview.resolvedTeamName, preview.resolvedBuName]
                      .filter(Boolean)
                      .join(', ') || 'No team or role'}
                  </p>
                </div>
                <Chip tone={OUTCOME[preview.outcome].tone}>{OUTCOME[preview.outcome].label}</Chip>
              </div>
              <p className="mt-2.5 text-small text-mid" title={preview.resolvedMappingId ? `Rule ${preview.resolvedMappingId}` : undefined}>
                {preview.reason}
              </p>
              {preview.matchedGroups.length > 0 ? (
                <p className="mt-2 flex flex-wrap items-center gap-1.5 text-small text-mid">
                  Matching groups:
                  {preview.matchedGroups.map((g) => (
                    <Chip key={g} tone="blue">
                      {g}
                    </Chip>
                  ))}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
