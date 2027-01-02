import {
  TOOL_CATEGORY_LABELS,
  addDaysToDateKey,
  formatClientSurfaceLabel as formatSharedClientSurfaceLabel,
  normalizeClientSurface,
  resolveReportingWindow,
  type BudgetDecision,
  type FinOpsEvent,
  type FinOpsStatusClass,
  type HierarchyTreeResponse,
  type ModelCatalogEntry,
  type ModelProvider,
  type TelemetrySourceHealth,
  type TelemetrySourceId,
  type ToolCategory,
  type ToolExecutionStatus,
  type ToolTelemetrySource,
  type UsageTimeRange,
} from '@agy/shared';
import {
  getFinOpsLogsPage,
  getTopSpenders,
  getUsageAnalytics,
  requestJson,
  toQueryString,
  type ExtendedTokenUsageAnalyticsResponse,
  type FinOpsLogsFilterParams,
  type TopSpendersLeaderboardResponse,
  type TopSpendersParams,
  type UsageAnalyticsParams,
} from '../../api/client';
import type { SelectedPeriod } from '../ui/ScopeBar';
import type { Tone } from '../ui/tones';
import {
  formatDisplayCurrency,
  formatProviderLabel,
  getActiveDisplayCurrency,
  isLocalDisplayCurrencyActive,
} from '../../utils/format';
import { EXTERNAL_LINK_REL, isSafeRelativePath } from '../../utils/url';

export { formatToolCategoryLabel } from '@agy/shared';

/** Formats a client app identifier for display, keeping `codex-vscode` distinct from `codex-cli`. */
export function formatClientSurfaceLabel(raw: string | null | undefined): string {
  if (normalizeClientSurface(raw) === 'codex-vscode') return 'Codex (VS Code)';
  return formatSharedClientSurfaceLabel(raw);
}

export const CLIENT_SURFACE_IDS: readonly string[] = [
  'antigravity',
  'antigravity-ide',
  'antigravity-cli',
  'desktop',
  'claude-code',
  'codex-cli',
  'codex-vscode',
  'copilot-vscode',
  'copilot-cli',
  'vscode',
  'visual-studio',
  'jetbrains',
  'cursor',
  'web',
  'ci',
  'api',
];

/**
 * Builds canonical client-app filter options covering supported coding tools and editors,
 * plus any additional normalized surfaces seen in loaded rows.
 */
export function buildClientSurfaceFilterOptions(
  observed?: readonly (string | null | undefined)[],
  includeAll = true,
): ReadonlyArray<{ value: string; label: string }> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (raw: string | null | undefined) => {
    const normalized = normalizeClientSurface(raw);
    if (!normalized || normalized === 'all' || seen.has(normalized)) return;
    seen.add(normalized);
    ordered.push(normalized);
  };
  for (const id of CLIENT_SURFACE_IDS) add(id);
  for (const raw of observed ?? []) add(raw);
  return [
    ...(includeAll ? [{ value: '', label: 'All apps' }] : []),
    ...ordered.map((value) => ({ value, label: formatClientSurfaceLabel(value) })),
  ];
}

export type ProviderFilter = 'all' | ModelProvider | (string & {});

export const MODEL_GARDEN_PROVIDER_IDS: readonly ModelProvider[] = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'deepseek',
  'mistral',
  'qwen',
  'ai21',
  'zai',
  'writer',
  'moonshot',
  'minimax',
  'vertex_partner',
];

const PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/i;

/**
 * Builds dynamic provider filter options covering all Model Garden MaaS publishers
 * plus any additional providers present in the active model catalog.
 */
export function buildProviderFilterOptions(
  models?: readonly Pick<ModelCatalogEntry, 'provider'>[],
  includeAll = true,
): ReadonlyArray<{ id: ProviderFilter; label: string }> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (raw: string | null | undefined) => {
    const normalized = (raw ?? '').trim().toLowerCase();
    if (!normalized || normalized === 'all' || seen.has(normalized)) return;
    seen.add(normalized);
    ordered.push(normalized);
  };
  for (const m of models ?? []) add(m.provider);
  for (const p of MODEL_GARDEN_PROVIDER_IDS) add(p);
  return [
    ...(includeAll ? [{ id: 'all' as ProviderFilter, label: 'All providers' }] : []),
    ...ordered.map((id) => ({ id: id as ProviderFilter, label: formatProviderLabel(id) })),
  ];
}

