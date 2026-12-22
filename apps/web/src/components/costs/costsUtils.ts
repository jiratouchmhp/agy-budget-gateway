import type {
  BudgetDecision,
  FinOpsEvent,
  FinOpsStatusClass,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  TelemetrySourceId,
  ToolCategory,
  ToolExecutionStatus,
  ToolTelemetrySource,
} from '@agy/shared';
import type { SelectedPeriod } from '../ui/ScopeBar';
import type { TagTone } from '../StatusTag';
import {
  formatDisplayCurrency,
  formatProviderLabel,
  isLocalDisplayCurrencyActive,
} from '../../utils/format';

export type ProviderFilter = 'all' | 'google' | 'anthropic' | 'openai' | 'xai';

export const PROVIDER_FILTER_OPTIONS: ReadonlyArray<{ id: ProviderFilter; label: string }> = [
  { id: 'all', label: 'All providers' },
  { id: 'google', label: 'Google' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'xai', label: 'xAI' },
];

export const TELEMETRY_SOURCE_OPTIONS: ReadonlyArray<{
  id: TelemetrySourceId;
  label: string;
  hint: string;
}> = [
  { id: 'all', label: 'All sources', hint: 'Gateway and direct Vertex AI combined' },
  { id: 'custom_logs', label: 'Gateway logs', hint: 'Requests recorded by the gateway' },
  { id: 'litellm', label: 'LiteLLM', hint: 'Usage reported by LiteLLM' },
  {
    id: 'antigravity_direct',
    label: 'Direct Vertex AI',
    hint: 'Direct Vertex AI pay-as-you-go traffic',
  },
];

export function parseProviderFilter(raw?: string): ProviderFilter {
  if (raw === 'google' || raw === 'anthropic' || raw === 'openai' || raw === 'xai') {
    return raw;
  }
  return 'all';
}

export function parseTelemetrySource(raw?: string): TelemetrySourceId {
  if (raw === 'custom_logs' || raw === 'litellm' || raw === 'antigravity_direct') {
    return raw;
  }
  return 'all';
}

export function telemetrySourceLabel(source: TelemetrySourceId): string {
  return TELEMETRY_SOURCE_OPTIONS.find((opt) => opt.id === source)?.label ?? 'All sources';
}

export function providerFilterLabel(provider: ProviderFilter): string {
  if (provider === 'all') return 'All providers';
  return formatProviderLabel(provider);
}

/**
 * Money in summaries: no cents from $100 up; cents below $100; sub-cent below $0.01.
 * Follows the organization's configured display currency.
 */
export function formatMoneySummary(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(safe);
  }
  const abs = Math.abs(safe);
  if (abs === 0 || abs >= 100) {
    return formatDisplayCurrency(safe, { decimals: 0 });
  }
  return formatDisplayCurrency(safe, { decimals: abs < 0.01 ? 4 : 2 });
}

/**
 * Money in tables: cents below $100, whole dollars from $100 up (or 4 decimals below $0.01).
 */
export function formatMoneyTable(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(safe);
  }
  const abs = Math.abs(safe);
  if (abs === 0) return '$0.00';
  if (abs >= 100) return formatDisplayCurrency(safe, { decimals: 0 });
  return formatDisplayCurrency(safe, { decimals: abs < 0.01 ? 4 : 2 });
}

/**
 * Money for a single request row: keeps sub-cent precision below $1.
 */
export function formatMoneyRequest(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(safe);
  }
  const abs = Math.abs(safe);
  if (abs === 0) return '$0.00';
  if (abs < 1) return formatDisplayCurrency(safe, { decimals: 4 });
  return formatDisplayCurrency(safe, { decimals: 2 });
}

/**
 * Compact axis tick formatter for charts.
 */
