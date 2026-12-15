import { escapeFinOpsCsvCell } from './finopsEngine.js';
import type {
  ClientFleetRow,
  HookOutcomeRow,
  McpServerUsageRow,
  ScopeType,
  ToolCategory,
  ToolCategoryMixRow,
  ToolDailyPoint,
  ToolExecutionStatus,
  ToolLeaderboardRow,
  ToolScopeBreakdownRow,
  ToolUsageEvent,
} from './types.js';

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
  filesystem: 'Filesystem & Edits',
  terminal: 'Terminal & Commands',
  code_search: 'Code Search',
  mcp: 'MCP Servers',
  web_browser: 'Web & Browser',
  subagent: 'Subagents & Workflows',
  planning: 'Planning & Skills',
  hook: 'Lifecycle Hooks',
  command: 'IDE Commands',
  other: 'Other Tools',
};

const FILESYSTEM_TOOLS = new Set([
  'read_file',
  'view_file',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'list_dir',
  'list_directory',
  'view_file_outline',
  'view_code_item',
  'create_file',
  'delete_file',
  'move_file',
  'apply_patch',
  'read_notebook',
  'edit_notebook',
]);

const TERMINAL_TOOLS = new Set([
  'run_command',
  'command_status',
  'send_command_input',
  'read_terminal',
  'bash',
  'shell',
  'execute_command',
  'terminal',
  'manage_task',
]);

const CODE_SEARCH_TOOLS = new Set([
  'grep_search',
  'find_by_name',
  'code_search',
  'codebase_search',
  'ripgrep',
  'glob',
  'search_files',
  'find_files',
  'cs',
]);

const WEB_BROWSER_TOOLS = new Set([
  'search_web',
  'web_search',
  'read_url_content',
  'fetch_url',
  'web_fetch',
  'open_browser_url',
  'browser_subagent',
  'read_browser_page',
  'moma_search',
]);

const SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'send_message',
  'manage_subagents',
  'swarm',
  'run_workflow',
  'spawn_agent',
]);

const PLANNING_TOOLS = new Set([
  'update_steps',
  'update_focus',
  'ask_question',
  'schedule',
  'skill_search',
  'search_marketplace',
  'list_resources',
  'read_resource',
  'task_boundary',
  'notify_user',
]);

const MCP_DOUBLE_UNDERSCORE_RE = /^mcp__([^_][^/]*?)__(.+)$/i;
const MCP_COLON_RE = /^mcp:([^:]+):(.+)$/i;
const MCP_SINGLE_UNDERSCORE_RE = /^mcp_([a-z0-9][a-z0-9-]*)_(.+)$/i;
const SERVER_COLON_RE = /^([a-z0-9][a-z0-9_-]{1,40}):([a-z0-9][a-z0-9_.-]+)$/i;

export function sanitizeToolName(raw: string | null | undefined): string {
  if (!raw) return '';
  return String(raw)
    .trim()
    .replace(/[\x00-\x1f\x7f\s]+/g, '_')
    .slice(0, 128);
}

/**
 * Deterministic tool classifier synchronized with `gateway/otel_ingest.py`.
 */
