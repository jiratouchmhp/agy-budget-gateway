/**
 * Formatting helpers for currency, tokens, percentages, latencies, and timestamps.
 * All financial and telemetry strings are intended for JetBrains Mono tabular rendering.
 */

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
 * Formats USD-per-1M-token model catalog rates with sub-cent precision:
 * preserves 3 decimals when the 3rd decimal is non-zero (e.g. $0.075),
 * 4 decimals if needed (e.g. $0.0025), and clean 2 decimals otherwise ($0.01, $1.50, $20.00).
 */
export function formatModelRate(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const abs = Math.abs(safe);
  let decimals = 2;
  if (Math.round(abs * 10_000) % 10 !== 0) {
    decimals = 4;
  } else if (Math.round(abs * 1_000) % 10 !== 0) {
    decimals = 3;
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(safe);
}

export function formatCompactUsd(usd: number | null | undefined): string {
  const safe = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  if (Math.abs(safe) >= 1_000_000) return `$${(safe / 1_000_000).toFixed(2)}M`;
  if (Math.abs(safe) >= 10_000) return `$${(safe / 1_000).toFixed(1)}k`;
  return formatCurrency(safe, 2);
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

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
}

export function formatShortDate(isoOrDate: string | null | undefined): string {
  if (!isoOrDate) return '—';
  const normalized = isoOrDate.length === 10 ? `${isoOrDate}T00:00:00Z` : isoOrDate;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(d);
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
  switch (provider) {
    case 'google':
      return 'Google (1P)';
    case 'anthropic':
      return 'Anthropic (3P)';
    case 'openai':
      return 'OpenAI (3P)';
    case 'xai':
      return 'xAI (3P)';
    default:
      return provider;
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
      return 'User Daily';
    case 'user_monthly':
      return 'User Monthly';
    case 'team_monthly':
      return 'Team Monthly';
    case 'bu_monthly':
      return 'BU Monthly';
    case 'org_monthly':
      return 'Org Monthly';
    case 'org':
      return 'Organization';
    case 'bu':
      return 'Business Unit';
    case 'team':
      return 'Team';
    case 'user':
      return 'User';
    default:
      return scope;
  }
}

export function formatRoleLabel(role: string): string {
  switch (role) {
    case 'org_admin':
      return 'Org Admin';
    case 'bu_admin':
      return 'BU Admin';
    case 'team_manager':
      return 'Team Manager';
    case 'finops_viewer':
      return 'FinOps Viewer';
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
    case 'generic_oidc':
      return 'Generic OIDC SSO';
    case 'standalone_local':
    case 'self_serve':
      return 'Standalone Local (No IdP)';
    default:
      return provider;
  }
}

export function formatAuthModeLabel(mode: string): string {
  switch (mode) {
    case 'gcp_identity':
      return 'GCP IAP / Identity';
    case 'oidc_sso':
      return 'OIDC SSO';
    case 'local_pilot':
      return 'Local Pilot';
    case 'self_serve':
      return 'Standalone Local';
    case 'dev_open':
      return 'Dev Open';
    default:
      return mode;
  }
}

export function formatSyncModeLabel(mode: string): string {
  switch (mode) {
    case 'directory_api_live':
      return 'Live Directory API';
    case 'jit_claims_only':
      return 'JIT Claims Only';
    case 'standalone_local':
      return 'Standalone Local';
    default:
      return mode;
  }
}
