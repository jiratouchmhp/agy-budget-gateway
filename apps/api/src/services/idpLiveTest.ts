import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  isSafeHttpsIssuerUrl,
  type AuthMode,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpLiveTestCheck,
  type IdpLiveTestResponse,
  type IdpLiveTestStatus,
  type IdpOverallStatus,
  type IdpProvider,
  type IdpSourceConfig,
  type IdpSourceStatusItem,
  type IdpStatusSummary,
  type IdpTestConnectionInput,
  type IdpTestUserResolutionPreview,
  type PartnerLiveTestResponse,
  type PartnerTestConnectionInput,
  type StagedIdpGroupMappingInput,
  type Team,
} from '@agy/shared';
import { isPlaceholderSecret, isStandaloneIdpProvider, sanitizeSecretValue } from '../config.js';
import {
  deriveControlPlaneOrigin,
  getAuthenticatedUser,
  getIapIdentity,
  type AppServices,
} from '../routes/context.js';
import { isLocalAuthEnabledForDeployment } from '../routes/models.js';
import { resolveOidcClientConfig } from '../routes/oidcSso.js';
import { checkXmlSafetyLimits } from '../routes/samlSso.js';
import { isDirectorySyncableProvider } from './idpAutoSyncScheduler.js';
import { type IdpDirectoryConfig } from './idpDirectorySync.js';
import type { FetchImpl } from './litellmClient.js';
import {
  idpSourceToConfig,
  isEmailDomainAllowedForSource,
} from './multiIdpUserResolver.js';
import { resolveSecretRef } from './secretManager.js';
import { assertSafePublicHttpsUrlWithDns, safeFetchPublicHttps } from './ssrfGuard.js';

const LIVE_TEST_HTTP_TIMEOUT_MS = 5_000;
const LIVE_TEST_HTTP_MAX_BYTES = 1024 * 1024;

export const PARTNER_SECRET_ENV_PREFIXES: readonly string[] = [
  'AGY_PARTNER_SECRET_',
  'PARTNER_SSO_SECRET_',
  'AGY_PARTNER_HMAC_',
  'PARTNER_HMAC_SECRET_',
];
export const MIN_PARTNER_HMAC_SECRET_BYTES = 32;
const SAFE_PARTNER_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

export function isAllowedPartnerSecretEnvVar(key: string): boolean {
  const trimmed = key.trim();
  if (!SAFE_PARTNER_ENV_NAME_RE.test(trimmed)) return false;
  return PARTNER_SECRET_ENV_PREFIXES.some(
    (prefix) => trimmed.startsWith(prefix) && trimmed.length > prefix.length,
  );
}

export function isPartnerSecretInJsonMap(
  key: string,
  partnerHmacSecretsJson: string,
): boolean {
  const trimmed = key.trim();
  if (!trimmed || !partnerHmacSecretsJson.trim()) return false;
  try {
    const parsed = JSON.parse(partnerHmacSecretsJson) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.prototype.hasOwnProperty.call(parsed, trimmed);
    }
  } catch {
    // Ignore malformed JSON map
  }
  return false;
}

export type PartnerHmacSecretResolution =
  | { ok: true; secret: string; source: 'json_map' | 'env' }
  | {
      ok: false;
      reason: 'empty_ref' | 'disallowed_env_var' | 'missing' | 'placeholder' | 'too_short';
      source: 'json_map' | 'env' | 'none';
    };

export function resolvePartnerHmacSecretWithSource(
  secretEnvVar: string,
  partnerHmacSecretsJson: string,
): PartnerHmacSecretResolution {
  const key = secretEnvVar.trim();
  if (!key) return { ok: false, reason: 'empty_ref', source: 'none' };

  if (partnerHmacSecretsJson.trim()) {
    try {
      const parsed = JSON.parse(partnerHmacSecretsJson) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, key)
      ) {
        const raw = typeof parsed[key] === 'string' ? parsed[key].trim() : '';
        if (!raw) return { ok: false, reason: 'missing', source: 'json_map' };
        if (isPlaceholderSecret(raw)) return { ok: false, reason: 'placeholder', source: 'json_map' };
        const sanitized = sanitizeSecretValue(raw);
        if (!sanitized) return { ok: false, reason: 'placeholder', source: 'json_map' };
        if (Buffer.byteLength(sanitized, 'utf8') < MIN_PARTNER_HMAC_SECRET_BYTES) {
          return { ok: false, reason: 'too_short', source: 'json_map' };
        }
        return { ok: true, secret: sanitized, source: 'json_map' };
      }
    } catch {
      // Ignore malformed JSON map and evaluate prefix-allowlisted process.env
    }
  }

  if (!isAllowedPartnerSecretEnvVar(key)) {
    return { ok: false, reason: 'disallowed_env_var', source: 'none' };
  }

  const rawEnv = typeof process.env[key] === 'string' ? process.env[key]!.trim() : '';
  if (!rawEnv) return { ok: false, reason: 'missing', source: 'env' };
  if (isPlaceholderSecret(rawEnv)) return { ok: false, reason: 'placeholder', source: 'env' };
  const sanitizedEnv = sanitizeSecretValue(rawEnv);
  if (!sanitizedEnv) return { ok: false, reason: 'placeholder', source: 'env' };
  if (Buffer.byteLength(sanitizedEnv, 'utf8') < MIN_PARTNER_HMAC_SECRET_BYTES) {
    return { ok: false, reason: 'too_short', source: 'env' };
  }
  return { ok: true, secret: sanitizedEnv, source: 'env' };
}

interface OidcDiscoveryDocument {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
}

interface JwkEntry {
  kty?: string;
  alg?: string;
  kid?: string;
  use?: string;
  crv?: string;
}

interface JwksDocument {
  keys?: JwkEntry[];
}

function getExplicitConfigClientId(services: AppServices): string {
  return services.config.oidcClientId &&
    services.config.oidcClientId !== 'agy-enterprise-control-plane'
    ? services.config.oidcClientId.trim()
    : '';
}

function resolveCandidateIssuerAndClient(
  probeConfig: IdpConfig,
  services: AppServices,
  isSecondarySource: boolean,
): { issuer: string; clientId: string } {
  const provider = probeConfig.activeProvider;
  const resolved = resolveOidcClientConfig(probeConfig, services.config);

  if (provider === 'gcp_cloud_identity') {
    return {
      issuer: 'https://accounts.google.com',
      clientId: isSecondarySource
        ? probeConfig.gcpClientId.trim()
        : (resolved?.clientId ?? probeConfig.gcpClientId.trim()),
    };
  }

  if (provider === 'entra_id') {
    const ownIssuer = (
      probeConfig.entraIssuerUrl.trim() ||
      (probeConfig.entraTenantId.trim()
        ? `https://login.microsoftonline.com/${encodeURIComponent(probeConfig.entraTenantId.trim())}/v2.0`
        : '')
    ).trim();
    const issuer = ownIssuer || (!isSecondarySource ? (resolved?.issuer ?? '') : '');
    const clientId = isSecondarySource
      ? probeConfig.entraClientId.trim()
      : (resolved?.clientId ?? probeConfig.entraClientId.trim());
    return { issuer, clientId };
  }

  if (provider === 'generic_oidc') {
    const issuer =
      probeConfig.oidcIssuerUrl.trim() || (!isSecondarySource ? (resolved?.issuer ?? '') : '');
    const clientId = isSecondarySource
      ? probeConfig.oidcClientId.trim()
      : (resolved?.clientId ?? probeConfig.oidcClientId.trim());
    return { issuer, clientId };
  }

  return { issuer: '', clientId: '' };
}

function buildAuthModeCompatibilityCheck(
  provider: IdpProvider,
  authMode: AuthMode,
  isSecondarySource: boolean,
): IdpLiveTestCheck {
  const label = 'Auth Mode Compatibility';
  if (authMode === 'dev_open') {
    return {
      id: 'auth_mode_compatibility',
      label,
      severity: 'critical',
      status: 'pass',
      latencyMs: 0,
      detail: `Deployment AUTH_MODE is 'dev_open' — '${provider}' can be tested and staged freely.`,
      remediation: null,
      metadata: { authMode, provider },
    };
  }

  if (isStandaloneIdpProvider(provider)) {
    if (authMode === 'gcp_identity') {
      return {
        id: 'auth_mode_compatibility',
        label,
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail: `Provider '${provider}' is incompatible with AUTH_MODE='gcp_identity' (Cloud Run IAP requires Google Cloud Identity headers at the edge).`,
        remediation:
          "Keep 'gcp_cloud_identity' under Cloud Run IAP, or redeploy with AUTH_MODE='local_pilot' / 'self_serve' for local password authentication.",
        metadata: { authMode, provider },
      };
    }
    if (authMode === 'oidc_sso') {
      return {
        id: 'auth_mode_compatibility',
        label,
        severity: 'critical',
        status: 'warn',
        latencyMs: 0,
        detail: `AUTH_MODE is 'oidc_sso'; standalone local login is active only when AUTH_MODE='local_pilot' or 'self_serve'.`,
        remediation:
          "Use an external OIDC provider ('gcp_cloud_identity', 'entra_id', or 'generic_oidc'), or redeploy with AUTH_MODE='local_pilot'.",
        metadata: { authMode, provider },
      };
    }
    return {
      id: 'auth_mode_compatibility',
      label,
      severity: 'critical',
      status: 'pass',
      latencyMs: 0,
      detail: `AUTH_MODE='${authMode}' supports '${provider}' local signed-session authentication.`,
      remediation: null,
      metadata: { authMode, provider },
    };
  }

  // External IdP provider
  if (authMode === 'gcp_identity') {
    if (provider === 'gcp_cloud_identity') {
      return {
        id: 'auth_mode_compatibility',
        label,
        severity: 'critical',
        status: 'pass',
        latencyMs: 0,
        detail: `AUTH_MODE='gcp_identity' (Cloud Run IAP) matches Google Cloud Identity.`,
        remediation: null,
        metadata: { authMode, provider },
      };
    }
    return {
      id: 'auth_mode_compatibility',
      label,
      severity: 'critical',
      status: 'warn',
      latencyMs: 0,
      detail: isSecondarySource
        ? `AUTH_MODE='gcp_identity' enforces Cloud Run IAP for primary Google logins; secondary '${provider}' source is compatible for Multi-IdP directory sync and OIDC linking.`
        : `AUTH_MODE='gcp_identity' enforces Cloud Run IAP Google headers at the portal edge; interactive '${provider}' SSO requires AUTH_MODE='oidc_sso'.`,
      remediation:
        "If users should sign in interactively with this provider without Google IAP, redeploy with AUTH_MODE='oidc_sso'.",
      metadata: { authMode, provider, isSecondarySource },
    };
  }

  return {
    id: 'auth_mode_compatibility',
    label,
    severity: 'critical',
    status: 'pass',
    latencyMs: 0,
    detail:
      provider === 'saml_sso'
        ? `AUTH_MODE='${authMode}' is compatible with SAML 2.0 SSO ('saml_sso').`
        : `AUTH_MODE='${authMode}' is compatible with external OIDC provider '${provider}'.`,
    remediation: null,
    metadata: { authMode, provider },
  };
}

function normalizeStagedMappings(
  staged: StagedIdpGroupMappingInput[],
  defaultProvider: IdpProvider,
  defaultSourceId: string | null,
  teamById: Map<string, Team>,
): IdpGroupMapping[] {
  const result: IdpGroupMapping[] = [];
  for (let i = 0; i < staged.length; i += 1) {
    const item = staged[i];
    const team = teamById.get(item.teamId);
    result.push({
      mappingId: item.mappingId?.trim() || `staged-${i + 1}`,
      sourceId: item.sourceId !== undefined ? item.sourceId : defaultSourceId,
      idpProvider: item.idpProvider ?? defaultProvider,
      idpGroupId: item.idpGroupId.trim(),
      idpGroupName: item.idpGroupName?.trim() || item.idpGroupId.trim(),
      orgId: item.orgId ?? team?.orgId ?? 'org-enterprise',
      buId: item.buId ?? team?.buId ?? '',
      teamId: item.teamId,
      assignedRole: item.assignedRole ?? 'developer',
      priority: item.priority ?? 100,
    });
  }
  return result;
}

function filterMappingsForSource(
  mappings: IdpGroupMapping[],
  provider: IdpProvider,
  sourceId: string | null,
  isPrimaryOrSoleForProvider: boolean,
): IdpGroupMapping[] {
  return mappings.filter((m) => {
    if (sourceId && m.sourceId) {
      return m.sourceId === sourceId && m.idpProvider === provider;
    }
    if (m.sourceId && !sourceId) {
      return m.idpProvider === provider;
    }
    return m.idpProvider === provider && isPrimaryOrSoleForProvider;
  });
}

