import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DeepDiveGovernanceResponse,
  DeepDiveReliabilityResponse,
  FindingSeries,
  ToolDeepDiveDiagnosticsResponse,
} from '@agy/shared';
import { ArrowRightLeft, Gauge, OctagonX, ShieldCheck, Wrench } from 'lucide-react';
import {
  getDeepDiveGovernance,
  getDeepDiveReliability,
  getToolDeepDiveDiagnostics,
} from '../../api/deepDive';
import { getSeries } from '../../api/series';
import { useSession } from '../../session';
import { formatDisplayCurrency, formatScopeLabel } from '../../utils/format';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { ColumnChart, formatCount } from '../viz';

export type GuardrailEfficacyMode = 'all' | 'budget' | 'safety';

export interface ScopeActionMatrix {
  scopes: string[];
  labels: string[];
  allowed: number[];
  downgraded: number[];
  blocked: number[];
  totalEnforced: number;
}

export interface DeniedToolsSummary {
  deniedToolCalls: number;
  errorToolCalls: number;
  deniedMcpCalls: number;
  deniedMcpServers: number;
  topDeniedItems: Array<{
    id: string;
    label: string;
    count: number;
    users: number;
    isMcp: boolean;
  }>;
}

export interface ModelArmorEfficacySummary {
  maskedCount: number;
  blockedCount: number;
  passedCount: number;
  totalChecked: number;
  caughtPct: number;
}

const SCOPE_ORDER = ['user_daily', 'user_monthly', 'team_monthly', 'bu_monthly', 'org_monthly'];

/** Normalizes `triggered_scope × budget_action` rows into aligned stacked column arrays. */
export function buildScopeActionMatrix(
  rows: DeepDiveGovernanceResponse['scopeActions'],
): ScopeActionMatrix {
  const byScope = new Map<string, { allow: number; downgrade: number; block: number }>();
  for (const row of rows) {
    const scope = (row.triggeredScope || 'none').trim() || 'none';
    if (scope === 'none' && row.budgetAction === 'ALLOW') continue;
    const entry = byScope.get(scope) ?? { allow: 0, downgrade: 0, block: 0 };
    if (row.budgetAction === 'DOWNGRADE') entry.downgrade += row.requestCount;
    else if (row.budgetAction === 'BLOCK') entry.block += row.requestCount;
    else entry.allow += row.requestCount;
    byScope.set(scope, entry);
  }

  const scopes = [...byScope.keys()].sort((a, b) => {
    const ia = SCOPE_ORDER.indexOf(a);
    const ib = SCOPE_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) {
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    }
    const ta = byScope.get(a)!;
    const tb = byScope.get(b)!;
    return tb.allow + tb.downgrade + tb.block - (ta.allow + ta.downgrade + ta.block);
  });

  const labels = scopes.map((s) => (s === 'none' ? 'Unattributed' : formatScopeLabel(s)));
  const allowed = scopes.map((s) => byScope.get(s)!.allow);
  const downgraded = scopes.map((s) => byScope.get(s)!.downgrade);
  const blocked = scopes.map((s) => byScope.get(s)!.block);
  const totalEnforced = scopes.reduce((sum, _, i) => sum + allowed[i] + downgraded[i] + blocked[i], 0);

  return { scopes, labels, allowed, downgraded, blocked, totalEnforced };
}

/** Extracts blocked/denied tool and MCP server metrics from tool deep-dive diagnostics. */
export function summarizeDeniedTools(
  tools: ToolDeepDiveDiagnosticsResponse | null,
): DeniedToolsSummary {
  if (!tools) {
    return {
      deniedToolCalls: 0,
      errorToolCalls: 0,
      deniedMcpCalls: 0,
      deniedMcpServers: 0,
      topDeniedItems: [],
    };
  }

  let deniedToolCalls = 0;
  let errorToolCalls = 0;
  let deniedMcpCalls = 0;
  const deniedServers = new Set<string>();
  const itemCounts = new Map<string, { label: string; count: number; users: number; isMcp: boolean }>();

  for (const row of tools.toolErrorCodes) {
    const isPolicyDenied =
      row.status === 'DENIED' ||
      /DENIED|BLOCKED|POLICY|FORBIDDEN|DISALLOWED/i.test(row.errorCode);
    if (isPolicyDenied) {
      deniedToolCalls += row.count;
      const mcp = row.mcpServer?.trim() || null;
      if (mcp) {
        deniedMcpCalls += row.count;
        deniedServers.add(mcp);
      }
      const key = mcp ? `mcp:${mcp}:${row.toolName}` : `tool:${row.toolName}`;
      const label = mcp ? `${mcp} · ${row.toolName}` : row.toolName;
      const existing = itemCounts.get(key);
      if (existing) {
        existing.count += row.count;
        existing.users = Math.max(existing.users, row.uniqueUsers);
      } else {
        itemCounts.set(key, { label, count: row.count, users: row.uniqueUsers, isMcp: Boolean(mcp) });
      }
    } else if (row.status === 'ERROR') {
      errorToolCalls += row.count;
    }
  }

  const topDeniedItems = [...itemCounts.entries()]
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 5);

  return {
    deniedToolCalls,
    errorToolCalls,
    deniedMcpCalls,
    deniedMcpServers: deniedServers.size,
    topDeniedItems,
  };
}

