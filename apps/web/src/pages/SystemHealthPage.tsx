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
import { StatusTag } from '../components/StatusTag';
import {
  formatAuthMethodLabel,
  formatDateTime,
  formatLatency,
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

export function SystemHealthPage({
  onJumpToAuditErrors,
  onJumpToActiveKeys,
  onJumpToSettings,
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
  const availabilityPct =
    slo24h.availabilityPct ??
    (slo24h.totalRequests > 0
      ? Number((((slo24h.totalRequests - slo24h.error5xxCount) / slo24h.totalRequests) * 100).toFixed(2))
      : 100);
  const success2xxSharePct =
    slo24h.success2xxSharePct ??
    (slo24h.totalRequests > 0
      ? Number(((slo24h.successCount / slo24h.totalRequests) * 100).toFixed(1))
      : 100);
  const governanceBlocksCount =
    slo24h.governanceBlocksCount ??
    slo24h.budgetBlock429Count + slo24h.policyBlock403Count + slo24h.modelArmorBlock400Count;
  const totalErrorEvents = slo24h.error5xxCount + governanceBlocksCount;
  const authMethodEntries = Object.entries(slo24h.authMethodCounts).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-5" data-testid="system-health-page">
      {/* Top Status Banner */}
      <section className="ledger-surface flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle">
            {summary.overallStatus === 'healthy' ? (
              <CheckCircle2 className="h-4 w-4 text-status-healthy" />
            ) : summary.overallStatus === 'degraded' ? (
              <AlertTriangle className="h-4 w-4 text-status-alert" />
            ) : (
              <XCircle className="h-4 w-4 text-status-blocked" />
            )}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold text-ink-primary">
                Platform Reliability &amp; Dependency Health
              </h2>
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
            </div>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Live probe results across database, Memorystore Redis, LiteLLM Gateway, BigQuery
              FinOps/SOC, Cloud Trace API, and IdP sync · Checked {formatDateTime(summary.generatedAt)}.
            </p>
          </div>
        </div>

        <button
          type="button"
          id="health-refresh-btn"
          data-testid="health-refresh-btn"
          disabled={refreshing}
          onClick={() => void loadHealth(true)}
          className="ledger-btn-secondary h-9"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          {refreshing ? 'Probing…' : 'Run Live Probes'}
        </button>
      </section>

      {/* 24-Hour Gateway SLO KPIs (LIVE-05: 5xx-free Availability separated from Governance Blocks) */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <article className="ledger-surface p-4" data-testid="health-kpi-availability">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            <span className="font-medium">24h Availability (5xx-free)</span>
            <Activity className="h-3.5 w-3.5 text-accent" />
          </div>
          <p className="mt-2 font-mono-tabular text-2xl font-bold tracking-tight text-ink-primary">
            {availabilityPct.toFixed(2)}%
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-ink-muted">
            {slo24h.error5xxCount.toLocaleString()} server 5xx / {slo24h.totalRequests.toLocaleString()} reqs · 2xx share {success2xxSharePct.toFixed(1)}%
          </p>
        </article>

        <article className="ledger-surface p-4">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            <span className="font-medium">End-to-End Latency (p50 / p95)</span>
            <Clock className="h-3.5 w-3.5 text-accent" />
          </div>
          <p className="mt-2 font-mono-tabular text-2xl font-bold tracking-tight text-ink-primary">
            {slo24h.p50LatencyMs !== null ? formatLatency(slo24h.p50LatencyMs) : '—'}
            <span className="mx-1.5 text-sm font-normal text-ink-muted">/</span>
            <span className="text-lg font-semibold text-ink-secondary">
              {slo24h.p95LatencyMs !== null ? formatLatency(slo24h.p95LatencyMs) : '—'}
            </span>
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-ink-muted">
            TTFT p50:{' '}
            {slo24h.p50TtftMs !== null ? formatLatency(slo24h.p50TtftMs) : 'n/a'} · p95:{' '}
            {slo24h.p95TtftMs !== null ? formatLatency(slo24h.p95TtftMs) : 'n/a'}
          </p>
        </article>

        <article className="ledger-surface p-4">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            <span className="font-medium">Governance Stage Overhead</span>
            <ShieldCheck className="h-3.5 w-3.5 text-accent" />
          </div>
          <p className="mt-2 font-mono-tabular text-2xl font-bold tracking-tight text-ink-primary">
            {slo24h.avgBudgetCheckMs !== null ? `${slo24h.avgBudgetCheckMs}ms` : '—'}
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-ink-muted">
            Redis budget avg · Model Armor avg:{' '}
            {slo24h.avgModelArmorMs !== null ? `${slo24h.avgModelArmorMs}ms` : 'n/a'}
          </p>
        </article>

        <article
          className="ledger-surface flex flex-col justify-between p-4"
          data-testid="health-kpi-governance-blocks"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-ink-muted">
              <span className="font-medium">Governance Blocks (429/403/400)</span>
              <Server className="h-3.5 w-3.5 text-ink-muted" />
            </div>
            <p className="mt-2 font-mono-tabular text-2xl font-bold tracking-tight text-ink-primary">
              {governanceBlocksCount.toLocaleString()}
            </p>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 font-mono-tabular text-[11px] text-ink-muted">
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
              className="mt-2.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-accent hover:underline"
            >
              Inspect{' '}
              {totalErrorEvents > 0
                ? pluralize(totalErrorEvents, 'error/block event')
                : 'error logs'}
              <ArrowRight className="h-3 w-3" />
            </button>
          ) : null}
        </article>
      </section>

      {/* Dependency Probe Cards */}
      <section className="ledger-surface overflow-hidden">
        <div className="border-b border-border px-5 py-3.5">
          <h3 className="text-[14px] font-semibold text-ink-primary">
            Infrastructure Dependency Checks
          </h3>
          <p className="mt-0.5 text-xs text-ink-secondary">
            Real-time health pings executed from the Control Plane service account.
          </p>
        </div>

        <div className="divide-y divide-border">
          {summary.components.map((comp) => {
            const isDegradedIdp = comp.id === 'idp_sync' && comp.status === 'degraded';
            const detailLower = comp.detail.toLowerCase();
            return (
              <div
                key={comp.id}
                data-testid={`health-component-${comp.id}`}
                className="space-y-2 px-5 py-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-ink-primary">{comp.label}</span>
                      <StatusTag
                        label={componentStatusLabel(comp.status)}
                        tone={componentTone(comp.status)}
                        mono
                      />
                    </div>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      {formatComponentDetail(comp.detail)}
                    </p>
                  </div>
                  <div className="font-mono-tabular text-xs text-ink-muted whitespace-nowrap">
                    {comp.latencyMs !== null ? formatLatency(comp.latencyMs) : '—'}
                  </div>
                </div>

                {isDegradedIdp ? (
                  <div
                    data-testid="idp-sync-degraded-guidance"
                    className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/45 px-3.5 py-2.5 text-[11.5px] text-ink-secondary"
                  >
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-alert" />
                    <div className="space-y-1 leading-relaxed">
                      <p className="font-semibold text-ink-primary">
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
        <article className="ledger-surface space-y-3.5 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-accent" />
              <h3 className="text-[14px] font-semibold text-ink-primary">
                Workstation Auth Readiness
              </h3>
            </div>
            {onJumpToSettings ? (
              <button
                type="button"
                onClick={onJumpToSettings}
                className="text-xs font-medium text-accent hover:underline"
              >
                Manage policy →
              </button>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg border border-border bg-surface-subtle/50 p-3">
              <p className="text-[11px] text-ink-muted">mTLS Workstation Certs</p>
              <p className="mt-1 font-semibold text-ink-primary">
                {workstationAuth.mtlsEnabled ? 'Enabled (ALB Proxy)' : 'Not Enabled Yet'}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-surface-subtle/50 p-3">
              <p className="text-[11px] text-ink-muted">Phase 1 Static Keys</p>
              <p className="mt-1 font-semibold text-ink-primary">
                {workstationAuth.allowPhase1StaticKeys ? 'Open (Testing / POC)' : 'Closed (Production)'}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-surface-subtle/50 p-3">
              <p className="text-[11px] text-ink-muted">Active Keys (Phase 1 / Loopback)</p>
              <p className="mt-1 font-mono-tabular font-semibold text-ink-primary">
                {workstationAuth.activePhase1Keys} / {workstationAuth.activeLoopbackKeys}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-surface-subtle/50 p-3">
              <p className="text-[11px] text-ink-muted">Keys Expiring ≤ 7 Days</p>
              <p
                className={`mt-1 font-mono-tabular font-semibold ${
                  workstationAuth.expiringWithin7dKeys > 0
                    ? 'text-status-alert'
                    : 'text-ink-primary'
                }`}
              >
                {workstationAuth.expiringWithin7dKeys}
              </p>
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
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </article>

        <article className="ledger-surface space-y-3.5 p-5">
          <div>
            <h3 className="text-[14px] font-semibold text-ink-primary">
              24h Gateway Traffic by Auth Method
            </h3>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Tracks migration progress from temporary Phase 1 virtual keys to mTLS workstation certificates.
            </p>
          </div>

          {authMethodEntries.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface-subtle/40 p-4 text-xs text-ink-muted">
              No gateway requests recorded in the past 24 hours.
            </p>
          ) : (
            <div className="space-y-2.5">
              {authMethodEntries.map(([method, count]) => {
                const pct =
                  slo24h.totalRequests > 0 ? Math.round((count / slo24h.totalRequests) * 100) : 0;
                return (
                  <div key={method} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-ink-primary" title={method}>
                        {formatAuthMethodLabel(method)}
                      </span>
                      <span className="font-mono-tabular text-ink-secondary">
                        {count.toLocaleString()} ({pct}%)
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-well">
                      <div
                        className="h-full rounded-full bg-blue-4"
                        style={{ width: `${Math.max(4, pct)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
