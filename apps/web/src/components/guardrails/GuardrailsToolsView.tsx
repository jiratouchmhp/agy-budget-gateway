import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OrgNode, ToolDeepDiveDiagnosticsResponse } from '@agy/shared';
import { ArrowRight, Gauge, ShieldBan, Wrench } from 'lucide-react';
import { upsertBudgetPolicy } from '../../api/client';
import { getToolDeepDiveDiagnostics } from '../../api/deepDive';
import { Link } from '../../router';
import { useSession } from '../../session';
import { ChipListInput, parseNames } from '../budgets/policy/ChipListInput';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { formatCount } from '../viz';
import { summarizeDeniedTools } from './GuardrailEfficacyCard';
import { SaveBar } from './SettingRow';

interface ToolLimitsDraft {
  allowedMcpServers: string[];
  blockedMcpServers: string[];
  blockedTools: string[];
  maxToolSchemaEstTokens: string;
  maxInputTokensPerRequest: string;
  maxCostUsdPerRequest: string;
  rpmLimit: string;
  tpmLimit: string;
  maxParallelRequests: string;
}

const numText = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));

function draftFromOrg(org: OrgNode): ToolLimitsDraft {
  const p = org.policy;
  return {
    allowedMcpServers: p.allowedMcpServers ?? [],
    blockedMcpServers: p.blockedMcpServers ?? [],
    blockedTools: p.blockedTools ?? [],
    maxToolSchemaEstTokens: numText(p.maxToolSchemaEstTokens),
    maxInputTokensPerRequest: numText(p.maxInputTokensPerRequest),
    maxCostUsdPerRequest: numText(p.maxCostUsdPerRequest),
    rpmLimit: numText(p.rpmLimit),
    tpmLimit: numText(p.tpmLimit),
    maxParallelRequests: numText(p.maxParallelRequests),
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function parseOptionalInt(raw: string, label: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be a whole number between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}.`);
  }
  return n;
}

function parseOptionalUsd(raw: string, label: string, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > max) {
    throw new Error(`${label} must be between $0 and $${max.toLocaleString('en-US')}.`);
  }
  return n;
}

function ReadOnlyChips({ items, emptyLabel, tone = 'plain' }: { items: readonly string[]; emptyLabel: string; tone?: 'plain' | 'bad' }) {
  if (items.length === 0) return <p className="text-small text-muted">{emptyLabel}</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item) => (
        <Chip key={item} tone={tone}>
          {item}
        </Chip>
      ))}
    </div>
  );
}

/** Organization default MCP/tool restrictions and rate limits, paired with 30-day blocked tool telemetry. */
export function GuardrailsToolsView({
  org,
  canEdit,
}: {
  org: OrgNode | null;
  canEdit: boolean;
}) {
  const { can, capabilities, role, reloadTree } = useSession();
  const { pushToast } = useToast();
  const canViewTools =
    role !== 'developer' &&
    (can.canViewFinopsAndToolAudit || (!role && capabilities.authMode === 'dev_open'));

  const saved = useMemo(() => (org ? draftFromOrg(org) : null), [org]);
  const [draft, setDraft] = useState<ToolLimitsDraft | null>(saved);
  const [allowedMcpDraft, setAllowedMcpDraft] = useState('');
  const [blockedMcpDraft, setBlockedMcpDraft] = useState('');
  const [blockedToolsDraft, setBlockedToolsDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const [toolsData, setToolsData] = useState<ToolDeepDiveDiagnosticsResponse | null>(null);
  const [toolsLoading, setToolsLoading] = useState(true);
  const [toolsError, setToolsError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(saved);
    setAllowedMcpDraft('');
    setBlockedMcpDraft('');
    setBlockedToolsDraft('');
  }, [saved]);

  const loadTools = useCallback(
    async (signal?: AbortSignal) => {
      if (!canViewTools) {
        setToolsLoading(false);
        return;
      }
      setToolsLoading(true);
      setToolsError(null);
      try {
        const res = await getToolDeepDiveDiagnostics({ range: '30d' }, { signal });
        if (!signal?.aborted) setToolsData(res);
      } catch (err) {
        if (!signal?.aborted) {
          setToolsError(err instanceof Error ? err.message : 'Could not load tool denial telemetry.');
        }
      } finally {
        if (!signal?.aborted) setToolsLoading(false);
      }
    },
    [canViewTools],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadTools(controller.signal);
    return () => controller.abort();
  }, [loadTools]);

  const denied = useMemo(() => summarizeDeniedTools(toolsData), [toolsData]);

  const dirty = useMemo(() => {
    if (!saved || !draft) return false;
    return (
      !sameList(draft.allowedMcpServers, saved.allowedMcpServers) ||
      !sameList(draft.blockedMcpServers, saved.blockedMcpServers) ||
      !sameList(draft.blockedTools, saved.blockedTools) ||
      Boolean(allowedMcpDraft.trim() || blockedMcpDraft.trim() || blockedToolsDraft.trim()) ||
      draft.maxToolSchemaEstTokens !== saved.maxToolSchemaEstTokens ||
      draft.maxInputTokensPerRequest !== saved.maxInputTokensPerRequest ||
      draft.maxCostUsdPerRequest !== saved.maxCostUsdPerRequest ||
      draft.rpmLimit !== saved.rpmLimit ||
      draft.tpmLimit !== saved.tpmLimit ||
      draft.maxParallelRequests !== saved.maxParallelRequests
    );
  }, [saved, draft, allowedMcpDraft, blockedMcpDraft, blockedToolsDraft]);

  const discard = () => {
    setDraft(saved);
    setAllowedMcpDraft('');
    setBlockedMcpDraft('');
    setBlockedToolsDraft('');
  };

  async function save() {
    if (!org || !draft || !canEdit) return;
    const p = org.policy;
    const finalAllowedMcp = Array.from(
      new Set([...draft.allowedMcpServers, ...parseNames(allowedMcpDraft)]),
    );
    const finalBlockedMcp = Array.from(
      new Set([...draft.blockedMcpServers, ...parseNames(blockedMcpDraft)]),
    );
    const finalBlockedTools = Array.from(
      new Set([...draft.blockedTools, ...parseNames(blockedToolsDraft)]),
    );

    let maxToolSchemaEstTokens: number | null;
    let maxInputTokensPerRequest: number | null;
    let maxCostUsdPerRequest: number | null;
    let rpmLimit: number | null;
    let tpmLimit: number | null;
    let maxParallelRequests: number | null;

    try {
      maxToolSchemaEstTokens = parseOptionalInt(draft.maxToolSchemaEstTokens, 'Max tool schema tokens', 0, 10_000_000);
      maxInputTokensPerRequest = parseOptionalInt(draft.maxInputTokensPerRequest, 'Max prompt tokens', 0, 10_000_000);
      maxCostUsdPerRequest = parseOptionalUsd(draft.maxCostUsdPerRequest, 'Max cost per request', 100_000);
      rpmLimit = parseOptionalInt(draft.rpmLimit, 'Requests per minute', 1, 1_000_000);
      tpmLimit = parseOptionalInt(draft.tpmLimit, 'Tokens per minute', 1_000, 1_000_000_000);
      maxParallelRequests = parseOptionalInt(draft.maxParallelRequests, 'Concurrent requests', 1, 10_000);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Invalid guardrail limit',
        description: err instanceof Error ? err.message : 'Check the values and try again.',
      });
      return;
    }

    setSaving(true);
    try {
      await upsertBudgetPolicy('org', org.orgId, {
        monthlyUsdLimit: p.monthlyUsdLimit,
        monthlyUncapped: p.monthlyUncapped,
        dailyUsdLimit: p.dailyUsdLimit,
        alertPct1: p.alertPct1,
        alertPct2: p.alertPct2,
        downgradePct: p.downgradePct,
        hardStopPct: p.hardStopPct,
        downgradeMap: p.downgradeMap,
        resetTimezone: p.resetTimezone,
        allowedModelIds: p.allowedModelIds,
        enforcementMode: p.enforcementMode,
        defaultMemberDailyUsdLimit: p.defaultMemberDailyUsdLimit,
        defaultMemberMonthlyUsdLimit: p.defaultMemberMonthlyUsdLimit,
        defaultMemberMonthlyUncapped: p.defaultMemberMonthlyUncapped,
        allowedMcpServers: finalAllowedMcp.length > 0 ? finalAllowedMcp : null,
        blockedMcpServers: finalBlockedMcp.length > 0 ? finalBlockedMcp : null,
        blockedTools: finalBlockedTools.length > 0 ? finalBlockedTools : null,
        maxToolSchemaEstTokens,
        maxInputTokensPerRequest,
        maxCostUsdPerRequest,
        rpmLimit,
        tpmLimit,
        maxParallelRequests,
      });
      setAllowedMcpDraft('');
      setBlockedMcpDraft('');
      setBlockedToolsDraft('');
      await reloadTree();
      pushToast({
        variant: 'success',
        title: 'Tool and rate limits saved',
        description: 'Organization defaults update across the gateway within 15 seconds.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save tool and rate limits',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setSaving(false);
    }
  }

  const activeNumericCount = draft
    ? [
        draft.maxToolSchemaEstTokens,
        draft.maxInputTokensPerRequest,
        draft.maxCostUsdPerRequest,
        draft.rpmLimit,
        draft.tpmLimit,
        draft.maxParallelRequests,
      ].filter((v) => v.trim() !== '').length
    : 0;

  if (!org || !draft) {
    return (
      <Card>
        <EmptyArt
          scene="list"
          title="No organization policy available"
          detail="Organization tool and rate-limit defaults appear here once setup completes."
        />
      </Card>
    );
  }

  return (
    <div className="space-y-[18px]" data-testid="guardrails-tools-view">
      <Grid>
        <Card
          span={7}
          wide
          icon={Wrench}
          tone="blue"
          title="Tool, MCP & rate-limit defaults"
          finding={`Applies to **${org.name}** by default.`}
          info="Restrict MCP servers, block high-risk tools, and cap single-request size, cost, or burst rates across the organization."
          testId="guardrails-org-tool-policy-card"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip tone={draft.blockedMcpServers.length + draft.blockedTools.length > 0 ? 'hot' : 'plain'}>
                {draft.blockedMcpServers.length + draft.blockedTools.length} blocked rules
              </Chip>
              <Chip tone={activeNumericCount > 0 ? 'blue' : 'plain'}>
                {activeNumericCount} active {activeNumericCount === 1 ? 'limit' : 'limits'}
              </Chip>
            </div>
          }
        >
          <div className="space-y-6">
            {/* MCP & Tool Allow/Block Controls */}
            <section className="space-y-3.5" data-testid="guardrails-mcp-controls">
              <h3 className="text-small font-semibold text-ink">MCP servers &amp; tool controls</h3>
              {canEdit ? (
                <div className="space-y-3.5">
                  <ChipListInput
                    id="org-allowed-mcp-servers"
                    label="Allowed MCP servers (optional)"
                    placeholder="e.g. github, jira, bigquery"
                    hint="Leave blank to allow any MCP server not listed as blocked."
                    items={draft.allowedMcpServers}
                    draft={allowedMcpDraft}
                    onDraftChange={setAllowedMcpDraft}
                    onItemsChange={(next) => setDraft((prev) => (prev ? { ...prev, allowedMcpServers: next } : prev))}
                  />
                  <ChipListInput
                    id="org-blocked-mcp-servers"
                    label="Blocked MCP servers"
                    placeholder="e.g. shell-exec, prod-sql-mcp"
                    hint="Blocked servers always override allowlists across every unit and team."
                    items={draft.blockedMcpServers}
                    draft={blockedMcpDraft}
                    onDraftChange={setBlockedMcpDraft}
                    onItemsChange={(next) => setDraft((prev) => (prev ? { ...prev, blockedMcpServers: next } : prev))}
                    tone="blocked"
                  />
                  <ChipListInput
                    id="org-blocked-tools"
                    label="Blocked tool names"
                    placeholder="e.g. run_command, delete_database"
                    hint="Requests attempting to invoke these tools are rejected at the gateway."
                    items={draft.blockedTools}
                    draft={blockedToolsDraft}
                    onDraftChange={setBlockedToolsDraft}
                    onItemsChange={(next) => setDraft((prev) => (prev ? { ...prev, blockedTools: next } : prev))}
                    tone="blocked"
                  />
                </div>
              ) : (
                <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-xl border border-line bg-paper/60 p-3">
                    <dt className="mb-1.5 text-caption font-medium text-muted">Allowed MCP servers</dt>
                    <dd>
                      <ReadOnlyChips items={draft.allowedMcpServers} emptyLabel="All non-blocked servers" />
                    </dd>
                  </div>
                  <div className="rounded-xl border border-line bg-paper/60 p-3">
                    <dt className="mb-1.5 text-caption font-medium text-muted">Blocked MCP servers</dt>
                    <dd>
                      <ReadOnlyChips items={draft.blockedMcpServers} emptyLabel="None blocked" tone="bad" />
                    </dd>
                  </div>
                  <div className="rounded-xl border border-line bg-paper/60 p-3">
                    <dt className="mb-1.5 text-caption font-medium text-muted">Blocked tool names</dt>
                    <dd>
                      <ReadOnlyChips items={draft.blockedTools} emptyLabel="None blocked" tone="bad" />
                    </dd>
                  </div>
                </dl>
              )}
            </section>

            {/* Single-request size & cost limits */}
            <section className="space-y-3 border-t border-line pt-5" data-testid="guardrails-request-caps">
              <div>
                <h3 className="text-small font-semibold text-ink">Single-request safety caps</h3>
                <p className="mt-0.5 text-caption text-muted">
                  Prevent runaway context windows, oversized tool schemas, or expensive single calls.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="org-max-tool-schema-tokens" className="ledger-label">
                    Max tool schema tokens
                  </label>
                  <input
                    id="org-max-tool-schema-tokens"
                    data-testid="org-max-tool-schema-tokens"
                    type="number"
                    min="0"
                    max="10000000"
                    step="500"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.maxToolSchemaEstTokens}
                    onChange={(e) =>
                      setDraft((prev) => (prev ? { ...prev, maxToolSchemaEstTokens: e.target.value } : prev))
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="org-max-prompt-tokens" className="ledger-label">
                    Max prompt tokens
                  </label>
                  <input
                    id="org-max-prompt-tokens"
                    data-testid="org-max-prompt-tokens"
                    type="number"
                    min="0"
                    max="10000000"
                    step="1000"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.maxInputTokensPerRequest}
                    onChange={(e) =>
                      setDraft((prev) => (prev ? { ...prev, maxInputTokensPerRequest: e.target.value } : prev))
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="org-max-single-request-usd" className="ledger-label">
                    Max cost / request (USD)
                  </label>
                  <input
                    id="org-max-single-request-usd"
                    data-testid="org-max-single-request-usd"
                    type="number"
                    min="0"
                    max="100000"
                    step="0.05"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.maxCostUsdPerRequest}
                    onChange={(e) =>
                      setDraft((prev) => (prev ? { ...prev, maxCostUsdPerRequest: e.target.value } : prev))
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
            </section>

            {/* Burst & concurrency rate limits */}
            <section className="space-y-3 border-t border-line pt-5" data-testid="guardrails-rate-limits">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="flex items-center gap-1.5 text-small font-semibold text-ink">
                    <Gauge className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    Burst &amp; concurrency limits
                  </h3>
                  <p className="mt-0.5 text-caption text-muted">
                    Leave blank for no organization-level burst limit.
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="org-rpm-limit" className="ledger-label">
                    Requests / min
                  </label>
                  <input
                    id="org-rpm-limit"
                    data-testid="org-rpm-limit"
                    type="number"
                    min="1"
                    step="1"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.rpmLimit}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, rpmLimit: e.target.value } : prev))}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="org-tpm-limit" className="ledger-label">
                    Tokens / min
                  </label>
                  <input
                    id="org-tpm-limit"
                    data-testid="org-tpm-limit"
                    type="number"
                    min="1000"
                    step="1000"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.tpmLimit}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, tpmLimit: e.target.value } : prev))}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="org-max-parallel" className="ledger-label">
                    Concurrent requests
                  </label>
                  <input
                    id="org-max-parallel"
                    data-testid="org-max-parallel"
                    type="number"
                    min="1"
                    step="1"
                    disabled={!canEdit}
                    placeholder="No limit"
                    value={draft.maxParallelRequests}
                    onChange={(e) =>
                      setDraft((prev) => (prev ? { ...prev, maxParallelRequests: e.target.value } : prev))
                    }
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
            </section>

            <p className="border-t border-line pt-3 text-caption text-muted">
              Per-unit, team, or user overrides can be configured in{' '}
              <Link to={{ page: 'budgets' }} className={linkClass}>
                Budgets
              </Link>
              .
            </p>
          </div>

          <SaveBar
            dirty={canEdit && dirty}
            saving={saving}
            label="Save tool & rate limits"
            onSave={() => void save()}
            onDiscard={discard}
          />
        </Card>

        {/* Live 30-day blocked & denied tools enforcement telemetry */}
        <Card
          span={5}
          wide
          icon={ShieldBan}
          tone={denied.deniedToolCalls > 0 ? 'hot' : 'good'}
          title="Blocked & denied tools"
          finding={
            toolsLoading && !toolsData
              ? null
              : denied.deniedToolCalls > 0
                ? `**${formatCount(denied.deniedToolCalls)}** tool ${denied.deniedToolCalls === 1 ? 'call' : 'calls'} blocked by policy in the last 30 days.`
                : 'No tool or MCP calls were blocked by policy in the last 30 days.'
          }
          info="Counts tool and MCP server invocations rejected by policy over the last 30 days."
          testId="efficacy-denied-tools-breakdown"
          action={<Chip tone="plain">Last 30 days</Chip>}
        >
          {toolsError && !toolsData ? (
            <LoadError what="Blocked tools" detail={toolsError} onRetry={() => void loadTools()} />
          ) : toolsLoading && !toolsData ? (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2.5">
                <Skeleton className="h-[68px] rounded-xl" />
                <Skeleton className="h-[68px] rounded-xl" />
                <Skeleton className="h-[68px] rounded-xl" />
              </div>
              <Skeleton className="h-[220px] rounded-xl" />
            </div>
          ) : !canViewTools ? (
            <p className="text-small text-muted">Tool diagnostics are hidden for this role.</p>
          ) : (
            <div className="flex flex-1 flex-col justify-between gap-4">
              <div className="space-y-4">
                <dl className="grid grid-cols-3 gap-2.5">
                  <div className="rounded-xl border border-line bg-paper/60 px-3 py-2.5">
                    <dt className="text-caption text-muted">Blocked calls</dt>
                    <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {formatCount(denied.deniedToolCalls)}
                    </dd>
                  </div>
                  <div className="rounded-xl border border-line bg-paper/60 px-3 py-2.5">
                    <dt className="text-caption text-muted">Denied MCP</dt>
                    <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {formatCount(denied.deniedMcpCalls)}
                    </dd>
                  </div>
                  <div className="rounded-xl border border-line bg-paper/60 px-3 py-2.5">
                    <dt className="text-caption text-muted">MCP servers</dt>
                    <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                      {formatCount(denied.deniedMcpServers)}
                    </dd>
                  </div>
                </dl>

                {denied.topDeniedItems.length === 0 ? (
                  <div className="rounded-xl border border-line bg-paper/40 py-6">
                    <EmptyArt
                      size="sm"
                      scene="done"
                      title="No blocked tool calls"
                      detail={
                        denied.errorToolCalls > 0
                          ? `${formatCount(denied.errorToolCalls)} runtime tool errors occurred outside policy blocks.`
                          : 'All tool and MCP invocations stayed within policy.'
                      }
                    />
                  </div>
                ) : (
                  <div className="space-y-2">
                    <p className="text-caption font-medium text-muted">Top blocked tools &amp; MCP servers</p>
                    <BarList
                      label="Blocked and denied tool calls"
                      items={denied.topDeniedItems.map((item) => ({
                        id: item.id,
                        label: item.label,
                        value: item.count,
                        display: formatCount(item.count),
                        right: `${item.users} ${item.users === 1 ? 'user' : 'users'}`,
                        color: item.isMcp ? 'var(--bad-fill)' : 'var(--hot-fill)',
                      }))}
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-small">
                <span className="text-caption text-muted">
                  {formatCount(denied.errorToolCalls)} non-policy tool errors
                </span>
                <Link
                  to={{ page: 'costs', view: 'tools' }}
                  className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap`}
                >
                  Inspect tool &amp; MCP logs
                  <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </div>
          )}
        </Card>
      </Grid>
    </div>
  );
}
