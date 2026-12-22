import { useCallback, useEffect, useState } from 'react';
import type { ComponentHealthCheck } from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Info,
  KeyRound,
  RefreshCw,
  Server,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  getOpsHealthSummary,
  type ExtendedOpsHealthSummaryResponse,
} from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  PrelineEmptyState,
  ProportionalSegmentBar,
  SignalStrengthBars,
  type ProportionalSegmentItem,
  type SignalStrengthLevel,
} from '../components/preline/PrelinePrimitives';
import { StatusTag } from '../components/StatusTag';
import {
  formatAuthMethodLabel,
  formatDateTime,
  formatLatency,
  formatProviderLabel,
  pluralize,
} from '../utils/format';

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const PAREN_PLURAL_RE = /\b(\d+)\s+([a-zA-Z]+)\(s\)/g;

function formatComponentDetail(detail: string): string {
  return detail
    .replace(ISO_TIMESTAMP_RE, (iso) => formatDateTime(iso))
    .replace(PAREN_PLURAL_RE, (_match, countStr: string, singular: string) =>
      pluralize(Number(countStr), singular),
    );
}

interface SystemHealthPageProps {
  onJumpToAuditErrors?: () => void;
  onJumpToActiveKeys?: () => void;
  onJumpToSettings?: () => void;
  onJumpToProviderCredentials?: () => void;
}

function componentTone(
  status: ComponentHealthCheck['status'],
): 'healthy' | 'alert' | 'blocked' | 'neutral' {
  switch (status) {
    case 'healthy':
      return 'healthy';
    case 'degraded':
      return 'alert';
    case 'down':
      return 'blocked';
    case 'unconfigured':
      return 'neutral';
  }
}

function componentStatusLabel(status: ComponentHealthCheck['status']): string {
  switch (status) {
    case 'healthy':
      return 'HEALTHY';
    case 'degraded':
      return 'DEGRADED';
    case 'down':
      return 'DOWN';
    case 'unconfigured':
      return 'LOCAL / OFF';
  }
}

function componentSignalLevel(status: ComponentHealthCheck['status']): SignalStrengthLevel {
  switch (status) {
    case 'healthy':
      return 'healthy';
    case 'degraded':
      return 'medium';
    case 'down':
      return 'high';
    case 'unconfigured':
      return 'info';
  }
}

const AUTH_METHOD_COLORS = [
  'bg-plot',
  'bg-teal',
  'bg-blue-3',
  'bg-amber-500 dark:bg-amber-400',
] as const;

function authMethodSignalLevel(method: string): 'healthy' | 'medium' | 'info' {
  switch (method.toLowerCase()) {
    case 'phase2_broker':
    case 'mtls_cert':
    case 'direct_paygo':
    case 'citizen_dpop':
      return 'healthy';
    case 'phase1_portal':
    case 'phase2_loopback':
      return 'medium';
    default:
      return 'info';
  }
}

const NO_TRAFFIC_HINT = 'No requests in the last 24 hours.';

/** Takes the place of a rate or time when there was nothing to measure. */
function NoDataValue() {
  return (
    <p className="mt-2.5 text-lg leading-8 font-semibold text-mid" data-testid="no-data-value">
      No data yet
    </p>
  );
}