/** Summarizes Model Armor 30-day Mask vs Block vs Pass efficacy. */
export function summarizeModelArmorEfficacy(
  findings: FindingSeries | null,
  totalRequests: number,
): ModelArmorEfficacySummary {
  const maskedCount = findings?.hiddenCount ?? 0;
  const blockedCount = findings?.blockedCount ?? 0;
  const totalChecked = Math.max(totalRequests, maskedCount + blockedCount);
  const passedCount = Math.max(0, totalChecked - maskedCount - blockedCount);
  const caughtPct = totalChecked > 0 ? Number((((maskedCount + blockedCount) / totalChecked) * 100).toFixed(2)) : 0;
  return { maskedCount, blockedCount, passedCount, totalChecked, caughtPct };
}

/** Builds the headline finding sentence for the Guardrail Efficacy Card. */
export function describeGuardrailEfficacy(
  gov: DeepDiveGovernanceResponse,
  deniedTools: DeniedToolsSummary,
): string {
  const { downgradeCount, blockCount, estimatedDowngradeSavingsUsd } = gov.summary;
  const interventions = downgradeCount + blockCount;
  if (interventions === 0 && deniedTools.deniedToolCalls === 0) {
    return 'No budget stops, downgrades, or tool blocks were triggered in the last 30 days.';
  }
  const parts: string[] = [];
  if (downgradeCount > 0) {
    const share = interventions > 0 ? Math.round((downgradeCount / interventions) * 100) : 100;
    const saved =
      estimatedDowngradeSavingsUsd > 0
        ? `, saving **${formatDisplayCurrency(estimatedDowngradeSavingsUsd)}**`
        : '';
    parts.push(
      `**${downgradeCount.toLocaleString('en-US')}** downgrades (${share}% of cap interventions) kept users working without a hard stop${saved}`,
    );
  } else if (blockCount > 0) {
    parts.push(`**${blockCount.toLocaleString('en-US')}** requests blocked at budget caps`);
  }
  if (deniedTools.deniedToolCalls > 0) {
    parts.push(
      `**${deniedTools.deniedToolCalls.toLocaleString('en-US')}** blocked tool ${deniedTools.deniedToolCalls === 1 ? 'call' : 'calls'}`,
    );
  }
  return `${parts.join('; ')}.`;
}

function describeBudgetEfficacy(gov: DeepDiveGovernanceResponse): string {
  const { downgradeCount, blockCount, estimatedDowngradeSavingsUsd } = gov.summary;
  const interventions = downgradeCount + blockCount;
  if (interventions === 0) {
    return 'No budget downgrades or hard stops were triggered in the last 30 days.';
  }
  if (downgradeCount > 0) {
    const share = Math.round((downgradeCount / interventions) * 100);
    const saved =
      estimatedDowngradeSavingsUsd > 0
        ? `, saving **${formatDisplayCurrency(estimatedDowngradeSavingsUsd)}**`
        : '';
    return `**${downgradeCount.toLocaleString('en-US')}** downgrades (${share}% of cap interventions) kept users working without a hard stop${saved}.`;
  }
  return `**${blockCount.toLocaleString('en-US')}** requests were blocked at configured budget caps in the last 30 days.`;
}