function computeOverallTestStatus(checks: IdpLiveTestCheck[]): IdpLiveTestStatus {
  if (checks.some((c) => c.status === 'fail' && c.severity === 'critical')) {
    return 'failed';
  }
  if (checks.some((c) => c.status === 'warn' || c.status === 'fail')) {
    return 'warning';
  }
  return 'passed';
}

function computeUserResolutionPreview(params: {
  email: string;
  provider: IdpProvider;
  userGroups: string[];
  effectiveMappings: IdpGroupMapping[];
  probeConfig: IdpConfig;
  allowedDomains: string[];
  services: AppServices;
  teamById: Map<string, Team>;
  buNameById: Map<string, string>;
  teams: Team[];
  sourceId: string | null;
}): IdpTestUserResolutionPreview {
  const {
    email,
    provider,
    userGroups,
    effectiveMappings,
    probeConfig,
    allowedDomains,
    services,
    teamById,
    buNameById,
    teams,
    sourceId,
  } = params;

  if (
    email &&
    !isEmailDomainAllowedForSource(email, {
      allowedDomains,
      gcpDomain: probeConfig.gcpDomain,
      provider,
    })
  ) {
    return {
      email,
      matchedGroups: [],
      resolvedMappingId: null,
      resolvedBuName: null,
      resolvedTeamName: null,
      resolvedRole: null,
      outcome: 'denied',
      reason: `Email domain for '${email}' is not allowed by this identity source's domain policy.`,
    };
  }

  const normalizedGroupSet = new Set(userGroups.map((g) => g.toLowerCase()));
  const matchedMappings = effectiveMappings
    .filter(
      (m) =>
        m.idpProvider === provider &&
        (!sourceId || !m.sourceId || m.sourceId === sourceId) &&
        (normalizedGroupSet.has(m.idpGroupId.toLowerCase()) ||
          normalizedGroupSet.has(m.idpGroupName.toLowerCase())),
    )
    .sort((a, b) => a.priority - b.priority);

  const resolved = services.idpAdapter.resolveMappingForGroups(
    provider,
    userGroups,
    effectiveMappings,
    sourceId,
  );
  const bestMapping = resolved.primary;

  if (bestMapping) {
    const team = teamById.get(bestMapping.teamId);
    const buId = bestMapping.buId || team?.buId || '';
    const buName = (buId ? buNameById.get(buId) : undefined) ?? bestMapping.buName ?? (buId || null);
    const secondaryTeamIds = resolved.secondaries.map((m) => m.teamId);
    const matchedRuleCount = 1 + resolved.secondaries.length;
    return {
      email,
      matchedGroups: Array.from(new Set(matchedMappings.map((m) => m.idpGroupId))),
      resolvedMappingId: bestMapping.mappingId,
      resolvedBuName: buName,
      resolvedTeamName: team?.name ?? bestMapping.teamName ?? bestMapping.teamId,
      resolvedRole: bestMapping.assignedRole,
      outcome: 'mapped',
      matchedRuleCount,
      hasAmbiguousTie: resolved.hasAmbiguousTie,
      ...(secondaryTeamIds.length > 0 ? { secondaryTeamIds } : {}),
      reason: resolved.hasAmbiguousTie
        ? `Matched ${matchedRuleCount} group rules with equal top priority ${bestMapping.priority}; resolved primary to '${bestMapping.idpGroupName}' (${bestMapping.idpGroupId}) and ${secondaryTeamIds.length} secondary team(s).`
        : `Matched group '${bestMapping.idpGroupName}' (${bestMapping.idpGroupId}, priority ${bestMapping.priority}).`,
    };
  }

  if (probeConfig.unmappedUserPolicy === 'jit_default_team') {
    const defaultTeam =
      (probeConfig.defaultTeamId
        ? teams.find((t) => t.teamId === probeConfig.defaultTeamId && t.active)
        : null) ??
      teams.find((t) => t.active) ??
      teams[0] ??
      null;
    const defaultBuName = defaultTeam
      ? (buNameById.get(defaultTeam.buId) ?? defaultTeam.buId)
      : null;
    return {
      email,
      matchedGroups: [],
      resolvedMappingId: null,
      resolvedBuName: defaultBuName,
      resolvedTeamName: defaultTeam?.name ?? null,
      resolvedRole: 'developer',
      outcome: 'jit_default_team',
      reason: defaultTeam
        ? `No group mapping matched (${userGroups.length} group(s) checked); unmappedUserPolicy='jit_default_team' routes to '${defaultTeam.name}' as developer.`
        : `No group mapping matched and no active default team is available for JIT provisioning.`,
    };
  }

  return {
    email,
    matchedGroups: [],
    resolvedMappingId: null,
    resolvedBuName: null,
    resolvedTeamName: null,
    resolvedRole: null,
    outcome: 'denied',
    reason: `No group mapping matched (${userGroups.length} group(s) checked) and unmappedUserPolicy is 'deny'.`,
  };
}

/**
 * Runs real, zero-mock pre-flight verification for a candidate or persisted IdP configuration
 * (Auth Mode compatibility, SSRF-guarded OIDC discovery, live JWKS key parsing, client credential
 * posture, live Directory API group discovery, admin lockout safety, and optional user/group
 * resolution preview).
 */
