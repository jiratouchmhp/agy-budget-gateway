import type {
  AuthPostureMode,
  AuthPostureReadinessResponse,
  IdpProvider,
  IdpSourceConfig,
  IdpSourceStatusItem,
  IdpStatusSummary,
  IdpSyncPlannedAction,
  IdpSyncPlannedActionType,
  IdpSyncResult,
} from '@agy/shared';
import { getOidcLoginUrl, getSamlLoginUrl } from '../../api/client';
import { formatIdpProviderLabel } from '../../utils/format';
import type { Tone } from '../ui/tones';

export type DetailedIdpSyncResult = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

export interface TeamFlatOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount: number;
}

export interface BusinessUnitOption {
  buId: string;
  orgId: string;
  name: string;
  teams: Array<{ teamId: string; name: string; active: boolean; userCount?: number }>;
}

export interface SsoTestBannerResult {
  status: 'pass' | 'fail';
  sourceId: string | null;
  verifiedEmail: string | null;
  reason: string | null;
}

export function isLocalProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function sourceTypeLabel(provider: IdpProvider): string {
  return provider === 'saml_sso' ? 'SAML 2.0 sign-in' : formatIdpProviderLabel(provider);
}

/** Primary first, then by priority and name. */
export function sortSources(sources: readonly IdpSourceConfig[]): IdpSourceConfig[] {
  return [...sources].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.priority - b.priority || a.name.localeCompare(b.name),
  );
}

/** Builds the live interactive SSO sign-in test URL (`?mode=test`) for an external OIDC or SAML source. */
export function buildInteractiveSsoTestUrl(
  source: Pick<IdpSourceConfig, 'sourceId' | 'provider'>,
  returnTo = '/access',
): string {
  const options = { sourceId: source.sourceId, mode: 'test' as const, returnTo };
  return source.provider === 'saml_sso' ? getSamlLoginUrl(options) : getOidcLoginUrl(options);
}

/** Resolves the most accurate per-source verified admin SSO metadata without hiding invalidation. */
export function resolveSourceAdminSsoVerification(
  source: IdpSourceConfig,
  item: IdpSourceStatusItem | undefined,
  status: IdpStatusSummary,
): { verifiedAt: string | null; verifiedEmail: string | null } {
  const explicitAt =
    source.lastVerifiedAdminSsoAt !== undefined
      ? source.lastVerifiedAdminSsoAt
      : item?.lastVerifiedAdminSsoAt;
  const explicitEmail =
    source.lastVerifiedAdminSsoEmail !== undefined
      ? source.lastVerifiedAdminSsoEmail
      : item?.lastVerifiedAdminSsoEmail;

  if (explicitAt !== undefined) {
    const trimmed = explicitAt?.trim() || null;
    return {
      verifiedAt: trimmed,
      verifiedEmail: trimmed ? explicitEmail?.trim() || null : null,
    };
  }

  // Fallback for older API payloads that only surfaced top-level verification on the primary source.
  if (source.isPrimary && status.adminSsoVerified && status.lastVerifiedAdminSsoAt) {
    return {
      verifiedAt: status.lastVerifiedAdminSsoAt,
      verifiedEmail: status.lastVerifiedAdminSsoEmail ?? null,
    };
  }

  return { verifiedAt: null, verifiedEmail: null };
}

/** Parses `?sso_test=pass|fail&sourceId=...&verifiedEmail=...&reason=...` from a query string. */
export function parseSsoTestQuery(search: string): SsoTestBannerResult | null {
  const params = new URLSearchParams(search);
  const raw = (params.get('sso_test') ?? '').trim().toLowerCase();
  if (!raw) return null;

  let status: 'pass' | 'fail' | null = null;
  if (raw === 'pass' || raw === 'passed' || raw === 'ok' || raw === 'true') {
    status = 'pass';
  } else if (raw === 'fail' || raw === 'failed' || raw === 'error' || raw === 'false') {
    status = 'fail';
  }
  if (!status) return null;

  const sourceId = (params.get('sourceId') ?? params.get('source_id') ?? '').trim() || null;
  const verifiedEmail =
    (params.get('verifiedEmail') ?? params.get('verified_email') ?? params.get('email') ?? '').trim() ||
    null;
  const reason =
    (params.get('reason') ?? params.get('error') ?? params.get('message') ?? '').trim() || null;

  return { status, sourceId, verifiedEmail, reason };
}

const SSO_TEST_QUERY_KEYS = [
  'sso_test',
  'sourceId',
  'source_id',
  'verifiedEmail',
  'verified_email',
  'email',
  'reason',
  'error',
  'message',
];

const consumedNavigationKeys = new Set<string>();
const SSO_TEST_CONSUMED_STORAGE_KEY = 'agy_consumed_sso_test_nav';