export const PROVIDER_FILTER_OPTIONS: ReadonlyArray<{ id: ProviderFilter; label: string }> =
  buildProviderFilterOptions();

export const TELEMETRY_SOURCE_OPTIONS: ReadonlyArray<{
  id: TelemetrySourceId;
  label: string;
  hint: string;
}> = [
  { id: 'all', label: 'All sources', hint: 'Gateway and direct Vertex AI combined' },
  { id: 'custom_logs', label: 'Gateway logs', hint: 'Requests recorded by the gateway' },
  { id: 'litellm', label: 'Gateway proxy', hint: 'Usage reported by the gateway proxy' },
  {
    id: 'antigravity_direct',
    label: 'Direct Vertex AI',
    hint: 'Direct Vertex AI pay-as-you-go traffic',
  },
];

export function parseProviderFilter(raw?: string): ProviderFilter {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'all') return 'all';
  return PROVIDER_SLUG_RE.test(normalized) ? normalized : 'all';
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

/** Money for a single request row: keeps sub-cent precision below 1 unit in both USD and local currencies. */
export function formatMoneyRequest(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const abs = Math.abs(safe);
  if (abs === 0) return formatDisplayCurrency(0, { decimals: 0 });
  if (isLocalDisplayCurrencyActive()) {
    const { rate } = getActiveDisplayCurrency();
    const localAbs = abs * rate;
    if (localAbs < 0.0001) {
      return `under ${formatDisplayCurrency(0.0001 / rate, { decimals: 4 })}`;
    }
    if (localAbs < 1) {
      return formatDisplayCurrency(safe, { decimals: 4 });
    }
    if (localAbs < 100) {
      return formatDisplayCurrency(safe, { decimals: 2 });
    }
    return formatDisplayCurrency(safe);
  }
  if (abs < 0.0001) return `under ${formatDisplayCurrency(0.0001, { decimals: 4 })}`;
  if (abs < 1) return formatDisplayCurrency(safe, { decimals: 4 });
  return formatDisplayCurrency(safe, { decimals: 2 });
}

/** "6.47B", "24.1M", "3.2K". */
export function formatTokenCount(tokens: number): string {
  const n = Number.isFinite(tokens) ? tokens : 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 1 : 2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return Math.round(n).toLocaleString('en-US');
}

/** A share as a whole number that never hides a small one. */
export function formatShare(pct: number): string {
  if (pct > 0 && pct < 0.5) return '<1%';
  if (pct < 100 && pct >= 99.5) return '>99%';
  return `${Math.round(pct)}%`;
}

export function formatWorkflowLabel(raw: string | null | undefined): string {
  const value = (raw ?? '').trim().toLowerCase();
  switch (value) {
    case 'interactive_ide':
      return 'Interactive IDE';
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

function zonedMidnightUtcMs(ymd: string, timeZone: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  if (!timeZone || timeZone === 'UTC') return guess;
  const offsetAt = (ms: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms));
    const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second'));
    return asUtc - ms;
  };
  try {
    // Second pass handles DST transition days where the offset at local midnight differs from UTC midnight.
    const first = guess - offsetAt(guess);
    return guess - offsetAt(first);
  } catch {
    return guess;
  }
}

/**
 * Converts a ScopeBar period into deterministic UTC ISO bounds matching the server's
 * billing cycle start day and organization time zone.
 */
export function computePeriodIsoBounds(
  period: SelectedPeriod,
  todayYmd: string,
  options?: { billingCycleStartDay?: number; timeZone?: string },
): { from?: string; to?: string } {
  const timeZone = options?.timeZone || 'UTC';
  const startDay = Math.max(1, Math.min(28, Math.floor(options?.billingCycleStartDay || 1)));
  const [ty, tm, td] = todayYmd.split('-').map(Number);
  const bmRef = td < startDay ? new Date(Date.UTC(ty, tm - 2, 1)) : new Date(Date.UTC(ty, tm - 1, 1));
  const billingMonth = `${bmRef.getUTCFullYear()}-${String(bmRef.getUTCMonth() + 1).padStart(2, '0')}`;

  const { dayKeys } = resolveReportingWindow({
    range: period.range,
    todayKey: todayYmd,
    billingMonth,
    billingCycleStartDay: startDay,
    month: period.month,
    from: period.isCustomRange ? period.from : undefined,
    to: period.isCustomRange ? period.to : undefined,
  });
  if (dayKeys.length === 0) return {};
  const firstKey = dayKeys[0];
  const lastKey = dayKeys[dayKeys.length - 1];
  const from = new Date(zonedMidnightUtcMs(firstKey, timeZone)).toISOString();
  if (period.month || lastKey < todayYmd) {
    const nextDay = addDaysToDateKey(lastKey, 1);
    const to = new Date(zonedMidnightUtcMs(nextDay, timeZone) - 1).toISOString();
    return { from, to };
  }
  return { from };
}