export async function runIdpLiveConnectionTest(
  input: IdpTestConnectionInput,
  services: AppServices,
  req?: FastifyRequest,
): Promise<IdpLiveTestResponse> {
  const startedAtMs = Date.now();
  const testedAt = new Date(startedAtMs).toISOString();
  const fetchImpl: FetchImpl = services.oidcFetchImpl ?? fetch;

  const [currentConfig, allSources, persistedMappings, teams, bus, users] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.repo.listIdpGroupMappings(),
    services.repo.listTeams(),
    services.repo.listBusinessUnits(),
    services.repo.listUsers(),
  ]);

  const teamById = new Map(teams.map((t) => [t.teamId, t]));
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));

  const requestedSourceId = input.sourceId?.trim() || null;
  const targetSource = requestedSourceId
    ? (allSources.find((s) => s.sourceId === requestedSourceId) ?? null)
    : (allSources.find((s) => s.isPrimary) ?? allSources[0] ?? null);
  const isSecondarySource = Boolean(requestedSourceId && targetSource && !targetSource.isPrimary);

  const baseConfig = targetSource
    ? idpSourceToConfig(targetSource, currentConfig)
    : currentConfig;
  const provider: IdpProvider = input.provider ?? baseConfig.activeProvider;

  const candidateSecretRef =
    input.clientSecretRef !== undefined
      ? input.clientSecretRef
      : (targetSource?.clientSecretRef ?? null);

  const candidateSamlCertPem =
    input.samlCertificatePem !== undefined
      ? input.samlCertificatePem
      : input.samlCertPem !== undefined
        ? input.samlCertPem
        : (targetSource?.samlCertificatePem ??
          targetSource?.samlCertPem ??
          baseConfig.samlCertificatePem ??
          baseConfig.samlCertPem ??
          null);

  const probeConfig: IdpDirectoryConfig = {
    ...baseConfig,
    activeProvider: provider,
    entraTenantId: input.entraTenantId ?? baseConfig.entraTenantId,
    entraClientId: input.entraClientId ?? baseConfig.entraClientId,
    entraIssuerUrl: input.entraIssuerUrl ?? baseConfig.entraIssuerUrl,
    gcpClientId: input.gcpClientId ?? baseConfig.gcpClientId,
    gcpDomain: input.gcpDomain ?? baseConfig.gcpDomain,
    gcpCustomerId: input.gcpCustomerId ?? baseConfig.gcpCustomerId,
    oidcIssuerUrl: input.oidcIssuerUrl ?? baseConfig.oidcIssuerUrl,
    oidcClientId: input.oidcClientId ?? baseConfig.oidcClientId,
    oidcGroupsClaim: input.oidcGroupsClaim ?? baseConfig.oidcGroupsClaim,
    oidcScopes: input.oidcScopes ?? baseConfig.oidcScopes,
    oidcAcrValues: input.oidcAcrValues ?? baseConfig.oidcAcrValues,
    oidcCitizenIdClaim: input.oidcCitizenIdClaim ?? baseConfig.oidcCitizenIdClaim,
    samlEntityId:
      input.samlEntityId !== undefined
        ? input.samlEntityId
        : (targetSource?.samlEntityId ?? baseConfig.samlEntityId ?? null),
    samlSsoUrl:
      input.samlSsoUrl !== undefined
        ? input.samlSsoUrl
        : (targetSource?.samlSsoUrl ?? baseConfig.samlSsoUrl ?? null),
    samlCertificatePem: candidateSamlCertPem,
    samlCertPem: candidateSamlCertPem,
    samlMetadataUrl:
      input.samlMetadataUrl !== undefined
        ? input.samlMetadataUrl
        : (targetSource?.samlMetadataUrl ?? baseConfig.samlMetadataUrl ?? null),
    samlAllowIdpInitiated:
      input.samlAllowIdpInitiated !== undefined
        ? input.samlAllowIdpInitiated
        : Boolean(targetSource?.samlAllowIdpInitiated ?? baseConfig.samlAllowIdpInitiated),
    clientSecretRef: candidateSecretRef,
    allowLocalSelfRegistration:
      input.allowLocalSelfRegistration ?? baseConfig.allowLocalSelfRegistration,
    unmappedUserPolicy: input.unmappedUserPolicy ?? baseConfig.unmappedUserPolicy,
    roleManagementMode: baseConfig.roleManagementMode ?? 'platform_managed',
    defaultTeamId:
      input.defaultTeamId !== undefined ? input.defaultTeamId : baseConfig.defaultTeamId,
    syncIntervalMinutes: input.syncIntervalMinutes ?? baseConfig.syncIntervalMinutes,
    autoOffboardEnabled: input.autoOffboardEnabled ?? baseConfig.autoOffboardEnabled,
  };

  const candidateAllowedDomains = (
    input.allowedDomains ?? targetSource?.allowedDomains ?? []
  )
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
    .filter((d) => d.length > 0);

  const sourcesForProvider = allSources.filter((s) => s.provider === provider);
  const isPrimaryOrSoleForProvider =
    !isSecondarySource || sourcesForProvider.length <= 1;

  const effectiveMappings: IdpGroupMapping[] =
    input.stagedMappings !== undefined
      ? normalizeStagedMappings(input.stagedMappings, provider, requestedSourceId, teamById).filter(
          (m) => m.idpProvider === provider,
        )
      : filterMappingsForSource(
          persistedMappings,
          provider,
          requestedSourceId,
          isPrimaryOrSoleForProvider,
        );

  const checks: IdpLiveTestCheck[] = [];
  checks.push(
    buildAuthModeCompatibilityCheck(provider, services.config.authMode, isSecondarySource),
  );

  // Standalone local / self-serve path
  if (isStandaloneIdpProvider(provider)) {
    const secretOk = services.sessionSecret.length >= 16;
    checks.push({
      id: 'session_secret',
      label: 'Signed Session Secret',
      severity: 'critical',
      status: secretOk ? 'pass' : 'fail',
      latencyMs: 0,
      detail: secretOk
        ? 'HTTP-only signed session secret is configured (>= 16 characters).'
        : 'SESSION_SECRET is missing or shorter than 16 characters.',
      remediation: secretOk
        ? null
        : 'Configure SESSION_SECRET (>= 32 random bytes) in Secret Manager / Cloud Run environment variables.',
      metadata: { configured: secretOk },
    });

    const activeOrgAdmins = users.filter((u) => u.status === 'active' && u.role === 'org_admin');
    checks.push({
      id: 'active_admin',
      label: 'Active Org Administrator',
      severity: 'info',
      status: activeOrgAdmins.length > 0 ? 'pass' : 'warn',
      latencyMs: 0,
      detail:
        activeOrgAdmins.length > 0
          ? `${activeOrgAdmins.length} active org_admin account(s) ready for local sign-in.`
          : 'No active org_admin account found yet in the local directory.',
      remediation:
        activeOrgAdmins.length > 0
          ? null
          : 'Create at least one active org_admin account before retiring the bootstrap administrator.',
      metadata: { activeOrgAdminCount: activeOrgAdmins.length },
    });

    let userPreview: IdpTestUserResolutionPreview | null = null;
    if (input.testUserEmail?.trim() || (input.sampleGroups && input.sampleGroups.length > 0)) {
      const previewEmail =
        input.testUserEmail?.trim().toLowerCase() || 'developer@local.example';
      userPreview = computeUserResolutionPreview({
        email: previewEmail,
        provider,
        userGroups: input.sampleGroups ?? [],
        effectiveMappings,
        probeConfig,
        allowedDomains: candidateAllowedDomains,
        services,
        teamById,
        buNameById,
        teams,
        sourceId: requestedSourceId,
      });
    }

    const overallStatus = computeOverallTestStatus(checks);
    const canApply = overallStatus !== 'failed';
    const firstCriticalFail = checks.find((c) => c.status === 'fail' && c.severity === 'critical');
    const message = firstCriticalFail
      ? firstCriticalFail.detail
      : 'Standalone local signed session authentication is configured and healthy.';

    if (input.persistStatus === true) {
      await services.repo.recordIdpLiveTestResult({
        testedAt,
        status: overallStatus,
        summary: message.slice(0, 500),
        sourceId: requestedSourceId,
      });
    }

    return {
      ok: canApply,
      provider,
      sourceId: requestedSourceId,
      message,
      discoveredGroups: [],
      directorySyncMode: 'standalone_local',
      directorySyncMessage:
        'Standalone local mode manages users directly in PostgreSQL without an external IdP directory.',
      controlPlaneServiceAccountEmail: null,
      overallStatus,
      canApply,
      testedAt,
      totalLatencyMs: Math.max(1, Date.now() - startedAtMs),
      checks,
      userPreview,
    };
  }

  // SAML 2.0 Pre-Flight Verification Path (`saml_sso`)
  if (provider === 'saml_sso') {
    const samlEntityId = (probeConfig.samlEntityId ?? '').trim();
    const samlSsoUrl = (probeConfig.samlSsoUrl ?? '').trim();
    const samlCertRaw = (probeConfig.samlCertificatePem ?? probeConfig.samlCertPem ?? '').trim();
    const samlMetadataUrl = (probeConfig.samlMetadataUrl ?? '').trim();

    // 1. IdP Entity ID
    checks.push({
      id: 'saml_entity_id',
      label: 'SAML 2.0 IdP Entity ID',
      severity: 'critical',
      status: samlEntityId ? 'pass' : 'fail',
      latencyMs: 0,
      detail: samlEntityId
        ? `SAML 2.0 IdP Entity ID configured (${samlEntityId}).`
        : 'SAML 2.0 IdP Entity ID is missing.',
      remediation: samlEntityId
        ? null
        : 'Enter the SAML 2.0 IdP Entity ID / Issuer URI from your enterprise Identity Provider.',
      metadata: { samlEntityId: samlEntityId || null },
    });

    // 2. IdP SSO URL (HTTPS + SSRF check)
    if (!samlSsoUrl) {
      checks.push({
        id: 'saml_sso_url',
        label: 'SAML 2.0 IdP SSO URL',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail: 'SAML 2.0 IdP Single Sign-On URL is missing.',
        remediation:
          'Provide the public https:// SAML 2.0 Single Sign-On (HTTP-Redirect / HTTP-POST) URL from your IdP.',
        metadata: { samlSsoUrl: null },
      });
    } else if (!isSafeHttpsIssuerUrl(samlSsoUrl)) {
      checks.push({
        id: 'saml_sso_url',
        label: 'SAML 2.0 IdP SSO URL',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail: `SAML 2.0 IdP SSO URL '${samlSsoUrl}' failed HTTPS/SSRF validation (non-HTTPS, private, loopback, or cloud metadata hosts are blocked).`,
        remediation: 'Provide a valid public https:// SAML 2.0 IdP Single Sign-On URL.',
        metadata: { samlSsoUrl },
      });
    } else {
      checks.push({
        id: 'saml_sso_url',
        label: 'SAML 2.0 IdP SSO URL',
        severity: 'critical',
        status: 'pass',
        latencyMs: 0,
        detail: `Verified public HTTPS SAML 2.0 SSO URL (${samlSsoUrl}).`,
        remediation: null,
        metadata: { samlSsoUrl },
      });
    }

    // 3. X.509 PEM Signing Certificate parsing & expiration check
    if (!samlCertRaw) {
      checks.push({
        id: 'saml_certificate',
        label: 'SAML 2.0 X.509 Signing Certificate',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail: 'SAML 2.0 IdP X.509 signing certificate PEM is missing.',
        remediation:
          'Paste the IdP X.509 signing certificate in PEM format (-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----).',
      });
    } else {
      const normalizedPem = samlCertRaw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
      try {
        const cert = new crypto.X509Certificate(normalizedPem);
        const nowMs = Date.now();
        const validFromMs = Date.parse(cert.validFrom);
        const validToMs = Date.parse(cert.validTo);
        const daysUntilExpiry = Number.isFinite(validToMs)
          ? Math.floor((validToMs - nowMs) / (24 * 60 * 60 * 1000))
          : -1;

        if (!Number.isFinite(validToMs) || validToMs <= nowMs) {
          checks.push({
            id: 'saml_certificate',
            label: 'SAML 2.0 X.509 Signing Certificate',
            severity: 'critical',
            status: 'fail',
            latencyMs: 0,
            detail: `SAML 2.0 X.509 signing certificate has expired (validTo: ${cert.validTo}).`,
            remediation:
              'Download and upload the current unexpired X.509 signing certificate from your SAML Identity Provider.',
            metadata: {
              subject: cert.subject,
              issuer: cert.issuer,
              validFrom: cert.validFrom,
              validTo: cert.validTo,
              daysUntilExpiry,
              fingerprint256: cert.fingerprint256,
            },
          });
        } else if (Number.isFinite(validFromMs) && validFromMs > nowMs) {
          checks.push({
            id: 'saml_certificate',
            label: 'SAML 2.0 X.509 Signing Certificate',
            severity: 'critical',
            status: 'fail',
            latencyMs: 0,
            detail: `SAML 2.0 X.509 signing certificate is not yet valid (validFrom: ${cert.validFrom}).`,
            remediation:
              'Verify your IdP signing certificate validity window and server clock synchronization.',
            metadata: {
              subject: cert.subject,
              issuer: cert.issuer,
              validFrom: cert.validFrom,
              validTo: cert.validTo,
              daysUntilExpiry,
              fingerprint256: cert.fingerprint256,
            },
          });
        } else if (daysUntilExpiry < 30) {
          checks.push({
            id: 'saml_certificate',
            label: 'SAML 2.0 X.509 Signing Certificate',
            severity: 'warning',
            status: 'warn',
            latencyMs: 0,
            detail: `Verified X.509 signing certificate, but it expires in ${daysUntilExpiry} day(s) (${cert.validTo}).`,
            remediation:
              'Schedule an IdP SAML signing certificate rotation before expiration to prevent sign-in outages.',
            metadata: {
              subject: cert.subject,
              issuer: cert.issuer,
              validFrom: cert.validFrom,
              validTo: cert.validTo,
              daysUntilExpiry,
              fingerprint256: cert.fingerprint256,
            },
          });
        } else {
          checks.push({
            id: 'saml_certificate',
            label: 'SAML 2.0 X.509 Signing Certificate',
            severity: 'critical',
            status: 'pass',
            latencyMs: 0,
            detail: `Verified X.509 signing certificate (valid for ${daysUntilExpiry} day(s), expires ${cert.validTo}).`,
            remediation: null,
            metadata: {
              subject: cert.subject,
              issuer: cert.issuer,
              validFrom: cert.validFrom,
              validTo: cert.validTo,
              daysUntilExpiry,
              fingerprint256: cert.fingerprint256,
            },
          });
        }
      } catch (err) {
        checks.push({
          id: 'saml_certificate',
          label: 'SAML 2.0 X.509 Signing Certificate',
          severity: 'critical',
          status: 'fail',
          latencyMs: 0,
          detail: `Invalid SAML 2.0 X.509 PEM certificate: ${err instanceof Error ? err.message : 'parse error'}`,
          remediation:
            'Paste a valid PEM-encoded X.509 certificate starting with -----BEGIN CERTIFICATE----- and ending with -----END CERTIFICATE-----.',
        });
      }
    }

    // 4. Optional SAML Metadata XML reachability (DNS-validating SSRF guard)
    if (samlMetadataUrl) {
      const tMeta = Date.now();
      const samlMetaUrlCheck = await assertSafePublicHttpsUrlWithDns(samlMetadataUrl, {
        skipDnsLookup: services.config.nodeEnv === 'test',
        label: 'SAML metadata URL',
      });
      if (!samlMetaUrlCheck.ok) {
        checks.push({
          id: 'saml_metadata_url',
          label: 'SAML 2.0 Metadata XML Reachability',
          severity: 'critical',
          status: 'fail',
          latencyMs: 0,
          detail: samlMetaUrlCheck.error,
          remediation: 'Provide a public https:// SAML 2.0 IdP metadata XML URL or leave it empty.',
          metadata: { samlMetadataUrl },
        });
      } else {
        try {
          const metaRes = await safeFetchPublicHttps(
            samlMetadataUrl,
            { method: 'GET' },
            {
              fetchImpl: services.oidcFetchImpl,
              skipDnsLookup: services.config.nodeEnv === 'test',
              timeoutMs: LIVE_TEST_HTTP_TIMEOUT_MS,
              maxBytes: LIVE_TEST_HTTP_MAX_BYTES,
              label: 'SAML metadata URL',
            },
          );
          const metaLatencyMs = Math.max(1, Date.now() - tMeta);
          if (!metaRes.ok) {
            await metaRes.body?.cancel().catch(() => {});
            checks.push({
              id: 'saml_metadata_url',
              label: 'SAML 2.0 Metadata XML Reachability',
              severity: 'warning',
              status: 'warn',
              latencyMs: metaLatencyMs,
              detail: `SAML metadata XML endpoint returned HTTP ${metaRes.status} (${samlMetadataUrl}).`,
              remediation:
                'Confirm the SAML IdP metadata URL is publicly reachable over HTTPS from Cloud Run.',
              metadata: { samlMetadataUrl, httpStatus: metaRes.status },
            });
          } else {
            const xmlBody = await metaRes.text();
            const xmlSafety = checkXmlSafetyLimits(xmlBody);
            const looksLikeSamlMetadata =
              xmlSafety.ok &&
              /<(?:[A-Za-z0-9_-]+:)?Entit(?:y|ies)Descriptor\b/i.test(xmlBody);
            if (!xmlSafety.ok) {
              checks.push({
                id: 'saml_metadata_url',
                label: 'SAML 2.0 Metadata XML Reachability',
                severity: 'critical',
                status: 'fail',
                latencyMs: metaLatencyMs,
                detail: `SAML metadata XML rejected: ${xmlSafety.reason}.`,
                remediation:
                  'Verify the URL returns a well-formed SAML 2.0 Federation Metadata XML document without DTD/ENTITY declarations or excessive nesting.',
                metadata: { samlMetadataUrl, httpStatus: metaRes.status },
              });
            } else if (!looksLikeSamlMetadata) {
              checks.push({
                id: 'saml_metadata_url',
                label: 'SAML 2.0 Metadata XML Reachability',
                severity: 'warning',
                status: 'warn',
                latencyMs: metaLatencyMs,
                detail: `SAML metadata URL responded HTTP ${metaRes.status}, but payload does not contain a SAML EntityDescriptor XML element.`,
                remediation:
                  'Verify the URL points directly to your IdP Federation Metadata XML document.',
                metadata: { samlMetadataUrl, httpStatus: metaRes.status },
              });
            } else {
              checks.push({
                id: 'saml_metadata_url',
                label: 'SAML 2.0 Metadata XML Reachability',
                severity: 'info',
                status: 'pass',
                latencyMs: metaLatencyMs,
                detail: `Verified reachable SAML 2.0 Metadata XML (${samlMetadataUrl}).`,
                remediation: null,
                metadata: { samlMetadataUrl, httpStatus: metaRes.status },
              });
            }
          }
        } catch (err) {
          checks.push({
            id: 'saml_metadata_url',
            label: 'SAML 2.0 Metadata XML Reachability',
            severity: 'warning',
            status: 'warn',
            latencyMs: Math.max(1, Date.now() - tMeta),
            detail: `Failed to fetch SAML metadata XML from ${samlMetadataUrl}: ${err instanceof Error ? err.message : 'network error'}`,
            remediation:
              'Check network egress rules and confirm the IdP metadata XML URL is reachable.',
            metadata: { samlMetadataUrl },
          });
        }
      }
    } else {
      checks.push({
        id: 'saml_metadata_url',
        label: 'SAML 2.0 Metadata XML Reachability',
        severity: 'info',
        status: 'skipped',
        latencyMs: 0,
        detail: 'Optional SAML metadata URL not supplied; using explicit Entity ID, SSO URL, and X.509 certificate.',
        remediation: null,
      });
    }

    // 5. Admin lockout safeguards
    const samlLockoutWarnings: string[] = [];
    const probeRoleMode = probeConfig.roleManagementMode ?? 'platform_managed';
    if (
      probeRoleMode !== 'platform_managed' &&
      probeConfig.unmappedUserPolicy === 'deny' &&
      effectiveMappings.length === 0
    ) {
      samlLockoutWarnings.push(
        `unmappedUserPolicy is 'deny' with 0 configured group mappings for 'saml_sso' — new SAML logins will be rejected until at least one group mapping is added.`,
      );
    }
    const authUser = req ? getAuthenticatedUser(req) : undefined;
    const iapIdentity = req ? getIapIdentity(req) : undefined;
    const currentAdminEmail = (authUser?.email || iapIdentity?.email || '').trim().toLowerCase();
    if (
      currentAdminEmail &&
      currentAdminEmail.includes('@') &&
      !currentAdminEmail.endsWith('.gserviceaccount.com')
    ) {
      const adminDomain = currentAdminEmail.slice(currentAdminEmail.lastIndexOf('@') + 1);
      if (
        !isSecondarySource &&
        candidateAllowedDomains.length > 0 &&
        !candidateAllowedDomains.includes(adminDomain)
      ) {
        samlLockoutWarnings.push(
          `Primary source allowedDomains [${candidateAllowedDomains.join(', ')}] does not include current admin domain '${adminDomain}'.`,
        );
      }
    }
    checks.push({
      id: 'admin_lockout_safety',
      label: 'Admin Lockout Safeguards',
      severity: 'warning',
      status: samlLockoutWarnings.length > 0 ? 'warn' : 'pass',
      latencyMs: 0,
      detail:
        samlLockoutWarnings.length > 0
          ? samlLockoutWarnings.join(' ')
          : `Lockout safeguards passed (${effectiveMappings.length} mapping(s), unmappedUserPolicy='${probeConfig.unmappedUserPolicy}').`,
      remediation:
        samlLockoutWarnings.length > 0
          ? 'Verify group mappings and allowedDomains include your active org_admin before applying.'
          : null,
      metadata: {
        mappedGroupsCount: effectiveMappings.length,
        unmappedUserPolicy: probeConfig.unmappedUserPolicy,
      },
    });

    let userPreview: IdpTestUserResolutionPreview | null = null;
    if (input.testUserEmail?.trim() || (input.sampleGroups && input.sampleGroups.length > 0)) {
      const previewEmail =
        input.testUserEmail?.trim().toLowerCase() ||
        `sample.user@${candidateAllowedDomains[0] || 'company.example'}`;
      userPreview = computeUserResolutionPreview({
        email: previewEmail,
        provider,
        userGroups: input.sampleGroups ?? [],
        effectiveMappings,
        probeConfig,
        allowedDomains: candidateAllowedDomains,
        services,
        teamById,
        buNameById,
        teams,
        sourceId: requestedSourceId,
      });
    }

    const overallStatus = computeOverallTestStatus(checks);
    const canApply = overallStatus !== 'failed';
    const totalLatencyMs = Math.max(1, Date.now() - startedAtMs);
    const firstCriticalFail = checks.find(
      (c) => c.status === 'fail' && c.severity === 'critical',
    );
    const warningChecks = checks.filter((c) => c.status === 'warn' || c.status === 'fail');
    const message = firstCriticalFail
      ? firstCriticalFail.detail
      : warningChecks.length > 0
        ? `Verified SAML 2.0 configuration with ${warningChecks.length} warning(s): ${warningChecks[0].detail}`
        : 'Verified SAML 2.0 IdP Entity ID, public HTTPS SSO URL, and valid X.509 signing certificate.';

    if (input.persistStatus === true) {
      await services.repo.recordIdpLiveTestResult({
        testedAt,
        status: overallStatus,
        summary: message.slice(0, 500),
        sourceId: requestedSourceId,
      });
    }

    return {
      ok: canApply,
      provider,
      sourceId: requestedSourceId,
      ...(samlEntityId ? { issuer: samlEntityId } : {}),
      message,
      discoveredGroups: [],
      directorySyncMode: 'jit_claims_only',
      directorySyncMessage:
        'SAML 2.0 provisions and updates users via signed SAML assertions (configure SCIM 2.0 for push directory sync).',
      controlPlaneServiceAccountEmail: null,
      overallStatus,
      canApply,
      testedAt,
      totalLatencyMs,
      checks,
      userPreview,
    };
  }

  // External IdP path (`gcp_cloud_identity`, `entra_id`, `generic_oidc`)
  const { issuer, clientId } = resolveCandidateIssuerAndClient(
    probeConfig,
    services,
    isSecondarySource,
  );

  // Run OIDC Discovery -> JWKS verification chain in parallel with Directory API group discovery
  const [oidcChainResult, directoryProbe] = await Promise.all([
    (async (): Promise<{
      discoveryCheck: IdpLiveTestCheck;
      jwksCheck: IdpLiveTestCheck;
      resolvedIssuer: string | undefined;
      jwksUri: string | undefined;
      jwksKeyCount: number;
    }> => {
      const tDisc = Date.now();
      if (!issuer) {
        return {
          discoveryCheck: {
            id: 'oidc_discovery',
            label: 'OIDC Discovery Metadata',
            severity: 'critical',
            status: 'fail',
            latencyMs: 0,
            detail:
              provider === 'entra_id'
                ? 'Entra Tenant ID or HTTPS Issuer URL is missing.'
                : 'OIDC HTTPS Issuer URL is missing.',
            remediation:
              provider === 'entra_id'
                ? 'Provide your Microsoft Entra Tenant ID (GUID) or full https://login.microsoftonline.com/<tenant>/v2.0 issuer URL.'
                : 'Provide a valid public https:// OIDC Issuer URL supporting /.well-known/openid-configuration.',
            metadata: { provider },
          },
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'skipped',
            latencyMs: 0,
            detail: 'Skipped because no OIDC issuer URL is configured.',
            remediation: null,
          },
          resolvedIssuer: undefined,
          jwksUri: undefined,
          jwksKeyCount: 0,
        };
      }

      const skipDns = services.config.nodeEnv === 'test';
      const issuerCheck = await assertSafePublicHttpsUrlWithDns(issuer, {
        skipDnsLookup: skipDns,
        label: 'OIDC issuer URL',
      });
      if (!issuerCheck.ok) {
        return {
          discoveryCheck: {
            id: 'oidc_discovery',
            label: 'OIDC Discovery Metadata',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(0, Date.now() - tDisc),
            detail: issuerCheck.error,
            remediation:
              'Provide a valid public https:// OIDC issuer URL (e.g. https://accounts.google.com or https://login.microsoftonline.com/<tenant>/v2.0).',
            metadata: { issuer },
          },
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'skipped',
            latencyMs: 0,
            detail: 'Skipped because OIDC issuer URL failed SSRF validation.',
            remediation: null,
          },
          resolvedIssuer: issuer,
          jwksUri: undefined,
          jwksKeyCount: 0,
        };
      }

      const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
      let doc: OidcDiscoveryDocument;
      let discoveryLatencyMs = 0;
      try {
        const res = await safeFetchPublicHttps(
          discoveryUrl,
          { method: 'GET' },
          {
            fetchImpl: services.oidcFetchImpl,
            skipDnsLookup: skipDns,
            timeoutMs: LIVE_TEST_HTTP_TIMEOUT_MS,
            maxBytes: LIVE_TEST_HTTP_MAX_BYTES,
            label: 'OIDC discovery URL',
          },
        );
        discoveryLatencyMs = Math.max(1, Date.now() - tDisc);
        if (!res.ok) {
          return {
            discoveryCheck: {
              id: 'oidc_discovery',
              label: 'OIDC Discovery Metadata',
              severity: 'critical',
              status: 'fail',
              latencyMs: discoveryLatencyMs,
              detail: `OIDC discovery endpoint returned HTTP ${res.status} (${discoveryUrl}).`,
              remediation:
                'Verify the issuer URL is correct and reachable over HTTPS from Cloud Run.',
              metadata: { discoveryUrl, httpStatus: res.status },
            },
            jwksCheck: {
              id: 'jwks_keys',
              label: 'JWKS Signing Keys',
              severity: 'critical',
              status: 'skipped',
              latencyMs: 0,
              detail: 'Skipped because OIDC discovery request failed.',
              remediation: null,
            },
            resolvedIssuer: issuer,
            jwksUri: undefined,
            jwksKeyCount: 0,
          };
        }
        doc = (await res.json()) as OidcDiscoveryDocument;
      } catch (err) {
        discoveryLatencyMs = Math.max(1, Date.now() - tDisc);
        return {
          discoveryCheck: {
            id: 'oidc_discovery',
            label: 'OIDC Discovery Metadata',
            severity: 'critical',
            status: 'fail',
            latencyMs: discoveryLatencyMs,
            detail: `OIDC discovery request failed: ${err instanceof Error ? err.message : 'network error'}`,
            remediation:
              'Check network egress / firewall rules and confirm the issuer URL serves /.well-known/openid-configuration.',
            metadata: { discoveryUrl },
          },
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'skipped',
            latencyMs: 0,
            detail: 'Skipped because OIDC discovery request failed.',
            remediation: null,
          },
          resolvedIssuer: issuer,
          jwksUri: undefined,
          jwksKeyCount: 0,
        };
      }

      const resolvedIssuer = doc.issuer?.trim() || issuer;
      const jwksUri = doc.jwks_uri?.trim() || '';
      const authEndpoint = doc.authorization_endpoint?.trim() || '';
      const tokenEndpoint = doc.token_endpoint?.trim() || '';
      const userinfoEndpoint = doc.userinfo_endpoint?.trim() || '';

      const jwksUrlCheck = jwksUri
        ? await assertSafePublicHttpsUrlWithDns(jwksUri, {
            skipDnsLookup: skipDns,
            label: 'OIDC jwks_uri',
          })
        : { ok: false as const, error: 'Missing jwks_uri' };
      if (!jwksUri || !jwksUrlCheck.ok) {
        return {
          discoveryCheck: {
            id: 'oidc_discovery',
            label: 'OIDC Discovery Metadata',
            severity: 'critical',
            status: 'fail',
            latencyMs: discoveryLatencyMs,
            detail: jwksUrlCheck.ok
              ? 'OIDC discovery document is missing a valid public HTTPS jwks_uri.'
              : jwksUrlCheck.error,
            remediation:
              'Ensure the OIDC provider publishes a public https:// jwks_uri in its discovery document.',
            metadata: {
              resolvedIssuer,
              hasAuthorizationEndpoint: Boolean(authEndpoint),
              hasTokenEndpoint: Boolean(tokenEndpoint),
              hasUserinfoEndpoint: Boolean(userinfoEndpoint),
            },
          },
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'skipped',
            latencyMs: 0,
            detail: 'Skipped because OIDC discovery did not provide a valid HTTPS jwks_uri.',
            remediation: null,
          },
          resolvedIssuer,
          jwksUri: undefined,
          jwksKeyCount: 0,
        };
      }

      const unsafeEndpoints: string[] = [];
      if (
        authEndpoint &&
        !(await assertSafePublicHttpsUrlWithDns(authEndpoint, { skipDnsLookup: skipDns })).ok
      ) {
        unsafeEndpoints.push('authorization_endpoint');
      }
      if (
        tokenEndpoint &&
        !(await assertSafePublicHttpsUrlWithDns(tokenEndpoint, { skipDnsLookup: skipDns })).ok
      ) {
        unsafeEndpoints.push('token_endpoint');
      }
      if (
        userinfoEndpoint &&
        !(await assertSafePublicHttpsUrlWithDns(userinfoEndpoint, { skipDnsLookup: skipDns })).ok
      ) {
        unsafeEndpoints.push('userinfo_endpoint');
      }

      const missingEndpoints: string[] = [];
      if (!authEndpoint) missingEndpoints.push('authorization_endpoint');
      if (!tokenEndpoint) missingEndpoints.push('token_endpoint');

      let discoveryStatus: IdpLiveTestCheck['status'] = 'pass';
      let discoveryDetail = `Verified OIDC discovery (${resolvedIssuer}) with authorization, token, JWKS${userinfoEndpoint ? ', and userinfo' : ''} endpoints.`;
      let discoveryRemediation: string | null = null;

      if (unsafeEndpoints.length > 0) {
        discoveryStatus = 'fail';
        discoveryDetail = `OIDC discovery returned unsafe non-HTTPS/private URL(s) for: ${unsafeEndpoints.join(', ')}.`;
        discoveryRemediation = 'Ensure all published OIDC endpoints use public https:// URLs.';
      } else if (missingEndpoints.length > 0) {
        discoveryStatus = services.config.authMode === 'oidc_sso' ? 'fail' : 'warn';
        discoveryDetail = `OIDC discovery verified jwks_uri (${jwksUri}), but omitted ${missingEndpoints.join(', ')}.`;
        discoveryRemediation =
          'Interactive OIDC SSO requires both authorization_endpoint and token_endpoint in the discovery document.';
      }

      const discoveryCheck: IdpLiveTestCheck = {
        id: 'oidc_discovery',
        label: 'OIDC Discovery Metadata',
        severity: 'critical',
        status: discoveryStatus,
        latencyMs: discoveryLatencyMs,
        detail: discoveryDetail,
        remediation: discoveryRemediation,
        metadata: {
          resolvedIssuer,
          jwksUri,
          hasAuthorizationEndpoint: Boolean(authEndpoint),
          hasTokenEndpoint: Boolean(tokenEndpoint),
          hasUserinfoEndpoint: Boolean(userinfoEndpoint),
        },
      };

      // Fetch and validate live JWKS signing keys
      const tJwks = Date.now();
      try {
        const jwksRes = await safeFetchPublicHttps(
          jwksUri,
          { method: 'GET' },
          {
            fetchImpl: services.oidcFetchImpl,
            skipDnsLookup: skipDns,
            timeoutMs: LIVE_TEST_HTTP_TIMEOUT_MS,
            maxBytes: LIVE_TEST_HTTP_MAX_BYTES,
            label: 'OIDC jwks_uri',
          },
        );
        const jwksLatencyMs = Math.max(1, Date.now() - tJwks);
        if (!jwksRes.ok) {
          return {
            discoveryCheck,
            jwksCheck: {
              id: 'jwks_keys',
              label: 'JWKS Signing Keys',
              severity: 'critical',
              status: 'fail',
              latencyMs: jwksLatencyMs,
              detail: `JWKS endpoint returned HTTP ${jwksRes.status} (${jwksUri}).`,
              remediation:
                'Verify the JWKS URI is publicly reachable from Cloud Run and returns a valid JWK Set.',
              metadata: { jwksUri, httpStatus: jwksRes.status },
            },
            resolvedIssuer,
            jwksUri,
            jwksKeyCount: 0,
          };
        }

        const jwksDoc = (await jwksRes.json()) as JwksDocument;
        if (!Array.isArray(jwksDoc.keys) || jwksDoc.keys.length === 0) {
          return {
            discoveryCheck,
            jwksCheck: {
              id: 'jwks_keys',
              label: 'JWKS Signing Keys',
              severity: 'critical',
              status: 'fail',
              latencyMs: jwksLatencyMs,
              detail: `JWKS endpoint returned invalid JSON or an empty 'keys' array (${jwksUri}).`,
              remediation:
                'Confirm the identity provider publishes active signing keys at its jwks_uri.',
              metadata: { jwksUri, keyCount: 0 },
            },
            resolvedIssuer,
            jwksUri,
            jwksKeyCount: 0,
          };
        }

        const algs = Array.from(
          new Set(
            jwksDoc.keys
              .map((k) => (typeof k.alg === 'string' ? k.alg.trim() : ''))
              .filter(Boolean),
          ),
        );
        const ktys = Array.from(
          new Set(
            jwksDoc.keys
              .map((k) => (typeof k.kty === 'string' ? k.kty.trim() : ''))
              .filter(Boolean),
          ),
        );
        const summaryParts: string[] = [];
        if (algs.length > 0) summaryParts.push(`alg: ${algs.join(', ')}`);
        if (ktys.length > 0) summaryParts.push(`kty: ${ktys.join(', ')}`);
        const keySummary = summaryParts.length > 0 ? ` (${summaryParts.join('; ')})` : '';

        return {
          discoveryCheck,
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'pass',
            latencyMs: jwksLatencyMs,
            detail: `Verified ${jwksDoc.keys.length} active JWKS signing key(s)${keySummary}.`,
            remediation: null,
            metadata: {
              jwksUri,
              keyCount: jwksDoc.keys.length,
              algorithms: algs.join(', ') || null,
              keyTypes: ktys.join(', ') || null,
            },
          },
          resolvedIssuer,
          jwksUri,
          jwksKeyCount: jwksDoc.keys.length,
        };
      } catch (err) {
        const jwksLatencyMs = Math.max(1, Date.now() - tJwks);
        return {
          discoveryCheck,
          jwksCheck: {
            id: 'jwks_keys',
            label: 'JWKS Signing Keys',
            severity: 'critical',
            status: 'fail',
            latencyMs: jwksLatencyMs,
            detail: `Failed to fetch or parse JWKS keys from ${jwksUri}: ${err instanceof Error ? err.message : 'network error'}`,
            remediation:
              'Confirm Cloud Run can reach the JWKS endpoint over HTTPS and that it serves valid JSON.',
            metadata: { jwksUri },
          },
          resolvedIssuer,
          jwksUri,
          jwksKeyCount: 0,
        };
      }
    })(),

    (async (): Promise<{
      result: Awaited<ReturnType<AppServices['idpDirectorySync']['discoverGroups']>>;
      latencyMs: number;
    }> => {
      const tDir = Date.now();
      const result = await services.idpDirectorySync.discoverGroups(probeConfig);
      return {
        result,
        latencyMs: Math.max(1, Date.now() - tDir),
      };
    })(),
  ]);

  checks.push(oidcChainResult.discoveryCheck);
  checks.push(oidcChainResult.jwksCheck);

  // Client credentials check (resolving per-source clientSecretRef with fallback to OIDC_CLIENT_SECRET;
  // automatically filters out unreplaced Terraform/bootstrap placeholder secrets!)
  const hasClientId = clientId.length > 0;
  const resolvedClientSecret = await resolveSecretRef(
    candidateSecretRef,
    services.config.oidcClientSecret,
    { fetchImpl, nodeEnv: services.config.nodeEnv, isPrimary: !isSecondarySource },
  );
  const hasClientSecret = resolvedClientSecret.secret.length > 0;
  const secretSourceDetail = resolvedClientSecret.resolvedFromRef
    ? `per-source clientSecretRef '${resolvedClientSecret.ref}' (${resolvedClientSecret.source})`
    : resolvedClientSecret.source === 'fallback_global'
      ? candidateSecretRef
        ? `global OIDC_CLIENT_SECRET fallback (${resolvedClientSecret.error ?? 'per-source ref unavailable'})`
        : 'Secret Manager OIDC_CLIENT_SECRET'
      : 'not configured';

  if (services.config.authMode === 'oidc_sso') {
    if (!hasClientId) {
      checks.push({
        id: 'client_credentials',
        label: 'OIDC Client Credentials',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail: `OIDC Client ID is required when AUTH_MODE='oidc_sso'.`,
        remediation: `Configure the OAuth2/OIDC Client ID for '${provider}' and register the Control Plane redirect URI.`,
        metadata: { hasClientId: false, hasClientSecret, secretSource: resolvedClientSecret.source },
      });
    } else if (!hasClientSecret) {
      checks.push({
        id: 'client_credentials',
        label: 'OIDC Client Credentials',
        severity: 'warning',
        status: 'warn',
        latencyMs: 0,
        detail: candidateSecretRef
          ? `Client ID is configured, but clientSecretRef '${candidateSecretRef}' could not be resolved (${resolvedClientSecret.error ?? 'missing secret'}).`
          : `Client ID is configured, but OIDC_CLIENT_SECRET is not set (PKCE public client only; confidential OIDC token exchange & Entra Graph sync require a client secret).`,
        remediation:
          'Configure a valid per-source clientSecretRef (env:VAR_NAME or GCP Secret Manager path) or mount OIDC_CLIENT_SECRET on Cloud Run.',
        metadata: { hasClientId: true, hasClientSecret: false, secretSource: resolvedClientSecret.source },
      });
    } else if (candidateSecretRef && !resolvedClientSecret.resolvedFromRef) {
      checks.push({
        id: 'client_credentials',
        label: 'OIDC Client Credentials',
        severity: 'warning',
        status: 'warn',
        latencyMs: 0,
        detail: `Client ID is configured using ${secretSourceDetail}.`,
        remediation: `Verify clientSecretRef '${candidateSecretRef}' is accessible from Cloud Run (Secret Manager Secret Accessor IAM or env var).`,
        metadata: { hasClientId: true, hasClientSecret: true, secretSource: resolvedClientSecret.source },
      });
    } else {
      checks.push({
        id: 'client_credentials',
        label: 'OIDC Client Credentials',
        severity: 'info',
        status: 'pass',
        latencyMs: 0,
        detail: `OIDC Client ID and ${secretSourceDetail} are both configured.`,
        remediation: null,
        metadata: { hasClientId: true, hasClientSecret: true, secretSource: resolvedClientSecret.source },
      });
    }
  } else if (services.config.authMode === 'gcp_identity' && provider === 'gcp_cloud_identity') {
    checks.push({
      id: 'client_credentials',
      label: 'OIDC Client Credentials',
      severity: 'info',
      status: 'pass',
      latencyMs: 0,
      detail: hasClientId
        ? 'Cloud Run IAP handles browser authentication and an OAuth Client ID is also configured for OIDC bearer tokens.'
        : 'Cloud Run IAP handles Google Workspace browser sign-in natively (separate OAuth Client ID is optional under AUTH_MODE=gcp_identity).',
      remediation: null,
      metadata: { hasClientId, hasClientSecret, secretSource: resolvedClientSecret.source, iapManaged: true },
    });
  } else {
    const refFailedWithFallback = Boolean(candidateSecretRef && !resolvedClientSecret.resolvedFromRef);
    checks.push({
      id: 'client_credentials',
      label: 'OIDC Client Credentials',
      severity: 'warning',
      status:
        !hasClientId || refFailedWithFallback
          ? 'warn'
          : hasClientSecret || provider === 'gcp_cloud_identity'
            ? 'pass'
            : 'warn',
      latencyMs: 0,
      detail: !hasClientId
        ? `No OIDC Client ID is configured yet for '${provider}'.`
        : refFailedWithFallback
          ? `OIDC Client ID is configured, but clientSecretRef '${candidateSecretRef}' failed (${resolvedClientSecret.error ?? 'unavailable'}); using ${secretSourceDetail}.`
          : hasClientSecret
            ? `OIDC Client ID and ${secretSourceDetail} are configured.`
            : 'OIDC Client ID is configured without a client secret (PKCE public client mode; Entra Graph / Okta directory sync require a configured secret).',
      remediation: !hasClientId
        ? `Configure the OAuth2/OIDC Client ID for '${provider}' before enabling interactive browser SSO.`
        : refFailedWithFallback
          ? `Verify clientSecretRef '${candidateSecretRef}' exists and is accessible from Cloud Run.`
          : !hasClientSecret && provider === 'entra_id'
            ? 'Configure clientSecretRef or mount OIDC_CLIENT_SECRET from Secret Manager to enable Entra Graph directory sync and confidential OIDC login.'
            : null,
      metadata: { hasClientId, hasClientSecret, secretSource: resolvedClientSecret.source },
    });
  }

  // Live Directory API check
  const groupDiscovery = directoryProbe.result;
  const directoryLive = groupDiscovery.syncMode === 'directory_api_live';
  const directorySyncMessage = directoryLive
    ? `Live directory connected: discovered ${groupDiscovery.groups.length} group(s).`
    : [groupDiscovery.warning, groupDiscovery.actionRequired].filter(Boolean).join(' ') ||
      `Directory API unavailable; falling back to JIT OIDC claims ('${probeConfig.oidcGroupsClaim || 'groups'}').`;

  checks.push({
    id: 'directory_api',
    label: 'Directory API & Group Discovery',
    severity: 'warning',
    status: directoryLive ? 'pass' : 'warn',
    latencyMs: directoryProbe.latencyMs,
    detail: directoryLive
      ? `Live directory connected: discovered ${groupDiscovery.groups.length} group(s).`
      : groupDiscovery.warning ||
        `Directory listing unavailable; falling back to live JIT claims ('${probeConfig.oidcGroupsClaim || 'groups'}').`,
    remediation: directoryLive
      ? null
      : groupDiscovery.actionRequired ||
        (provider === 'generic_oidc'
          ? `Ensure your OIDC provider emits the '${probeConfig.oidcGroupsClaim || 'groups'}' claim in ID tokens or /userinfo.`
          : null),
    metadata: {
      syncMode: groupDiscovery.syncMode,
      groupsDiscovered: groupDiscovery.groups.length,
      serviceAccountEmail: groupDiscovery.serviceAccountEmail,
    },
  });

  // Admin lockout safety check
  const lockoutWarnings: string[] = [];
  const probeRoleMode = probeConfig.roleManagementMode ?? 'platform_managed';
  if (
    probeRoleMode !== 'platform_managed' &&
    probeConfig.unmappedUserPolicy === 'deny' &&
    effectiveMappings.length === 0
  ) {
    lockoutWarnings.push(
      `unmappedUserPolicy is 'deny' with 0 configured group mappings for '${provider}' — new SSO logins will be rejected until at least one group mapping is added.`,
    );
  }

  const authUser = req ? getAuthenticatedUser(req) : undefined;
  const iapIdentity = req ? getIapIdentity(req) : undefined;
  const currentAdminEmail = (authUser?.email || iapIdentity?.email || '').trim().toLowerCase();
  if (
    currentAdminEmail &&
    currentAdminEmail.includes('@') &&
    !currentAdminEmail.endsWith('.gserviceaccount.com')
  ) {
    const adminDomain = currentAdminEmail.slice(currentAdminEmail.lastIndexOf('@') + 1);
    const configuredGcpDomain = probeConfig.gcpDomain.trim().toLowerCase().replace(/^@+/, '');
    if (
      provider === 'gcp_cloud_identity' &&
      configuredGcpDomain &&
      adminDomain !== configuredGcpDomain
    ) {
      lockoutWarnings.push(
        `Configured gcpDomain '${configuredGcpDomain}' does not match current admin email domain '${adminDomain}', which could lock out '${currentAdminEmail}' on next Google OIDC sign-in.`,
      );
    } else if (
      !isSecondarySource &&
      candidateAllowedDomains.length > 0 &&
      !candidateAllowedDomains.includes(adminDomain)
    ) {
      lockoutWarnings.push(
        `Primary source allowedDomains [${candidateAllowedDomains.join(', ')}] does not include current admin domain '${adminDomain}'.`,
      );
    }
  }

  checks.push({
    id: 'admin_lockout_safety',
    label: 'Admin Lockout Safeguards',
    severity: 'warning',
    status: lockoutWarnings.length > 0 ? 'warn' : 'pass',
    latencyMs: 0,
    detail:
      lockoutWarnings.length > 0
        ? lockoutWarnings.join(' ')
        : `Lockout safeguards passed (${effectiveMappings.length} mapping(s), unmappedUserPolicy='${probeConfig.unmappedUserPolicy}').`,
    remediation:
      lockoutWarnings.length > 0
        ? 'Add an org_admin group mapping or verify your hosted domain matches the signed-in administrator before applying.'
        : null,
    metadata: {
      mappedGroupsCount: effectiveMappings.length,
      unmappedUserPolicy: probeConfig.unmappedUserPolicy,
    },
  });

  // Optional User / Group Resolution Preview
  let userPreview: IdpTestUserResolutionPreview | null = null;
  if (input.testUserEmail?.trim() || (input.sampleGroups && input.sampleGroups.length > 0)) {
    const previewEmail =
      input.testUserEmail?.trim().toLowerCase() ||
      `sample.user@${probeConfig.gcpDomain.trim().toLowerCase() || candidateAllowedDomains[0] || 'company.example'}`;

    let userGroups: string[] = [];
    if (input.sampleGroups && input.sampleGroups.length > 0) {
      userGroups = input.sampleGroups.map((g) => g.trim()).filter(Boolean);
    } else if (input.testUserEmail?.trim() && directoryLive) {
      if (provider === 'gcp_cloud_identity') {
        const lookup = await services.idpDirectorySync.lookupUserGroups(probeConfig, previewEmail);
        userGroups = lookup.groups;
      } else if (provider === 'entra_id' && effectiveMappings.length > 0) {
        const membership = await services.idpDirectorySync.fetchMappedMemberships(
          probeConfig,
          effectiveMappings,
        );
        const foundMember = membership.members.find(
          (m) => m.email.toLowerCase() === previewEmail,
        );
        userGroups = foundMember?.groupIds ?? [];
      }
    }

    userPreview = computeUserResolutionPreview({
      email: previewEmail,
      provider,
      userGroups,
      effectiveMappings,
      probeConfig,
      allowedDomains: candidateAllowedDomains,
      services,
      teamById,
      buNameById,
      teams,
      sourceId: requestedSourceId,
    });
  }

  const overallStatus = computeOverallTestStatus(checks);
  const canApply = overallStatus !== 'failed';
  const totalLatencyMs = Math.max(1, Date.now() - startedAtMs);

  const firstCriticalFailure = checks.find(
    (c) => c.status === 'fail' && c.severity === 'critical',
  );
  const warningChecks = checks.filter((c) => c.status === 'warn' || c.status === 'fail');

  let message: string;
  if (firstCriticalFailure) {
    message = firstCriticalFailure.detail;
  } else if (warningChecks.length > 0) {
    message = `Verified OIDC discovery and ${oidcChainResult.jwksKeyCount} JWKS key(s) with ${warningChecks.length} warning(s): ${warningChecks[0].detail}`;
  } else {
    message = `Verified live OIDC discovery, ${oidcChainResult.jwksKeyCount} JWKS signing key(s), and ${groupDiscovery.groups.length} directory group(s).`;
  }

  if (input.persistStatus === true) {
    await services.repo.recordIdpLiveTestResult({
      testedAt,
      status: overallStatus,
      summary: message.slice(0, 500),
      sourceId: requestedSourceId,
    });
  }

  return {
    ok: canApply,
    provider,
    sourceId: requestedSourceId,
    ...(oidcChainResult.resolvedIssuer ? { issuer: oidcChainResult.resolvedIssuer } : {}),
    ...(oidcChainResult.jwksUri ? { jwksUri: oidcChainResult.jwksUri } : {}),
    message,
    discoveredGroups: groupDiscovery.groups,
    directorySyncMode: groupDiscovery.syncMode,
    directorySyncMessage,
    controlPlaneServiceAccountEmail: groupDiscovery.serviceAccountEmail,
    overallStatus,
    canApply,
    testedAt,
    totalLatencyMs,
    checks,
    userPreview,
  };
}