export function classifyToolName(
  rawToolName: string | null | undefined,
  stepType?: string | null,
): { category: ToolCategory; mcpServer: string | null } {
  const name = sanitizeToolName(rawToolName);
  const lower = name.toLowerCase();
  const stepUpper = String(stepType ?? '').trim().toUpperCase();

  for (const rx of [MCP_DOUBLE_UNDERSCORE_RE, MCP_COLON_RE, MCP_SINGLE_UNDERSCORE_RE]) {
    const m = rx.exec(name);
    if (m) {
      const server = m[1].trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64);
      return { category: 'mcp', mcpServer: server || 'unknown-mcp' };
    }
  }

  if (stepUpper.includes('MCP_TOOL')) {
    const mColon = SERVER_COLON_RE.exec(name);
    return {
      category: 'mcp',
      mcpServer: mColon ? mColon[1].toLowerCase().slice(0, 64) : 'mcp-server',
    };
  }

  let base = lower.startsWith('default_api:') ? lower.slice('default_api:'.length) : lower;
  if (base.startsWith('functions.')) {
    base = base.slice('functions.'.length);
  }

  if (
    FILESYSTEM_TOOLS.has(base) ||
    stepUpper.includes('VIEW_FILE') ||
    stepUpper.includes('WRITE_TO_FILE') ||
    stepUpper.includes('CODE_ACTION') ||
    stepUpper.includes('LIST_DIRECTORY')
  ) {
    return { category: 'filesystem', mcpServer: null };
  }
  if (
    TERMINAL_TOOLS.has(base) ||
    stepUpper.includes('RUN_COMMAND') ||
    stepUpper.includes('COMMAND_STATUS')
  ) {
    return { category: 'terminal', mcpServer: null };
  }
  if (
    CODE_SEARCH_TOOLS.has(base) ||
    stepUpper.includes('GREP_SEARCH') ||
    stepUpper.includes('CODE_SEARCH') ||
    stepUpper.includes('FIND_BY_NAME')
  ) {
    return { category: 'code_search', mcpServer: null };
  }
  if (
    WEB_BROWSER_TOOLS.has(base) ||
    base.startsWith('browser_') ||
    base.startsWith('fetch_') ||
    stepUpper.includes('BROWSER') ||
    stepUpper.includes('SEARCH_WEB') ||
    stepUpper.includes('READ_URL')
  ) {
    return { category: 'web_browser', mcpServer: null };
  }
  if (
    SUBAGENT_TOOLS.has(base) ||
    stepUpper.includes('SUBAGENT') ||
    stepUpper.includes('SWARM')
  ) {
    return { category: 'subagent', mcpServer: null };
  }
  if (PLANNING_TOOLS.has(base)) {
    return { category: 'planning', mcpServer: null };
  }

  const mGeneric = SERVER_COLON_RE.exec(name);
  if (
    mGeneric &&
    !['default_api', 'builtin', 'local', 'core'].includes(mGeneric[1].toLowerCase())
  ) {
    return { category: 'mcp', mcpServer: mGeneric[1].toLowerCase().slice(0, 64) };
  }

  return { category: 'other', mcpServer: null };
}

function statusPriority(status: ToolExecutionStatus): number {
  switch (status) {
    case 'DENIED':
      return 5;
    case 'ERROR':
      return 4;
    case 'CANCELED':
      return 3;
    case 'DONE':
      return 2;
    case 'PROPOSED':
    default:
      return 1;
  }
}

