import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DeepDiveGovernanceRequestEnvelope,
  DeepDiveGovernanceResponse,
  ErrorCodeParetoRow,
  McpQuadrantPoint,
  OrgNode,
  ThresholdBacktestResult,
  ToolDeepDiveDiagnosticsResponse,
  ToolUsageAnalyticsResponse,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  Gauge,
  History,
  Search,
  Server,
  ShieldBan,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { getToolUsageAnalytics, upsertBudgetPolicy } from '../../api/client';
import { getDeepDiveGovernance, getToolDeepDiveDiagnostics } from '../../api/deepDive';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency, formatTokens } from '../../utils/format';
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

export interface ToolLimitsDraft {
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

export type ToolPolicyProfileId = 'monitor' | 'balanced' | 'strict' | 'fit_p95';

export interface DiscoveredMcpServerItem {
  name: string;
  invocations: number;
  uniqueUsers: number;
  errorRatePct: number;
  quadrant: McpQuadrantPoint['quadrant'] | null;
  observed: boolean;
}

export interface PolicyBlockCodeItem {
  code: string;
  label: string;
  count: number;
  users: number;
  color: string;
}

const BACKTEST_DEBOUNCE_MS = 250;
const TOP_TOOLS_COLLAPSED_LIMIT = 8;

const POLICY_BLOCK_CODES: Record<string, { label: string; color: string }> = {
  MCP_SERVER_BLOCKED: { label: 'Blocked MCP server', color: 'var(--bad-fill)' },
  TOOL_BLOCKED: { label: 'Blocked tool rule', color: 'var(--bad-fill)' },
  TOOL_SCHEMA_LIMIT_EXCEEDED: { label: 'Tool schema cap exceeded', color: 'var(--hot-fill)' },
  REQUEST_TOKEN_LIMIT_EXCEEDED: { label: 'Prompt token cap exceeded', color: 'var(--warn-fill)' },
  REQUEST_COST_LIMIT_EXCEEDED: { label: 'Request cost cap exceeded', color: 'var(--warn-fill)' },
};

const QUADRANT_BADGE: Record<
  McpQuadrantPoint['quadrant'],
  { label: string; tone: 'good' | 'bad' | 'blue' | 'warn' }
> = {
  high_value: { label: 'High value', tone: 'good' },
  noisy_bottleneck: { label: 'Noisy', tone: 'bad' },
  niche_reliable: { label: 'Reliable', tone: 'blue' },
  watch_list: { label: 'Watch list', tone: 'warn' },
};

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
    throw new Error(
      `${label} must be a whole number between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}.`,
    );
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

function parsePositiveNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Matches a tool name against exact or wildcard (`*` / `?`) block rules. */
export function matchesToolGlob(toolName: string, patterns: readonly string[]): string | null {
  const candidate = toolName.trim().toLowerCase();
  if (!candidate) return null;
  for (const rawPat of patterns) {
    const pat = rawPat.trim().toLowerCase();
    if (!pat) continue;
    if (pat === candidate) return rawPat;
    if (pat.includes('*') || pat.includes('?')) {
      const escaped = pat
        .replace(/\*+/g, '*')
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      if (new RegExp(`^${escaped}$`).test(candidate)) return rawPat;
    }
  }
  return null;
}

/** Extracts 30d observed request envelope baselines from governance and tool schema telemetry. */
export function resolveEnvelopeBaselines(
  gov: DeepDiveGovernanceResponse | null,
  toolsData: ToolDeepDiveDiagnosticsResponse | null,
): DeepDiveGovernanceRequestEnvelope {
  const env = gov?.summary.requestEnvelope;
  const schemaCandidates = (toolsData?.schemaBloat ?? [])
    .map((row) => row.p95SchemaEstTokens ?? row.avgSchemaEstTokens)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0);
  const maxBloatSchema = schemaCandidates.length > 0 ? Math.max(...schemaCandidates) : 0;

  return {
    p50InputTokens: env?.p50InputTokens ?? 0,
    p95InputTokens: env?.p95InputTokens ?? 0,
    maxInputTokens: env?.maxInputTokens ?? 0,
    p95RequestUsd: env?.p95RequestUsd ?? 0,
    maxRequestUsd: env?.maxRequestUsd ?? 0,
    p95SchemaEstTokens:
      env && env.p95SchemaEstTokens > 0 ? env.p95SchemaEstTokens : maxBloatSchema,
    peakRpm: env?.peakRpm ?? 0,
    peakTpm: env?.peakTpm ?? 0,
  };
}

/** Builds a draft from one of the 1-click policy profiles. */
export function buildProfileDraft(
  profileId: ToolPolicyProfileId,
  current: ToolLimitsDraft,
  highValueMcpServers: readonly string[],
  envelope: DeepDiveGovernanceRequestEnvelope,
): ToolLimitsDraft {
  if (profileId === 'monitor') {
    return {
      ...current,
      maxToolSchemaEstTokens: '',
      maxInputTokensPerRequest: '',
      maxCostUsdPerRequest: '',
      rpmLimit: '',
      tpmLimit: '',
      maxParallelRequests: '',
    };
  }
  if (profileId === 'balanced') {
    const blockedTools = Array.from(new Set([...current.blockedTools, 'run_command', 'delete_*']));
    return {
      ...current,
      blockedTools,
      maxToolSchemaEstTokens: '25000',
      maxInputTokensPerRequest: '200000',
      maxCostUsdPerRequest: '5',
      rpmLimit: '60',
      maxParallelRequests: '6',
    };
  }
  if (profileId === 'strict') {
    const seededAllowed =
      highValueMcpServers.length > 0
        ? Array.from(new Set(highValueMcpServers))
        : current.allowedMcpServers;
    const allowedSet = new Set(seededAllowed.map((s) => s.toLowerCase()));
    const blockedMcpServers = current.blockedMcpServers.filter(
      (s) => !allowedSet.has(s.toLowerCase()),
    );
    const blockedTools = Array.from(new Set([...current.blockedTools, 'run_command', 'delete_*']));
    return {
      ...current,
      allowedMcpServers: seededAllowed,
      blockedMcpServers,
      blockedTools,
      maxToolSchemaEstTokens: '12000',
      maxInputTokensPerRequest: '100000',
      maxCostUsdPerRequest: '1.5',
      rpmLimit: '30',
      maxParallelRequests: '3',
    };
  }
  // fit_p95: auto-fill schema/prompt/cost caps at +25% headroom over observed 95th percentile
  const nextSchema =
    envelope.p95SchemaEstTokens > 0
      ? String(Math.min(10_000_000, Math.ceil((envelope.p95SchemaEstTokens * 1.25) / 500) * 500))
      : current.maxToolSchemaEstTokens;
  const nextInput =
    envelope.p95InputTokens > 0
      ? String(Math.min(10_000_000, Math.ceil((envelope.p95InputTokens * 1.25) / 1000) * 1000))
      : current.maxInputTokensPerRequest;
  const nextUsd =
    envelope.p95RequestUsd > 0
      ? String(Math.min(100_000, Number(Math.max(0.05, envelope.p95RequestUsd * 1.25).toFixed(2))))
      : current.maxCostUsdPerRequest;
  return {
    ...current,
    maxToolSchemaEstTokens: nextSchema,
    maxInputTokensPerRequest: nextInput,
    maxCostUsdPerRequest: nextUsd,
  };
}

