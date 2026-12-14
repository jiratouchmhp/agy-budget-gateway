import React, { useCallback, useEffect, useState } from 'react';
import type {
  BudgetDecision,
  FinOpsEvent,
  ModelArmorVerdict,
  OpsCapabilities,
  SocAuditEvent,
  UserRole,
} from '@agy/shared';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Database,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react';
import { ApiError, getFinOpsLogs, getSocLogs } from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  BudgetDecisionTag,
  ModelArmorVerdictTag,
  StatusTag,
} from '../components/StatusTag';
import { TraceWaterfallDrawer } from '../components/TraceWaterfallDrawer';
import {
  formatCurrency,
  formatDateTime,
  formatLatency,
  formatTokens,
} from '../utils/format';

type AuditPlane = 'finops' | 'soc';

const REDACTION_TOKEN_REGEX = /(\[[A-Z0-9_]+_REDACTED\])/g;

function HighlightedRedactedText({ text }: { text: string }) {
  const parts = text.split(REDACTION_TOKEN_REGEX);
  return (
    <>
      {parts.map((part, idx) =>
        part.startsWith('[') && part.endsWith('_REDACTED]') ? (
          <mark
            key={idx}
            className="mx-0.5 rounded border border-status-alert-border bg-status-alert-bg px-1 py-0.5 font-mono-tabular text-[11px] font-semibold text-status-alert"
          >
            {part}
          </mark>
        ) : (
          <React.Fragment key={idx}>{part}</React.Fragment>
        ),
      )}
    </>
  );
}

interface AuditLogsPageProps {
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
}