export function formatMoneyAxis(usd: number): string {
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(usd, { compact: true });
  }
  const abs = Math.abs(usd);
  if (abs === 0) return '$0';
  if (abs >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(usd / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  if (abs >= 10) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(abs < 1 ? 2 : 1)}`;
}

export function formatClientSurfaceLabel(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return 'Unknown app';
  switch (value.toLowerCase()) {
    case 'antigravity-ide':
    case 'antigravity_ide':
      return 'Antigravity IDE';
    case 'antigravity-cli':
    case 'antigravity_cli':
      return 'Antigravity CLI';
    case 'vscode':
    case 'vs-code':
      return 'VS Code';
    case 'vscode-ext':
    case 'vscode_ext':
      return 'VS Code extension';
    case 'jetbrains':
      return 'JetBrains';
    case 'cursor':
      return 'Cursor';
    case 'claude-code':
      return 'Claude Code';
    case 'web':
    case 'browser':
      return 'Browser workspace';
    case 'ci':
    case 'ci-agent':
      return 'CI runner';
    case 'api':
      return 'API client';
    default:
      return value
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
}

export function formatWorkflowLabel(raw: string | null | undefined): string {
  const value = (raw ?? '').trim().toLowerCase();
  switch (value) {
    case 'interactive_ide':
      return 'Interactive editor';
    case 'ci_agent':
      return 'CI agent';
    case 'background_subagent':
      return 'Background agent';
    case 'api':
      return 'API';
    default:
      return raw ? raw.replace(/[_-]+/g, ' ') : 'Other';
  }
}

/**
 * Converts a ScopeBar period into deterministic UTC ISO bounds so Effects never re-fire on render.
 */
export function computePeriodIsoBounds(
  period: SelectedPeriod,
  todayUtcYmd: string,
): { from?: string; to?: string } {
  if (period.month) {
    const [y, m] = period.month.split('-').map(Number);
    const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - 1);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  const [y, m, d] = todayUtcYmd.split('-').map(Number);
  const startOfToday = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  const dayMs = 86_400_000;

  switch (period.range) {
    case '1d':
      return { from: new Date(startOfToday).toISOString() };
    case '7d':
      return { from: new Date(startOfToday - 6 * dayMs).toISOString() };
    case '14d':
      return { from: new Date(startOfToday - 13 * dayMs).toISOString() };
    case '30d':
      return { from: new Date(startOfToday - 29 * dayMs).toISOString() };
    case '90d':
      return { from: new Date(startOfToday - 89 * dayMs).toISOString() };
    case 'qtd': {
      const qMonth = Math.floor((m - 1) / 3) * 3;
      return { from: new Date(Date.UTC(y, qMonth, 1, 0, 0, 0, 0)).toISOString() };
    }
    case 'ytd':
      return { from: new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0)).toISOString() };
    case 'mtd':
    default:
      return { from: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)).toISOString() };
  }
}

export function getTodayUtcYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

export type RequestResultFilter =
  | ''
  | 'answered'
  | 'downgraded'
  | 'stopped'
  | 'model_armor'
  | 'denied'
  | 'failed'
  | 'errors';

export const REQUEST_RESULT_OPTIONS: ReadonlyArray<{
  value: RequestResultFilter;
  label: string;
}> = [
  { value: '', label: 'All results' },
  { value: 'answered', label: 'Answered' },
  { value: 'downgraded', label: 'Moved to a cheaper model' },
  { value: 'stopped', label: 'Stopped at cap' },
  { value: 'model_armor', label: 'Blocked by Model Armor' },
  { value: 'denied', label: 'Not allowed by policy' },
  { value: 'failed', label: 'Failed' },
  { value: 'errors', label: 'All blocked or failed' },
];

export function resolveRequestResultFilter(raw?: string): {
  value: RequestResultFilter;
  budgetAction?: BudgetDecision;
  httpStatusClass?: FinOpsStatusClass;
} {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'answered':
    case '2xx':
      return { value: 'answered', budgetAction: 'ALLOW', httpStatusClass: '2xx' };
    case 'downgraded':
    case 'downgrade':
      return { value: 'downgraded', budgetAction: 'DOWNGRADE' };
    case 'stopped':
    case '429':
    case 'block':
      return { value: 'stopped', httpStatusClass: '429' };
    case 'model_armor':
    case '400':
      return { value: 'model_armor', httpStatusClass: '400' };
    case 'denied':
    case '403':
      return { value: 'denied', httpStatusClass: '403' };
    case 'failed':
    case '5xx':
      return { value: 'failed', httpStatusClass: '5xx' };
    case 'errors':
      return { value: 'errors', httpStatusClass: 'errors' };
    default:
      return { value: '' };
  }
}

export interface RequestResultDisplay {
  label: string;
  tone: TagTone;
  isAbnormal: boolean;
}

export function describeRequestResult(ev: FinOpsEvent): RequestResultDisplay {
  const code = (ev.errorCode ?? '').toUpperCase();

  if (
    ev.httpStatus === 400 ||
    code.includes('MODEL_ARMOR') ||
    code.includes('PROMPT_BLOCKED') ||
    code.includes('CONTENT_BLOCKED')
  ) {
    return { label: 'Blocked by Model Armor', tone: 'blocked', isAbnormal: true };
  }

  if (ev.httpStatus === 429) {
    const isUpstream =
      code.includes('UPSTREAM') ||
      code.includes('VERTEX') ||
      code.includes('RATE_LIMIT') ||
      code.includes('RESOURCE_EXHAUSTED');
    if (isUpstream) {
      return { label: 'Provider rate limit', tone: 'alert', isAbnormal: true };
    }
    return { label: 'Stopped at cap', tone: 'blocked', isAbnormal: true };
  }

  if (
    ev.httpStatus === 403 ||
    code.includes('POLICY') ||
    code.includes('MODEL_NOT_ALLOWED') ||
    code.includes('FORBIDDEN') ||
    code.includes('CLIENT_ONLY')
  ) {
    return { label: 'Not allowed by policy', tone: 'alert', isAbnormal: true };
  }

  if (ev.httpStatus >= 500 || ev.httpStatus >= 400) {
    return { label: 'Failed', tone: 'blocked', isAbnormal: true };
  }

  if (ev.budgetAction === 'BLOCK') {
    return { label: 'Stopped at cap', tone: 'blocked', isAbnormal: true };
  }

  if (ev.budgetAction === 'DOWNGRADE' || ev.wasDowngraded) {
    return { label: 'Moved to a cheaper model', tone: 'downgraded', isAbnormal: true };
  }

  return { label: 'Answered', tone: 'neutral', isAbnormal: false };
}

export const TOOL_CATEGORY_OPTIONS: ReadonlyArray<{ value: '' | ToolCategory; label: string }> = [
  { value: '', label: 'All categories' },
  { value: 'filesystem', label: 'Files' },
  { value: 'terminal', label: 'Terminal' },
  { value: 'code_search', label: 'Code search' },
  { value: 'mcp', label: 'MCP' },
  { value: 'web_browser', label: 'Web and browser' },
  { value: 'subagent', label: 'Subagent' },
  { value: 'planning', label: 'Planning' },
  { value: 'hook', label: 'Hooks' },
  { value: 'command', label: 'Commands' },
  { value: 'other', label: 'Other' },
];

export function formatToolCategoryLabel(cat: string): string {
  const found = TOOL_CATEGORY_OPTIONS.find((opt) => opt.value === cat);
  if (found) return found.label;
  switch (cat) {
    case 'shell':
      return 'Terminal';
    case 'web':
    case 'browser':
      return 'Web and browser';
    default:
      return cat.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }
}

export const TOOL_STATUS_OPTIONS: ReadonlyArray<{
  value: '' | ToolExecutionStatus;
  label: string;
}> = [
  { value: '', label: 'All results' },
  { value: 'DONE', label: 'Completed' },
  { value: 'PROPOSED', label: 'Proposed' },
  { value: 'ERROR', label: 'Failed' },
  { value: 'DENIED', label: 'Denied' },
  { value: 'CANCELED', label: 'Canceled' },
];

export function describeToolStatus(status: ToolExecutionStatus): {
  label: string;
  tone: TagTone;
  isAbnormal: boolean;
} {
  switch (status) {
    case 'ERROR':
      return { label: 'Failed', tone: 'blocked', isAbnormal: true };
    case 'DENIED':
      return { label: 'Denied', tone: 'blocked', isAbnormal: true };
    case 'CANCELED':
      return { label: 'Canceled', tone: 'alert', isAbnormal: true };
    case 'PROPOSED':
      return { label: 'Proposed', tone: 'neutral', isAbnormal: true };
    case 'DONE':
    default:
      return { label: 'Completed', tone: 'neutral', isAbnormal: false };
  }
}

export const TOOL_SOURCE_OPTIONS: ReadonlyArray<{
  value: '' | ToolTelemetrySource;
  label: string;
}> = [
  { value: '', label: 'All capture sources' },
  { value: 'gateway_wire', label: 'Gateway' },
  { value: 'client_otlp', label: 'Editor telemetry' },
];

export function formatToolSourceLabel(source: ToolTelemetrySource): string {
  return source === 'client_otlp' ? 'Editor telemetry' : 'Gateway';
}

export function buildTreeNameLookups(tree: HierarchyTreeResponse | null): {
  buNames: Map<string, string>;
  teamNames: Map<string, string>;
} {
  const buNames = new Map<string, string>();
  const teamNames = new Map<string, string>();
  if (!tree) return { buNames, teamNames };
  for (const org of tree.organizations) {
    for (const bu of org.businessUnits) {
      buNames.set(bu.buId, bu.name);
      for (const team of bu.teams) {
        teamNames.set(team.teamId, team.name);
      }
    }
  }
  return { buNames, teamNames };
}

export function buildModelNameLookup(models: readonly ModelCatalogEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of models) {
    map.set(m.modelId, m.displayName);
  }
  return map;
}

export function resolveModelDisplayName(
  modelId: string | null | undefined,
  modelNames: ReadonlyMap<string, string>,
): string {
  if (!modelId) return 'No model';
  const known = modelNames.get(modelId);
  if (known) return known;
  // Clean fallback that avoids raw hyphen/underscore IDs if catalog has not loaded
  return modelId
    .replace(/^vertex_ai\//i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}