function hasPartnerHmacSecretConfigured(
  secretEnvVar: string,
  partnerHmacSecretsJson: string,
): PartnerHmacSecretResolution {
  return resolvePartnerHmacSecretWithSource(secretEnvVar, partnerHmacSecretsJson);
}

function describeAsymmetricPublicKey(keyObj: crypto.KeyObject): string {
  const keyType = keyObj.asymmetricKeyType ?? 'unknown';
  const details = keyObj.asymmetricKeyDetails;
  if (keyType === 'ec') {
    const curve = details?.namedCurve ?? 'unknown-curve';
    const alg =
      curve === 'prime256v1'
        ? 'ES256'
        : curve === 'secp384r1'
          ? 'ES384'
          : curve === 'secp521r1'
            ? 'ES512'
            : 'ECDSA';
    return `EC (${curve} / ${alg})`;
  }
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    const bits = details?.modulusLength ? `${details.modulusLength}-bit` : 'RSA';
    return `${keyType.toUpperCase()} (${bits})`;
  }
  if (keyType === 'ed25519' || keyType === 'ed448') {
    return `${keyType.toUpperCase()} (EdDSA)`;
  }
  return keyType.toUpperCase();
}

/**
 * Runs real pre-flight verification for a Partner Federation configuration
 * (`jwks_url` live HTTPS fetch, `public_key_pem` cryptographic parse, or `hmac_secret`
 * boolean presence check without ever exposing secret values).
 */