export function getTodayUtcYmd(timeZone?: string): string {
  if (timeZone && timeZone !== 'UTC') {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      // fall back to UTC
    }
  }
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
  { value: '', label: 'All outcomes' },
  { value: 'answered', label: 'Completed' },
  { value: 'downgraded', label: 'Downgraded' },
  { value: 'stopped', label: 'Blocked (limit)' },
  { value: 'model_armor', label: 'Blocked by Model Armor' },
  { value: 'denied', label: 'Denied by policy' },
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
  tone: Tone;
}

export function describeRequestResult(ev: FinOpsEvent): RequestResultDisplay {
  const code = (ev.errorCode ?? '').toUpperCase();

  if (
    ev.httpStatus === 400 ||
    code.includes('MODEL_ARMOR') ||
    code.includes('PROMPT_BLOCKED') ||
    code.includes('CONTENT_BLOCKED')
  ) {
    return { label: 'Blocked by Model Armor', tone: 'bad' };
  }

  if (ev.httpStatus === 429) {
    const isUpstream =
      code.includes('UPSTREAM') ||
      code.includes('VERTEX') ||
      code.includes('RATE_LIMIT') ||
      code.includes('RESOURCE_EXHAUSTED');
    if (isUpstream) {
      return { label: 'Provider rate limit', tone: 'warn' };
    }
    return { label: 'Blocked (limit)', tone: 'bad' };
  }

  if (
    ev.httpStatus === 403 ||
    code.includes('POLICY') ||
    code.includes('MODEL_NOT_ALLOWED') ||
    code.includes('FORBIDDEN') ||
    code.includes('CLIENT_ONLY')
  ) {
    return { label: 'Denied by policy', tone: 'warn' };
  }

  if (ev.httpStatus >= 500 || ev.httpStatus >= 400) {
    return { label: 'Failed', tone: 'bad' };
  }

  if (ev.budgetAction === 'BLOCK') {
    return { label: 'Blocked (limit)', tone: 'bad' };
  }

  if (ev.budgetAction === 'DOWNGRADE' || ev.wasDowngraded) {
    return { label: 'Downgraded', tone: 'hot' };
  }

  return { label: 'Completed', tone: 'good' };
}

export const TOOL_CATEGORY_OPTIONS: ReadonlyArray<{ value: '' | ToolCategory; label: string }> = [
  { value: '', label: 'All categories' },
  ...(Object.entries(TOOL_CATEGORY_LABELS) as Array<[ToolCategory, string]>).map(
    ([value, label]) => ({ value, label }),
  ),
];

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
  tone: Tone;
} {
  switch (status) {
    case 'ERROR':
      return { label: 'Failed', tone: 'bad' };
    case 'DENIED':
      return { label: 'Denied', tone: 'bad' };
    case 'CANCELED':
      return { label: 'Canceled', tone: 'warn' };
    case 'PROPOSED':
      return { label: 'Proposed', tone: 'plain' };
    case 'DONE':
    default:
      return { label: 'Completed', tone: 'good' };
  }
}

