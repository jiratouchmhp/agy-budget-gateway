import type { DisplayCurrency } from '@agy/shared';

/**
 * Formatting helpers for currency, tokens, percentages, latencies, and timestamps.
 * All financial and telemetry strings are intended for JetBrains Mono tabular rendering.
 */

const VALID_DISPLAY_CURRENCIES = new Set<DisplayCurrency>([
  'USD',
  'THB',
  'SGD',
  'IDR',
  'JPY',
  'AUD',
]);

const DISPLAY_CURRENCY_SYMBOL: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

export interface DisplayCurrencyState {
  currency: DisplayCurrency;
  rate: number;
}

let activeDisplayCurrency: DisplayCurrency = 'USD';
let activeExchangeRateToUsd = 1;
let activeDisplayCurrencySnapshot: DisplayCurrencyState = { currency: 'USD', rate: 1 };
const displayCurrencyListeners = new Set<() => void>();

let activeDisplayTimeZone = 'UTC';

function resolveSafeTimeZone(timeZone?: string | null): string {
  const candidate = (timeZone ?? '').trim();
  if (!candidate) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function setActiveDisplayTimeZone(timeZone?: string | null): void {
  activeDisplayTimeZone = resolveSafeTimeZone(timeZone);
}

export function getActiveDisplayTimeZone(): string {
  return activeDisplayTimeZone;
}

export function normalizeDisplayCurrency(
  currency?: DisplayCurrency | string | null,
  rate?: number | null,
): DisplayCurrencyState {
  const normalized = (currency ?? 'USD').toUpperCase() as DisplayCurrency;
  const nextCurrency: DisplayCurrency = VALID_DISPLAY_CURRENCIES.has(normalized)
    ? normalized
    : 'USD';
  const nextRate =
    nextCurrency !== 'USD' && typeof rate === 'number' && Number.isFinite(rate) && rate > 0
      ? rate
      : 1;
  return { currency: nextCurrency, rate: nextRate };
}

export function setActiveDisplayCurrency(
  currency?: DisplayCurrency | string | null,
  rate?: number | null,
): void {
  const { currency: nextCurrency, rate: nextRate } = normalizeDisplayCurrency(currency, rate);
  if (nextCurrency === activeDisplayCurrency && nextRate === activeExchangeRateToUsd) {
    return;
  }
  activeDisplayCurrency = nextCurrency;
  activeExchangeRateToUsd = nextRate;
  activeDisplayCurrencySnapshot = { currency: nextCurrency, rate: nextRate };
  for (const listener of displayCurrencyListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors.
    }
  }
}

export function subscribeDisplayCurrency(listener: () => void): () => void {
  displayCurrencyListeners.add(listener);
  return () => {
    displayCurrencyListeners.delete(listener);
  };
}

export function getActiveDisplayCurrency(): DisplayCurrencyState {
  return activeDisplayCurrencySnapshot;
}

export function isLocalDisplayCurrencyActive(): boolean {
  return activeDisplayCurrency !== 'USD' && activeExchangeRateToUsd > 0;
}

export function formatCurrency(usd: number | null | undefined, decimals?: number): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  let resolvedDecimals: number;
  if (decimals !== undefined) {
    resolvedDecimals = decimals;
  } else if (Math.abs(safe) > 0 && Math.abs(safe) < 1) {
    const abs = Math.abs(safe);
    if (abs < 0.01 || Math.round(abs * 10_000) % 10 !== 0) {
      resolvedDecimals = 4;
    } else if (Math.round(abs * 1_000) % 10 !== 0) {
      resolvedDecimals = 3;
    } else {
      resolvedDecimals = 2;
    }
  } else {
    resolvedDecimals = 2;
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  }).format(safe);
}

/**
 * Formats a canonical USD amount in the active org display currency (e.g. USD `$35.00`,
 * THB `฿1,240`, SGD `S$46.90`, JPY `¥5,250`). Canonical accounting always stays in USD.
 */