export async function runPartnerLiveConnectionTest(
  input: PartnerTestConnectionInput,
  services: AppServices,
): Promise<PartnerLiveTestResponse> {
  const startedAtMs = Date.now();

  if (input.verificationMethod === 'jwks_url') {
    const jwksUrl = (input.jwksUrl ?? '').trim();
    const jwksUrlCheck = jwksUrl
      ? await assertSafePublicHttpsUrlWithDns(jwksUrl, {
          skipDnsLookup: services.config.nodeEnv === 'test',
          label: 'Partner JWKS URL',
        })
      : { ok: false as const, error: 'Partner JWKS URL is required.' };
    if (!jwksUrl || !jwksUrlCheck.ok) {
      return {
        ok: false,
        verificationMethod: 'jwks_url',
        latencyMs: Math.max(0, Date.now() - startedAtMs),
        message: jwksUrlCheck.ok
          ? 'Partner JWKS URL must be a valid public https:// URL (private, loopback, and metadata hosts are blocked).'
          : jwksUrlCheck.error,
        remediation:
          'Provide a publicly reachable https:// JWKS endpoint serving the partner signing keys.',
      };
    }

    try {
      const res = await safeFetchPublicHttps(
        jwksUrl,
        { method: 'GET' },
        {
          fetchImpl: services.oidcFetchImpl,
          skipDnsLookup: services.config.nodeEnv === 'test',
          timeoutMs: LIVE_TEST_HTTP_TIMEOUT_MS,
          maxBytes: LIVE_TEST_HTTP_MAX_BYTES,
          label: 'Partner JWKS URL',
        },
      );
      const latencyMs = Math.max(1, Date.now() - startedAtMs);
      if (!res.ok) {
        return {
          ok: false,
          verificationMethod: 'jwks_url',
          latencyMs,
          message: `Partner JWKS endpoint returned HTTP ${res.status} (${jwksUrl}).`,
          remediation:
            'Confirm the JWKS URL is correct and reachable over HTTPS from Cloud Run.',
        };
      }

      const doc = (await res.json()) as JwksDocument;
      if (!Array.isArray(doc.keys) || doc.keys.length === 0) {
        return {
          ok: false,
          verificationMethod: 'jwks_url',
          latencyMs,
          keyCount: 0,
          keyIds: [],
          message: 'Partner JWKS response is missing a non-empty keys array.',
          remediation:
            'Ensure the partner JWKS endpoint publishes at least one active signing key in JSON {"keys":[...]}.',
        };
      }

      const keyIds = doc.keys
        .map((k) => (typeof k.kid === 'string' ? k.kid.trim() : ''))
        .filter(Boolean)
        .slice(0, 6);
      const algHints = Array.from(
        new Set(
          doc.keys
            .map((k) => {
              if (typeof k.alg === 'string' && k.alg.trim()) return k.alg.trim();
              if (k.kty === 'EC' && k.crv) return `EC/${k.crv}`;
              return typeof k.kty === 'string' ? k.kty.trim() : '';
            })
            .filter(Boolean),
        ),
      );
      const algorithmHint = algHints.length > 0 ? algHints.join(', ') : undefined;

      return {
        ok: true,
        verificationMethod: 'jwks_url',
        latencyMs,
        message: `Verified partner JWKS endpoint with ${doc.keys.length} active signing key(s).`,
        keyCount: doc.keys.length,
        keyIds,
        ...(algorithmHint ? { algorithmHint } : {}),
        remediation: null,
      };
    } catch (err) {
      return {
        ok: false,
        verificationMethod: 'jwks_url',
        latencyMs: Math.max(1, Date.now() - startedAtMs),
        message: `Partner JWKS request failed: ${err instanceof Error ? err.message : 'network error'}`,
        remediation:
          'Verify DNS/TLS connectivity from Cloud Run and confirm the JWKS endpoint returns valid JSON.',
      };
    }
  }

  if (input.verificationMethod === 'public_key_pem') {
    const pem = (input.publicKeyPem ?? '').trim();
    if (!pem) {
      return {
        ok: false,
        verificationMethod: 'public_key_pem',
        latencyMs: Math.max(0, Date.now() - startedAtMs),
        message: 'Public key PEM is required when verificationMethod is public_key_pem.',
        remediation: 'Provide an SPKI PEM public key (-----BEGIN PUBLIC KEY-----).',
      };
    }
    try {
      const keyObj = crypto.createPublicKey(pem);
      const latencyMs = Math.max(1, Date.now() - startedAtMs);
      if (keyObj.type !== 'public') {
        return {
          ok: false,
          verificationMethod: 'public_key_pem',
          latencyMs,
          message: 'Provided PEM is not an asymmetric public key.',
          remediation: 'Paste the partner public verification key in SPKI PEM format.',
        };
      }
      const algorithmHint = describeAsymmetricPublicKey(keyObj);
      return {
        ok: true,
        verificationMethod: 'public_key_pem',
        latencyMs,
        message: `Verified ${algorithmHint} public key PEM.`,
        keyCount: 1,
        algorithmHint,
        remediation: null,
      };
    } catch (err) {
      return {
        ok: false,
        verificationMethod: 'public_key_pem',
        latencyMs: Math.max(1, Date.now() - startedAtMs),
        message: `Invalid public key PEM: ${err instanceof Error ? err.message : 'parse error'}`,
        remediation:
          'Verify the PEM block is a valid RSA, EC (P-256/P-384/P-521), or Ed25519 SPKI public key.',
      };
    }
  }

  // hmac_secret — strictly boolean presence & policy check (NEVER returns secret material
  // and NEVER probes disallowed process.env variable names).
  const secretRef = (input.secretEnvVar ?? '').trim();
  const check = hasPartnerHmacSecretConfigured(
    secretRef,
    services.config.partnerHmacSecretsJson,
  );
  const latencyMs = Math.max(1, Date.now() - startedAtMs);

  if (check.ok) {
    return {
      ok: true,
      verificationMethod: 'hmac_secret',
      latencyMs,
      message:
        check.source === 'json_map'
          ? `HMAC secret reference '${secretRef}' is configured in PARTNER_HMAC_SECRETS_JSON (value redacted).`
          : `HMAC secret reference '${secretRef}' is configured in server environment variables (value redacted).`,
      keyCount: 1,
      algorithmHint: 'HS256 / HS384 / HS512',
      remediation: null,
    };
  }

  const failureMessage =
    check.reason === 'disallowed_env_var'
      ? `HMAC secret reference '${secretRef}' is not in PARTNER_HMAC_SECRETS_JSON and does not start with an allowed prefix (${PARTNER_SECRET_ENV_PREFIXES.join(', ')}).`
      : check.reason === 'too_short'
        ? `HMAC secret reference '${secretRef}' is shorter than the required ${MIN_PARTNER_HMAC_SECRET_BYTES}-byte minimum.`
        : check.reason === 'placeholder'
          ? `HMAC secret reference '${secretRef}' contains a placeholder value and cannot be used.`
          : `HMAC secret reference '${secretRef || '<unset>'}' is not configured in PARTNER_HMAC_SECRETS_JSON or an allowlisted environment variable.`;

  return {
    ok: false,
    verificationMethod: 'hmac_secret',
    latencyMs,
    keyCount: 0,
    algorithmHint: 'HS256 / HS384 / HS512',
    message: failureMessage,
    remediation: `Configure a secret of at least ${MIN_PARTNER_HMAC_SECRET_BYTES} bytes in PARTNER_HMAC_SECRETS_JSON or an environment variable prefixed with ${PARTNER_SECRET_ENV_PREFIXES.join(', ')}.`,
  };
}