export function SystemHealthPage({
  onJumpToAuditErrors,
  onJumpToActiveKeys,
  onJumpToSettings,
  onJumpToProviderCredentials,
}: SystemHealthPageProps) {
  const [summary, setSummary] = useState<ExtendedOpsHealthSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHealth = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await getOpsHealthSummary(forceRefresh);
      setSummary(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch system health summary');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  if (loading && !summary) {
    return <LoadingLedger rows={6} />;
  }

  if (error && !summary) {
    return <ErrorBanner message={error} onRetry={() => void loadHealth(false)} />;
  }

  if (!summary) return null;

  const { slo24h, workstationAuth } = summary;
  // The API reports 100% when there was no traffic. Nothing was measured, so nothing is claimed.
  const hasTraffic = slo24h.totalRequests > 0;
  const availabilityPct = hasTraffic
    ? (slo24h.availabilityPct ??
      Number((((slo24h.totalRequests - slo24h.error5xxCount) / slo24h.totalRequests) * 100).toFixed(2)))
    : null;
  const success2xxSharePct = hasTraffic
    ? (slo24h.success2xxSharePct ??
      Number(((slo24h.successCount / slo24h.totalRequests) * 100).toFixed(1)))
    : null;
  const hasLatency = hasTraffic && slo24h.p50LatencyMs !== null;
  const hasOverhead = hasTraffic && slo24h.avgBudgetCheckMs !== null;
  const governanceBlocksCount =
    slo24h.governanceBlocksCount ??
    slo24h.budgetBlock429Count + slo24h.policyBlock403Count + slo24h.modelArmorBlock400Count;
  const totalErrorEvents = slo24h.error5xxCount + governanceBlocksCount;
  const authMethodEntries = Object.entries(slo24h.authMethodCounts).sort((a, b) => b[1] - a[1]);
  const healthyComponentsCount = summary.components.filter((c) => c.status === 'healthy').length;

  const authMethodSegments: ProportionalSegmentItem[] = authMethodEntries.map(
    ([method, count], idx) => {
      const pct = slo24h.totalRequests > 0 ? Math.round((count / slo24h.totalRequests) * 100) : 0;
      const isOverflow = idx >= AUTH_METHOD_COLORS.length;
      return {
        id: method,
        label: `${formatAuthMethodLabel(method)} (${pct}%)`,
        count: count.toLocaleString(),
        pct: Math.max(pct, count > 0 ? 1 : 0),
        colorClass: isOverflow ? 'bg-well' : AUTH_METHOD_COLORS[idx],
        hatched: isOverflow,
        signalLevel: authMethodSignalLevel(method),
      };
    },
  );

  const overallSignalLevel: SignalStrengthLevel =
    summary.overallStatus === 'healthy'
      ? 'healthy'
      : summary.overallStatus === 'degraded'
        ? 'medium'
        : 'high';

  const expiringCredentials = summary.expiringCredentials ?? [];
  const expiredCredentialsCount = expiringCredentials.filter((c) => c.expired).length;

  function handleJumpToProviderVault(e: React.MouseEvent<HTMLAnchorElement>) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (onJumpToProviderCredentials) {
      onJumpToProviderCredentials();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('mode');
    url.searchParams.set('tab', 'gateway');
    url.searchParams.set('sub', 'models');
    url.searchParams.set('view', 'vault');
    url.hash = '';
    window.history.pushState({}, '', url.toString());
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  return (
    <div className="space-y-5" data-testid="system-health-page">
      {/* Top Status Banner — Preline Analytics Incidents Clarity */}
      <section className="preline-card flex flex-wrap items-center justify-between gap-4 bg-card p-5">
        <div className="flex items-start gap-3.5">
          <span
            className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
              summary.overallStatus === 'healthy'
                ? 'border-status-healthy-border bg-positive-soft text-positive'
                : summary.overallStatus === 'degraded'
                  ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                  : 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
            }`}
          >
            {summary.overallStatus === 'healthy' ? (
              <CheckCircle2 className="h-4.5 w-4.5" aria-hidden="true" />
            ) : summary.overallStatus === 'degraded' ? (
              <AlertTriangle className="h-4.5 w-4.5" aria-hidden="true" />
            ) : (
              <XCircle className="h-4.5 w-4.5" aria-hidden="true" />
            )}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold text-ink">
                Platform Reliability &amp; Dependency Health
              </h2>
              <span className="inline-flex items-center gap-1.5">
                <SignalStrengthBars level={overallSignalLevel} />
                <StatusTag
                  label={
                    summary.overallStatus === 'healthy'
                      ? 'ALL SYSTEMS OPERATIONAL'
                      : summary.overallStatus === 'degraded'
                        ? 'DEGRADED'
                        : 'OUTAGE DETECTED'
                  }
                  tone={
                    summary.overallStatus === 'healthy'
                      ? 'healthy'
                      : summary.overallStatus === 'degraded'
                        ? 'alert'
                        : 'blocked'
                  }
                  mono
                />
              </span>
            </div>
            <p className="mt-0.5 text-xs text-mid">
              Live probe results across database, Memorystore Redis, LiteLLM Gateway, BigQuery
              FinOps/SOC, Cloud Trace API, and IdP sync · Checked {formatDateTime(summary.generatedAt)}.
            </p>
          </div>
        </div>

        <button
          type="button"
          id="health-refresh-btn"
          data-testid="health-refresh-btn"
          aria-label="Run live infrastructure health probes"
          disabled={refreshing}
          onClick={() => void loadHealth(true)}
          className="ledger-btn-secondary h-9"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          {refreshing ? 'Probing…' : 'Run Live Probes'}
        </button>
      </section>

      {/* 24-Hour Gateway SLO KPIs (Preline Analytics Incidents 4-Up Stat Cards) */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <article
          className="preline-card flex flex-col justify-between bg-card p-4"
          data-testid="health-kpi-availability"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              24h Availability (5xx-Free)
            </span>
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-subtle text-plot">
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </div>
          {availabilityPct !== null ? (
            <p className="mt-2.5 font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {availabilityPct.toFixed(2)}%
            </p>
          ) : (
            <NoDataValue />
          )}
          <p className="mt-1.5 font-mono-tabular text-[11px] text-muted">
            {success2xxSharePct !== null
              ? `${slo24h.error5xxCount.toLocaleString()} server 5xx / ${slo24h.totalRequests.toLocaleString()} reqs · 2xx ${success2xxSharePct.toFixed(1)}%`
              : NO_TRAFFIC_HINT}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Latency (p50 / p95)
            </span>
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-subtle text-plot">
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </div>
          {hasLatency ? (
            <p className="mt-2.5 font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {formatLatency(slo24h.p50LatencyMs)}
              <span className="mx-1.5 text-sm font-normal text-muted">/</span>
              <span className="text-lg font-medium text-mid">
                {slo24h.p95LatencyMs !== null ? formatLatency(slo24h.p95LatencyMs) : '—'}
              </span>
            </p>
          ) : (
            <NoDataValue />
          )}
          <p className="mt-1.5 font-mono-tabular text-[11px] text-muted">
            {hasTraffic ? (
              <>
                TTFT p50:{' '}
                {slo24h.p50TtftMs !== null ? formatLatency(slo24h.p50TtftMs) : 'n/a'} · p95:{' '}
                {slo24h.p95TtftMs !== null ? formatLatency(slo24h.p95TtftMs) : 'n/a'}
              </>
            ) : (
              NO_TRAFFIC_HINT
            )}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Governance Overhead
            </span>
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-positive-soft text-positive">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </div>
          {hasOverhead ? (
            <p className="mt-2.5 font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {slo24h.avgBudgetCheckMs}ms
            </p>
          ) : (
            <NoDataValue />
          )}
          <p className="mt-1.5 font-mono-tabular text-[11px] text-muted">
            {hasTraffic ? (
              <>
                Average budget check · Model Armor:{' '}
                {slo24h.avgModelArmorMs !== null ? `${slo24h.avgModelArmorMs}ms` : 'n/a'}
              </>
            ) : (
              NO_TRAFFIC_HINT
            )}
          </p>
        </article>

        <article
          className="preline-card flex flex-col justify-between bg-card p-4"
          data-testid="health-kpi-governance-blocks"
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Governance Blocks
              </span>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-well text-mid">
                <Server className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </div>
            <p className="mt-2.5 font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {governanceBlocksCount.toLocaleString()}
            </p>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 font-mono-tabular text-[11px] text-muted">
              <span>
                <strong className="text-status-blocked">{slo24h.budgetBlock429Count}</strong> 429
              </span>
              <span>
                <strong className="text-status-alert">{slo24h.policyBlock403Count}</strong> 403
              </span>
              <span>
                <strong className="text-status-alert">{slo24h.modelArmorBlock400Count}</strong> 400
              </span>
              <span>
                <strong className="text-status-downgraded">{slo24h.downgradeCount}</strong>{' '}
                {slo24h.downgradeCount === 1 ? 'downgrade' : 'downgrades'}
              </span>
            </div>
          </div>
          {onJumpToAuditErrors ? (
            <button
              type="button"
              id="health-inspect-errors-btn"
              onClick={onJumpToAuditErrors}
              className="mt-2.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-plot hover:underline"
            >
              Inspect{' '}
              {totalErrorEvents > 0
                ? pluralize(totalErrorEvents, 'error/block event')
                : 'error logs'}
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </article>
      </section>

      {/* Expiring / Expired External Provider Credentials Notice */}
      {expiringCredentials.length > 0 ? (
        <section
          aria-label="Expiring external provider credentials"
          data-testid="health-expiring-credentials"
          className="preline-card overflow-hidden bg-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="flex items-start gap-3">
              <span
                className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                  expiredCredentialsCount > 0
                    ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                    : 'border-status-alert-border bg-status-alert-bg text-status-alert'
                }`}
              >
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[14px] font-semibold text-ink">
                    External Provider Credentials Expiring
                  </h3>
                  <StatusTag
                    label={
                      expiredCredentialsCount > 0
                        ? `${expiredCredentialsCount} EXPIRED · ${expiringCredentials.length} TOTAL`
                        : `${expiringCredentials.length} EXPIRING ≤ 30D`
                    }
                    tone={expiredCredentialsCount > 0 ? 'blocked' : 'alert'}
                    mono
                  />
                </div>
                <p className="mt-0.5 text-xs text-mid">
                  Rotate external model API keys or Secret Manager bindings before expiry to avoid
                  upstream 401 interruptions.
                </p>
              </div>
            </div>

            <a
              href="?tab=gateway&sub=models&view=vault"
              id="health-open-provider-vault-btn"
              data-testid="health-open-provider-vault-btn"
              onClick={handleJumpToProviderVault}
              className="ledger-btn-secondary h-8 shrink-0 text-xs"
            >
              Models &amp; Vault (Provider Credentials)
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          </div>

          <div className="divide-y divide-line">
            {expiringCredentials.map((cred) => {
              const daysLabel = cred.expired
                ? cred.daysRemaining < 0
                  ? `EXPIRED ${Math.abs(cred.daysRemaining)}D AGO`
                  : 'EXPIRED'
                : cred.daysRemaining === 0
                  ? 'EXPIRES TODAY'
                  : `EXPIRES IN ${cred.daysRemaining}D`;

              return (
                <div
                  key={cred.credentialId}
                  data-testid={`health-expiring-cred-${cred.credentialId}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-xs transition-colors hover:bg-surface-hover"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">{cred.displayName}</span>
                      <StatusTag
                        label={daysLabel}
                        tone={cred.expired ? 'blocked' : 'alert'}
                        mono
                      />
                      <span className="text-[11.5px] text-mid">
                        {formatProviderLabel(cred.provider)}
                      </span>
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                      ID: {cred.credentialId} · Expires {formatDateTime(cred.expiresAt)}
                    </p>
                  </div>

                  <a
                    href="?tab=gateway&sub=models&view=vault"
                    onClick={handleJumpToProviderVault}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-plot hover:underline"
                  >
                    Rotate in Vault
                    <ArrowRight className="h-3 w-3" aria-hidden="true" />
                  </a>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Dependency Probe Cards with SignalStrengthBars */}
      <section className="preline-card overflow-hidden bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div>
            <h3 className="text-[14px] font-semibold text-ink">
              Infrastructure Dependency Checks
            </h3>
            <p className="mt-0.5 text-xs text-mid">
              Real-time health pings executed from the Control Plane service account.
            </p>
          </div>
          <StatusTag
            label={`${healthyComponentsCount}/${summary.components.length} HEALTHY`}
            tone={
              healthyComponentsCount === summary.components.length
                ? 'healthy'
                : summary.overallStatus === 'down'
                  ? 'blocked'
                  : 'alert'
            }
            mono
          />
        </div>

        <div className="divide-y divide-line">
          {summary.components.map((comp) => {
            const isDegradedIdp = comp.id === 'idp_sync' && comp.status === 'degraded';
            const detailLower = comp.detail.toLowerCase();
            return (
              <div
                key={comp.id}
                data-testid={`health-component-${comp.id}`}
                className="space-y-2 px-5 py-3.5 transition-colors hover:bg-surface-hover"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <SignalStrengthBars level={componentSignalLevel(comp.status)} />
                      <span className="text-xs font-semibold text-ink">{comp.label}</span>
                      <StatusTag
                        label={componentStatusLabel(comp.status)}
                        tone={componentTone(comp.status)}
                        mono
                      />
                    </div>
                    <p className="mt-1 pl-5 text-xs text-mid">
                      {formatComponentDetail(comp.detail)}
                    </p>
                  </div>
                  <div className="whitespace-nowrap rounded-md border border-line bg-paper px-2 py-0.5 font-mono-tabular text-xs text-muted">
                    {comp.latencyMs !== null ? formatLatency(comp.latencyMs) : '—'}
                  </div>
                </div>

                {isDegradedIdp ? (
                  <div
                    data-testid="idp-sync-degraded-guidance"
                    className="ml-5 flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/45 px-3.5 py-2.5 text-[11.5px] text-mid"
                  >
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-alert" aria-hidden="true" />
                    <div className="space-y-1 leading-relaxed">
                      <p className="font-semibold text-ink">
                        IdP Directory Sync Remediation Checklist
                      </p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {detailLower.includes('jit_claims_only') ||
                        detailLower.includes('0 groups') ? (
                          <li>
                            Verify the Control Plane service account has Cloud Identity Groups
                            Reader (or Entra ID <code className="font-mono-tabular">GroupMember.Read.All</code>)
                            and that <code className="font-mono-tabular">gcpCustomerId</code> / tenant
                            credentials are configured under <strong>Access → Identity &amp; SSO</strong>.
                          </li>
                        ) : null}
                        {detailLower.includes('auto-offboarding skipped') ? (
                          <li>
                            Safety guard prevented mass offboarding because directory discovery was
                            empty or truncated. Confirm group discovery succeeds via a Dry-Run Sync
                            before re-enabling offboarding.
                          </li>
                        ) : null}
                        {detailLower.includes('staleness') ||
                        detailLower.includes('not run yet') ? (
                          <li>
                            Check the scheduled Cloud Run Job (<code className="font-mono-tabular">agy-idp-directory-sync-job</code>)
                            or trigger a manual directory sync under <strong>Access → Identity &amp; SSO</strong>.
                          </li>
                        ) : null}
                        {!detailLower.includes('jit_claims_only') &&
                        !detailLower.includes('0 groups') &&
                        !detailLower.includes('auto-offboarding skipped') &&
                        !detailLower.includes('staleness') &&
                        !detailLower.includes('not run yet') ? (
                          <li>
                            Review IdP configuration, group mappings, and run a Dry-Run Sync under{' '}
                            <strong>Access → Identity &amp; SSO</strong> to restore healthy sync status.
                          </li>
                        ) : null}
                      </ul>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {/* Workstation Auth Posture & 24h Auth Method Mix */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <article className="preline-card flex flex-col justify-between space-y-4 bg-card p-5">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-plot" aria-hidden="true" />
                <h3 className="text-[14px] font-semibold text-ink">
                  Workstation Auth Readiness
                </h3>
              </div>
              {onJumpToSettings ? (
                <button
                  type="button"
                  onClick={onJumpToSettings}
                  className="text-xs font-medium text-plot hover:underline"
                >
                  Manage policy →
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-xl border border-line bg-paper p-3">
                <p className="text-[11px] text-muted">mTLS Workstation Certs</p>
                <p className="mt-1 font-semibold text-ink">
                  {workstationAuth.mtlsEnabled ? 'Enabled (ALB Proxy)' : 'Not Enabled Yet'}
                </p>
              </div>
              <div className="rounded-xl border border-line bg-paper p-3">
                <p className="text-[11px] text-muted">Phase 1 Static Keys</p>
                <p className="mt-1 font-semibold text-ink">
                  {workstationAuth.allowPhase1StaticKeys
                    ? 'Open (Testing / POC)'
                    : 'Closed (Production)'}
                </p>
              </div>
              <div className="rounded-xl border border-line bg-paper p-3">
                <p className="text-[11px] text-muted">Active Keys (Phase 1 / Loopback)</p>
                <p className="mt-1 font-mono-tabular font-semibold text-ink">
                  {workstationAuth.activePhase1Keys} / {workstationAuth.activeLoopbackKeys}
                </p>
              </div>
              <div className="rounded-xl border border-line bg-paper p-3">
                <p className="text-[11px] text-muted">Keys Expiring ≤ 7 Days</p>
                <p
                  className={`mt-1 font-mono-tabular font-semibold ${
                    workstationAuth.expiringWithin7dKeys > 0
                      ? 'text-status-alert'
                      : 'text-ink'
                  }`}
                >
                  {workstationAuth.expiringWithin7dKeys}
                </p>
              </div>
            </div>
          </div>

          {onJumpToActiveKeys ? (
            <button
              type="button"
              id="health-open-keys-btn"
              onClick={onJumpToActiveKeys}
              className="ledger-btn-secondary w-full justify-center text-xs"
            >
              Open Active Keys Inventory
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </article>

        <article className="preline-card space-y-4 bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-[14px] font-semibold text-ink">
                24h Gateway Traffic by Auth Method
              </h3>
              <p className="mt-0.5 text-xs text-mid">
                Tracks migration from temporary Phase 1 virtual keys to Zero-Exposure Broker &amp;
                mTLS workstation certificates.
              </p>
            </div>
            <StatusTag
              label={pluralize(slo24h.totalRequests, 'request')}
              tone="neutral"
              mono
            />
          </div>

          {authMethodEntries.length === 0 ? (
            <PrelineEmptyState
              title="No gateway traffic in the last 24 hours"
              description="Authentication method distribution will appear automatically as developer workstations send inference requests."
              className="py-6"
            />
          ) : (
            <div className="pt-1">
              <ProportionalSegmentBar segments={authMethodSegments} />
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
