import { useCallback, useEffect, useState } from 'react';
import type { ComponentHealthCheck, OpsHealthSummaryResponse } from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  KeyRound,
  RefreshCw,
  Server,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { getOpsHealthSummary } from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { StatusTag } from '../components/StatusTag';
import { formatDateTime, formatLatency } from '../utils/format';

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
  const [summary, setSummary] = useState<OpsHealthSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHealth = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await getOpsHealthSummary();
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
  const totalErrorEvents =
    slo24h.error5xxCount +
    slo24h.budgetBlock429Count +
    slo24h.policyBlock403Count +
    slo24h.modelArmorBlock400Count;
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

      {/* 24-Hour Gateway SLO KPIs */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <article className="ledger-surface p-4">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            <span className="font-medium">24h Gateway Availability</span>
            <Activity className="h-3.5 w-3.5 text-accent" />
          </div>
          <p className="mt-2 font-mono-tabular text-2xl font-bold tracking-tight text-ink-primary">
            {slo24h.successRatePct.toFixed(1)}%
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-ink-muted">
            {slo24h.successCount.toLocaleString()} / {slo24h.totalRequests.toLocaleString()} requests (2xx)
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

        <article className="ledger-surface flex flex-col justify-between p-4">
          <div>
            <div className="flex items-center justify-between text-xs text-ink-muted">
              <span className="font-medium">24h Blocks, Downgrades &amp; 5xx</span>
              <Server className="h-3.5 w-3.5 text-ink-muted" />
            </div>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono-tabular text-xs">
              <span>
                <strong className="text-status-blocked">{slo24h.error5xxCount}</strong> 5xx
              </span>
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
                <strong className="text-status-downgraded">{slo24h.downgradeCount}</strong> downgrades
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
              Inspect {totalErrorEvents > 0 ? `${totalErrorEvents} error/block event(s)` : 'error logs'}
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
          {summary.components.map((comp) => (
            <div
              key={comp.id}
              data-testid={`health-component-${comp.id}`}
              className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-ink-primary">{comp.label}</span>
                  <StatusTag
                    label={componentStatusLabel(comp.status)}
                    tone={componentTone(comp.status)}
                    mono
                  />
                </div>
                <p className="mt-0.5 text-xs text-ink-secondary">{comp.detail}</p>
              </div>
              <div className="font-mono-tabular text-xs text-ink-muted whitespace-nowrap">
                {comp.latencyMs !== null ? formatLatency(comp.latencyMs) : '—'}
              </div>
            </div>
          ))}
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
                      <span className="font-mono-tabular font-medium text-ink-primary">
                        {method}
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