function synthesizeFallbackPrimarySource(idpConfig: IdpConfig): IdpSourceConfig {
  const providerNameMap: Record<IdpProvider, string> = {
    gcp_cloud_identity: 'Google Cloud Identity',
    entra_id: 'Microsoft Entra ID',
    generic_oidc: 'Generic OIDC SSO',
    saml_sso: 'SAML 2.0 SSO',
    standalone_local: 'Standalone Local',
    self_serve: 'Self-Serve Auth',
  };
  return {
    sourceId: 'idp-primary',
    name: providerNameMap[idpConfig.activeProvider] ?? 'Primary Identity Provider',
    provider: idpConfig.activeProvider,
    enabled: true,
    isPrimary: true,
    priority: 10,
    allowedDomains: [],
    entraTenantId: idpConfig.entraTenantId,
    entraClientId: idpConfig.entraClientId,
    entraIssuerUrl: idpConfig.entraIssuerUrl,
    gcpClientId: idpConfig.gcpClientId,
    gcpDomain: idpConfig.gcpDomain,
    gcpCustomerId: idpConfig.gcpCustomerId,
    oidcIssuerUrl: idpConfig.oidcIssuerUrl,
    oidcClientId: idpConfig.oidcClientId,
    oidcGroupsClaim: idpConfig.oidcGroupsClaim || 'groups',
    oidcScopes: idpConfig.oidcScopes ?? '',
    oidcAcrValues: idpConfig.oidcAcrValues ?? '',
    oidcCitizenIdClaim: idpConfig.oidcCitizenIdClaim ?? '',
    samlEntityId: idpConfig.samlEntityId ?? null,
    samlSsoUrl: idpConfig.samlSsoUrl ?? null,
    samlCertificatePem: idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? null,
    samlCertPem: idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? null,
    samlMetadataUrl: idpConfig.samlMetadataUrl ?? null,
    samlAllowIdpInitiated: Boolean(idpConfig.samlAllowIdpInitiated),
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
    defaultTeamId: idpConfig.defaultTeamId,
    syncIntervalMinutes: idpConfig.syncIntervalMinutes,
    autoOffboardEnabled: idpConfig.autoOffboardEnabled,
    lastVerifiedSsoAt: idpConfig.lastVerifiedSsoAt ?? null,
    lastVerifiedAdminSsoAt: idpConfig.lastVerifiedAdminSsoAt ?? null,
    lastVerifiedAdminSsoEmail: idpConfig.lastVerifiedAdminSsoEmail ?? null,
    lastLiveTestAt: idpConfig.lastLiveTestAt ?? null,
    lastLiveTestStatus: idpConfig.lastLiveTestStatus ?? null,
    lastLiveTestSummary: idpConfig.lastLiveTestSummary ?? null,
    lastSyncAt: idpConfig.lastSyncAt,
    lastSyncMode: idpConfig.lastSyncMode ?? null,
    lastSyncGroupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? null,
    lastOffboardSkippedReason: idpConfig.lastOffboardSkippedReason ?? null,
    lastSyncFailedAt: idpConfig.lastSyncFailedAt ?? null,
    lastSyncError: idpConfig.lastSyncError ?? null,
    createdAt: idpConfig.updatedAt,
    updatedAt: idpConfig.updatedAt,
  };
}