export const TOOL_SOURCE_OPTIONS: ReadonlyArray<{
  value: '' | ToolTelemetrySource;
  label: string;
}> = [
  { value: '', label: 'All sources' },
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

export const DEFAULT_USAGE_UNAVAILABLE_MESSAGE =
  'Usage numbers could not be loaded right now.';

export const DEFAULT_USAGE_UNAVAILABLE_DETAIL =
  'Totals are hidden while usage data is unavailable. Please try again in a moment.';

export const PARTIAL_USAGE_UNAVAILABLE_DETAIL =
  'Some breakdown details are temporarily unavailable and may be incomplete.';

export interface TelemetryHealthLike {
  dataUnavailable?: boolean | null;
  degraded?: boolean | null;
  dataUnavailableReason?: string | null;
  activeSource?: string | null;
  sourceHealth?: readonly TelemetrySourceHealth[] | string | null;
}

export interface TelemetryUnavailableState {
  unavailable: boolean;
  partial: boolean;
  title: string;
  detail: string;
}

function resolveUnavailableDetail(reason: string | null | undefined, partial: boolean): string {
  if (partial) return PARTIAL_USAGE_UNAVAILABLE_DETAIL;
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (
    trimmed &&
    trimmed !== DEFAULT_USAGE_UNAVAILABLE_MESSAGE &&
    trimmed !== `${DEFAULT_USAGE_UNAVAILABLE_MESSAGE} Please try again.`
  ) {
    return trimmed;
  }
  return DEFAULT_USAGE_UNAVAILABLE_DETAIL;
}

/**
 * Classifies analytics responses into healthy, partially degraded, or unavailable so the UI
 * never displays misleading zero totals when the primary usage store fails.
 */
export function getTelemetryUnavailableState(
  payload: TelemetryHealthLike | null | undefined,
): TelemetryUnavailableState {
  if (!payload) {
    return { unavailable: false, partial: false, title: '', detail: '' };
  }
  if (payload.dataUnavailable === true) {
    return {
      unavailable: true,
      partial: false,
      title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
      detail: resolveUnavailableDetail(payload.dataUnavailableReason, false),
    };
  }
  if (payload.degraded === true) {
    const partial = payload.dataUnavailable === false;
    return {
      unavailable: !partial,
      partial,
      title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
      detail: resolveUnavailableDetail(payload.dataUnavailableReason, partial),
    };
  }
  if (payload.dataUnavailable === undefined && payload.degraded === undefined) {
    if (payload.sourceHealth === 'degraded') {
      return {
        unavailable: true,
        partial: false,
        title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
        detail: resolveUnavailableDetail(payload.dataUnavailableReason, false),
      };
    }
    if (Array.isArray(payload.sourceHealth)) {
      const active = payload.activeSource;
      const primaryDegraded =
        active === 'litellm'
          ? payload.sourceHealth.some((s) => s.source === 'litellm' && s.status === 'degraded')
          : active === 'antigravity_direct'
            ? payload.sourceHealth.some(
                (s) => s.source === 'antigravity_direct' && s.status === 'degraded',
              )
            : payload.sourceHealth.some(
                (s) =>
                  (s.source === 'custom_logs' || s.source === 'antigravity_direct') &&
                  s.status === 'degraded',
              );
      if (primaryDegraded) {
        return {
          unavailable: true,
          partial: false,
          title: DEFAULT_USAGE_UNAVAILABLE_MESSAGE,
          detail: resolveUnavailableDetail(payload.dataUnavailableReason, false),
        };
      }
    }
  }
  return { unavailable: false, partial: false, title: '', detail: '' };
}

function sanitizeDownloadFilename(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\r\n\0/\\]/g, '')
    .replace(/^"+|"+$/g, '')
    .trim();
  return cleaned || fallback;
}

export function parseContentDispositionFilename(
  header: string | null | undefined,
  fallback: string,
): string {
  if (!header) return fallback;
  const starMatch = header.match(/filename\*\s*=\s*(?:UTF-8'')?([^;\n]+)/i);
  if (starMatch?.[1]) {
    try {
      return sanitizeDownloadFilename(decodeURIComponent(starMatch[1].trim()), fallback);
    } catch {
      return sanitizeDownloadFilename(starMatch[1], fallback);
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\n]+)/i);
  const candidate = plainMatch?.[1] ?? plainMatch?.[2];
  return candidate ? sanitizeDownloadFilename(candidate, fallback) : fallback;
}

function extractErrorMessageFromBody(text: string, status: number): string {
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // Fall through to status-based plain message below.
    }
  }
  if (status === 503) {
    return `${DEFAULT_USAGE_UNAVAILABLE_MESSAGE} Please try again.`;
  }
  return 'The export could not be downloaded. Please try again.';
}

export interface DownloadExportFileOptions {
  openInNewTab?: boolean;
  /** Allow downloading `application/json` payloads as a file instead of treating HTTP 200 JSON as an error body. */
  allowJson?: boolean;
  /**
   * Open the real same-origin server URL after verifying a successful `text/html` preflight instead
   * of navigating a `blob:` URL, so the browser enforces the server's sandbox CSP header.
   */
  openServerUrl?: boolean;
}