export function formatDisplayCurrency(
  usd: number | null | undefined,
  options?: {
    decimals?: number;
    compact?: boolean;
    currency?: DisplayCurrency;
    rate?: number;
  },
): string {
  const currency = options?.currency ?? activeDisplayCurrency;
  const rate =
    options?.rate !== undefined && Number.isFinite(options.rate) && options.rate > 0
      ? options.rate
      : currency === activeDisplayCurrency
        ? activeExchangeRateToUsd
        : 1;

  if (currency === 'USD') {
    if (options?.compact) return formatCompactUsd(usd);
    return formatCurrency(usd, options?.decimals);
  }

  const safeUsd = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const converted = safeUsd * rate;
  const abs = Math.abs(converted);
  const sign = converted < 0 ? '-' : '';
  const sym = DISPLAY_CURRENCY_SYMBOL[currency] ?? `${currency} `;

  if (options?.compact) {
    if (abs >= 1_000_000) return `${sign}${sym}${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 10_000) return `${sign}${sym}${(abs / 1_000).toFixed(1)}k`;
  }

  let resolvedDecimals: number;
  if (options?.decimals !== undefined) {
    resolvedDecimals = options.decimals;
  } else if (currency === 'JPY' || currency === 'IDR') {
    resolvedDecimals = abs > 0 && abs < 1 ? 2 : 0;
  } else if (currency === 'THB') {
    if (abs === 0) resolvedDecimals = 0;
    else if (abs >= 100) resolvedDecimals = 0;
    else if (abs >= 1) resolvedDecimals = 2;
    else resolvedDecimals = abs < 0.01 ? 4 : 2;
  } else {
    resolvedDecimals = abs > 0 && abs < 1 && abs < 0.01 ? 4 : 2;
  }

  const formattedNum = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  }).format(abs);
  return `${sign}${sym}${formattedNum}`;
}

/**
 * Returns the canonical USD string when a non-USD display currency is active,
 * suitable for calm tooltips and secondary subtitles. Returns null when USD is active.
 */
export function formatUsdSubtitle(usd: number | null | undefined, decimals?: number): string | null {
  if (!isLocalDisplayCurrencyActive()) return null;
  return `${formatCurrency(usd, decimals)} USD`;
}

/**
 * Formats USD-per-1M-token model catalog rates with sub-cent precision:
 * preserves 3 decimals when the 3rd decimal is non-zero (e.g. $0.075),
 * 4 decimals if needed (e.g. $0.0025), and clean 2 decimals otherwise ($0.01, $1.50, $20.00).
 */
export function formatModelRate(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const { currency, rate } = getActiveDisplayCurrency();
  const converted = safe * rate;
  const abs = Math.abs(converted);
  let decimals = 2;
  if (currency === 'JPY' || currency === 'IDR') {
    decimals = abs > 0 && abs < 1 ? 2 : 0;
  } else if (currency === 'USD' || abs < 1) {
    if (Math.round(abs * 10_000) % 10 !== 0) {
      decimals = 4;
    } else if (Math.round(abs * 1_000) % 10 !== 0) {
      decimals = 3;
    }
  } else if (abs >= 100) {
    decimals = 0;
  }
  return formatDisplayCurrency(safe, { decimals });
}

export function formatCompactUsd(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (Math.abs(safe) >= 1_000_000) return `$${(safe / 1_000_000).toFixed(2)}M`;
  if (Math.abs(safe) >= 10_000) return `$${(safe / 1_000).toFixed(1)}k`;
  return formatCurrency(safe, 2);
}

/**
 * Formats actual spend amounts for organization, unit, and team summary bars:
 * preserves 2-decimal precision for small non-zero spend ($0.01–$99.99, e.g. $2.28, $0.08)
 * and sub-cent precision below $0.01, while keeping $0 and $100+ compact whole dollars.
 * Honors the active organization display currency when a non-USD currency is configured.
 */
export function formatSpendPrecise(amount: number | null | undefined): string {
  const safe = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  if (isLocalDisplayCurrencyActive()) {
    return formatDisplayCurrency(safe);
  }
  const abs = Math.abs(safe);
  if (abs === 0 || abs >= 100) {
    return formatCurrency(safe, 0);
  }
  return formatCurrency(safe, abs < 0.01 ? 4 : 2);
}

export function pluralize(count: number, singular: string, plural?: string): string {
  const safe = typeof count === 'number' && Number.isFinite(count) ? count : 0;
  return `${safe.toLocaleString('en-US')} ${safe === 1 ? singular : (plural ?? `${singular}s`)}`;
}

export function formatTokens(count: number | null | undefined): string {
  const safe = typeof count === 'number' && Number.isFinite(count) ? Math.round(count) : 0;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}K`;
  return safe.toLocaleString('en-US');
}

export function formatPercent(pct: number | null | undefined, decimals = 1): string {
  const safe = typeof pct === 'number' && Number.isFinite(pct) ? pct : 0;
  return `${safe.toFixed(decimals)}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  const safe = typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms) : 0;
  if (safe >= 1000) return `${(safe / 1000).toFixed(2)}s`;
  return `${safe}ms`;
}

export interface FormatDateTimeOptions {
  timeZone?: string | null;
  includeTimeZone?: boolean;
}

/**
 * Formats an ISO timestamp in a consistent time zone (defaulting to the active organization time
 * zone, or UTC when unset) so date and timestamp columns stay aligned without off-by-one shifts.
 * Kept unary so callers such as `timestamps.map(formatDateTime)` remain type-safe.
 */
export function formatDateTime(iso: string | null | undefined): string {
  return formatDateTimeInTimeZone(iso);
}

/** Formats an ISO timestamp with an explicit time zone override and optional short zone label. */
export function formatDateTimeInTimeZone(
  iso: string | null | undefined,
  options?: string | FormatDateTimeOptions,
): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const rawTz = typeof options === 'string' ? options : options?.timeZone;
  const includeTimeZone = typeof options === 'object' && options?.includeTimeZone === true;
  const timeZone = resolveSafeTimeZone(rawTz ?? activeDisplayTimeZone);
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone,
      ...(includeTimeZone ? { timeZoneName: 'short' } : {}),
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: 'UTC',
      ...(includeTimeZone ? { timeZoneName: 'short' } : {}),
    }).format(d);
  }
}

/** Formats a full timestamp with an explicit time zone suffix for standardized hover tooltips. */
export function formatDateTimeTooltip(
  iso: string | null | undefined,
  timeZone?: string | null,
): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const resolved = resolveSafeTimeZone(timeZone ?? activeDisplayTimeZone);
  try {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: resolved,
      timeZoneName: 'short',
    }).format(d);
  } catch {
    return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
  }
}

/**
 * Formats a calendar date or ISO timestamp as `Jan 2`. Date-only `YYYY-MM-DD` values stay in UTC;
 * full timestamps use the active organization time zone (default UTC).
 * Kept unary so callers such as `days.map(formatShortDate)` remain type-safe.
 */
export function formatShortDate(isoOrDate: string | null | undefined): string {
  return formatShortDateInTimeZone(isoOrDate);
}

/** Formats a calendar date or ISO timestamp as `Jan 2` in an explicit time zone. */
export function formatShortDateInTimeZone(
  isoOrDate: string | null | undefined,
  timeZone?: string | null,
): string {
  if (!isoOrDate) return '—';
  const isDateOnly = isoOrDate.length === 10;
  const normalized = isDateOnly ? `${isoOrDate}T00:00:00Z` : isoOrDate;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  const resolved = isDateOnly ? 'UTC' : resolveSafeTimeZone(timeZone ?? activeDisplayTimeZone);
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: resolved,
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(d);
  }
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 0) {
    const abs = Math.abs(diffSec);
    if (abs < 3600) return `in ${Math.max(1, Math.round(abs / 60))}m`;
    if (abs < 86400) return `in ${Math.round(abs / 3600)}h`;
    return `in ${Math.round(abs / 86400)}d`;
  }
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.round(diffSec / 3600)}h ago`;
  return `${Math.round(diffSec / 86400)}d ago`;
}

export function formatProviderLabel(provider: string): string {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (!normalized) return 'Unknown';
  switch (normalized) {
    case 'google':
      return 'Google';
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'xai':
      return 'xAI';
    case 'meta':
      return 'Meta Llama';
    case 'mistral':
    case 'mistralai':
      return 'Mistral AI';
    case 'deepseek':
    case 'deepseek-ai':
      return 'DeepSeek';
    case 'azure_openai':
      return 'Azure OpenAI';
    case 'custom_openai':
      return 'Custom OpenAI-compatible';
    case 'qwen':
      return 'Qwen';
    case 'aws_bedrock':
      return 'AWS Bedrock';
    case 'groq':
      return 'Groq';
    case 'together':
      return 'Together AI';
    case 'openrouter':
      return 'OpenRouter';
    case 'ai21':
      return 'AI21 Labs';
    case 'zai':
    case 'zai-org':
      return 'Zhipu AI (GLM)';
    case 'writer':
      return 'Writer';
    case 'moonshot':
    case 'moonshotai':
      return 'Moonshot (Kimi)';
    case 'minimax':
    case 'minimaxai':
      return 'MiniMax';
    case 'vertex_partner':
      return 'Model Garden Partner';
    default:
      return provider
        .trim()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
}

export function formatTierLabel(tier: string): string {
  switch (tier) {
    case 'flash_lite':
      return 'Flash-Lite';
    case 'flash':
      return 'Flash';
    case 'pro':
      return 'Pro';
    case 'frontier':
      return 'Frontier';
    default:
      return tier;
  }
}

export function formatScopeLabel(scope: string): string {
  switch (scope) {
    case 'user_daily':
      return 'Daily personal';
    case 'user_monthly':
      return 'Monthly personal';
    case 'team_monthly':
      return 'Team monthly';
    case 'bu_monthly':
      return 'Unit monthly';
    case 'org_monthly':
      return 'Organization monthly';
    case 'org':
      return 'Organization';
    case 'bu':
      return 'Business unit';
    case 'team':
      return 'Team';
    case 'user':
      return 'Person';
    default:
      return scope;
  }
}

export function formatRoleLabel(role: string): string {
  switch (role) {
    case 'org_admin':
      return 'Organization admin';
    case 'bu_admin':
      return 'Unit admin';
    case 'team_manager':
      return 'Team manager';
    case 'finops_viewer':
      return 'FinOps viewer';
    case 'security_auditor':
      return 'Security auditor';
    case 'developer':
      return 'Developer';
    default:
      return role;
  }
}

export function formatIdpProviderLabel(provider: string): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Cloud Identity';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'okta':
      return 'Okta';
    case 'saml_sso':
    case 'saml':
      return 'SAML 2.0';
    case 'generic_oidc':
      return 'Company sign-in (OIDC)';
    case 'standalone_local':
    case 'self_serve':
      return 'Local accounts';
    default:
      return provider;
  }
}

export function formatAuthModeLabel(mode: string): string {
  switch (mode) {
    case 'gcp_identity':
      return 'Google sign-in';
    case 'oidc_sso':
      return 'Company sign-in (OIDC)';
    case 'local_pilot':
      return 'Local accounts';
    case 'self_serve':
      return 'Local accounts';
    case 'dev_open':
      return 'Local development';
    default:
      return mode;
  }
}

export function formatSyncModeLabel(mode: string): string {
  switch (mode) {
    case 'directory_api_live':
      return 'Live directory sync';
    case 'jit_claims_only':
      return 'On sign-in only';
    case 'standalone_local':
      return 'Local accounts';
    default:
      return mode;
  }
}

export function formatAuthMethodLabel(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return 'Unknown';
  switch (trimmed.toLowerCase()) {
    case 'phase1_portal':
    case 'virtual_key':
      return 'Key';
    case 'phase2_broker':
      return 'Secure connection';
    case 'phase2_loopback':
      return 'Local sign-in';
    case 'citizen_dpop':
      return 'Secure connection';
    case 'mtls_cert':
      return 'Device certificate';
    case 'direct_paygo':
      return 'Direct Vertex AI';
    default:
      return trimmed
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
}