function computeSourceTenantOrDomain(source: IdpSourceConfig, services: AppServices): string {
  switch (source.provider) {
    case 'gcp_cloud_identity':
      return (
        source.gcpDomain.trim() ||
        source.gcpCustomerId.trim() ||
        (source.isPrimary ? services.config.oidcGcpDomain.trim() : '') ||
        'Google Workspace'
      );
    case 'entra_id':
      return source.entraTenantId.trim() || source.entraIssuerUrl.trim() || 'Not configured';
    case 'generic_oidc':
      return source.oidcIssuerUrl.trim() || 'Not configured';
    case 'saml_sso':
      return source.samlEntityId?.trim() || source.samlSsoUrl?.trim() || 'Not configured';
    case 'standalone_local':
    case 'self_serve':
      return 'Local Control Plane DB';
  }
}

function hasActiveSyncReadFailure(source: IdpSourceConfig): boolean {
  if (!source.lastSyncFailedAt) return false;
  const failedMs = Date.parse(source.lastSyncFailedAt);
  if (!Number.isFinite(failedMs)) return false;
  if (!source.lastSyncAt) return true;
  const syncMs = Date.parse(source.lastSyncAt);
  if (!Number.isFinite(syncMs)) return true;
  return failedMs >= syncMs;
}

function formatSyncFailureTimestampUtc(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const datePart = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
  const timePart = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }).format(parsed);
  return `${datePart}, ${timePart} UTC`;
}

function evaluateSourceStatus(params: {
  source: IdpSourceConfig;
  idpConfig: IdpConfig;
  services: AppServices;
  mappedGroupsCount: number;
}): {
  overallStatus: IdpOverallStatus;
  statusHeadline: string;
  remediation: string | null;
  ssoReady: boolean;
} {
  const { source, idpConfig, services, mappedGroupsCount } = params;

  if (isStandaloneIdpProvider(source.provider)) {
    const secretOk = services.sessionSecret.length >= 16;
    return {
      overallStatus: 'local_mode',
      statusHeadline:
        source.provider === 'self_serve'
          ? 'Self-Serve Local Authentication'
          : 'Standalone Local Authentication',
      remediation: secretOk
        ? null
        : 'Configure SESSION_SECRET (>= 16 characters) for signed local sessions.',
      ssoReady: false,
    };
  }

  const explicitClientId = getExplicitConfigClientId(services);
  const sourceCfg = idpSourceToConfig(source, idpConfig);
  const oidcCfg = resolveOidcClientConfig(sourceCfg, services.config);

  let hasMinimumConfig = false;
  let ssoReady = false;
  if (source.provider === 'gcp_cloud_identity') {
    const hasIap = services.config.authMode === 'gcp_identity' && source.isPrimary;
    const hasClientId = Boolean(
      source.gcpClientId.trim() || (source.isPrimary && explicitClientId),
    );
    hasMinimumConfig = Boolean(
      hasIap || source.gcpDomain.trim() || source.gcpCustomerId.trim() || hasClientId,
    );
    ssoReady = Boolean(hasIap || hasClientId);
  } else if (source.provider === 'entra_id') {
    const issuer =
      source.entraIssuerUrl.trim() ||
      (source.entraTenantId.trim()
        ? `https://login.microsoftonline.com/${encodeURIComponent(source.entraTenantId.trim())}/v2.0`
        : '') ||
      (source.isPrimary ? (oidcCfg?.issuer ?? '') : '');
    const clientId = source.entraClientId.trim() || (source.isPrimary ? explicitClientId : '');
    hasMinimumConfig = Boolean(issuer && isSafeHttpsIssuerUrl(issuer) && clientId);
    ssoReady = hasMinimumConfig;
  } else if (source.provider === 'saml_sso') {
    const certPem = (source.samlCertificatePem ?? source.samlCertPem ?? '').trim();
    hasMinimumConfig = Boolean(
      source.samlEntityId?.trim() &&
        source.samlSsoUrl?.trim() &&
        isSafeHttpsIssuerUrl(source.samlSsoUrl.trim()) &&
        certPem,
    );
    ssoReady = hasMinimumConfig;
  } else {
    const issuer =
      source.oidcIssuerUrl.trim() || (source.isPrimary ? (oidcCfg?.issuer ?? '') : '');
    const clientId = source.oidcClientId.trim() || (source.isPrimary ? explicitClientId : '');
    hasMinimumConfig = Boolean(issuer && isSafeHttpsIssuerUrl(issuer) && clientId);
    ssoReady = hasMinimumConfig;
  }

  if (!hasMinimumConfig) {
    const remediation =
      source.provider === 'gcp_cloud_identity'
        ? 'Configure Google Workspace domain and Customer ID (e.g. C0xxxxxxx), then run Live Test.'
        : source.provider === 'entra_id'
          ? 'Configure Microsoft Entra Tenant ID and Application Client ID, then run Live Test.'
          : source.provider === 'saml_sso'
            ? 'Configure SAML 2.0 IdP Entity ID, SSO URL, and X.509 signing certificate.'
            : 'Configure a public HTTPS OIDC Issuer URL and Client ID, then run Live Test.';
    return {
      overallStatus: 'not_configured',
      statusHeadline: 'Not configured — enter provider credentials and run Live Test',
      remediation,
      ssoReady: false,
    };
  }

  if (source.lastLiveTestStatus === 'failed') {
    return {
      overallStatus: 'action_required',
      statusHeadline: 'Last live connection test failed',
      remediation:
        source.lastLiveTestSummary ||
        'Open Live Connection Test to inspect failing checks and re-verify.',
      ssoReady,
    };
  }

  if (hasActiveSyncReadFailure(source)) {
    const failedSince = formatSyncFailureTimestampUtc(source.lastSyncFailedAt!);
    return {
      overallStatus: 'action_required',
      statusHeadline: `Directory could not be read since ${failedSince}`,
      remediation:
        source.lastSyncError?.trim() ||
        'Check directory credentials and permissions, then run a directory sync.',
      ssoReady,
    };
  }

  if (source.lastOffboardSkippedReason) {
    const skipReason = source.lastOffboardSkippedReason.trim();
    const isMissingGroup = /HTTP 404|not found or deleted|missing.*group/i.test(skipReason);
    const isSafetyStop =
      /safety cap|circuit breaker|>25%|100%|suddenly returned 0 members|empty-directory guard/i.test(
        skipReason,
      );
    return {
      overallStatus: 'action_required',
      statusHeadline: isMissingGroup
        ? 'A mapped directory group could not be found'
        : isSafetyStop
          ? 'Automatic offboarding paused by safety limit'
          : 'Directory sync offboarding paused by safety gate',
      remediation: skipReason,
      ssoReady,
    };
  }

  const effectiveRoleMode =
    source.roleManagementMode ?? idpConfig.roleManagementMode ?? 'platform_managed';

  if (
    effectiveRoleMode !== 'platform_managed' &&
    source.unmappedUserPolicy === 'deny' &&
    mappedGroupsCount === 0
  ) {
    return {
      overallStatus: 'action_required',
      statusHeadline: 'Unmapped users denied with 0 group mappings',
      remediation:
        'Add at least one group-to-team mapping or switch unmappedUserPolicy to jit_default_team.',
      ssoReady,
    };
  }

  if (source.lastSyncMode === 'directory_api_live') {
    return {
      overallStatus: 'connected',
      statusHeadline:
        effectiveRoleMode === 'platform_managed' && !(source.lastSyncGroupsDiscovered ?? 0)
          ? 'Connected — live IdP user directory sync (platform-managed roles)'
          : `Connected — live directory sync (${source.lastSyncGroupsDiscovered ?? 0} group(s))`,
      remediation: null,
      ssoReady,
    };
  }

  if (source.lastLiveTestStatus === 'passed') {
    return {
      overallStatus: 'connected',
      statusHeadline: 'Connected — live pre-flight checks passed',
      remediation: null,
      ssoReady,
    };
  }

  if (source.lastLiveTestStatus === 'warning') {
    return {
      overallStatus: 'action_required',
      statusHeadline: 'Connected with warnings — review recommended actions',
      remediation: source.lastLiveTestSummary,
      ssoReady,
    };
  }

  return {
    overallStatus: 'connected',
    statusHeadline: 'Configured — run Live Test to verify JWKS & directory sync',
    remediation: null,
    ssoReady,
  };
}

/**
 * Builds the unified Identity & Access status summary covering all configured IdP sources,
 * multi-source linked user counts, unresolved identity conflicts, OIDC redirect URI,
 * admin SSO verification state, and partner federation totals.
 */