/** Extracts policy-specific rejection codes from governance error Pareto rows. */
export function extractPolicyBlockPareto(
  errorCodePareto: readonly ErrorCodeParetoRow[] | undefined,
): PolicyBlockCodeItem[] {
  if (!errorCodePareto || errorCodePareto.length === 0) return [];
  const items: PolicyBlockCodeItem[] = [];
  for (const row of errorCodePareto) {
    const code = row.errorCode.trim().toUpperCase();
    const meta = POLICY_BLOCK_CODES[code];
    if (!meta || row.count <= 0) continue;
    items.push({
      code,
      label: meta.label,
      count: row.count,
      users: row.uniqueUsers,
      color: meta.color,
    });
  }
  return items.sort((a, b) => b.count - a.count);
}

/** Compact inline cobalt meter comparing observed 30d traffic baseline against a configured cap. */
function TrafficVsLimitMeter({
  observed,
  peak,
  cap,
  observedLabel,
  formatVal,
  blankHint,
}: {
  observed: number;
  peak?: number;
  cap: number | null;
  observedLabel: string;
  formatVal: (n: number) => string;
  blankHint?: string;
}) {
  const hasObserved = observed > 0;
  const overCap = cap !== null && cap > 0 && hasObserved && observed > cap;
  const ratioPct =
    cap !== null && cap > 0 && hasObserved ? Math.min(100, Math.round((observed / cap) * 100)) : 0;

  if (!hasObserved) {
    return (
      <p className="mt-1.5 text-caption text-muted">
        {cap === null && blankHint ? blankHint : `No 30d ${observedLabel.toLowerCase()} samples yet`}
      </p>
    );
  }

  return (
    <div className="mt-1.5 space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-1 text-caption">
        <span className="font-mono-tabular text-muted">
          {observedLabel}: <strong className="font-medium text-ink">{formatVal(observed)}</strong>
          {peak && peak > observed ? ` · Max ${formatVal(peak)}` : ''}
        </span>
        {overCap ? (
          <span className="inline-flex items-center gap-0.5 font-medium text-bad">
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
            Below live
          </span>
        ) : cap !== null && cap > 0 ? (
          <span className="font-mono-tabular text-muted">{ratioPct}% of cap</span>
        ) : blankHint ? (
          <span className="text-muted">{blankHint}</span>
        ) : null}
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-well"
        role="meter"
        aria-label={`${observedLabel} vs configured limit`}
        aria-valuenow={cap !== null && cap > 0 ? ratioPct : 0}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span
          style={{
            width: cap !== null && cap > 0 ? `${Math.max(overCap ? 100 : ratioPct, 4)}%` : '22%',
            background: overCap
              ? 'var(--bad-fill)'
              : cap !== null && cap > 0 && ratioPct >= 85
                ? 'var(--warn-fill)'
                : 'var(--viz-1)',
          }}
          className="block h-full rounded-full transition-[width,background-color] duration-300"
        />
      </div>
    </div>
  );
}