function describeSafetyEfficacy(armor: ModelArmorEfficacySummary, protectionOff: boolean): string {
  if (protectionOff) return 'Prompt protection is disabled; prompts are not screened before reaching models.';
  if (armor.totalChecked === 0) return 'No screened prompts recorded in the last 30 days.';
  const caught = armor.maskedCount + armor.blockedCount;
  if (caught === 0) {
    return `All **${formatCount(armor.totalChecked)}** screened prompts passed with zero blocks or masked items.`;
  }
  return `**${formatCount(caught)}** of **${formatCount(armor.totalChecked)}** prompts flagged (**${formatCount(armor.maskedCount)}** masked, **${formatCount(armor.blockedCount)}** blocked).`;
}

export function GuardrailEfficacyCard({
  protectionOff,
  refreshKey = 0,
  mode = 'all',
}: {
  protectionOff: boolean;
  refreshKey?: number;
  mode?: GuardrailEfficacyMode;
}) {
  const { can, capabilities, role } = useSession();
  const canViewGovernance =
    role !== 'developer' &&
    (can.canViewOrgAndFinops || (!role && capabilities.authMode === 'dev_open'));
  const canViewTools =
    mode === 'all' &&
    role !== 'developer' &&
    (can.canViewFinopsAndToolAudit || (!role && capabilities.authMode === 'dev_open'));
  const canViewFindings = mode !== 'budget' && can.canViewSocPromptAudit;

  const [gov, setGov] = useState<DeepDiveGovernanceResponse | null>(null);
  const [reliability, setReliability] = useState<DeepDiveReliabilityResponse | null>(null);
  const [tools, setTools] = useState<ToolDeepDiveDiagnosticsResponse | null>(null);
  const [findings, setFindings] = useState<FindingSeries | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!canViewGovernance && !canViewFindings) {
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [govRes, relRes, toolsRes, findingsRes] = await Promise.all([
          canViewGovernance
            ? getDeepDiveGovernance({ range: '30d' }, { signal }).catch((err) => {
                if (mode === 'safety') return null;
                throw err;
              })
            : Promise.resolve(null),
          mode === 'safety' && (canViewGovernance || canViewFindings)
            ? getDeepDiveReliability({ range: '30d' }, { signal }).catch(() => null)
            : Promise.resolve(null),
          canViewTools
            ? getToolDeepDiveDiagnostics({ range: '30d' }, { signal }).catch(() => null)
            : Promise.resolve(null),
          canViewFindings
            ? getSeries(['findings_by_day'], { range: '30d' }, signal)
                .then((res) => res.findingsByDay ?? null)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (signal?.aborted) return;
        setGov(govRes);
        setReliability(relRes);
        setTools(toolsRes);
        setFindings(findingsRes);
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load guardrail efficacy.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [canViewGovernance, canViewTools, canViewFindings, mode],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, refreshKey]);

  const matrix = useMemo(() => (gov ? buildScopeActionMatrix(gov.scopeActions) : null), [gov]);
  const deniedTools = useMemo(() => summarizeDeniedTools(tools), [tools]);
  const armor = useMemo(
    () => summarizeModelArmorEfficacy(findings, gov?.summary.totalRequests ?? 0),
    [gov, findings],
  );

  // Safety-only mode: clean 30-day Model Armor Verdicts SplitBar without duplicating the daily findings chart.
  if (mode === 'safety') {
    if (!canViewFindings) return null;
    return (
      <Card
        span={12}
        icon={ShieldCheck}
        tone={protectionOff ? 'bad' : armor.blockedCount > 0 ? 'warn' : 'good'}
        title="Model Armor verdicts"
        finding={!loading ? describeSafetyEfficacy(armor, protectionOff) : null}
        info="Share of screened prompts over the last 30 days that passed cleanly, had sensitive data masked, or were blocked before reaching a model."
        testId="efficacy-model-armor-breakdown"
        action={<Chip tone="plain">Last 30 days</Chip>}
      >
        {loading && !findings ? (
          <Skeleton className="h-[112px] rounded-xl" />
        ) : protectionOff ? (
          <p className="text-small text-muted">
            Prompt protection is disabled; prompts are not screened before reaching models.
          </p>
        ) : armor.totalChecked === 0 ? (
          <p className="text-small text-muted">
            No screened prompts recorded in the last 30 days.
          </p>
        ) : (
          <div className="space-y-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="flex flex-col justify-between rounded-xl border border-line bg-paper/60 px-3.5 py-2.5">
                <p className="text-caption text-muted">Prompts screened</p>
                <p className="mt-1 font-mono-tabular text-lead font-semibold text-secondary-ink">
                  {formatCount(armor.totalChecked)}
                </p>
              </div>
              <div className="flex flex-col justify-between rounded-xl border border-line bg-paper/60 px-3.5 py-2.5">
                <p className="text-caption text-muted">Sensitive data masked</p>
                <p className="mt-1 font-mono-tabular text-lead font-semibold text-secondary-ink">
                  {formatCount(armor.maskedCount)}
                </p>
              </div>
              <div className="flex flex-col justify-between rounded-xl border border-line bg-paper/60 px-3.5 py-2.5">
                <p className="text-caption text-muted">Blocked before model</p>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                    {formatCount(armor.blockedCount)}
                  </p>
                  <Chip tone={armor.blockedCount > 0 ? 'bad' : 'good'}>{armor.caughtPct.toFixed(1)}% flagged</Chip>
                </div>
              </div>
              <div
                className="flex flex-col justify-between rounded-xl border border-line bg-paper/60 px-3.5 py-2.5"
                data-testid="efficacy-kpi-armor-latency"
              >
                <p className="flex items-center gap-1 text-caption text-muted">
                  <Gauge className="size-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  Inspection time
                </p>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                    {reliability?.summary.avgModelArmorMs != null
                      ? `${Math.round(reliability.summary.avgModelArmorMs)} ms avg`
                      : '—'}
                  </p>
                  {reliability?.summary.p95ModelArmorMs != null ? (
                    <Chip tone="blue">
                      95th pct: {Math.round(reliability.summary.p95ModelArmorMs)} ms
                    </Chip>
                  ) : null}
                </div>
              </div>
            </div>
            <SplitBar
              label="Model Armor verdicts"
              parts={[
                {
                  id: 'masked',
                  label: 'Masked',
                  value: armor.maskedCount,
                  color: 'var(--viz-3)',
                  display: formatCount(armor.maskedCount),
                },
                {
                  id: 'blocked',
                  label: 'Blocked',
                  value: armor.blockedCount,
                  color: 'var(--bad-fill)',
                  display: formatCount(armor.blockedCount),
                },
                {
                  id: 'passed',
                  label: 'Passed',
                  value: armor.passedCount,
                  color: 'var(--good-fill)',
                  display: formatCount(armor.passedCount),
                },
              ]}
            />
            <Legend
              items={[
                { label: 'Masked', color: 'var(--viz-3)', display: formatCount(armor.maskedCount) },
                { label: 'Blocked', color: 'var(--bad-fill)', display: formatCount(armor.blockedCount) },
                { label: 'Passed', color: 'var(--good-fill)', display: formatCount(armor.passedCount) },
              ]}
            />
          </div>
        )}
      </Card>
    );
  }

  if (!canViewGovernance) return null;

  const interventions = gov ? gov.summary.downgradeCount + gov.summary.blockCount : 0;
  const preventPct =
    gov && interventions > 0 ? Math.round((gov.summary.downgradeCount / interventions) * 100) : null;

  const scopeSeries = matrix
    ? [
        ...(matrix.downgraded.some((v) => v > 0)
          ? [{ id: 'DOWNGRADE', label: 'Downgraded', values: matrix.downgraded, color: 'var(--hot-fill)' }]
          : []),
        ...(matrix.blocked.some((v) => v > 0)
          ? [{ id: 'BLOCK', label: 'Hard stop', values: matrix.blocked, color: 'var(--bad-fill)' }]
          : []),
        ...(matrix.allowed.some((v) => v > 0)
          ? [{ id: 'ALLOW', label: 'Allowed', values: matrix.allowed, color: 'var(--viz-1)' }]
          : []),
      ]
    : [];

  // Budget-only mode: Triggered scope by budget action (Downgrades & Hard stops, 30d).
  if (mode === 'budget') {
    return (
      <Card
        span={12}
        icon={ShieldCheck}
        tone="blue"
        title="Triggered scope by budget action"
        finding={gov ? describeBudgetEfficacy(gov) : null}
        info="Shows which budget tier triggered automatic downgrades or hard stops over the last 30 days of live gateway traffic."
        testId="guardrail-efficacy-card"
        action={<Chip tone="plain">Last 30 days</Chip>}
      >
        {error && !gov ? (
          <LoadError what="Budget enforcement efficacy" detail={error} onRetry={() => void load()} />
        ) : loading && !gov ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Skeleton className="h-[88px] rounded-xl" />
              <Skeleton className="h-[88px] rounded-xl" />
              <Skeleton className="h-[88px] rounded-xl" />
            </div>
            <Skeleton className="h-[220px] rounded-xl" />
          </div>
        ) : gov && matrix ? (
          <div className="space-y-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-downgrades">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                    <ArrowRightLeft className="size-3.5 shrink-0 text-hot" strokeWidth={1.75} aria-hidden="true" />
                    Downgrades
                  </span>
                  {preventPct !== null ? (
                    <Chip tone={preventPct >= 60 ? 'good' : 'warn'} className="shrink-0 whitespace-nowrap">
                      {preventPct}% saved
                    </Chip>
                  ) : null}
                </div>
                <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                  {gov.summary.downgradeCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 text-caption text-muted">
                  {gov.summary.estimatedDowngradeSavingsUsd > 0
                    ? `Est. ${formatDisplayCurrency(gov.summary.estimatedDowngradeSavingsUsd)} saved vs requested model`
                    : `${gov.summary.downgradeRatePct.toFixed(1)}% of ${formatCount(gov.summary.totalRequests)} requests`}
                </p>
              </div>

              <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-blocks">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                    <OctagonX className="size-3.5 shrink-0 text-bad" strokeWidth={1.75} aria-hidden="true" />
                    Hard stops
                  </span>
                  <Chip tone={gov.summary.blockCount > 0 ? 'bad' : 'good'} className="shrink-0 whitespace-nowrap">
                    {gov.summary.blockRatePct.toFixed(1)}%
                  </Chip>
                </div>
                <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                  {gov.summary.blockCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 text-caption text-muted">
                  of {formatCount(gov.summary.totalRequests)} evaluated requests
                </p>
              </div>

              <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-events">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                    <ShieldCheck className="size-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    Enforcement events
                  </span>
                  <Chip tone="blue" className="shrink-0 whitespace-nowrap">
                    {matrix.scopes.length} {matrix.scopes.length === 1 ? 'tier' : 'tiers'}
                  </Chip>
                </div>
                <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                  {formatCount(matrix.totalEnforced)}
                </p>
                <p className="mt-0.5 text-caption text-muted">
                  {gov.summary.longContextRequests > 0
                    ? `${formatCount(gov.summary.longContextRequests)} long-context calls (${formatDisplayCurrency(gov.summary.longContextSurchargeUsd)} surcharge)`
                    : 'Across personal, team, unit, and org caps'}
                </p>
              </div>
            </div>

            <div data-testid="efficacy-scope-actions-chart">
              {matrix.scopes.length === 0 || scopeSeries.length === 0 ? (
                <div className="rounded-xl border border-line bg-paper/40 py-6">
                  <EmptyArt
                    size="sm"
                    scene="done"
                    title="No budget limits triggered"
                    detail="Every request over the last 30 days stayed under configured caps."
                  />
                </div>
              ) : (
                <ColumnChart
                  stacked
                  label="Triggered scope by budget action"
                  height={224}
                  x={matrix.labels}
                  series={scopeSeries}
                  format={formatCount}
                  header={
                    <Legend
                      items={scopeSeries.map((s) => ({
                        label: s.label,
                        color: s.color,
                        display: formatCount(s.values.reduce((a, b) => a + b, 0)),
                      }))}
                    />
                  }
                  table={{
                    columns: ['Triggered scope', ...scopeSeries.map((s) => s.label), 'Total'],
                    rows: matrix.labels.map((label, i) => [
                      label,
                      ...scopeSeries.map((s) => formatCount(s.values[i] ?? 0)),
                      formatCount(scopeSeries.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
                    ]),
                  }}
                />
              )}
            </div>
          </div>
        ) : null}
      </Card>
    );
  }

  return (
    <Card
      span={12}
      icon={ShieldCheck}
      tone="blue"
      title="Guardrail efficacy"
      finding={gov ? describeGuardrailEfficacy(gov, deniedTools) : null}
      info="Measured across the last 30 days of live gateway traffic: automatic downgrades preventing hard stops, enforcement actions by budget tier, Model Armor prompt screening, and denied tool or MCP server calls."
      testId="guardrail-efficacy-card"
      action={<Chip tone="plain">Last 30 days</Chip>}
    >
      {error && !gov ? (
        <LoadError what="Guardrail efficacy" detail={error} onRetry={() => void load()} />
      ) : loading && !gov ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
          </div>
          <Skeleton className="h-[220px] rounded-xl" />
        </div>
      ) : gov && matrix ? (
        <div className="space-y-5">
          {/* 4-KPI efficacy summary strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-downgrades">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                  <ArrowRightLeft className="size-3.5 shrink-0 text-hot" strokeWidth={1.75} aria-hidden="true" />
                  Downgrades
                </span>
                {preventPct !== null ? (
                  <Chip tone={preventPct >= 60 ? 'good' : 'warn'} className="shrink-0 whitespace-nowrap">
                    {preventPct}% saved
                  </Chip>
                ) : null}
              </div>
              <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                {gov.summary.downgradeCount.toLocaleString('en-US')}
              </p>
              <p className="mt-0.5 text-caption text-muted">
                {gov.summary.estimatedDowngradeSavingsUsd > 0
                  ? `Est. ${formatDisplayCurrency(gov.summary.estimatedDowngradeSavingsUsd)} saved vs requested model`
                  : `${gov.summary.downgradeRatePct.toFixed(1)}% of ${formatCount(gov.summary.totalRequests)} requests`}
              </p>
            </div>

            <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-blocks">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                  <OctagonX className="size-3.5 shrink-0 text-bad" strokeWidth={1.75} aria-hidden="true" />
                  Hard stops
                </span>
                <Chip tone={gov.summary.blockCount > 0 ? 'bad' : 'good'} className="shrink-0 whitespace-nowrap">
                  {gov.summary.blockRatePct.toFixed(1)}%
                </Chip>
              </div>
              <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                {gov.summary.blockCount.toLocaleString('en-US')}
              </p>
              <p className="mt-0.5 text-caption text-muted">
                {gov.summary.longContextRequests > 0
                  ? `${formatCount(gov.summary.longContextRequests)} long-context calls (${formatDisplayCurrency(gov.summary.longContextSurchargeUsd)} surcharge)`
                  : `of ${formatCount(gov.summary.totalRequests)} evaluated requests`}
              </p>
            </div>

            <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-armor">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                  <ShieldCheck className="size-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  Prompt checks
                </span>
                {protectionOff ? (
                  <Chip tone="bad" className="shrink-0 whitespace-nowrap">
                    Off
                  </Chip>
                ) : !canViewFindings ? (
                  <Chip tone="plain" className="shrink-0 whitespace-nowrap">
                    Restricted
                  </Chip>
                ) : (
                  <Chip tone={armor.blockedCount > 0 ? 'warn' : 'good'} className="shrink-0 whitespace-nowrap">
                    {armor.caughtPct.toFixed(1)}% flagged
                  </Chip>
                )}
              </div>
              <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                {canViewFindings
                  ? (armor.maskedCount + armor.blockedCount).toLocaleString('en-US')
                  : '—'}
              </p>
              <p className="mt-0.5 text-caption text-muted">
                {!canViewFindings
                  ? 'Visible to security auditors and admins'
                  : protectionOff
                    ? 'Prompt protection is disabled'
                    : `${formatCount(armor.maskedCount)} masked · ${formatCount(armor.blockedCount)} blocked`}
              </p>
            </div>

            <div className="rounded-xl border border-line bg-paper/60 px-3.5 py-3" data-testid="efficacy-kpi-tools">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap text-mid">
                  <Wrench className="size-3.5 shrink-0 text-mid" strokeWidth={1.75} aria-hidden="true" />
                  Blocked tools
                </span>
                <Chip tone={deniedTools.deniedToolCalls > 0 ? 'hot' : 'good'} className="shrink-0 whitespace-nowrap">
                  {deniedTools.deniedMcpServers > 0
                    ? `${deniedTools.deniedMcpServers} MCP`
                    : 'Within policy'}
                </Chip>
              </div>
              <p className="mt-1.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                {canViewTools ? deniedTools.deniedToolCalls.toLocaleString('en-US') : '—'}
              </p>
              <p className="mt-0.5 text-caption text-muted">
                {!canViewTools
                  ? 'Tool diagnostics unavailable for this role'
                  : `${formatCount(deniedTools.deniedMcpCalls)} MCP denied · ${formatCount(deniedTools.errorToolCalls)} tool errors`}
              </p>
            </div>
          </div>

          {/* Detailed breakdowns: Triggered Scope x Action + Model Armor + Blocked Tools */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="min-w-0 lg:col-span-7" data-testid="efficacy-scope-actions-chart">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 className="text-small font-semibold text-secondary-ink">
                  Triggered scope by budget action
                </h3>
                <span className="text-caption text-muted">
                  {formatCount(matrix.totalEnforced)} enforcement events
                </span>
              </div>
              {matrix.scopes.length === 0 || scopeSeries.length === 0 ? (
                <div className="rounded-xl border border-line bg-paper/40 py-6">
                  <EmptyArt
                    size="sm"
                    scene="done"
                    title="No budget limits triggered"
                    detail="Every request over the last 30 days stayed under configured caps."
                  />
                </div>
              ) : (
                <ColumnChart
                  stacked
                  label="Triggered scope by budget action"
                  height={208}
                  x={matrix.labels}
                  series={scopeSeries}
                  format={formatCount}
                  header={
                    <Legend
                      items={scopeSeries.map((s) => ({
                        label: s.label,
                        color: s.color,
                        display: formatCount(s.values.reduce((a, b) => a + b, 0)),
                      }))}
                    />
                  }
                  table={{
                    columns: ['Triggered scope', ...scopeSeries.map((s) => s.label), 'Total'],
                    rows: matrix.labels.map((label, i) => [
                      label,
                      ...scopeSeries.map((s) => formatCount(s.values[i] ?? 0)),
                      formatCount(scopeSeries.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
                    ]),
                  }}
                />
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
              {/* Model Armor Mask vs Block vs Pass */}
              <div
                className="rounded-xl border border-line bg-paper/50 p-4"
                data-testid="efficacy-model-armor-breakdown"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Model Armor verdicts (30d)
                  </h3>
                  {canViewFindings && !protectionOff ? (
                    <span className="font-mono-tabular text-caption text-muted">
                      {formatCount(armor.totalChecked)} checked
                    </span>
                  ) : null}
                </div>
                {!canViewFindings ? (
                  <p className="mt-2 text-small text-muted">
                    Prompt inspection counts are visible to security auditors and admins.
                  </p>
                ) : protectionOff ? (
                  <p className="mt-2 text-small text-muted">
                    Prompt protection is disabled; prompts are not screened before reaching models.
                  </p>
                ) : armor.totalChecked === 0 ? (
                  <p className="mt-2 text-small text-muted">
                    No screened prompts recorded in the last 30 days.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    <SplitBar
                      label="Model Armor verdicts"
                      parts={[
                        {
                          id: 'masked',
                          label: 'Masked',
                          value: armor.maskedCount,
                          color: 'var(--viz-3)',
                          display: formatCount(armor.maskedCount),
                        },
                        {
                          id: 'blocked',
                          label: 'Blocked',
                          value: armor.blockedCount,
                          color: 'var(--bad-fill)',
                          display: formatCount(armor.blockedCount),
                        },
                        {
                          id: 'passed',
                          label: 'Passed',
                          value: armor.passedCount,
                          color: 'var(--good-fill)',
                          display: formatCount(armor.passedCount),
                        },
                      ]}
                    />
                    <Legend
                      items={[
                        { label: 'Masked', color: 'var(--viz-3)', display: formatCount(armor.maskedCount) },
                        { label: 'Blocked', color: 'var(--bad-fill)', display: formatCount(armor.blockedCount) },
                        { label: 'Passed', color: 'var(--good-fill)', display: formatCount(armor.passedCount) },
                      ]}
                    />
                  </div>
                )}
              </div>

              {/* Blocked / denied tools & MCP servers */}
              <div
                className="flex-1 rounded-xl border border-line bg-paper/50 p-4"
                data-testid="efficacy-denied-tools-breakdown"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Blocked &amp; denied tools (30d)
                  </h3>
                  <span className="font-mono-tabular text-caption text-muted">
                    {formatCount(deniedTools.deniedToolCalls)} denied
                  </span>
                </div>
                {!canViewTools ? (
                  <p className="mt-2 text-small text-muted">
                    Tool diagnostics are hidden for this role.
                  </p>
                ) : deniedTools.topDeniedItems.length === 0 ? (
                  <p className="mt-2 text-small text-muted">
                    No tool or MCP server calls were blocked by policy in the last 30 days.
                  </p>
                ) : (
                  <div className="mt-3">
                    <BarList
                      label="Blocked and denied tool calls"
                      items={deniedTools.topDeniedItems.map((item) => ({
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
            </div>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