export async function buildIdpStatusSummary(
  services: AppServices,
  req?: FastifyRequest,
): Promise<IdpStatusSummary> {
  const [
    idpConfig,
    rawSources,
    mappings,
    users,
    userIdentities,
    partners,
    opsSettings,
    saEmail,
  ] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.repo.listIdpGroupMappings(),
    services.repo.listUsers(),
    services.repo.listUserIdentities(),
    services.repo.listPartnerConfigs(),
    services.repo.getOpsSettings(),
    services.idpDirectorySync.getControlPlaneServiceAccountEmail(),
  ]);

  const sources =
    rawSources.length > 0 ? rawSources : [synthesizeFallbackPrimarySource(idpConfig)];
  const primarySource = sources.find((s) => s.isPrimary) ?? sources[0];

  const origin = deriveControlPlaneOrigin(
    req,
    opsSettings.controlPlaneHost || services.config.controlPlaneHost,
    {
      nodeEnv: services.config.nodeEnv,
      fallbackControlPlaneHost: services.config.controlPlaneHost,
    },
  );
  const oidcRedirectUri = `${origin}/api/v1/auth/oidc/callback`;

  // Count distinct active users linked to each source and users with >= 2 active identities
  const activeIdentityCountByUser = new Map<string, number>();
  const linkedUserIdsBySource = new Map<string, Set<string>>();
  for (const ui of userIdentities) {
    if (ui.status !== 'active') continue;
    activeIdentityCountByUser.set(
      ui.userId,
      (activeIdentityCountByUser.get(ui.userId) ?? 0) + 1,
    );
    const resolvedSourceId =
      ui.sourceId ??
      sources.find((s) => s.provider === ui.idpProvider && s.isPrimary)?.sourceId ??
      sources.find((s) => s.provider === ui.idpProvider)?.sourceId ??
      null;
    if (resolvedSourceId) {
      let bucket = linkedUserIdsBySource.get(resolvedSourceId);
      if (!bucket) {
        bucket = new Set<string>();
        linkedUserIdsBySource.set(resolvedSourceId, bucket);
      }
      bucket.add(ui.userId);
    }
  }

  let multiSourceUsersCount = 0;
  for (const count of activeIdentityCountByUser.values()) {
    if (count >= 2) {
      multiSourceUsersCount += 1;
    }
  }

  const providerCounts = new Map<IdpProvider, number>();
  for (const s of sources) {
    providerCounts.set(s.provider, (providerCounts.get(s.provider) ?? 0) + 1);
  }

  const sourceItems: IdpSourceStatusItem[] = [];
  let anyExternalSsoReady = false;
  let primaryEval: ReturnType<typeof evaluateSourceStatus> | null = null;

  for (const source of sources) {
    const isPrimaryOrSole =
      source.isPrimary || (providerCounts.get(source.provider) ?? 0) <= 1;
    const mappedGroupsCount = mappings.filter((m) => {
      if (m.sourceId) return m.sourceId === source.sourceId;
      return m.idpProvider === source.provider && isPrimaryOrSole;
    }).length;
    const linkedUsersCount = linkedUserIdsBySource.get(source.sourceId)?.size ?? 0;
    const evaluated = evaluateSourceStatus({
      source,
      idpConfig,
      services,
      mappedGroupsCount,
    });
    if (source.enabled && evaluated.ssoReady) {
      anyExternalSsoReady = true;
    }
    if (source.sourceId === primarySource.sourceId) {
      primaryEval = evaluated;
    }

    sourceItems.push({
      sourceId: source.sourceId,
      name: source.name,
      provider: source.provider,
      enabled: source.enabled,
      isPrimary: source.isPrimary,
      priority: source.priority,
      allowedDomains: source.allowedDomains,
      tenantOrDomain: computeSourceTenantOrDomain(source, services),
      overallStatus: evaluated.overallStatus,
      statusHeadline: evaluated.statusHeadline,
      remediation: evaluated.remediation,
      mappedGroupsCount,
      linkedUsersCount,
      lastLiveTestAt: source.lastLiveTestAt,
      lastLiveTestStatus: source.lastLiveTestStatus,
      lastLiveTestSummary: source.lastLiveTestSummary,
      lastVerifiedSsoAt: source.lastVerifiedSsoAt ?? null,
      lastVerifiedAdminSsoAt: source.lastVerifiedAdminSsoAt ?? null,
      lastVerifiedAdminSsoEmail: source.lastVerifiedAdminSsoEmail ?? null,
      lastSyncAt: source.lastSyncAt,
      lastSyncMode: source.lastSyncMode,
      lastSyncGroupsDiscovered: source.lastSyncGroupsDiscovered,
      lastOffboardSkippedReason: source.lastOffboardSkippedReason,
      lastSyncFailedAt: source.lastSyncFailedAt ?? null,
      lastSyncError: source.lastSyncError ?? null,
      autoOffboardEnabled: source.autoOffboardEnabled,
      syncIntervalMinutes: source.syncIntervalMinutes,
      unmappedUserPolicy: source.unmappedUserPolicy,
      scimEnabled: Boolean(source.scimEnabled),
      scimTokenConfigured: Boolean(source.scimTokenConfigured),
    });
  }

  const enabledSources = sourceItems.filter((s) => s.enabled);
  const activeUsersCount = users.filter((u) => u.status === 'active').length;
  const offboardedUsersCount = users.filter((u) => u.status === 'offboarded').length;
  const offboardedByIdpCount = users.filter(
    (u) => u.status === 'offboarded' && u.statusSource === 'idp',
  ).length;
  const identityConflictCount = users.filter((u) => Boolean(u.identityConflict)).length;
  const roleManagementMode =
    primarySource.roleManagementMode ?? idpConfig.roleManagementMode ?? 'platform_managed';
  const autoOffboardEnabled =
    primarySource.autoOffboardEnabled ?? idpConfig.autoOffboardEnabled;
  const syncIntervalMinutes = Math.max(
    1,
    Math.min(
      1440,
      Math.round(primarySource.syncIntervalMinutes || idpConfig.syncIntervalMinutes || 15),
    ),
  );
  const effectiveLastSyncAt = primarySource.lastSyncAt ?? idpConfig.lastSyncAt ?? null;
  const sourceConfigById = new Map(sources.map((s) => [s.sourceId, s]));
  const hasActiveSyncableExternalSource = enabledSources.some((s) => {
    if (s.overallStatus === 'not_configured') return false;
    const raw = sourceConfigById.get(s.sourceId);
    return isDirectorySyncableProvider(s.provider, {
      oidcIssuerUrl: raw?.oidcIssuerUrl ?? s.tenantOrDomain,
      clientSecretRef: raw?.clientSecretRef ?? null,
    });
  });
  let nextScheduledSyncAt: string | null = null;
  if (hasActiveSyncableExternalSource) {
    const baseMs = effectiveLastSyncAt ? Date.parse(effectiveLastSyncAt) : Number.NaN;
    const nextMs = Number.isFinite(baseMs)
      ? baseMs + syncIntervalMinutes * 60_000
      : Date.now() + syncIntervalMinutes * 60_000;
    nextScheduledSyncAt = new Date(nextMs).toISOString();
  }

  const primaryStatus = primaryEval?.overallStatus ?? 'not_configured';
  const enabledActionRequired = enabledSources.find(
    (s) => s.overallStatus === 'action_required',
  );

  let overallStatus: IdpOverallStatus;
  let statusHeadline: string;
  let statusDetail: string;
  let remediation: string | null;

  if (primaryStatus === 'local_mode' && enabledSources.length <= 1) {
    overallStatus = 'local_mode';
    statusHeadline = primaryEval?.statusHeadline ?? 'Standalone Local Authentication';
    statusDetail = `${activeUsersCount} active user(s) managed locally in Control Plane DB.`;
    remediation = primaryEval?.remediation ?? null;
  } else if (primaryStatus === 'not_configured') {
    overallStatus = 'not_configured';
    statusHeadline = primaryEval?.statusHeadline ?? 'Identity provider not configured';
    statusDetail = `Complete configuration for primary source '${primarySource.name}' and run Live Test.`;
    remediation = primaryEval?.remediation ?? null;
  } else if (
    primaryStatus === 'action_required' ||
    Boolean(enabledActionRequired) ||
    identityConflictCount > 0
  ) {
    overallStatus = 'action_required';
    if (identityConflictCount > 0 && primaryStatus === 'connected' && !enabledActionRequired) {
      statusHeadline = `${identityConflictCount} multi-IdP identity conflict(s) pending review`;
      statusDetail = `${enabledSources.length} enabled source(s), ${multiSourceUsersCount} multi-source linked user(s), ${identityConflictCount} conflict(s) awaiting admin resolution.`;
      remediation =
        'Review flagged users in the Users directory and resolve their authoritative identity source.';
    } else {
      const target =
        primaryStatus === 'action_required'
          ? sourceItems.find((s) => s.sourceId === primarySource.sourceId)
          : enabledActionRequired;
      statusHeadline = target?.statusHeadline ?? 'Action required on identity provider';
      statusDetail = `${enabledSources.length} enabled source(s); '${target?.name ?? primarySource.name}' requires attention.`;
      remediation = target?.remediation ?? null;
    }
  } else {
    overallStatus = 'connected';
    statusHeadline =
      enabledSources.length > 1
        ? `Connected across ${enabledSources.length} identity sources`
        : (primaryEval?.statusHeadline ?? 'Identity provider connected');
    statusDetail =
      roleManagementMode === 'platform_managed' && mappings.length === 0
        ? `${activeUsersCount} active user(s), platform-managed roles & teams${multiSourceUsersCount > 0 ? `, ${multiSourceUsersCount} multi-source linked user(s)` : ''}.`
        : `${activeUsersCount} active user(s), ${mappings.length} group mapping(s)${multiSourceUsersCount > 0 ? `, ${multiSourceUsersCount} multi-source linked user(s)` : ''}.`;
    remediation = null;
  }

  const discoveredFromSources = enabledSources.reduce(
    (sum, s) => sum + (s.lastSyncGroupsDiscovered ?? 0),
    0,
  );
  const groupsDiscovered =
    discoveredFromSources > 0
      ? discoveredFromSources
      : (idpConfig.lastSyncGroupsDiscovered ?? 0);

  return {
    overallStatus,
    statusHeadline,
    statusDetail,
    remediation,
    authMode: services.config.authMode,
    deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
    activeProvider: idpConfig.activeProvider,
    primarySourceId: primarySource.sourceId,
    tenantOrDomain: computeSourceTenantOrDomain(primarySource, services),
    ssoReady: Boolean(primaryEval?.ssoReady || anyExternalSsoReady),
    adminSsoVerified: Boolean(
      idpConfig.lastVerifiedAdminSsoAt ||
        sources.some((s) => s.enabled && Boolean(s.lastVerifiedAdminSsoAt)),
    ),
    lastVerifiedAdminSsoAt: idpConfig.lastVerifiedAdminSsoAt ?? null,
    lastVerifiedAdminSsoEmail: idpConfig.lastVerifiedAdminSsoEmail ?? null,
    bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
    localAuthEnabled: isLocalAuthEnabledForDeployment(services.config, idpConfig),
    autoRedirectSso: Boolean(idpConfig.autoRedirectSso),
    requireAdminMfa: Boolean(idpConfig.requireAdminMfa),
    oidcRedirectUri,
    controlPlaneServiceAccountEmail: saEmail,
    sources: sourceItems,
    enabledSourceCount: enabledSources.length,
    multiIdpPolicies: {
      accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
      multiIdpConflictPolicy: idpConfig.multiIdpConflictPolicy ?? 'source_priority',
      crossSourceOffboardPolicy:
        idpConfig.crossSourceOffboardPolicy ?? 'primary_authoritative',
    },
    directorySync: {
      mode: primarySource.lastSyncMode ?? idpConfig.lastSyncMode ?? null,
      lastSyncAt: effectiveLastSyncAt,
      groupsDiscovered,
      mappedGroupsCount: mappings.length,
      activeUsersCount,
      offboardedUsersCount,
      multiSourceUsersCount,
      identityConflictCount,
      autoOffboardEnabled,
      syncIntervalMinutes,
      lastOffboardSkippedReason:
        primarySource.lastOffboardSkippedReason ?? idpConfig.lastOffboardSkippedReason ?? null,
      lastSyncFailedAt:
        primarySource.lastSyncFailedAt ?? idpConfig.lastSyncFailedAt ?? null,
      lastSyncError: primarySource.lastSyncError ?? idpConfig.lastSyncError ?? null,
    },
    lastLiveTest: {
      testedAt: primarySource.lastLiveTestAt ?? idpConfig.lastLiveTestAt ?? null,
      status: primarySource.lastLiveTestStatus ?? idpConfig.lastLiveTestStatus ?? null,
      summary: primarySource.lastLiveTestSummary ?? idpConfig.lastLiveTestSummary ?? null,
    },
    partnerFederation: {
      totalCount: partners.length,
      enabledCount: partners.filter((p) => p.enabled).length,
    },
    roleManagementMode,
    autoOffboardEnabled,
    syncIntervalMinutes,
    nextScheduledSyncAt,
    offboardedByIdpCount,
  };
}