/** Organization default MCP/tool restrictions and rate limits, paired with 30-day live telemetry & cap backtest. */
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
  const canViewGovernance =
    role !== 'developer' &&
    (can.canViewOrgAndFinops || (!role && capabilities.authMode === 'dev_open'));

  const saved = useMemo(() => (org ? draftFromOrg(org) : null), [org]);
  const [draft, setDraft] = useState<ToolLimitsDraft | null>(saved);
  const [allowedMcpDraft, setAllowedMcpDraft] = useState('');
  const [blockedMcpDraft, setBlockedMcpDraft] = useState('');
  const [blockedToolsDraft, setBlockedToolsDraft] = useState('');
  const [saving, setSaving] = useState(false);

  // Directory UI state
  const [mcpQuery, setMcpQuery] = useState('');
  const [toolQuery, setToolQuery] = useState('');
  const [showAllTools, setShowAllTools] = useState(false);
  const [showManualRules, setShowManualRules] = useState(false);
  const [activeProfile, setActiveProfile] = useState<ToolPolicyProfileId | null>(null);

  // Live telemetry state
  const [toolUsage, setToolUsage] = useState<ToolUsageAnalyticsResponse | null>(null);
  const [toolsData, setToolsData] = useState<ToolDeepDiveDiagnosticsResponse | null>(null);
  const [baselineGov, setBaselineGov] = useState<DeepDiveGovernanceResponse | null>(null);
  const [toolsLoading, setToolsLoading] = useState(true);
  const [toolsError, setToolsError] = useState<string | null>(null);

  // Live 30-day cap backtest state
  const [backtestResult, setBacktestResult] = useState<ThresholdBacktestResult | null>(null);
  const [backtestLoading, setBacktestLoading] = useState(false);

  useEffect(() => {
    setDraft(saved);
    setAllowedMcpDraft('');
    setBlockedMcpDraft('');
    setBlockedToolsDraft('');
    setActiveProfile(null);
  }, [saved]);

  const loadTelemetry = useCallback(
    async (signal?: AbortSignal) => {
      if (!canViewTools && !canViewGovernance) {
        setToolsLoading(false);
        return;
      }
      setToolsLoading(true);
      setToolsError(null);
      try {
        const [usageRes, diagRes, govRes] = await Promise.all([
          canViewTools
            ? getToolUsageAnalytics({ range: '30d', page: 1, pageSize: 50 }, { signal }).catch(
                () => null,
              )
            : Promise.resolve(null),
          canViewTools
            ? getToolDeepDiveDiagnostics({ range: '30d' }, { signal })
            : Promise.resolve(null),
          canViewGovernance
            ? getDeepDiveGovernance({ range: '30d' }, { signal }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (signal?.aborted) return;
        setToolUsage(usageRes);
        setToolsData(diagRes);
        setBaselineGov(govRes);
      } catch (err) {
        if (!signal?.aborted) {
          setToolsError(
            err instanceof Error ? err.message : 'Could not load tool denial telemetry.',
          );
        }
      } finally {
        if (!signal?.aborted) setToolsLoading(false);
      }
    },
    [canViewTools, canViewGovernance],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadTelemetry(controller.signal);
    return () => controller.abort();
  }, [loadTelemetry]);

  // Debounced live 30-day backtest whenever maxInputTokensPerRequest or maxCostUsdPerRequest changes
  const draftMaxInput = draft ? parsePositiveNumber(draft.maxInputTokensPerRequest) : null;
  const draftMaxUsd = draft ? parsePositiveNumber(draft.maxCostUsdPerRequest) : null;

  useEffect(() => {
    if (!canViewGovernance || (draftMaxInput === null && draftMaxUsd === null)) {
      setBacktestResult(null);
      setBacktestLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setBacktestLoading(true);
    const timer = window.setTimeout(() => {
      getDeepDiveGovernance(
        {
          range: '30d',
          ...(draftMaxInput !== null ? { maxInputTokens: Math.round(draftMaxInput) } : {}),
          ...(draftMaxUsd !== null ? { maxCostPerRequestUsd: draftMaxUsd } : {}),
        },
        { signal: ctrl.signal },
      )
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setBacktestResult(res.thresholdBacktest ?? null);
            setBacktestLoading(false);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            setBacktestLoading(false);
          }
        });
    }, BACKTEST_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [canViewGovernance, draftMaxInput, draftMaxUsd]);

  const denied = useMemo(() => summarizeDeniedTools(toolsData), [toolsData]);
  const envelope = useMemo(
    () => resolveEnvelopeBaselines(baselineGov, toolsData),
    [baselineGov, toolsData],
  );
  const policyBlockPareto = useMemo(
    () => extractPolicyBlockPareto(baselineGov?.errorCodePareto),
    [baselineGov],
  );

  const highValueMcpServers = useMemo(
    () =>
      (toolsData?.mcpQuadrant ?? [])
        .filter((m) => m.quadrant === 'high_value')
        .map((m) => m.mcpServer),
    [toolsData],
  );

  // Merge discovered MCP servers with any configured allow/block entries
  const mcpDirectory = useMemo<DiscoveredMcpServerItem[]>(() => {
    const byName = new Map<string, DiscoveredMcpServerItem>();
    for (const row of toolUsage?.mcpServers ?? []) {
      const key = row.mcpServer.trim().toLowerCase();
      if (!key) continue;
      byName.set(key, {
        name: row.mcpServer.trim(),
        invocations: row.invocations,
        uniqueUsers: row.uniqueUsers,
        errorRatePct: row.errorRatePct,
        quadrant: null,
        observed: true,
      });
    }
    for (const q of toolsData?.mcpQuadrant ?? []) {
      const key = q.mcpServer.trim().toLowerCase();
      if (!key) continue;
      const existing = byName.get(key);
      if (existing) {
        existing.quadrant = q.quadrant;
      } else {
        byName.set(key, {
          name: q.mcpServer.trim(),
          invocations: q.invocations,
          uniqueUsers: q.uniqueUsers,
          errorRatePct: q.errorRatePct,
          quadrant: q.quadrant,
          observed: true,
        });
      }
    }
    if (draft) {
      for (const name of [...draft.allowedMcpServers, ...draft.blockedMcpServers]) {
        const key = name.trim().toLowerCase();
        if (!key || byName.has(key)) continue;
        byName.set(key, {
          name: name.trim(),
          invocations: 0,
          uniqueUsers: 0,
          errorRatePct: 0,
          quadrant: null,
          observed: false,
        });
      }
    }
    return [...byName.values()].sort(
      (a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name),
    );
  }, [toolUsage, toolsData, draft]);

  const filteredMcpDirectory = useMemo(() => {
    const q = mcpQuery.trim().toLowerCase();
    if (!q) return mcpDirectory;
    return mcpDirectory.filter((s) => s.name.toLowerCase().includes(q));
  }, [mcpDirectory, mcpQuery]);

  // Retry-loop tool lookup
  const retryLoopTools = useMemo(() => {
    const set = new Set<string>();
    for (const loop of toolsData?.retryLoops ?? []) {
      set.add(loop.toolName.trim().toLowerCase());
    }
    return set;
  }, [toolsData]);

  const discoveredTools = useMemo(() => {
    const rows = toolUsage?.topTools ?? [];
    const q = toolQuery.trim().toLowerCase();
    const filtered = q
      ? rows.filter(
          (r) =>
            r.toolName.toLowerCase().includes(q) ||
            (r.mcpServer ?? '').toLowerCase().includes(q),
        )
      : rows;
    return filtered;
  }, [toolUsage, toolQuery]);

  const visibleTools = showAllTools
    ? discoveredTools
    : discoveredTools.slice(0, TOP_TOOLS_COLLAPSED_LIMIT);

  // Blocked tool rules not currently shown in discovered top tools (e.g., wildcards or unseen tools)
  const unseenBlockedToolRules = useMemo(() => {
    if (!draft) return [];
    const seenNames = new Set((toolUsage?.topTools ?? []).map((t) => t.toolName.toLowerCase()));
    return draft.blockedTools.filter((rule) => !seenNames.has(rule.toLowerCase()));
  }, [draft, toolUsage]);

  const hasLiveP95 =
    envelope.p95SchemaEstTokens > 0 ||
    envelope.p95InputTokens > 0 ||
    envelope.p95RequestUsd > 0;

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

  const capsDirty = useMemo(() => {
    if (!saved || !draft) return false;
    return (
      draft.maxInputTokensPerRequest !== saved.maxInputTokensPerRequest ||
      draft.maxCostUsdPerRequest !== saved.maxCostUsdPerRequest
    );
  }, [saved, draft]);

  const discard = () => {
    setDraft(saved);
    setAllowedMcpDraft('');
    setBlockedMcpDraft('');
    setBlockedToolsDraft('');
    setActiveProfile(null);
  };

  function toggleMcpServer(serverName: string, mode: 'allow' | 'block') {
    if (!canEdit) return;
    setActiveProfile(null);
    setDraft((prev) => {
      if (!prev) return prev;
      const norm = serverName.trim().toLowerCase();
      const isAllowed = prev.allowedMcpServers.some((s) => s.toLowerCase() === norm);
      const isBlocked = prev.blockedMcpServers.some((s) => s.toLowerCase() === norm);

      if (mode === 'allow') {
        return {
          ...prev,
          allowedMcpServers: isAllowed
            ? prev.allowedMcpServers.filter((s) => s.toLowerCase() !== norm)
            : [...prev.allowedMcpServers, serverName],
          blockedMcpServers: prev.blockedMcpServers.filter((s) => s.toLowerCase() !== norm),
        };
      }
      return {
        ...prev,
        blockedMcpServers: isBlocked
          ? prev.blockedMcpServers.filter((s) => s.toLowerCase() !== norm)
          : [...prev.blockedMcpServers, serverName],
        allowedMcpServers: prev.allowedMcpServers.filter((s) => s.toLowerCase() !== norm),
      };
    });
  }

  function toggleToolBlocked(toolName: string) {
    if (!canEdit) return;
    setActiveProfile(null);
    setDraft((prev) => {
      if (!prev) return prev;
      const norm = toolName.trim().toLowerCase();
      const exact = prev.blockedTools.some((t) => t.toLowerCase() === norm);
      return {
        ...prev,
        blockedTools: exact
          ? prev.blockedTools.filter((t) => t.toLowerCase() !== norm)
          : [...prev.blockedTools, toolName],
      };
    });
  }

  function applyProfile(profileId: ToolPolicyProfileId) {
    if (!canEdit || !draft) return;
    const next = buildProfileDraft(profileId, draft, highValueMcpServers, envelope);
    setDraft(next);
    setActiveProfile(profileId);
    const labelMap: Record<ToolPolicyProfileId, string> = {
      monitor: 'Monitor only profile loaded',
      balanced: 'Balanced profile loaded',
      strict: 'Strict profile loaded',
      fit_p95: 'Live 95th percentile (+25%) profile loaded',
    };
    pushToast({
      variant: 'info',
      title: labelMap[profileId],
      description: 'Review the draft values below, then save to enforce.',
    });
  }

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
      maxToolSchemaEstTokens = parseOptionalInt(
        draft.maxToolSchemaEstTokens,
        'Max tool schema tokens',
        0,
        10_000_000,
      );
      maxInputTokensPerRequest = parseOptionalInt(
        draft.maxInputTokensPerRequest,
        'Max prompt tokens',
        0,
        10_000_000,
      );
      maxCostUsdPerRequest = parseOptionalUsd(
        draft.maxCostUsdPerRequest,
        'Max cost per request',
        100_000,
      );
      rpmLimit = parseOptionalInt(draft.rpmLimit, 'Requests per minute', 1, 100_000);
      tpmLimit = parseOptionalInt(draft.tpmLimit, 'Tokens per minute', 1_000, 100_000_000);
      maxParallelRequests = parseOptionalInt(
        draft.maxParallelRequests,
        'Concurrent requests',
        1,
        1_000,
      );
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
      setActiveProfile(null);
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
          scene="shield"
          title="No organization policy available"
          detail="Organization tool and rate-limit defaults appear here once setup completes."
        />
      </Card>
    );
  }

  const manualRuleCount =
    draft.allowedMcpServers.length + draft.blockedMcpServers.length + draft.blockedTools.length;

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
              <Chip
                tone={draft.blockedMcpServers.length + draft.blockedTools.length > 0 ? 'hot' : 'plain'}
              >
                {draft.blockedMcpServers.length + draft.blockedTools.length} blocked rules
              </Chip>
              <Chip tone={activeNumericCount > 0 ? 'blue' : 'plain'}>
                {activeNumericCount} active {activeNumericCount === 1 ? 'limit' : 'limits'}
              </Chip>
            </div>
          }
        >
          <div className="space-y-6">
            {/* 1-Click Policy Profiles Bar */}
            {canEdit ? (
              <section
                className="rounded-xl border border-line bg-paper/60 p-3.5"
                data-testid="guardrails-policy-profiles"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-caption font-semibold text-secondary-ink">
                    <Sparkles className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    Quick policy profiles
                  </span>
                  <span className="text-caption text-muted">
                    Populates draft values — save below to apply
                  </span>
                </div>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Quick policy profiles">
                  {(
                    [
                      { id: 'monitor', label: 'Monitor only', detail: 'Clear numeric caps' },
                      {
                        id: 'balanced',
                        label: 'Balanced',
                        detail: 'Blocks shell & delete_*, 200K tokens, $5/req',
                      },
                      {
                        id: 'strict',
                        label: 'Strict',
                        detail: 'High-value MCP allowlist, 100K tokens, $1.50/req',
                      },
                      {
                        id: 'fit_p95',
                        label: 'Fit to live 95th pct (+25%)',
                        detail: hasLiveP95
                          ? 'Sizes schema, prompt, and cost caps from 30-day traffic. A request is refused only when the prompt alone exceeds the cost limit; otherwise the longest possible answer is shortened to fit.'
                          : 'Needs 30-day traffic history to size automatically.',
                        disabled: !hasLiveP95,
                      },
                    ] as const
                  ).map((profile) => {
                    const isSelected = activeProfile === profile.id;
                    const isDisabled = 'disabled' in profile && profile.disabled;
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        data-testid={`tool-profile-${profile.id}`}
                        disabled={isDisabled}
                        title={profile.detail}
                        onClick={() => applyProfile(profile.id)}
                        className={cn(
                          'min-h-8 rounded-lg border px-3 py-1.5 text-caption font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                          isSelected
                            ? 'border-plot bg-accent-subtle text-plot'
                            : 'border-line bg-card text-ink hover:border-line-strong hover:bg-row-hover',
                        )}
                      >
                        {profile.label}
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* Live Discovered MCP Servers Directory */}
            <section className="space-y-3" data-testid="guardrails-mcp-controls">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="flex items-center gap-1.5 text-small font-semibold text-ink">
                    <Server className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    Discovered MCP servers
                  </h3>
                  <p className="mt-0.5 text-caption text-muted">
                    Allowlist or block observed servers with one click. Blocked servers always take priority.
                  </p>
                </div>
                {mcpDirectory.length > 3 ? (
                  <label className="relative flex items-center">
                    <Search
                      className="pointer-events-none absolute left-2.5 size-3.5 text-muted"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={mcpQuery}
                      onChange={(e) => setMcpQuery(e.target.value)}
                      placeholder="Filter MCP servers…"
                      aria-label="Filter MCP servers"
                      className="h-8 w-44 rounded-lg border border-line bg-card pr-2.5 pl-8 text-caption text-ink placeholder:text-muted focus:border-plot focus:outline-none"
                    />
                  </label>
                ) : null}
              </div>

              {filteredMcpDirectory.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line bg-paper/40 px-3.5 py-3 text-caption text-muted">
                  {mcpQuery.trim()
                    ? `No MCP servers match "${mcpQuery.trim()}".`
                    : 'No MCP servers observed in the last 30 days. Pre-configure allow or block rules in Manual rules below.'}
                </div>
              ) : (
                <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
                  {filteredMcpDirectory.map((srv) => {
                    const norm = srv.name.toLowerCase();
                    const isAllowed = draft.allowedMcpServers.some((s) => s.toLowerCase() === norm);
                    const isBlocked = draft.blockedMcpServers.some((s) => s.toLowerCase() === norm);
                    const quad = srv.quadrant ? QUADRANT_BADGE[srv.quadrant] : null;
                    return (
                      <li
                        key={srv.name}
                        data-testid={`mcp-server-row-${srv.name}`}
                        className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 transition-colors hover:bg-row-hover"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-code text-small font-semibold text-ink">
                              {srv.name}
                            </span>
                            {quad ? (
                              <Chip tone={quad.tone}>{quad.label}</Chip>
                            ) : !srv.observed ? (
                              <Chip tone="plain">Policy rule</Chip>
                            ) : null}
                          </div>
                          {srv.observed ? (
                            <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                              {formatCount(srv.invocations)} calls · {srv.uniqueUsers}{' '}
                              {srv.uniqueUsers === 1 ? 'user' : 'users'} ·{' '}
                              <span className={srv.errorRatePct >= 10 ? 'font-medium text-bad' : undefined}>
                                {srv.errorRatePct.toFixed(1)}% err
                              </span>
                            </p>
                          ) : (
                            <p className="mt-0.5 text-caption text-muted">
                              Configured rule · no 30d calls recorded
                            </p>
                          )}
                        </div>

                        {canEdit ? (
                          <div
                            className="inline-flex shrink-0 items-center rounded-lg border border-line bg-paper p-0.5"
                            role="group"
                            aria-label={`Policy for ${srv.name}`}
                          >
                            <button
                              type="button"
                              aria-pressed={isAllowed}
                              onClick={() => toggleMcpServer(srv.name, 'allow')}
                              className={cn(
                                'rounded-md px-2.5 py-1 text-caption font-medium transition-colors',
                                isAllowed
                                  ? 'bg-good-soft text-good shadow-xs'
                                  : 'text-mid hover:text-ink',
                              )}
                            >
                              Allow
                            </button>
                            <button
                              type="button"
                              aria-pressed={isBlocked}
                              onClick={() => toggleMcpServer(srv.name, 'block')}
                              className={cn(
                                'rounded-md px-2.5 py-1 text-caption font-medium transition-colors',
                                isBlocked
                                  ? 'bg-bad-soft text-bad shadow-xs'
                                  : 'text-mid hover:text-ink',
                              )}
                            >
                              Block
                            </button>
                          </div>
                        ) : (
                          <Chip tone={isBlocked ? 'bad' : isAllowed ? 'good' : 'plain'}>
                            {isBlocked ? 'Blocked' : isAllowed ? 'Allowed' : 'Default'}
                          </Chip>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {/* Live Discovered Top Tools Directory */}
              <div className="pt-2">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-small font-semibold text-ink">Discovered top tools</h4>
                    <p className="text-caption text-muted">
                      Block risky or looping tools from 30-day gateway telemetry.
                    </p>
                  </div>
                  {(toolUsage?.topTools.length ?? 0) > 4 ? (
                    <label className="relative flex items-center">
                      <Search
                        className="pointer-events-none absolute left-2.5 size-3.5 text-muted"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={toolQuery}
                        onChange={(e) => setToolQuery(e.target.value)}
                        placeholder="Filter tools…"
                        aria-label="Filter tools"
                        className="h-8 w-44 rounded-lg border border-line bg-card pr-2.5 pl-8 text-caption text-ink placeholder:text-muted focus:border-plot focus:outline-none"
                      />
                    </label>
                  ) : null}
                </div>

                {visibleTools.length > 0 ? (
                  <div className="space-y-2">
                    <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
                      {visibleTools.map((tool) => {
                        const matchedRule = matchesToolGlob(tool.toolName, draft.blockedTools);
                        const exactBlocked = draft.blockedTools.some(
                          (b) => b.toLowerCase() === tool.toolName.toLowerCase(),
                        );
                        const isBlocked = matchedRule !== null;
                        const hasRetryLoop = retryLoopTools.has(tool.toolName.toLowerCase());
                        return (
                          <li
                            key={`${tool.mcpServer ?? 'builtin'}:${tool.toolName}`}
                            className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2 transition-colors hover:bg-row-hover"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-code text-small font-medium text-ink">
                                  {tool.toolName}
                                </span>
                                {tool.mcpServer ? (
                                  <Chip tone="plain">{tool.mcpServer}</Chip>
                                ) : null}
                                {hasRetryLoop ? <Chip tone="warn">Retry loop</Chip> : null}
                                {isBlocked && !exactBlocked && matchedRule ? (
                                  <Chip tone="bad" title={`Matched rule: ${matchedRule}`}>
                                    Rule: {matchedRule}
                                  </Chip>
                                ) : null}
                              </div>
                              <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                                {formatCount(tool.invocations)} calls ·{' '}
                                <span
                                  className={tool.errorRatePct >= 15 ? 'font-medium text-bad' : undefined}
                                >
                                  {tool.errorRatePct.toFixed(1)}% err
                                </span>
                              </p>
                            </div>

                            {canEdit ? (
                              <button
                                type="button"
                                aria-pressed={exactBlocked}
                                onClick={() => toggleToolBlocked(tool.toolName)}
                                className={cn(
                                  'shrink-0 rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors',
                                  exactBlocked
                                    ? 'border-status-blocked-border bg-bad-soft text-bad'
                                    : isBlocked
                                      ? 'border-status-blocked-border/60 bg-bad-soft/50 text-bad'
                                      : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                                )}
                              >
                                {exactBlocked ? 'Blocked' : 'Block'}
                              </button>
                            ) : (
                              <Chip tone={isBlocked ? 'bad' : 'plain'}>
                                {isBlocked ? 'Blocked' : 'Allowed'}
                              </Chip>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {discoveredTools.length > TOP_TOOLS_COLLAPSED_LIMIT ? (
                      <button
                        type="button"
                        onClick={() => setShowAllTools((v) => !v)}
                        className={cn(linkClass, 'text-caption')}
                      >
                        {showAllTools
                          ? 'Show fewer tools'
                          : `Show all ${discoveredTools.length} discovered tools`}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-line bg-paper/40 px-3.5 py-2.5 text-caption text-muted">
                    {toolQuery.trim()
                      ? `No discovered tools match "${toolQuery.trim()}".`
                      : 'No tool calls observed in the last 30 days.'}
                  </p>
                )}

                {/* Always surface configured blocked tool rules (including wildcards like delete_*) */}
                {unseenBlockedToolRules.length > 0 ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-caption text-muted">Blocked tool rules:</span>
                    {unseenBlockedToolRules.map((rule) => (
                      <Chip key={rule} tone="bad">
                        {rule}
                      </Chip>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Collapsible Manual Rules & Wildcards */}
              {canEdit ? (
                <div className="rounded-xl border border-line bg-paper/50 px-3.5 py-2.5">
                  <button
                    type="button"
                    data-testid="toggle-manual-tool-rules"
                    aria-expanded={showManualRules}
                    onClick={() => setShowManualRules((v) => !v)}
                    className="flex min-h-7 w-full items-center justify-between gap-2 text-left text-small font-medium text-ink"
                  >
                    <span className="flex items-center gap-2">
                      <SlidersHorizontal
                        className="size-3.5 text-muted"
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Manual rules &amp; wildcards
                      {manualRuleCount > 0 ? (
                        <Chip tone="plain">{manualRuleCount} active</Chip>
                      ) : null}
                    </span>
                    <ChevronDown
                      className={cn(
                        'size-4 shrink-0 text-muted transition-transform',
                        showManualRules && 'rotate-180',
                      )}
                      aria-hidden="true"
                    />
                  </button>
                  {showManualRules ? (
                    <div className="anim-fade mt-3 space-y-3.5 border-t border-line pt-3">
                      <ChipListInput
                        id="org-allowed-mcp-servers"
                        label="Allowed MCP servers (optional)"
                        placeholder="e.g. github, jira, bigquery"
                        hint="Leave blank to allow any MCP server not listed as blocked. Matches Antigravity (mcp_server_tool), GitHub Copilot (server-tool), Claude Code (mcp__server__tool), and Codex server names."
                        items={draft.allowedMcpServers}
                        draft={allowedMcpDraft}
                        onDraftChange={setAllowedMcpDraft}
                        onItemsChange={(next) => {
                          setActiveProfile(null);
                          setDraft((prev) => (prev ? { ...prev, allowedMcpServers: next } : prev));
                        }}
                      />
                      <ChipListInput
                        id="org-blocked-mcp-servers"
                        label="Blocked MCP servers"
                        placeholder="e.g. shell-exec, prod-sql-mcp"
                        hint="Blocked servers always override allowlists across every unit and team. Matches Antigravity (mcp_server_tool), GitHub Copilot (server-tool), Claude Code (mcp__server__tool), and Codex server names."
                        items={draft.blockedMcpServers}
                        draft={blockedMcpDraft}
                        onDraftChange={setBlockedMcpDraft}
                        onItemsChange={(next) => {
                          setActiveProfile(null);
                          setDraft((prev) => (prev ? { ...prev, blockedMcpServers: next } : prev));
                        }}
                        tone="blocked"
                      />
                      <ChipListInput
                        id="org-blocked-tools"
                        label="Blocked tool names & wildcards"
                        placeholder="e.g. run_command, delete_*"
                        hint="Supports wildcards like shell_* or delete_*. Matching tools are rejected at the gateway."
                        items={draft.blockedTools}
                        draft={blockedToolsDraft}
                        onDraftChange={setBlockedToolsDraft}
                        onItemsChange={(next) => {
                          setActiveProfile(null);
                          setDraft((prev) => (prev ? { ...prev, blockedTools: next } : prev));
                        }}
                        tone="blocked"
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* Single-request size & cost limits + Traffic-vs-Limit Meters + Live Backtest */}
            <section className="space-y-3.5 border-t border-line pt-5" data-testid="guardrails-request-caps">
              <div>
                <h3 className="text-small font-semibold text-ink">Single-request safety caps</h3>
                <p className="mt-0.5 text-caption text-muted">
                  Compare ceilings against live 30-day traffic to stop oversized schemas or runaway prompts.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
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
                        placeholder="No limit"
                        value={draft.maxToolSchemaEstTokens}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) =>
                            prev ? { ...prev, maxToolSchemaEstTokens: e.target.value } : prev,
                          );
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Max tool schema tokens</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.maxToolSchemaEstTokens.trim()
                          ? formatTokens(Number(draft.maxToolSchemaEstTokens))
                          : 'No limit'}
                      </p>
                    </>
                  )}
                  <TrafficVsLimitMeter
                    observed={envelope.p95SchemaEstTokens}
                    cap={parsePositiveNumber(draft.maxToolSchemaEstTokens)}
                    observedLabel="95th pct"
                    formatVal={(n) => formatTokens(n)}
                  />
                </div>

                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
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
                        placeholder="No limit"
                        value={draft.maxInputTokensPerRequest}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) =>
                            prev ? { ...prev, maxInputTokensPerRequest: e.target.value } : prev,
                          );
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Max prompt tokens</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.maxInputTokensPerRequest.trim()
                          ? formatTokens(Number(draft.maxInputTokensPerRequest))
                          : 'No limit'}
                      </p>
                    </>
                  )}
                  <TrafficVsLimitMeter
                    observed={envelope.p95InputTokens}
                    peak={envelope.maxInputTokens}
                    cap={parsePositiveNumber(draft.maxInputTokensPerRequest)}
                    observedLabel="95th pct"
                    formatVal={(n) => formatTokens(n)}
                  />
                </div>

                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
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
                        placeholder="No limit"
                        value={draft.maxCostUsdPerRequest}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) =>
                            prev ? { ...prev, maxCostUsdPerRequest: e.target.value } : prev,
                          );
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Max cost / request</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.maxCostUsdPerRequest.trim()
                          ? formatDisplayCurrency(Number(draft.maxCostUsdPerRequest))
                          : 'No limit'}
                      </p>
                    </>
                  )}
                  <TrafficVsLimitMeter
                    observed={envelope.p95RequestUsd}
                    peak={envelope.maxRequestUsd}
                    cap={parsePositiveNumber(draft.maxCostUsdPerRequest)}
                    observedLabel="95th pct"
                    formatVal={(n) => formatDisplayCurrency(n, { decimals: n < 1 ? 3 : 2 })}
                  />
                </div>
                <p data-testid="org-max-cost-enforcement-hint" className="text-caption text-muted sm:col-span-3">
                  For max cost per request, the gateway refuses only when the prompt alone exceeds the limit; otherwise it shortens the longest possible answer to fit, so fitting to the live 95th percentile does not stop Antigravity.
                </p>
              </div>

              {/* Live 30-Day Historical Cap Backtest Strip */}
              {canViewGovernance ? (
                <div
                  data-testid="tools-cap-backtest-strip"
                  className={cn(
                    'rounded-xl border px-3.5 py-3 transition-colors',
                    capsDirty
                      ? 'border-plot/40 bg-accent-subtle/40'
                      : 'border-line bg-paper/60',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-caption font-semibold text-secondary-ink">
                      <History className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                      30-day cap backtest
                    </span>
                    <div className="flex items-center gap-1.5">
                      {backtestLoading ? (
                        <Chip tone="plain">Calculating…</Chip>
                      ) : draftMaxInput !== null || draftMaxUsd !== null ? (
                        <Chip tone={capsDirty ? 'blue' : 'plain'}>
                          {capsDirty ? 'Previewing draft' : 'Current policy'}
                        </Chip>
                      ) : null}
                    </div>
                  </div>
                  {draftMaxInput === null && draftMaxUsd === null ? (
                    <p className="mt-1 text-caption text-muted">
                      Set a prompt token or per-request cost cap above to preview how many requests from the last 30 days would be affected.
                    </p>
                  ) : backtestResult ? (
                    <div className="mt-1.5 space-y-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-small">
                        <p className="text-ink">
                          Would affect{' '}
                          <strong className="font-mono-tabular font-semibold">
                            {formatCount(backtestResult.impactedRequestsCount)}
                          </strong>{' '}
                          {backtestResult.impactedRequestsCount === 1 ? 'request' : 'requests'} (
                          <span className="font-mono-tabular font-medium">
                            {backtestResult.impactedRequestsPct.toFixed(1)}%
                          </span>
                          ) across{' '}
                          <strong className="font-mono-tabular font-semibold">
                            {formatCount(backtestResult.impactedUsersCount)}
                          </strong>{' '}
                          {backtestResult.impactedUsersCount === 1 ? 'user' : 'users'}
                        </p>
                        {backtestResult.estimatedSavingsUsd > 0 ? (
                          <span className="font-mono-tabular text-caption font-semibold text-good">
                            Est. {formatDisplayCurrency(backtestResult.estimatedSavingsUsd)} saved
                          </span>
                        ) : null}
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                        <span
                          style={{
                            width: `${Math.min(100, Math.max(backtestResult.impactedRequestsPct, backtestResult.impactedRequestsCount > 0 ? 2 : 0))}%`,
                            background:
                              backtestResult.impactedRequestsPct >= 10
                                ? 'var(--bad-fill)'
                                : backtestResult.impactedRequestsPct > 0
                                  ? 'var(--warn-fill)'
                                  : 'var(--good-fill)',
                          }}
                          className="block h-full rounded-full transition-[width] duration-300"
                        />
                      </div>
                      {draftMaxUsd !== null ? (
                        <p className="text-caption text-muted">
                          For the cost limit, only requests where the prompt alone exceeds the cap are refused; all others have their longest possible answer shortened to fit.
                        </p>
                      ) : null}
                    </div>
                  ) : !backtestLoading ? (
                    <p className="mt-1 text-caption text-muted">
                      No historical traffic recorded in the last 30 days to simulate against.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* Burst & concurrency rate limits */}
            <section className="space-y-3 border-t border-line pt-5" data-testid="guardrails-rate-limits">
              <div>
                <h3 className="flex items-center gap-1.5 text-small font-semibold text-ink">
                  <Gauge className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  Burst &amp; concurrency limits
                </h3>
                <p className="mt-0.5 text-caption text-muted">
                  Leave blank for no organization-level burst limit.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
                      <label htmlFor="org-rpm-limit" className="ledger-label">
                        Requests / min
                      </label>
                      <input
                        id="org-rpm-limit"
                        data-testid="org-rpm-limit"
                        type="number"
                        min="1"
                        max="100000"
                        step="1"
                        placeholder="No limit"
                        value={draft.rpmLimit}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) => (prev ? { ...prev, rpmLimit: e.target.value } : prev));
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Requests / min</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.rpmLimit.trim() ? Number(draft.rpmLimit).toLocaleString('en-US') : 'No limit'}
                      </p>
                    </>
                  )}
                  <TrafficVsLimitMeter
                    observed={envelope.peakRpm}
                    cap={parsePositiveNumber(draft.rpmLimit)}
                    observedLabel="Peak"
                    formatVal={(n) => `${formatCount(n)}/m`}
                  />
                </div>

                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
                      <label htmlFor="org-tpm-limit" className="ledger-label">
                        Tokens / min
                      </label>
                      <input
                        id="org-tpm-limit"
                        data-testid="org-tpm-limit"
                        type="number"
                        min="1000"
                        max="100000000"
                        step="1000"
                        placeholder="No limit"
                        value={draft.tpmLimit}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) => (prev ? { ...prev, tpmLimit: e.target.value } : prev));
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Tokens / min</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.tpmLimit.trim() ? formatTokens(Number(draft.tpmLimit)) : 'No limit'}
                      </p>
                    </>
                  )}
                  <TrafficVsLimitMeter
                    observed={envelope.peakTpm}
                    cap={parsePositiveNumber(draft.tpmLimit)}
                    observedLabel="Peak"
                    formatVal={(n) => `${formatTokens(n)}/m`}
                  />
                </div>

                <div className={cn(!canEdit && 'rounded-xl border border-line bg-paper/60 p-3')}>
                  {canEdit ? (
                    <>
                      <label htmlFor="org-max-parallel" className="ledger-label">
                        Concurrent requests
                      </label>
                      <input
                        id="org-max-parallel"
                        data-testid="org-max-parallel"
                        type="number"
                        min="1"
                        max="1000"
                        step="1"
                        placeholder="Default: 6 / user"
                        value={draft.maxParallelRequests}
                        onChange={(e) => {
                          setActiveProfile(null);
                          setDraft((prev) =>
                            prev ? { ...prev, maxParallelRequests: e.target.value } : prev,
                          );
                        }}
                        className="ledger-input font-mono-tabular"
                      />
                    </>
                  ) : (
                    <>
                      <p className="text-caption font-medium text-muted">Concurrent requests</p>
                      <p className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                        {draft.maxParallelRequests.trim()
                          ? Number(draft.maxParallelRequests).toLocaleString('en-US')
                          : 'Default: 6 / user'}
                      </p>
                    </>
                  )}
                  <p className="mt-1.5 text-caption text-muted">
                    {draft.maxParallelRequests.trim()
                      ? `Up to ${draft.maxParallelRequests.trim()} in-flight requests per user`
                      : 'Default: 6 / user when left blank'}
                  </p>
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
          tone={denied.deniedToolCalls > 0 || policyBlockPareto.length > 0 ? 'hot' : 'good'}
          title="Blocked & denied tools"
          finding={
            toolsLoading && !toolsData
              ? null
              : denied.deniedToolCalls > 0
                ? `**${formatCount(denied.deniedToolCalls)}** tool ${denied.deniedToolCalls === 1 ? 'call' : 'calls'} blocked by policy in the last 30 days.`
                : policyBlockPareto.length > 0
                  ? `**${formatCount(policyBlockPareto.reduce((s, r) => s + r.count, 0))}** gateway requests stopped by tool or request caps in the last 30 days.`
                  : 'No tool or MCP calls were blocked by policy in the last 30 days.'
          }
          info="Counts tool invocations, MCP servers, and oversized requests rejected by policy over the last 30 days."
          testId="efficacy-denied-tools-breakdown"
          action={<Chip tone="plain">Last 30 days</Chip>}
        >
          {toolsError && !toolsData ? (
            <LoadError what="Blocked tools" detail={toolsError} onRetry={() => void loadTelemetry()} />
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

                {policyBlockPareto.length > 0 ? (
                  <div className="space-y-2" data-testid="policy-block-pareto-breakdown">
                    <p className="text-caption font-medium text-muted">Policy rejections by rule</p>
                    <BarList
                      label="Gateway policy rejections by rule"
                      items={policyBlockPareto.map((row) => ({
                        id: row.code,
                        label: row.label,
                        value: row.count,
                        display: formatCount(row.count),
                        right: `${row.users} ${row.users === 1 ? 'user' : 'users'}`,
                        color: row.color,
                      }))}
                    />
                  </div>
                ) : null}

                {denied.topDeniedItems.length === 0 && policyBlockPareto.length === 0 ? (
                  <div className="rounded-xl border border-line bg-paper/40 py-6">
                    <EmptyArt
                      size="sm"
                      scene="shield"
                      title="No blocked tool calls"
                      detail={
                        denied.errorToolCalls > 0
                          ? `${formatCount(denied.errorToolCalls)} runtime tool errors occurred outside policy blocks.`
                          : 'All tool and MCP invocations stayed within policy.'
                      }
                    />
                  </div>
                ) : denied.topDeniedItems.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-caption font-medium text-muted">
                      Top blocked tools &amp; MCP servers
                    </p>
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
                ) : null}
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