function resolveSameOriginExportUrl(rawUrl: string, responseUrl?: string): string | null {
  const hasOrigin =
    typeof window !== 'undefined' &&
    typeof window.location?.origin === 'string' &&
    window.location.origin !== '' &&
    window.location.origin !== 'null';
  const trimmed = rawUrl.trim();
  let resolved: string | null = null;
  if (isSafeRelativePath(trimmed)) {
    resolved = hasOrigin ? new URL(trimmed, window.location.origin).toString() : trimmed;
  } else if (hasOrigin && /^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin === window.location.origin) {
        resolved = parsed.toString();
      }
    } catch {
      resolved = null;
    }
  }
  if (!resolved) return null;
  if (responseUrl && hasOrigin) {
    try {
      const parsedResponse = new URL(responseUrl);
      if (parsedResponse.origin !== window.location.origin) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return resolved;
}

/**
 * Fetches an export endpoint with credentials, surfacing HTTP 503 and JSON error payloads
 * inline instead of silently saving an error body or empty file.
 * When opening HTML in a new tab, navigates directly to the verified same-origin server URL
 * instead of a `blob:` URL so server-sent `Content-Security-Policy` headers remain enforced.
 */
export async function downloadExportFile(
  url: string,
  fallbackFilename: string,
  options?: DownloadExportFileOptions,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const wantsNewTab = Boolean(options?.openInNewTab || options?.openServerUrl);
  // Open the blank tab synchronously while user activation is active so slow exports
  // are not silently blocked by popup blockers after awaiting fetch().
  let pendingWin: Window | null = null;
  if (
    wantsNewTab &&
    typeof window !== 'undefined' &&
    typeof window.open === 'function'
  ) {
    pendingWin = window.open('', '_blank');
    if (pendingWin) {
      try {
        pendingWin.opener = null;
      } catch {
        // Ignore cross-origin/readonly opener restrictions.
      }
    } else {
      return {
        ok: false,
        error: 'Your browser blocked the new tab. Allow pop-ups for this site and try again.',
      };
    }
  }
  const closePending = () => {
    if (pendingWin && !pendingWin.closed) {
      try {
        pendingWin.close();
      } catch {
        // Ignore close errors.
      }
    }
  };

  let res: Response;
  try {
    res = await fetch(url, { credentials: 'include' });
  } catch {
    closePending();
    return {
      ok: false,
      error: 'The export could not be downloaded right now. Please try again.',
    };
  }

  if (!res.ok) {
    closePending();
    const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    return { ok: false, error: extractErrorMessageFromBody(text, res.status) };
  }

  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const mediaType = contentType.split(';', 1)[0].trim();
  const isJsonResponse = mediaType === 'application/json' || mediaType.endsWith('+json');
  const isHtmlResponse = mediaType === 'text/html' || mediaType === 'application/xhtml+xml';

  if (!options?.allowJson && isJsonResponse) {
    closePending();
    const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    return { ok: false, error: extractErrorMessageFromBody(text, res.status) };
  }

  if (options?.openServerUrl && !isHtmlResponse) {
    closePending();
    const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    return { ok: false, error: extractErrorMessageFromBody(text, res.status) };
  }

  if (wantsNewTab && (options?.openServerUrl || isHtmlResponse)) {
    const contentLength = res.headers.get('content-length');
    if (contentLength !== null && contentLength.trim() !== '' && Number(contentLength) === 0) {
      closePending();
      void res.body?.cancel?.().catch?.(() => {});
      return { ok: false, error: 'The export returned no data. Please try again.' };
    }
    const resolvedUrl = resolveSameOriginExportUrl(url, res.url);
    void res.body?.cancel?.().catch?.(() => {});
    if (!resolvedUrl) {
      closePending();
      return { ok: false, error: 'The export could not be opened. Please try again.' };
    }
    if (pendingWin) {
      if (!pendingWin.closed) {
        if (typeof pendingWin.location?.replace === 'function') {
          pendingWin.location.replace(resolvedUrl);
        } else if (pendingWin.location) {
          pendingWin.location.href = resolvedUrl;
        }
      }
    } else {
      const anchor = document.createElement('a');
      anchor.href = resolvedUrl;
      anchor.rel = EXTERNAL_LINK_REL;
      anchor.target = '_blank';
      anchor.style.display = 'none';
      document.body?.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }
    return { ok: true };
  }

  const blob = await res.blob();
  if (blob.size === 0) {
    closePending();
    return { ok: false, error: 'The export returned no data. Please try again.' };
  }

  const filename = parseContentDispositionFilename(
    res.headers.get('content-disposition'),
    fallbackFilename,
  );
  const blobUrl = URL.createObjectURL(blob);
  if (pendingWin) {
    if (!pendingWin.closed) {
      pendingWin.location.href = blobUrl;
    }
  } else {
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.rel = EXTERNAL_LINK_REL;
    if (wantsNewTab) {
      anchor.target = '_blank';
    } else {
      anchor.download = filename;
    }
    anchor.style.display = 'none';
    document.body?.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  }
  return { ok: true };
}

/** Extracts query parameters for `getSeries` and `/api/v1/analytics/deep-dive/*` from a `SelectedPeriod`. */
export function periodQueryParams(period: SelectedPeriod): {
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
} {
  if (period.month) {
    return { month: period.month };
  }
  if (period.isCustomRange && period.from && period.to) {
    return { range: 'custom', from: period.from, to: period.to };
  }
  return { range: period.range };
}

/** Fetches `/api/v1/analytics/usage` with optional custom `from`/`to` dates. */
export async function fetchUsageAnalyticsWithPeriod(
  params: UsageAnalyticsParams & { from?: string; to?: string },
  options?: { signal?: AbortSignal },
): Promise<ExtendedTokenUsageAnalyticsResponse> {
  if (!params.from && !params.to) {
    return getUsageAnalytics(params, options);
  }
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    from: params.from,
    to: params.to,
    source: params.source,
    provider: params.provider,
    modelId: params.modelId,
    clientSurface: params.clientSurface,
    childSearch: params.childSearch,
    childSort: params.childSort,
    childPage: params.childPage,
    childPageSize: params.childPageSize,
  });
  return requestJson<ExtendedTokenUsageAnalyticsResponse>(`/api/v1/analytics/usage${qs}`, {
    signal: options?.signal,
  });
}