/** Removes transient `?sso_test=...` query params from a relative URL cleanly. */
export function stripSsoTestQueryParams(pathname: string, search: string, hash = ''): string {
  const params = new URLSearchParams(search);
  for (const key of SSO_TEST_QUERY_KEYS) {
    params.delete(key);
  }
  const qs = params.toString();
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Reads an interactive SSO test result returned in the URL query string and strips it from history.
 * Falls back to `PerformanceNavigationTiming.name` in case the app router canonicalized the URL
 * before `AccessPage` finished lazy-loading.
 */
export function consumeSsoTestResultFromBrowser(): SsoTestBannerResult | null {
  if (typeof window === 'undefined') return null;

  const direct = parseSsoTestQuery(window.location.search);
  if (direct) {
    const cleaned = stripSsoTestQueryParams(
      window.location.pathname,
      window.location.search,
      window.location.hash,
    );
    window.history.replaceState({}, '', cleaned);
    return direct;
  }

  try {
    const navEntries = window.performance?.getEntriesByType?.('navigation') ?? [];
    const nav = navEntries[0] as PerformanceNavigationTiming | undefined;
    if (!nav?.name) return null;
    const navUrl = new URL(nav.name);
    if (!navUrl.pathname.startsWith('/access')) return null;
    const parsed = parseSsoTestQuery(navUrl.search);
    if (!parsed) return null;

    const token = `${Math.round(window.performance.timeOrigin || 0)}:${navUrl.pathname}${navUrl.search}`;
    if (consumedNavigationKeys.has(token)) return null;
    try {
      if (window.sessionStorage.getItem(SSO_TEST_CONSUMED_STORAGE_KEY) === token) return null;
      window.sessionStorage.setItem(SSO_TEST_CONSUMED_STORAGE_KEY, token);
    } catch {
      // sessionStorage may be unavailable in strict privacy contexts.
    }
    consumedNavigationKeys.add(token);
    return parsed;
  } catch {
    return null;
  }
}

/** Maps an `AuthPostureMode` to the 1..3 enterprise identity lifecycle stage. */
export function resolvePostureStage(posture: AuthPostureMode): 1 | 2 | 3 {
  if (posture === 'platform_only') return 1;
  if (posture === 'hybrid') return 2;
  return 3;
}

/** Synthesizes safe fallback readiness from status & sources if the readiness endpoint is unavailable. */
export function buildFallbackAuthPostureReadiness(
  status: IdpStatusSummary,
  sources: readonly IdpSourceConfig[],
  allowBootstrapRecovery = false,
): AuthPostureReadinessResponse {
  const externalEnabled = sources.filter((s) => s.enabled && !isLocalProvider(s.provider));
  const localAuthEnabled =
    typeof status.localAuthEnabled === 'boolean'
      ? status.localAuthEnabled
      : !status.bootstrapAdminRetired && status.authMode !== 'gcp_identity';

  let currentPosture: AuthPostureMode;
  if (status.authPosture) {
    currentPosture = status.authPosture;
  } else if (status.authMode === 'gcp_identity') {
    currentPosture = 'iap_enforced';
  } else if (!localAuthEnabled) {
    currentPosture = 'idp_only';
  } else if (externalEnabled.length > 0 || status.ssoReady) {
    currentPosture = 'hybrid';
  } else {
    currentPosture = 'platform_only';
  }

  const verifiedAdminSsoSources = externalEnabled
    .map((src) => {
      const item = status.sources.find((s) => s.sourceId === src.sourceId);
      const { verifiedAt, verifiedEmail } = resolveSourceAdminSsoVerification(src, item, status);
      if (!verifiedAt) return null;
      return {
        sourceId: src.sourceId,
        name: src.name,
        provider: src.provider,
        verifiedAt,
        verifiedEmail,
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);

  const blockers: AuthPostureReadinessResponse['blockers'] = [];
  if (externalEnabled.length === 0) {
    blockers.push({
      code: 'NO_ACTIVE_EXTERNAL_IDP',
      message: 'Connect and enable at least one corporate OIDC or SAML 2.0 identity provider first.',
      severity: 'error',
    });
  }
  if (verifiedAdminSsoSources.length === 0) {
    blockers.push({
      code: 'SSO_ADMIN_UNVERIFIED',
      message: 'Complete a live Test SSO Sign-In as an organization admin before disabling platform passwords.',
      severity: 'error',
    });
  }

  return {
    currentPosture,
    localAuthEnabled,
    autoRedirectSso: Boolean(status.autoRedirectSso),
    requireAdminMfa: Boolean(status.requireAdminMfa),
    canDisableLocalAuth: localAuthEnabled && blockers.length === 0 && currentPosture !== 'iap_enforced',
    blockers,
    verifiedAdminSsoSources,
    unlinkedLocalUsersCount: 0,
    unlinkedLocalUsersSample: [],
    unlinkedLocalDeviceCount: 0,
    breakGlassConfigured: allowBootstrapRecovery,
    enabledExternalSourceCount: externalEnabled.length,
  };
}

/** The tenant, domain or address a source talks to. */
export function sourceTarget(source: IdpSourceConfig, item: IdpSourceStatusItem | undefined): string {
  if (item?.tenantOrDomain) return item.tenantOrDomain;
  switch (source.provider) {
    case 'gcp_cloud_identity':
      return source.gcpDomain.trim() || source.gcpCustomerId.trim() || 'Google Workspace';
    case 'entra_id':
      return source.entraTenantId.trim() || source.entraIssuerUrl.trim() || 'Not set up yet';
    case 'generic_oidc':
      return source.oidcIssuerUrl.trim() || 'Not set up yet';
    case 'saml_sso':
      return source.samlEntityId?.trim() || source.samlSsoUrl?.trim() || 'Not set up yet';
    default:
      return 'Managed in this console';
  }
}

/** What a directory sync would do, or did, to one person. */
export const PLANNED_ACTIONS: Record<IdpSyncPlannedActionType, { label: string; tone: Tone }> = {
  create: { label: 'Add', tone: 'good' },
  reactivate: { label: 'Reactivate', tone: 'good' },
  update: { label: 'Update', tone: 'blue' },
  offboard: { label: 'Offboard', tone: 'bad' },
  skip_admin_suspended: { label: 'Stays suspended', tone: 'warn' },
  link_identity: { label: 'Link sign-in', tone: 'blue' },
  unlink_secondary_identity: { label: 'Unlink second source', tone: 'warn' },
  conflict_flagged: { label: 'Needs review', tone: 'warn' },
};