export function AuditLogsPage({ capabilities, userRole }: AuditLogsPageProps) {
  const [plane, setPlane] = useState<AuditPlane>('finops');
  const [finopsEvents, setFinopsEvents] = useState<FinOpsEvent[]>([]);
  const [socEvents, setSocEvents] = useState<SocAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [socForbidden, setSocForbidden] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState<'' | BudgetDecision>('');
  const [verdictFilter, setVerdictFilter] = useState<'' | ModelArmorVerdict>('');
  const [expandedSocIds, setExpandedSocIds] = useState<Record<string, boolean>>({});
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);

  const isBigQueryLive = capabilities?.telemetrySource === 'bigquery';
  const socDisabledByConfig = capabilities?.socViewerEnabled === false;
  const simulatorEnabled = capabilities?.enableGatewaySimulator !== false;
  const roleDeniedSoc =
    Boolean(userRole) && userRole !== 'org_admin' && userRole !== 'bu_admin';

  const loadLogs = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      setSocForbidden(false);

      if (plane === 'soc') {
        if (socDisabledByConfig) {
          setSocEvents([]);
          setLoading(false);
          return;
        }
        if (roleDeniedSoc) {
          setSocEvents([]);
          setSocForbidden(true);
          setLoading(false);
          return;
        }
      }

      try {
        if (plane === 'finops') {
          const rows = await getFinOpsLogs({
            search: search.trim() || undefined,
            budgetAction: actionFilter || undefined,
            limit: 120,
          });
          setFinopsEvents(rows);
        } else {
          const rows = await getSocLogs({
            search: search.trim() || undefined,
            verdict: verdictFilter || undefined,
            limit: 100,
          });
          setSocEvents(rows);
          if (rows.length > 0) {
            setExpandedSocIds((prev) =>
              Object.keys(prev).length > 0 ? prev : { [rows[0].auditId]: true },
            );
          }
        }
      } catch (err) {
        if (plane === 'soc' && err instanceof ApiError && err.status === 403) {
          setSocForbidden(true);
          setSocEvents([]);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load audit logs');
        }
      } finally {
        setLoading(false);
      }
    },
    [plane, search, actionFilter, verdictFilter, socDisabledByConfig, roleDeniedSoc],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadLogs(false);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [loadLogs]);

  return (
    <div className="space-y-5" data-testid="audit-logs-page">
      {/* Split-Plane Switcher + Search/Filter Toolbar */}
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div
          role="tablist"
          aria-label="Observability split plane"
          className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
        >
          <button
            type="button"
            id="audit-plane-finops"
            data-testid="audit-plane-finops"
            role="tab"
            aria-selected={plane === 'finops'}
            onClick={() => setPlane('finops')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
              plane === 'finops'
                ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            FinOps Metadata Ledger (No Prompts)
          </button>
          <button
            type="button"
            id="audit-plane-soc"
            data-testid="audit-plane-soc"
            role="tab"
            aria-selected={plane === 'soc'}
            onClick={() => setPlane('soc')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
              plane === 'soc'
                ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            <Lock className="h-3 w-3 text-status-alert" />
            SOC Prompt Audit (CMEK Restricted)
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
            <input
              id="audit-search-input"
              data-testid="audit-search-input"
              type="text"
              placeholder={
                plane === 'finops'
                  ? 'Filter user, model, request ID…'
                  : 'Filter user, finding, prompt…'
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ledger-input py-1.5 pl-8.5 text-xs"
            />
          </div>

          {plane === 'finops' ? (
            <select
              id="audit-action-filter"
              aria-label="Filter by budget action"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value as '' | BudgetDecision)}
              className="ledger-input w-40 py-1.5 text-xs"
            >
              <option value="">All Decisions</option>
              <option value="ALLOW">ALLOW</option>
              <option value="DOWNGRADE">DOWNGRADE</option>
              <option value="BLOCK">BLOCK 429</option>
            </select>
          ) : (
            <select
              id="audit-verdict-filter"
              aria-label="Filter by Model Armor verdict"
              value={verdictFilter}
              onChange={(e) => setVerdictFilter(e.target.value as '' | ModelArmorVerdict)}
              className="ledger-input w-40 py-1.5 text-xs"
            >
              <option value="">All Verdicts</option>
              <option value="MASKED">SDP MASKED</option>
              <option value="BLOCKED">BLOCKED</option>
              <option value="PASS">PASS</option>
            </select>
          )}

          <button
            type="button"
            id="audit-refresh-btn"
            onClick={() => void loadLogs(false)}
            className="ledger-btn-secondary py-1.5"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Separation-of-Duties Context Strip */}
      {plane === 'finops' ? (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-surface-subtle/60 px-4 py-2.5 text-xs text-ink-secondary">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-4 w-4 shrink-0 text-accent" />
            <span>
              <strong className="font-semibold text-ink-primary">Plane A (BigQuery ag_finops):</strong>{' '}
              Strictly metadata-only telemetry. Zero prompt or response payloads are stored or
              exposed to FinOps or Engineering Managers.
            </span>
          </div>
          <div className="flex items-center gap-1.5" data-testid="audit-telemetry-source-badge">
            <Database className="h-3.5 w-3.5 text-accent" />
            <StatusTag
              label={isBigQueryLive ? 'Live BigQuery' : 'SQL Ledger'}
              tone={isBigQueryLive ? 'healthy' : 'neutral'}
              mono
            />
          </div>
        </div>
      ) : (
        <div
          data-testid="soc-separation-notice"
          className="flex flex-wrap items-start justify-between gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-4 py-3 text-xs text-ink-primary"
        >
          <div className="flex items-start gap-2.5">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" />
            <div>
              <p className="font-semibold text-status-alert">
                Plane B (BigQuery ag_audit_prompts) — InfoSec Separation-of-Duties Restricted View
              </p>
              <p className="mt-0.5 text-ink-secondary">
                Encrypted at rest with Cloud KMS CMEK (90-day rotation &amp; table TTL). Inline Google
                Cloud Model Armor SDP redacts detected secrets and PII tokens prior to write. Every
                read is logged to Cloud Audit Logs.
              </p>
            </div>
          </div>
          {isBigQueryLive ? (
            <StatusTag label="Live BigQuery" tone="healthy" mono />
          ) : null}
        </div>
      )}

      {/* Main Ledger View */}
      {error ? (
        <ErrorBanner message={error} onRetry={() => void loadLogs(false)} />
      ) : loading ? (
        <LoadingLedger rows={7} />
      ) : plane === 'finops' ? (
        <section className="ledger-surface overflow-hidden" data-testid="finops-events-table">
          {finopsEvents.length === 0 ? (
            <EmptyState
              title="No FinOps metadata events match"
              description={
                simulatorEnabled
                  ? 'Clear search filters or send a live request in the Simulator.'
                  : 'Clear search filters or send your first gateway request via Antigravity CLI.'
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <th className="ledger-th px-2.5">Timestamp</th>
                    <th className="ledger-th px-2.5">User</th>
                    <th className="ledger-th px-2.5">BU / Team</th>
                    <th className="ledger-th px-2.5">Requested → Served</th>
                    <th className="ledger-th px-2.5">Action</th>
                    <th className="ledger-th px-2.5 text-right">Tokens / Cached</th>
                    <th className="ledger-th px-2.5 text-right">USD</th>
                    <th className="ledger-th px-2.5 text-right">Latency</th>
                    <th className="ledger-th px-2.5 text-right">Trace</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {finopsEvents.map((ev) => (
                    <tr
                      key={ev.eventId}
                      data-testid={`finops-row-${ev.eventId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-2.5 py-2.5 font-mono-tabular text-[11px] text-ink-muted whitespace-nowrap">
                        {formatDateTime(ev.eventTs)}
                      </td>
                      <td className="max-w-[210px] px-2.5 py-2.5">
                        <p className="truncate font-mono-tabular text-[11.5px] font-medium text-ink-primary">
                          {ev.userEmail}
                        </p>
                        <p className="font-mono-tabular text-[10.5px] text-ink-muted">
                          {ev.clientSurface} · HTTP {ev.httpStatus}
                        </p>
                      </td>
                      <td className="px-2.5 py-2.5 font-mono-tabular text-[11px] whitespace-nowrap">
                        <p className="text-ink-primary">{ev.buId}</p>
                        <p className="text-[10.5px] text-ink-muted">{ev.teamId}</p>
                      </td>
                      <td className="px-2.5 py-2.5 font-mono-tabular text-[11.5px] whitespace-nowrap">
                        {ev.wasDowngraded ? (
                          <div className="flex flex-col leading-tight">
                            <span className="text-[10.5px] text-ink-muted line-through">
                              {ev.requestedModel}
                            </span>
                            <span className="mt-0.5 inline-flex items-center gap-1">
                              <span className="text-status-downgraded">→</span>
                              <strong className="text-ink-primary">{ev.servedModel}</strong>
                            </span>
                          </div>
                        ) : (
                          <span className="text-ink-primary">{ev.servedModel}</span>
                        )}
                      </td>
                      <td className="px-2.5 py-2.5 whitespace-nowrap">
                        <BudgetDecisionTag decision={ev.budgetAction} />
                      </td>
                      <td className="px-2.5 py-2.5 text-right font-mono-tabular text-[11px] whitespace-nowrap">
                        <div className="text-ink-primary">
                          {formatTokens(ev.inputTokens + ev.outputTokens)}
                        </div>
                        {ev.cachedInputTokens > 0 ? (
                          <div className="text-[10px] text-status-healthy">
                            {formatTokens(ev.cachedInputTokens)} cache
                          </div>
                        ) : null}
                      </td>
                      <td className="px-2.5 py-2.5 text-right font-mono-tabular font-semibold text-ink-primary whitespace-nowrap">
                        {formatCurrency(ev.estimatedUsd, 4)}
                      </td>
                      <td className="px-2.5 py-2.5 text-right font-mono-tabular text-ink-secondary whitespace-nowrap">
                        {formatLatency(ev.latencyMs)}
                      </td>
                      <td className="px-2.5 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          id={`view-trace-${ev.eventId}`}
                          data-testid={`view-trace-${ev.eventId}`}
                          onClick={() => setSelectedTraceId(ev.traceId)}
                          className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2 py-1 font-mono-tabular text-[11px] font-medium text-accent transition-colors hover:border-accent hover:bg-accent-subtle"
                        >
                          <Activity className="h-3 w-3" />
                          Trace
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        /* Plane B: SOC Redacted Prompt Inspection Cards */
        <section className="space-y-3" data-testid="soc-audit-list">
          {socDisabledByConfig ? (
            <div
              data-testid="soc-viewer-disabled"
              className="ledger-surface flex items-start gap-3.5 p-6"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle text-ink-secondary">
                <ShieldOff className="h-4 w-4" />
              </span>
              <div>
                <h3 className="text-sm font-semibold text-ink-primary">
                  SOC Prompt Audit Viewer Disabled
                </h3>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-ink-secondary">
                  Plane B BigQuery SOC prompt viewing is disabled in this environment
                  (<code className="font-mono-tabular">socViewerEnabled=false</code>). Only Plane A
                  metadata-only FinOps telemetry is queried by the Control Plane.
                </p>
              </div>
            </div>
          ) : socForbidden ? (
            <div
              data-testid="soc-viewer-forbidden"
              className="ledger-surface flex items-start gap-3.5 border-status-alert-border bg-status-alert-bg/40 p-6"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-status-alert-border bg-surface text-status-alert">
                <Lock className="h-4 w-4" />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-ink-primary">
                    Restricted InfoSec Access (HTTP 403)
                  </h3>
                  <StatusTag label="ORG / BU ADMIN ONLY" tone="alert" mono />
                </div>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-ink-secondary">
                  Separation-of-duties policy restricts Plane B redacted prompt audit records to{' '}
                  <code className="font-mono-tabular">org_admin</code> and{' '}
                  <code className="font-mono-tabular">bu_admin</code> accounts. Switch back to the
                  Plane A FinOps Metadata Ledger to inspect spend, model mix, and token metrics.
                </p>
              </div>
            </div>
          ) : socEvents.length === 0 ? (
            <div className="ledger-surface">
              <EmptyState
                title="No SOC audit records match"
                description={
                  simulatorEnabled
                    ? 'Run the PII / Secret DLP Test preset in the Live Simulator to generate a masked Model Armor SDP record.'
                    : 'Model Armor SDP audit entries will appear here automatically once live traffic passes through the gateway.'
                }
              />
            </div>
          ) : (
            socEvents.map((item) => {
              const isOpen = !!expandedSocIds[item.auditId];
              return (
                <article
                  key={item.auditId}
                  data-testid={`soc-card-${item.auditId}`}
                  className="ledger-surface overflow-hidden"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface-hover">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSocIds((prev) => ({
                          ...prev,
                          [item.auditId]: !prev[item.auditId],
                        }))
                      }
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-ink-muted" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-ink-muted" />
                      )}
                      <ModelArmorVerdictTag verdict={item.modelArmorVerdict} />
                      <span className="truncate font-mono-tabular text-xs font-semibold text-ink-primary">
                        {item.userEmail}
                      </span>
                      <span className="hidden font-mono-tabular text-[11px] text-ink-muted sm:inline">
                        {item.servedModel}
                      </span>
                      <div className="flex flex-wrap gap-1">
                        {item.detectedFindings.map((finding) => (
                          <StatusTag key={finding} label={finding} tone="alert" mono />
                        ))}
                      </div>
                    </button>

                    <div className="flex items-center gap-3">
                      <span className="font-mono-tabular text-[11px] text-ink-muted">
                        {formatDateTime(item.eventTs)}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedTraceId(item.traceId)}
                        className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2 py-1 font-mono-tabular text-[11px] font-medium text-accent hover:border-accent"
                      >
                        <Activity className="h-3 w-3" />
                        Trace
                      </button>
                    </div>
                  </div>

                  {isOpen ? (
                    <div className="grid grid-cols-1 gap-4 border-t border-border bg-[#FCFBF9] p-4 lg:grid-cols-2">
                      <div>
                        <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                          Redacted Prompt Payload (SDP Sanitized)
                        </p>
                        <div className="max-h-56 overflow-auto rounded-md border border-border bg-surface p-3 font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary whitespace-pre-wrap">
                          <HighlightedRedactedText text={item.redactedPromptJson} />
                        </div>
                      </div>
                      <div>
                        <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                          Redacted Model Response
                        </p>
                        <div className="max-h-56 overflow-auto rounded-md border border-border bg-surface p-3 font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary whitespace-pre-wrap">
                          <HighlightedRedactedText text={item.redactedResponseText} />
                        </div>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })
          )}
        </section>
      )}

      <TraceWaterfallDrawer
        traceId={selectedTraceId}
        onClose={() => setSelectedTraceId(null)}
      />
    </div>
  );
}