/** Fetches `/api/v1/analytics/top-spenders` with optional custom `from`/`to` dates. */
export async function fetchTopSpendersWithPeriod(
  params: TopSpendersParams & { from?: string; to?: string },
  options?: { signal?: AbortSignal },
): Promise<TopSpendersLeaderboardResponse> {
  if (!params.from && !params.to) {
    return getTopSpenders(params, options);
  }
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    from: params.from,
    to: params.to,
    source: params.source,
    search: params.search,
    sortBy: params.sortBy,
    page: params.page,
    pageSize: params.pageSize,
  });
  return requestJson<TopSpendersLeaderboardResponse>(`/api/v1/analytics/top-spenders${qs}`, {
    signal: options?.signal,
  });
}

/** Fetches `/api/v1/logs/finops` with optional server-side `provider` and `clientSurface` filters. */
export async function fetchFinOpsLogsFiltered(
  params: FinOpsLogsFilterParams & { provider?: string; clientSurface?: string },
  options?: { signal?: AbortSignal },
): Promise<{ events: FinOpsEvent[]; total: number; page: number; limit: number }> {
  if (!params.provider && !params.clientSurface && !options?.signal) {
    return getFinOpsLogsPage(params);
  }
  const limit = params.limit ?? 50;
  const page = params.page ?? 1;
  const qs = toQueryString({
    buId: params.buId,
    teamId: params.teamId,
    userId: params.userId,
    provider: params.provider && params.provider !== 'all' ? params.provider : undefined,
    clientSurface: params.clientSurface && params.clientSurface !== 'all' ? params.clientSurface : undefined,
    modelId: params.modelId,
    budgetAction: params.budgetAction,
    httpStatusClass: params.httpStatusClass,
    search: params.search,
    from: params.from,
    to: params.to,
    limit,
    page,
  });
  const data = await requestJson<{
    events?: FinOpsEvent[];
    logs?: FinOpsEvent[];
    items?: FinOpsEvent[];
    total?: number;
    page?: number;
    limit?: number;
  }>(`/api/v1/logs/finops${qs}`, { signal: options?.signal });
  const events = Array.isArray(data.events)
    ? data.events
    : Array.isArray(data.logs)
      ? data.logs
      : Array.isArray(data.items)
        ? data.items
        : [];
  return {
    events,
    total: typeof data.total === 'number' ? data.total : events.length,
    page: typeof data.page === 'number' ? data.page : page,
    limit: typeof data.limit === 'number' ? data.limit : limit,
  };
}