function normalizeToolCallId(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const idx = s.indexOf('__thought__');
  return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

/**
 * Coalesces Layer 1 (`gateway_wire`) and Layer 2 (`client_otlp`) events that share
 * the same `toolCallId` (stripping Gemini `__thought__<sig>` suffixes), preferring
 * `client_otlp` for true execution duration/status while preserving `gateway_wire`
 * cost attribution, model, and payload token metrics. Also merges id-less native
 * GenAI `functionResponse` result rows onto their matching preceding tool call.
 */
export function coalesceToolUsageEvents(rawEvents: ToolUsageEvent[]): {
  events: ToolUsageEvent[];
  deduplicatedCount: number;
} {
  const byKey = new Map<string, ToolUsageEvent>();
  let deduplicatedCount = 0;

  for (const ev of rawEvents) {
    const cleanCallId = normalizeToolCallId(ev.toolCallId);
    const key =
      ev.eventKind === 'tool_execution' && cleanCallId.length > 0
        ? `call:${ev.orgId}:${ev.userId}:${cleanCallId}`
        : `ev:${ev.eventId}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...ev, toolCallId: cleanCallId || ev.toolCallId });
      continue;
    }

    deduplicatedCount += 1;
    const incomingIsOtlp = ev.telemetrySource === 'client_otlp';
    const existingIsOtlp = existing.telemetrySource === 'client_otlp';

    const mergedStatus: ToolExecutionStatus = incomingIsOtlp
      ? ev.status
      : existingIsOtlp
        ? existing.status
        : statusPriority(ev.status) >= statusPriority(existing.status)
          ? ev.status
          : existing.status;

    byKey.set(key, {
      ...existing,
      toolCallId: cleanCallId || existing.toolCallId,
      eventTs: ev.eventTs < existing.eventTs ? ev.eventTs : existing.eventTs,
      telemetrySource:
        incomingIsOtlp || existingIsOtlp ? 'client_otlp' : existing.telemetrySource,
      requestId: existing.requestId ?? ev.requestId,
      traceId: existing.traceId ?? ev.traceId,
      conversationId: ev.conversationId ?? existing.conversationId,
      trajectoryId: ev.trajectoryId ?? existing.trajectoryId,
      executionId: ev.executionId ?? existing.executionId,
      clientSurface:
        incomingIsOtlp && ev.clientSurface !== 'antigravity'
          ? ev.clientSurface
          : existing.clientSurface,
      clientVersion: ev.clientVersion ?? existing.clientVersion,
      servedModel: existing.servedModel ?? ev.servedModel,
      toolName: incomingIsOtlp && ev.toolName ? ev.toolName : existing.toolName || ev.toolName,
      toolCategory:
        incomingIsOtlp && ev.toolCategory !== 'other'
          ? ev.toolCategory
          : existing.toolCategory !== 'other'
            ? existing.toolCategory
            : ev.toolCategory,
      mcpServer: ev.mcpServer ?? existing.mcpServer,
      stepType: ev.stepType ?? existing.stepType,
      status: mergedStatus,
      errorCode: incomingIsOtlp
        ? (ev.errorCode ?? existing.errorCode)
        : (existing.errorCode ?? ev.errorCode),
      durationMs: incomingIsOtlp
        ? (ev.durationMs ?? existing.durationMs)
        : (existing.durationMs ?? ev.durationMs),
      argBytes:
        Math.max(existing.argBytes ?? 0, ev.argBytes ?? 0) || null,
      resultBytes:
        Math.max(existing.resultBytes ?? 0, ev.resultBytes ?? 0) || null,
      resultEstTokens:
        Math.max(existing.resultEstTokens ?? 0, ev.resultEstTokens ?? 0) || null,
      declaredToolCount:
        Math.max(existing.declaredToolCount ?? 0, ev.declaredToolCount ?? 0) || null,
      toolSchemaEstTokens:
        Math.max(existing.toolSchemaEstTokens ?? 0, ev.toolSchemaEstTokens ?? 0) || null,
      attributedUsd:
        existing.attributedUsd !== null && existing.attributedUsd > 0
          ? existing.attributedUsd
          : ev.attributedUsd,
      generatorInvocations: existing.generatorInvocations ?? ev.generatorInvocations,
      programmingLanguage: existing.programmingLanguage ?? ev.programmingLanguage,
      terminationReason: existing.terminationReason ?? ev.terminationReason,
    });
  }

  // Secondary pass: fold id-less native GenAI `functionResponse` result rows (next-turn wire payload)
  // onto the nearest preceding tool_execution row for the same (orgId, userId, toolName) within 60s.
  const entries = Array.from(byKey.values()).sort((a, b) => a.eventTs.localeCompare(b.eventTs));
  const mergedOut: ToolUsageEvent[] = [];
  for (const ev of entries) {
    const isIdlessWireResult =
      ev.eventKind === 'tool_execution' &&
      ev.telemetrySource === 'gateway_wire' &&
      !ev.toolCallId &&
      (ev.resultEstTokens ?? 0) > 0 &&
      (ev.attributedUsd === null || ev.attributedUsd === 0);

    if (isIdlessWireResult) {
      const evMs = Date.parse(ev.eventTs);
      let matched: ToolUsageEvent | null = null;
      for (let i = mergedOut.length - 1; i >= 0; i -= 1) {
        const cand = mergedOut[i];
        if (
          cand.eventKind !== 'tool_execution' ||
          cand.orgId !== ev.orgId ||
          cand.userId !== ev.userId ||
          cand.toolName !== ev.toolName ||
          (cand.resultEstTokens ?? 0) > 0
        ) {
          continue;
        }
        const candMs = Date.parse(cand.eventTs);
        if (Number.isFinite(evMs) && Number.isFinite(candMs)) {
          const diffMs = evMs - candMs;
          if (diffMs >= -5_000 && diffMs <= 60_000) {
            matched = cand;
            break;
          }
        }
      }
      if (matched) {
        deduplicatedCount += 1;
        matched.resultBytes = Math.max(matched.resultBytes ?? 0, ev.resultBytes ?? 0) || null;
        matched.resultEstTokens =
          Math.max(matched.resultEstTokens ?? 0, ev.resultEstTokens ?? 0) || null;
        if (matched.telemetrySource !== 'client_otlp' && statusPriority(ev.status) > statusPriority(matched.status)) {
          matched.status = ev.status;
        }
        continue;
      }
    }
    mergedOut.push(ev);
  }

  return {
    events: mergedOut.sort((a, b) => b.eventTs.localeCompare(a.eventTs)),
    deduplicatedCount,
  };
}

export function percentile(sortedValues: number[], pct: number): number | null {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx]);
}

function roundNum(val: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

export interface ComputeToolAnalyticsInput {
  rawEvents: ToolUsageEvent[];
  previousPeriodToolCount: number;
  dayKeys: string[];
  timeZone: string;
  childScopeType: ScopeType;
  scopeLabels: Map<string, { name: string; subtitle?: string | null }>;
  inferenceTotals?: {
    totalRequests: number;
    totalInputTokens: number;
    totalSchemaEstTokens: number;
    blendedInputUsdPer1m: number;
  };
  otlpEndpointUrl: string;
  search?: string;
  sortBy?: 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc';
  page?: number;
  pageSize?: number;
}

function eventDateKeyInTz(isoTs: string, timeZone: string): string {
  try {
    const d = new Date(isoTs);
    if (Number.isNaN(d.getTime())) return isoTs.slice(0, 10);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    return isoTs.slice(0, 10);
  }
}

export function computeToolAnalytics(input: ComputeToolAnalyticsInput) {
  const gatewayWireEvents = input.rawEvents.filter((e) => e.telemetrySource === 'gateway_wire').length;
  const clientOtlpEvents = input.rawEvents.filter((e) => e.telemetrySource === 'client_otlp').length;
  const clientOtlpUsers = new Set(
    input.rawEvents.filter((e) => e.telemetrySource === 'client_otlp').map((e) => e.userEmail),
  ).size;

  const { events, deduplicatedCount } = coalesceToolUsageEvents(input.rawEvents);

  const toolExecs = events.filter((e) => e.eventKind === 'tool_execution');
  const agentTurns = events.filter((e) => e.eventKind === 'agent_turn');
  const hookExecs = events.filter((e) => e.eventKind === 'hook_execution');

  const totalInvocations = toolExecs.length;
  const mcpInvocations = toolExecs.filter((e) => e.toolCategory === 'mcp' || e.mcpServer).length;
  const builtinInvocations = totalInvocations - mcpInvocations;
  const errorCount = toolExecs.filter((e) => e.status === 'ERROR').length;
  const deniedCount = toolExecs.filter((e) => e.status === 'DENIED').length;
  const canceledCount = toolExecs.filter((e) => e.status === 'CANCELED').length;
  const successCount = totalInvocations - errorCount - deniedCount - canceledCount;
  const successRatePct =
    totalInvocations > 0 ? roundNum((successCount / totalInvocations) * 100, 1) : 100;

  const durations = toolExecs
    .map((e) => e.durationMs)
    .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);

  const toolResultEstTokens = toolExecs.reduce((acc, e) => acc + Math.max(0, e.resultEstTokens ?? 0), 0);
  // Tool schemas are billed once per inference request, not once per tool call inside a multi-tool turn.
  const schemaByRequest = new Map<string, number>();
  for (const e of toolExecs) {
    const schemaTok = Math.max(0, e.toolSchemaEstTokens ?? 0);
    if (schemaTok <= 0) continue;
    const reqKey = e.requestId ?? e.eventId;
    schemaByRequest.set(reqKey, Math.max(schemaByRequest.get(reqKey) ?? 0, schemaTok));
  }
  const dedupWireSchemaTokens = Array.from(schemaByRequest.values()).reduce((a, b) => a + b, 0);
  const inferenceSchemaTokens = Math.max(0, input.inferenceTotals?.totalSchemaEstTokens ?? 0);
  const toolSchemaEstTokens =
    inferenceSchemaTokens > 0 ? inferenceSchemaTokens : dedupWireSchemaTokens;
  const totalInputTokens = input.inferenceTotals?.totalInputTokens ?? 0;
  const blendedInputUsdPer1m = input.inferenceTotals?.blendedInputUsdPer1m ?? 2.0;
  const combinedToolInputTokens = toolSchemaEstTokens + toolResultEstTokens;
  const toolTokenTaxSharePct =
    totalInputTokens > 0
      ? roundNum(Math.min(100, (combinedToolInputTokens / totalInputTokens) * 100), 1)
      : null;
  const estimatedToolTokenTaxUsd = roundNum(
    (combinedToolInputTokens / 1_000_000) * blendedInputUsdPer1m,
    4,
  );

  const totalRequests = input.inferenceTotals?.totalRequests ?? 0;
  const avgToolsPerInferenceTurn =
    totalRequests > 0 ? roundNum(totalInvocations / totalRequests, 2) : 0;

  const turnInvCounts = agentTurns
    .map((t) => t.generatorInvocations)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  const avgLlmCallsPerAgentTurn =
    turnInvCounts.length > 0
      ? roundNum(turnInvCounts.reduce((a, b) => a + b, 0) / turnInvCounts.length, 2)
      : null;

  const hookDeniedCount = hookExecs.filter((h) => h.status === 'DENIED').length;
  const invocationsDeltaPct =
    input.previousPeriodToolCount > 0
      ? roundNum(
          ((totalInvocations - input.previousPeriodToolCount) / input.previousPeriodToolCount) * 100,
          1,
        )
      : null;

  // Daily trend
  const dailyMap = new Map<string, ToolDailyPoint>();
  for (const day of input.dayKeys) {
    dailyMap.set(day, {
      date: day,
      totalInvocations: 0,
      errorCount: 0,
      errorRatePct: 0,
      filesystem: 0,
      terminal: 0,
      codeSearch: 0,
      mcp: 0,
      webBrowser: 0,
      subagent: 0,
      planning: 0,
      other: 0,
    });
  }
  for (const ev of toolExecs) {
    const dk = eventDateKeyInTz(ev.eventTs, input.timeZone);
    let bucket = dailyMap.get(dk);
    if (!bucket) {
      bucket = {
        date: dk,
        totalInvocations: 0,
        errorCount: 0,
        errorRatePct: 0,
        filesystem: 0,
        terminal: 0,
        codeSearch: 0,
        mcp: 0,
        webBrowser: 0,
        subagent: 0,
        planning: 0,
        other: 0,
      };
      dailyMap.set(dk, bucket);
    }
    bucket.totalInvocations += 1;
    if (ev.status === 'ERROR' || ev.status === 'DENIED') bucket.errorCount += 1;
    switch (ev.toolCategory) {
      case 'filesystem':
        bucket.filesystem += 1;
        break;
      case 'terminal':
        bucket.terminal += 1;
        break;
      case 'code_search':
        bucket.codeSearch += 1;
        break;
      case 'mcp':
        bucket.mcp += 1;
        break;
      case 'web_browser':
        bucket.webBrowser += 1;
        break;
      case 'subagent':
        bucket.subagent += 1;
        break;
      case 'planning':
        bucket.planning += 1;
        break;
      default:
        bucket.other += 1;
        break;
    }
  }
  const dailyTrend = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      ...d,
      errorRatePct:
        d.totalInvocations > 0 ? roundNum((d.errorCount / d.totalInvocations) * 100, 1) : 0,
    }));

  // Category mix
  const catBuckets = new Map<
    ToolCategory,
    { invocations: number; errorCount: number; attributedUsd: number }
  >();
  for (const ev of toolExecs) {
    const cur = catBuckets.get(ev.toolCategory) ?? {
      invocations: 0,
      errorCount: 0,
      attributedUsd: 0,
    };
    cur.invocations += 1;
    if (ev.status === 'ERROR' || ev.status === 'DENIED') cur.errorCount += 1;
    cur.attributedUsd += Math.max(0, ev.attributedUsd ?? 0);
    catBuckets.set(ev.toolCategory, cur);
  }
  const categoryMix: ToolCategoryMixRow[] = Array.from(catBuckets.entries())
    .map(([category, v]) => ({
      category,
      label: TOOL_CATEGORY_LABELS[category] ?? category,
      invocations: v.invocations,
      sharePct: totalInvocations > 0 ? roundNum((v.invocations / totalInvocations) * 100, 1) : 0,
      errorCount: v.errorCount,
      errorRatePct: v.invocations > 0 ? roundNum((v.errorCount / v.invocations) * 100, 1) : 0,
      attributedUsd: roundNum(v.attributedUsd, 4),
    }))
    .sort((a, b) => b.invocations - a.invocations);

  // Per-tool leaderboard
  const toolBuckets = new Map<
    string,
    {
      category: ToolCategory;
      mcpServer: string | null;
      invocations: number;
      successCount: number;
      errorCount: number;
      deniedCount: number;
      canceledCount: number;
      durations: number[];
      resultTokensSum: number;
      resultTokensCount: number;
      attributedUsd: number;
      users: Set<string>;
      hasOtlp: boolean;
    }
  >();

  for (const ev of toolExecs) {
    const cur = toolBuckets.get(ev.toolName) ?? {
      category: ev.toolCategory,
      mcpServer: ev.mcpServer,
      invocations: 0,
      successCount: 0,
      errorCount: 0,
      deniedCount: 0,
      canceledCount: 0,
      durations: [],
      resultTokensSum: 0,
      resultTokensCount: 0,
      attributedUsd: 0,
      users: new Set<string>(),
      hasOtlp: false,
    };
    cur.invocations += 1;
    if (ev.status === 'ERROR') cur.errorCount += 1;
    else if (ev.status === 'DENIED') cur.deniedCount += 1;
    else if (ev.status === 'CANCELED') cur.canceledCount += 1;
    else cur.successCount += 1;
    if (typeof ev.durationMs === 'number' && ev.durationMs >= 0) {
      cur.durations.push(ev.durationMs);
    }
    if (typeof ev.resultEstTokens === 'number' && ev.resultEstTokens > 0) {
      cur.resultTokensSum += ev.resultEstTokens;
      cur.resultTokensCount += 1;
    }
    cur.attributedUsd += Math.max(0, ev.attributedUsd ?? 0);
    cur.users.add(ev.userEmail);
    if (ev.telemetrySource === 'client_otlp') cur.hasOtlp = true;
    toolBuckets.set(ev.toolName, cur);
  }

  let allTools: ToolLeaderboardRow[] = Array.from(toolBuckets.entries()).map(([toolName, v]) => {
    v.durations.sort((a, b) => a - b);
    const bad = v.errorCount + v.deniedCount;
    return {
      toolName,
      category: v.category,
      mcpServer: v.mcpServer,
      invocations: v.invocations,
      sharePct: totalInvocations > 0 ? roundNum((v.invocations / totalInvocations) * 100, 1) : 0,
      successCount: v.successCount,
      errorCount: v.errorCount,
      deniedCount: v.deniedCount,
      canceledCount: v.canceledCount,
      successRatePct: v.invocations > 0 ? roundNum((v.successCount / v.invocations) * 100, 1) : 100,
      errorRatePct: v.invocations > 0 ? roundNum((bad / v.invocations) * 100, 1) : 0,
      p50DurationMs: percentile(v.durations, 50),
      p95DurationMs: percentile(v.durations, 95),
      avgResultEstTokens:
        v.resultTokensCount > 0 ? Math.round(v.resultTokensSum / v.resultTokensCount) : 0,
      attributedUsd: roundNum(v.attributedUsd, 4),
      uniqueUsers: v.users.size,
      primarySource: v.hasOtlp ? 'client_otlp' : 'gateway_wire',
    };
  });

  const searchLower = (input.search ?? '').trim().toLowerCase();
  if (searchLower) {
    allTools = allTools.filter(
      (t) =>
        t.toolName.toLowerCase().includes(searchLower) ||
        t.category.toLowerCase().includes(searchLower) ||
        (t.mcpServer ?? '').toLowerCase().includes(searchLower),
    );
  }

  const sortBy = input.sortBy ?? 'invocations_desc';
  allTools.sort((a, b) => {
    switch (sortBy) {
      case 'spend_desc':
        return b.attributedUsd - a.attributedUsd || b.invocations - a.invocations;
      case 'error_rate_desc':
        return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
      case 'latency_desc':
        return (b.p95DurationMs ?? -1) - (a.p95DurationMs ?? -1) || b.invocations - a.invocations;
      case 'name_asc':
        return a.toolName.localeCompare(b.toolName);
      case 'invocations_desc':
      default:
        return b.invocations - a.invocations || b.attributedUsd - a.attributedUsd;
    }
  });

  const page = Math.max(1, input.page ?? 1);
  const pageSize = Math.max(1, input.pageSize ?? 25);
  const totalTools = allTools.length;
  const totalPages = Math.max(1, Math.ceil(totalTools / pageSize));
  const pagedTools = allTools.slice((page - 1) * pageSize, page * pageSize);

  // MCP server rollups
  const mcpMap = new Map<
    string,
    {
      tools: Map<string, number>;
      invocations: number;
      errorCount: number;
      durations: number[];
      attributedUsd: number;
      resultEstTokens: number;
      users: Set<string>;
    }
  >();
  for (const ev of toolExecs) {
    if (!ev.mcpServer) continue;
    const cur = mcpMap.get(ev.mcpServer) ?? {
      tools: new Map<string, number>(),
      invocations: 0,
      errorCount: 0,
      durations: [],
      attributedUsd: 0,
      resultEstTokens: 0,
      users: new Set<string>(),
    };
    cur.invocations += 1;
    cur.tools.set(ev.toolName, (cur.tools.get(ev.toolName) ?? 0) + 1);
    if (ev.status === 'ERROR' || ev.status === 'DENIED') cur.errorCount += 1;
    if (typeof ev.durationMs === 'number' && ev.durationMs >= 0) cur.durations.push(ev.durationMs);
    cur.attributedUsd += Math.max(0, ev.attributedUsd ?? 0);
    cur.resultEstTokens += Math.max(0, ev.resultEstTokens ?? 0);
    cur.users.add(ev.userEmail);
    mcpMap.set(ev.mcpServer, cur);
  }
  const mcpServers: McpServerUsageRow[] = Array.from(mcpMap.entries())
    .map(([mcpServer, v]) => {
      v.durations.sort((a, b) => a - b);
      const topTools = Array.from(v.tools.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([n]) => n);
      return {
        mcpServer,
        toolCount: v.tools.size,
        topTools,
        invocations: v.invocations,
        shareOfMcpPct:
          mcpInvocations > 0 ? roundNum((v.invocations / mcpInvocations) * 100, 1) : 0,
        errorRatePct: v.invocations > 0 ? roundNum((v.errorCount / v.invocations) * 100, 1) : 0,
        p95DurationMs: percentile(v.durations, 95),
        attributedUsd: roundNum(v.attributedUsd, 4),
        resultEstTokens: v.resultEstTokens,
        uniqueUsers: v.users.size,
      };
    })
    .sort((a, b) => b.invocations - a.invocations);

  // Hook outcomes
  const hookMap = new Map<
    string,
    { invocations: number; allowed: number; denied: number; error: number; durSum: number; durCnt: number }
  >();
  for (const h of hookExecs) {
    const cur = hookMap.get(h.toolName) ?? {
      invocations: 0,
      allowed: 0,
      denied: 0,
      error: 0,
      durSum: 0,
      durCnt: 0,
    };
    cur.invocations += 1;
    if (h.status === 'DENIED') cur.denied += 1;
    else if (h.status === 'ERROR') cur.error += 1;
    else cur.allowed += 1;
    if (typeof h.durationMs === 'number' && h.durationMs >= 0) {
      cur.durSum += h.durationMs;
      cur.durCnt += 1;
    }
    hookMap.set(h.toolName, cur);
  }
  const hookOutcomes: HookOutcomeRow[] = Array.from(hookMap.entries())
    .map(([hookName, v]) => ({
      hookName,
      invocations: v.invocations,
      allowedCount: v.allowed,
      deniedCount: v.denied,
      errorCount: v.error,
      avgDurationMs: v.durCnt > 0 ? Math.round(v.durSum / v.durCnt) : null,
    }))
    .sort((a, b) => b.invocations - a.invocations);

  // Client fleet versions & surfaces (carry known OTLP version per user+surface so OTLP-enabled
  // users aren't double-listed under a synthetic `gateway-wire-only` fleet bucket)
  const knownOtlpVersionByUserSurface = new Map<string, string>();
  for (const ev of events) {
    if (ev.telemetrySource === 'client_otlp' && ev.clientVersion) {
      knownOtlpVersionByUserSurface.set(
        `${ev.userEmail}::${ev.clientSurface || 'antigravity'}`,
        ev.clientVersion,
      );
    }
  }
  const fleetMap = new Map<string, { surface: string; version: string; events: number; users: Set<string>; otlp: boolean }>();
  for (const ev of events) {
    const surface = ev.clientSurface || 'antigravity';
    const knownVer = knownOtlpVersionByUserSurface.get(`${ev.userEmail}::${surface}`);
    const version = ev.clientVersion || knownVer || 'gateway-wire-only';
    const k = `${surface}::${version}`;
    const cur = fleetMap.get(k) ?? {
      surface,
      version,
      events: 0,
      users: new Set<string>(),
      otlp: false,
    };
    cur.events += 1;
    cur.users.add(ev.userEmail);
    if (ev.telemetrySource === 'client_otlp' || Boolean(knownVer)) cur.otlp = true;
    fleetMap.set(k, cur);
  }
  const clientFleet: ClientFleetRow[] = Array.from(fleetMap.values())
    .map((v) => ({
      clientSurface: v.surface,
      clientVersion: v.version,
      events: v.events,
      uniqueUsers: v.users.size,
      otlpEnabled: v.otlp,
    }))
    .sort((a, b) => b.events - a.events)
    .slice(0, 12);

  // Scope breakdown (by child scope: bu / team / user)
  const scopeMap = new Map<
    string,
    {
      invocations: number;
      mcpInvocations: number;
      errorCount: number;
      attributedUsd: number;
      resultEstTokens: number;
      toolCounts: Map<string, number>;
      users: Set<string>;
      fallbackName: string;
    }
  >();
  for (const ev of toolExecs) {
    const sid =
      input.childScopeType === 'bu'
        ? ev.buId
        : input.childScopeType === 'team'
          ? ev.teamId
          : ev.userId;
    const fallbackName = input.childScopeType === 'user' ? ev.userEmail : sid;
    const cur = scopeMap.get(sid) ?? {
      invocations: 0,
      mcpInvocations: 0,
      errorCount: 0,
      attributedUsd: 0,
      resultEstTokens: 0,
      toolCounts: new Map<string, number>(),
      users: new Set<string>(),
      fallbackName,
    };
    cur.invocations += 1;
    if (ev.toolCategory === 'mcp' || ev.mcpServer) cur.mcpInvocations += 1;
    if (ev.status === 'ERROR' || ev.status === 'DENIED') cur.errorCount += 1;
    cur.attributedUsd += Math.max(0, ev.attributedUsd ?? 0);
    cur.resultEstTokens += Math.max(0, ev.resultEstTokens ?? 0);
    cur.toolCounts.set(ev.toolName, (cur.toolCounts.get(ev.toolName) ?? 0) + 1);
    cur.users.add(ev.userEmail);
    scopeMap.set(sid, cur);
  }
  const byScope: ToolScopeBreakdownRow[] = Array.from(scopeMap.entries())
    .map(([scopeId, v]) => {
      const lbl = input.scopeLabels.get(scopeId);
      const topTool =
        Array.from(v.toolCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      return {
        scopeType: input.childScopeType,
        scopeId,
        scopeName: lbl?.name ?? v.fallbackName,
        subtitle: lbl?.subtitle ?? null,
        invocations: v.invocations,
        mcpInvocations: v.mcpInvocations,
        errorCount: v.errorCount,
        errorRatePct: v.invocations > 0 ? roundNum((v.errorCount / v.invocations) * 100, 1) : 0,
        attributedUsd: roundNum(v.attributedUsd, 4),
        resultEstTokens: v.resultEstTokens,
        topTool,
        uniqueUsers: v.users.size,
      };
    })
    .sort((a, b) => b.invocations - a.invocations);

  return {
    coverage: {
      gatewayWireActive: gatewayWireEvents > 0,
      gatewayWireEvents,
      clientOtlpActive: clientOtlpEvents > 0,
      clientOtlpEvents,
      clientOtlpUsers,
      deduplicatedCount,
      otlpEndpointUrl: input.otlpEndpointUrl,
    },
    summary: {
      totalInvocations,
      previousPeriodInvocations: input.previousPeriodToolCount,
      invocationsDeltaPct,
      builtinInvocations,
      mcpInvocations,
      mcpSharePct:
        totalInvocations > 0 ? roundNum((mcpInvocations / totalInvocations) * 100, 1) : 0,
      successRatePct,
      errorCount,
      deniedCount,
      canceledCount,
      activeMcpServers: mcpServers.length,
      distinctToolsUsed: toolBuckets.size,
      toolSchemaEstTokens,
      toolResultEstTokens,
      toolTokenTaxSharePct,
      estimatedToolTokenTaxUsd,
      avgToolsPerInferenceTurn,
      p50DurationMs: percentile(durations, 50),
      p95DurationMs: percentile(durations, 95),
      avgLlmCallsPerAgentTurn,
      totalAgentTurns: agentTurns.length,
      totalHookEvaluations: hookExecs.length,
      hookDeniedCount,
    },
    dailyTrend,
    categoryMix,
    topTools: pagedTools,
    allTools,
    mcpServers,
    hookOutcomes,
    clientFleet,
    byScope,
    tablePagination: {
      page,
      pageSize,
      totalTools,
      totalPages,
    },
  };
}

export function buildToolsExportCsv(rows: ToolLeaderboardRow[]): string {
  const header = [
    'tool_name',
    'category',
    'mcp_server',
    'invocations',
    'share_pct',
    'success_rate_pct',
    'error_count',
    'denied_count',
    'canceled_count',
    'p50_duration_ms',
    'p95_duration_ms',
    'avg_result_est_tokens',
    'attributed_usd',
    'unique_users',
    'primary_source',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.toolName,
        r.category,
        r.mcpServer ?? '',
        r.invocations,
        r.sharePct,
        r.successRatePct,
        r.errorCount,
        r.deniedCount,
        r.canceledCount,
        r.p50DurationMs ?? '',
        r.p95DurationMs ?? '',
        r.avgResultEstTokens,
        r.attributedUsd,
        r.uniqueUsers,
        r.primarySource,
      ]
        .map(escapeFinOpsCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
