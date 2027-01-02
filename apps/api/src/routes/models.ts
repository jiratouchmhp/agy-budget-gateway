import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  BRAND_NAME,
  CreateModelCatalogInputSchema,
  CreateProviderCredentialInputSchema,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_OPS_SETTINGS,
  DirectPaygoMdmQuerySchema,
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  EnableModelGardenModelInputSchema,
  ModelCandidateTestInputSchema,
  ModelGardenModelStatusQuerySchema,
  ModelLiveTestInputSchema,
  MtlsMdmQuerySchema,
  NO_DOWNGRADE_SENTINEL,
  PromoteModelLifecycleInputSchema,
  QuickActivateModelGardenInputSchema,
  RevokePhase1KeysInputSchema,
  RotateProviderCredentialInputSchema,
  SAFE_VERTEX_LOCATION_REGEX,
  TestProviderCredentialInputSchema,
  TestTelemetrySourceInputSchema,
  TestWebhookInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateModelRoutingRulesSchema,
  UpdateOpsSettingsInputSchema,
  UpdateProviderCredentialInputSchema,
  computeCostBreakdown,
  containsEnvInterpolation,
  getRoleCapabilities,
  hasModelRoutingChanges,
  isModelVisibleToUser,
  isSafeHttpsIssuerUrl,
  modelLimitsConflict,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type AuthLoginMethodProvider,
  type AuthPostureMode,
  type BudgetDecision,
  type ComponentHealthCheck,
  type EnableModelGardenModelResponse,
  type EnabledOidcSourceSummary,
  type EnabledSsoSourceSummary,
  type ExpiringCredentialAlert,
  type IdpConfig,
  type IdpProvider,
  type IdpSourceConfig,
  type ModelArmorFilterState,
  type ModelArmorMode,
  type ModelArmorRaiFilter,
  type ModelArmorSdpMode,
  type ModelArmorTemplateInspectionResponse,
  type ModelArmorTemplateOption,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelDeploymentBackend,
  type ModelDetectedLimits,
  type ModelGardenModelStatusResponse,
  type ModelLifecycleStatus,
  type ModelLiveTestResponse,
  type ModelRouteSyncStatus,
  type ModelRoutingRuleItem,
  type ModelRoutingRulesResponse,
  type OpsCapabilities,
  type OpsHealthSummaryResponse,
  type OpsSettings,
  type ProviderCredential,
  type ProviderCredentialStatus,
  type QuickActivateModelGardenResponse,
  type RevokePhase1KeysResponse,
  type TestTelemetrySourceResponse,
  type TestWebhookResponse,
  type UpdateModelCatalogInput,
  type User,
  type WorkstationOs,
} from '@agy/shared';
import { isExternalIdpProvider, resolveEffectiveExtensionPublisherId } from '../config.js';
import {
  CredentialInUseError,
  ModelLimitsConflictError,
  resolveModelLimits,
} from '../db/repository.js';
import {
  decryptWebhookUrl,
  describeAlertDelivery,
  encryptWebhookUrl,
  getEmailTransport,
  isEncryptedWebhookUrl,
  sendTestEmail,
} from '../services/alertDispatcher.js';
import type { ExtendedGatewaySloSummary } from '../services/bigqueryTelemetry.js';
import {
  getNextBillingCycleResetIso,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
  resolveEffectiveBillingCycleStartDay,
} from '../services/budgetEngine.js';
import type {
  LiteLlmDetailedModelInfo,
  LiteLlmRegisterModelPayload,
  LiteLlmServedModels,
} from '../services/litellmClient.js';
import {
  describeScheduledChecks,
  getLastMaintenanceRun,
  type MaintenanceRun,
} from '../services/maintenance.js';
import {
  assertSafeModelApiBaseWithDns,
  buildLiteLlmModelPayload,
  buildModelGardenConsoleUrl,
  checkModelGardenModelStatus,
  checkModelOnboardingReadiness,
  classifyModelBoundaries,
  classifyProbeError,
  cleanUpstreamProbeDetail,
  clearModelGardenDiscoveryCache,
  computeCandidateSpecFingerprint,
  discoverModelGardenCatalog,
  enableModelGardenModel,
  extractEnablementActionFromProbe,
  inferTierFromModelSlug,
  isCredentialExpired,
  mapPublisherToModelProvider,
  maskApiKey,
  resolveDefaultGcpRegion,
  resolveDeploymentGcpProjectId,
  resolveEffectiveVertexLocation,
  resolveVerificationActorId,
  runModelCandidateLiveTest,
  testProviderCredentialLive,
  validateAndNormalizeExtraHeaders,
  validateExternalSecretManagerRef,
  verifyModelVerificationToken,
  type CandidateSpecCredentialSnapshot,
} from '../services/modelOnboardingService.js';
import { getAppRateLimiter, sendRateLimitedReply } from '../services/rateLimiter.js';
import { SsrfGuardError, safeFetchPublicHttps } from '../services/ssrfGuard.js';
import { compareSemver } from './broker.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  hasAgyConnectBinaries,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  resolvePublicEndpoints,
  type AppServices,
} from './context.js';
import { resolveOidcClientConfig, resolveOidcClientConfigForSource } from './oidcSso.js';
import { resolveScimBaseUrl } from './scim.js';
import { resolveServedClientVersion } from './setup.js';

export const BQ_DROPPED_ROWS_KEY_PREFIX = 'agy:metrics:bq_dropped_rows:';
const USAGE_ROW_GAP_WINDOW_DAYS = 7;

const NATIVE_FETCH: typeof fetch | undefined =
  typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;

function resolveOptionalTestFetch(): typeof fetch | undefined {
  if (
    process.env.NODE_ENV === 'test' &&
    typeof globalThis.fetch === 'function' &&
    globalThis.fetch !== NATIVE_FETCH
  ) {
    return (u, init) => globalThis.fetch(u, init);
  }
  return undefined;
}

function assertPinnedGcpProjectId(
  services: AppServices,
  rawProjectId: string | null | undefined,
  reply: FastifyReply,
): boolean {
  const requested = (rawProjectId ?? '').trim();
  if (!requested) return true;
  const deploymentProject = resolveDeploymentGcpProjectId(services);
  if (deploymentProject && requested !== deploymentProject) {
    reply.code(400).send({
      error: `projectId must match deployment project '${deploymentProject}'.`,
      code: 'INVALID_PROJECT_ID',
    });
    return false;
  }
  if (!deploymentProject && services.config.nodeEnv === 'production') {
    reply.code(400).send({
      error:
        'Deployment Google Cloud project ID is not configured; arbitrary projectId is not allowed.',
      code: 'INVALID_PROJECT_ID',
    });
    return false;
  }
  return true;
}

export interface UsageRowGapSummary {
  today: number;
  last7Days: number;
  status: 'ok' | 'degraded' | 'unknown';
}

export function getLast7UtcDateKeys(now: Date = new Date()): string[] {
  const baseMs = now.getTime();
  const keys: string[] = [];
  for (let i = 0; i < USAGE_ROW_GAP_WINDOW_DAYS; i += 1) {
    keys.push(new Date(baseMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  return keys;
}

export async function readUsageRowGap(
  budgetEngine: Pick<AppServices['budgetEngine'], 'getSharedRedisClient'>,
  now: Date = new Date(),
): Promise<UsageRowGapSummary> {
  const redis = budgetEngine.getSharedRedisClient();
  if (!redis) {
    return { today: 0, last7Days: 0, status: 'unknown' };
  }
  const keys = getLast7UtcDateKeys(now).map((day) => `${BQ_DROPPED_ROWS_KEY_PREFIX}${day}`);
  try {
    const values = await redis.mget(...keys);
    let today = 0;
    let last7Days = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const raw = values[i];
      const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number.parseInt(raw, 10) : 0;
      const count = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      if (i === 0) today = count;
      last7Days += count;
    }
    return { today, last7Days, status: last7Days > 0 ? 'degraded' : 'ok' };
  } catch (err) {
    console.warn(
      '[health-summary] Failed to read BigQuery dropped usage row counters:',
      err instanceof Error ? err.message : String(err),
    );
    return { today: 0, last7Days: 0, status: 'unknown' };
  }
}

const MALICIOUS_URI_SUPPORTED_REGIONS: ReadonlySet<string> = new Set([
  'us-central1',
  'us-east1',
  'us-east4',
  'us-west1',
  'europe-west1',
  'europe-west3',
  'europe-west4',
  'europe-west9',
  'europe-southwest1',
  'us',
  'eu',
  'global',
]);

// Kept identical to SAFE_MODEL_ARMOR_*_REGEX in @agy/shared so route checks stay aligned even before shared dist rebuilds.
const SAFE_MODEL_ARMOR_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_MODEL_ARMOR_RESOURCE_RE =
  /^projects\/([a-z][a-z0-9-]{3,63})\/locations\/([a-z][a-z0-9-]{1,63})\/templates\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const isValidModelArmorTemplateId = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('..')) return false;
  return SAFE_MODEL_ARMOR_SHORT_ID_RE.test(trimmed) || SAFE_MODEL_ARMOR_RESOURCE_RE.test(trimmed);
};
const SAFE_DLP_INSPECT_TEMPLATE_RE =
  /^projects\/[a-z0-9-]{4,64}\/(?:locations\/[a-z0-9-]{2,64}\/)?inspectTemplates\/[A-Za-z0-9._-]{1,128}$/;

const NON_SDP_FINDING_MARKERS: ReadonlySet<string> = new Set([
  'PROMPT_INJECTION',
  'JAILBREAK',
  'PI_AND_JAILBREAK',
  'MALICIOUS_URI',
  'CSAM',
  'HATE_SPEECH',
  'HARASSMENT',
  'DANGEROUS',
  'SEXUALLY_EXPLICIT',
]);

function readNonEmptyStr(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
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

function redactSecretUrlForAudit(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const suffix = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/\/+$/, '');
    if (suffix.length < 8) {
      return `${parsed.origin}/...`;
    }
    return `${parsed.origin}/.../${suffix.slice(-4)}`;
  } catch {
    return '[REDACTED]';
  }
}

function sanitizeOpsSettingAuditValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (/webhook/i.test(key)) {
    return redactSecretUrlForAudit(value);
  }
  if (
    /(secret|password|apikey|api_key|credential|token)/i.test(key) &&
    !/(ttl|days|seconds|count|enabled|mode|min|max)/i.test(key)
  ) {
    const trimmed = value.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return redactSecretUrlForAudit(trimmed);
    }
    return trimmed.length >= 8 ? `...${trimmed.slice(-4)}` : '[REDACTED]';
  }
  return value;
}

export function buildOpsSettingsAuditDiff(
  before: OpsSettings,
  updated: OpsSettings,
): {
  changedFields: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
} {
  const beforeRec = before as unknown as Record<string, unknown>;
  const updatedRec = updated as unknown as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(beforeRec), ...Object.keys(updatedRec)]))
    .filter((k) => k !== 'updatedAt' && k !== 'updatedBy')
    .sort();

  const changedFields: string[] = [];
  const beforeDiff: Record<string, unknown> = {};
  const afterDiff: Record<string, unknown> = {};

  for (const key of keys) {
    const prevNorm = beforeRec[key] === undefined ? null : beforeRec[key];
    const nextNorm = updatedRec[key] === undefined ? null : updatedRec[key];
    if (JSON.stringify(prevNorm) === JSON.stringify(nextNorm)) continue;
    changedFields.push(key);
    beforeDiff[key] = sanitizeOpsSettingAuditValue(key, prevNorm);
    afterDiff[key] = sanitizeOpsSettingAuditValue(key, nextNorm);
  }

  return { changedFields, before: beforeDiff, after: afterDiff };
}

export function buildEmptyModelArmorFilterState(location: string | null): ModelArmorFilterState {
  const loc = (location ?? '').trim().toLowerCase();
  return {
    piAndJailbreak: { enabled: false, confidenceLevel: null },
    sdp: {
      mode: 'disabled',
      inspectTemplate: null,
      deidentifyTemplate: null,
      infoTypes: [],
      infoTypesSource: 'none',
    },
    raiFilters: [],
    maliciousUris: {
      enabled: false,
      regionSupported: loc ? MALICIOUS_URI_SUPPORTED_REGIONS.has(loc) : false,
    },
    csam: { enabled: false },
  };
}

/**
 * Pure parser for Google Cloud Model Armor v1 Template REST payloads (`filterConfig`).
 * Handles both camelCase REST JSON and snake_case variants with zero mock data.
 */
export function parseModelArmorTemplateFilterConfig(
  rawTemplate: unknown,
  location: string | null,
): ModelArmorFilterState {
  const base = buildEmptyModelArmorFilterState(location);
  if (!rawTemplate || typeof rawTemplate !== 'object' || Array.isArray(rawTemplate)) {
    return base;
  }
  const tpl = rawTemplate as Record<string, unknown>;
  const fcRaw = tpl.filterConfig ?? tpl.filter_config;
  if (!fcRaw || typeof fcRaw !== 'object' || Array.isArray(fcRaw)) {
    return base;
  }
  const fc = fcRaw as Record<string, unknown>;

  // 1. Prompt Injection & Jailbreak
  const piRaw = fc.piAndJailbreakFilterSettings ?? fc.pi_and_jailbreak_filter_settings;
  const pi =
    piRaw && typeof piRaw === 'object' && !Array.isArray(piRaw)
      ? (piRaw as Record<string, unknown>)
      : null;
  const piEnforcement = String(pi?.filterEnforcement ?? pi?.filter_enforcement ?? '')
    .trim()
    .toUpperCase();
  const piConfidence = readNonEmptyStr(pi?.confidenceLevel ?? pi?.confidence_level);

  // 2. Sensitive Data Protection (SDP) — basic vs advanced inspect/deidentify templates
  const sdpRaw = fc.sdpSettings ?? fc.sdp_settings;
  const sdp =
    sdpRaw && typeof sdpRaw === 'object' && !Array.isArray(sdpRaw)
      ? (sdpRaw as Record<string, unknown>)
      : null;
  const basicRaw = sdp?.basicConfig ?? sdp?.basic_config;
  const basic =
    basicRaw && typeof basicRaw === 'object' && !Array.isArray(basicRaw)
      ? (basicRaw as Record<string, unknown>)
      : null;
  const advRaw = sdp?.advancedConfig ?? sdp?.advanced_config;
  const adv =
    advRaw && typeof advRaw === 'object' && !Array.isArray(advRaw)
      ? (advRaw as Record<string, unknown>)
      : null;

  const basicEnabled =
    String(basic?.filterEnforcement ?? basic?.filter_enforcement ?? '')
      .trim()
      .toUpperCase() === 'ENABLED';
  const inspectTemplate = readNonEmptyStr(adv?.inspectTemplate ?? adv?.inspect_template);
  const deidentifyTemplate = readNonEmptyStr(adv?.deidentifyTemplate ?? adv?.deidentify_template);
  let sdpMode: ModelArmorSdpMode = 'disabled';
  if (deidentifyTemplate) {
    sdpMode = 'inline_mask';
  } else if (inspectTemplate || basicEnabled) {
    sdpMode = 'inspect_only';
  }

  // 3. Responsible AI (RAI) filters
  const raiSettingsRaw = fc.raiSettings ?? fc.rai_settings;
  const raiSettings =
    raiSettingsRaw && typeof raiSettingsRaw === 'object' && !Array.isArray(raiSettingsRaw)
      ? (raiSettingsRaw as Record<string, unknown>)
      : null;
  const raiRawList = raiSettings?.raiFilters ?? raiSettings?.rai_filters;
  const raiFilters: ModelArmorRaiFilter[] = [];
  if (Array.isArray(raiRawList)) {
    for (const item of raiRawList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const category = readNonEmptyStr(rec.filterType ?? rec.filter_type ?? rec.category);
      if (!category) continue;
      const threshold =
        readNonEmptyStr(rec.confidenceLevel ?? rec.confidence_level ?? rec.threshold) ??
        'UNSPECIFIED';
      const upper = threshold.toUpperCase();
      const enabled = upper !== 'UNSPECIFIED' && upper !== 'OFF' && upper !== 'DISABLED';
      raiFilters.push({ category, threshold, enabled });
    }
  }

  // 4. Malicious URIs (with regional availability awareness)
  const uriRaw = fc.maliciousUriFilterSettings ?? fc.malicious_uri_filter_settings;
  const uri =
    uriRaw && typeof uriRaw === 'object' && !Array.isArray(uriRaw)
      ? (uriRaw as Record<string, unknown>)
      : null;
  const uriEnabled =
    String(uri?.filterEnforcement ?? uri?.filter_enforcement ?? '')
      .trim()
      .toUpperCase() === 'ENABLED';
  const locLower = (location ?? '').trim().toLowerCase();
  const regionSupported =
    uriEnabled || (locLower ? MALICIOUS_URI_SUPPORTED_REGIONS.has(locLower) : false);

  // 5. CSAM filter
  const csamRaw = fc.csamFilterSettings ?? fc.csam_filter_settings;
  const csam =
    csamRaw && typeof csamRaw === 'object' && !Array.isArray(csamRaw)
      ? (csamRaw as Record<string, unknown>)
      : null;
  const csamEnabled =
    String(csam?.filterEnforcement ?? csam?.filter_enforcement ?? '')
      .trim()
      .toUpperCase() === 'ENABLED';

  return {
    piAndJailbreak: {
      enabled: piEnforcement === 'ENABLED',
      confidenceLevel: piConfidence,
    },
    sdp: {
      mode: sdpMode,
      inspectTemplate,
      deidentifyTemplate,
      infoTypes: [],
      infoTypesSource: 'none',
    },
    raiFilters,
    maliciousUris: {
      enabled: uriEnabled,
      regionSupported,
    },
    csam: {
      enabled: csamEnabled,
    },
  };
}

function getOidcProviderLabel(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Workspace';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'generic_oidc':
      return 'Corporate SSO';
    case 'saml_sso':
      return 'SAML 2.0 SSO';
    case 'standalone_local':
    case 'self_serve':
      return 'Standalone Local';
  }
}

function sanitizeRouteError(raw: string, candidateSecret?: string | null): string {
  let out = raw;
  if (candidateSecret && candidateSecret.trim().length >= 4) {
    const trimmed = candidateSecret.trim();
    out = out.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/xai-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]');
}

function findDetailedModelMatch(
  model: ModelCatalogEntry,
  detailedModels: LiteLlmDetailedModelInfo[] | null,
): LiteLlmDetailedModelInfo | null {
  if (!detailedModels || detailedModels.length === 0) return null;
  if (model.litellmModelId) {
    const byId = detailedModels.find((d) => d.litellmModelId === model.litellmModelId);
    if (byId) return byId;
  }
  const canonical = resolveModelAlias(model.modelId);
  const nameMatches = detailedModels.filter(
    (d) => d.modelName === model.modelId || resolveModelAlias(d.modelName) === canonical,
  );
  if (nameMatches.length === 0) return null;
  return nameMatches.find((d) => d.isDbModel) ?? nameMatches[0];
}

function buildCredentialSnapshot(
  cred: ProviderCredential | null | undefined,
): CandidateSpecCredentialSnapshot | null {
  if (!cred) return null;
  return {
    secretManagerRef: cred.secretManagerRef ?? null,
    apiBase: cred.apiBase ?? null,
    apiVersion: cred.apiVersion ?? null,
    keyFingerprintSha256: cred.keyFingerprintSha256 ?? null,
    status: cred.status ?? null,
    expiresAt: cred.expiresAt ?? null,
  };
}

function enrichModelWithGatewaySync(
  model: ModelCatalogEntry,
  detailedModels: LiteLlmDetailedModelInfo[] | null,
  servedSet: Set<string> | null,
  gatewayReachable: boolean,
): ModelCatalogEntry {
  const lifecycle: ModelLifecycleStatus = model.lifecycleStatus ?? 'active';
  if (!gatewayReachable) {
    const routeSyncStatus: ModelRouteSyncStatus =
      lifecycle === 'draft' ? 'draft_not_routed' : 'offline';
    return {
      ...model,
      servedByGateway: undefined,
      routeSyncStatus,
    };
  }

  const matchedDetail = findDetailedModelMatch(model, detailedModels);
  const inServedSet = Boolean(
    servedSet && (servedSet.has(model.modelId) || servedSet.has(resolveModelAlias(model.modelId))),
  );
  const isServed = Boolean(matchedDetail || inServedSet);

  let routeSyncStatus: ModelRouteSyncStatus;
  if (lifecycle === 'draft' && !isServed) {
    routeSyncStatus = 'draft_not_routed';
  } else if (matchedDetail) {
    routeSyncStatus = matchedDetail.isDbModel ? 'synced' : 'config_yaml';
  } else if (inServedSet) {
    routeSyncStatus = model.litellmModelId ? 'synced' : 'config_yaml';
  } else {
    routeSyncStatus = 'drift_missing_in_gateway';
  }

  return {
    ...model,
    servedByGateway: isServed,
    routeSyncStatus,
  };
}

/** What the Gateway found for a model. `null` when it is old, away or does not know the model. */
function findDetectedLimits(
  served: LiteLlmServedModels | null,
  modelId: string,
): ModelDetectedLimits | null {
  return served?.limits.get(modelId) ?? served?.limits.get(resolveModelAlias(modelId)) ?? null;
}

/** Refuses limits that do not fit together. An automatic context size is the one the Gateway found. */
async function checkModelLimits(
  services: AppServices,
  input: UpdateModelCatalogInput,
  saved: ModelCatalogEntry,
): Promise<void> {
  if (input.contextWindowTokens === undefined && input.maxOutputTokens === undefined) return;
  const { contextWindowTokens, maxOutputTokens } = resolveModelLimits(saved.modelId, input, saved);
  if (contextWindowTokens !== null || maxOutputTokens === null) return;
  const served = await services.litellmClient.readServedModels().catch(() => null);
  const found = findDetectedLimits(served, saved.modelId);
  const conflict = modelLimitsConflict({
    contextWindowTokens: found?.contextWindowTokens,
    maxOutputTokens,
  });
  if (conflict) throw new ModelLimitsConflictError(saved.modelId, conflict);
}

function stripInternalRoutingFieldsForNonAdmin(model: ModelCatalogEntry): ModelCatalogEntry {
  const {
    vertexProject: _vertexProject,
    vertexLocation: _vertexLocation,
    vertexEndpointId: _vertexEndpointId,
    apiBase: _apiBase,
    apiVersion: _apiVersion,
    awsRegion: _awsRegion,
    extraHeaders: _extraHeaders,
    authHeaderName: _authHeaderName,
    authHeaderPrefix: _authHeaderPrefix,
    allowKeylessAuth: _allowKeylessAuth,
    credentialId: _credentialId,
    credentialName: _credentialName,
    litellmModelId: _litellmModelId,
    upstreamModelId: _upstreamModelId,
    ...safeModel
  } = model;
  return safeModel;
}

async function validateModelApiBaseInput(
  rawApiBase: string | null | undefined,
  deploymentBackend: ModelDeploymentBackend,
  opsSettings: OpsSettings,
  services: AppServices,
) {
  const trimmed = typeof rawApiBase === 'string' ? rawApiBase.trim() : '';
  if (!trimmed) {
    return { ok: true as const, normalized: null, isPrivate: false };
  }
  const candidateUrl =
    deploymentBackend === 'vertex_dedicated_endpoint' &&
    !/^https?:\/\//i.test(trimmed) &&
    !trimmed.includes('://')
      ? `https://${trimmed}`
      : trimmed;
  return assertSafeModelApiBaseWithDns(candidateUrl, {
    allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
    allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
    skipDnsLookup: services.config.nodeEnv === 'test',
  });
}

function isLiteLlmRouteNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b404\b|not[_\s-]?found|does not exist|no model found/i.test(msg);
}

function pickDefaultDowngradeTargetId(
  catalogModels: readonly ModelCatalogEntry[],
  currentModel: { modelId: string; inputUsdPer1m?: number; outputUsdPer1m?: number },
  preferredDefaultId?: string | null,
): string | null {
  const resolvedCurrent = resolveModelAlias(currentModel.modelId);
  if (preferredDefaultId) {
    const resolvedPreferred = resolveModelAlias(preferredDefaultId);
    const preferred = catalogModels.find(
      (m) =>
        m.enabled &&
        (m.lifecycleStatus ?? 'active') === 'active' &&
        (m.modelId === preferredDefaultId || resolveModelAlias(m.modelId) === resolvedPreferred),
    );
    if (preferred && resolveModelAlias(preferred.modelId) !== resolvedCurrent) {
      const cheaperOrUnspecified =
        currentModel.outputUsdPer1m === undefined ||
        preferred.outputUsdPer1m < currentModel.outputUsdPer1m ||
        (preferred.outputUsdPer1m === currentModel.outputUsdPer1m &&
          (currentModel.inputUsdPer1m === undefined ||
            preferred.inputUsdPer1m < currentModel.inputUsdPer1m));
      if (cheaperOrUnspecified) {
        return preferred.modelId;
      }
    }
  }
  return pickCheapestEconomyModel(catalogModels, currentModel)?.modelId ?? null;
}

function buildLiteLlmPayloadFromModel(
  spec: {
    modelId: string;
    provider: ModelCatalogEntry['provider'];
    publisherId?: string | null;
    deploymentBackend: ModelDeploymentBackend;
    wireProtocol: ModelCatalogEntry['wireProtocol'];
    upstreamModelId?: string | null;
    vertexProject?: string | null;
    vertexLocation?: string | null;
    vertexEndpointId?: string | null;
    apiBase?: string | null;
    apiVersion?: string | null;
    awsRegion?: string | null;
    extraHeaders?: Record<string, string> | null;
    authHeaderName?: string | null;
    authHeaderPrefix?: string | null;
    allowKeylessAuth?: boolean;
    enabled?: boolean;
    lifecycleStatus?: ModelLifecycleStatus;
    inputUsdPer1m?: number;
    outputUsdPer1m?: number;
    cachedInputUsdPer1m?: number;
    longContextThreshold?: number;
    longContextMultiplier?: number;
  },
  boundCredential: ProviderCredential | null | undefined,
  opsSettings: OpsSettings,
  services: AppServices,
  inlineApiKey?: string | null,
): LiteLlmRegisterModelPayload {
  return buildLiteLlmModelPayload(
    {
      modelId: spec.modelId,
      provider: spec.provider,
      publisherId: spec.publisherId ?? null,
      deploymentBackend: spec.deploymentBackend,
      wireProtocol: spec.wireProtocol,
      upstreamModelId: spec.upstreamModelId ?? null,
      vertexProject: spec.vertexProject ?? null,
      vertexLocation: spec.vertexLocation ?? null,
      vertexEndpointId: spec.vertexEndpointId ?? null,
      apiBase: spec.apiBase ?? boundCredential?.apiBase ?? null,
      apiVersion: spec.apiVersion ?? boundCredential?.apiVersion ?? null,
      awsRegion: spec.awsRegion ?? null,
      extraHeaders: spec.extraHeaders ?? null,
      authHeaderName: spec.authHeaderName ?? null,
      authHeaderPrefix: spec.authHeaderPrefix ?? null,
      allowKeylessAuth: Boolean(spec.allowKeylessAuth),
      enabled: spec.enabled,
      lifecycleStatus: spec.lifecycleStatus,
      inputUsdPer1m: spec.inputUsdPer1m,
      outputUsdPer1m: spec.outputUsdPer1m,
      cachedInputUsdPer1m: spec.cachedInputUsdPer1m,
      longContextThreshold: spec.longContextThreshold,
      longContextMultiplier: spec.longContextMultiplier,
    },
    {
      defaultProjectId: resolveDeploymentGcpProjectId(services),
      defaultLocation: resolveDefaultGcpRegion(),
      resolvedApiKey: inlineApiKey ?? null,
      secretManagerRef:
        boundCredential?.storageMode === 'gcp_secret_manager'
          ? boundCredential.secretManagerRef
          : null,
      litellmCredentialName:
        boundCredential?.storageMode === 'litellm_encrypted_vault'
          ? boundCredential.litellmCredentialName
          : null,
      apiVersion: spec.apiVersion ?? boundCredential?.apiVersion ?? null,
      allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
      allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
    },
  );
}

async function ensureModelInPilotTeamAllowlists(
  services: AppServices,
  modelId: string,
  pilotTeamIds: string[],
  actorEmail: string,
): Promise<string[]> {
  const uniqueTeamIds = Array.from(new Set(pilotTeamIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueTeamIds.length === 0) return [];

  const updatedTeams: string[] = [];
  for (const teamId of uniqueTeamIds) {
    const team = await services.repo.getTeam(teamId);
    if (!team) continue;
    const existingPolicy = await services.repo.getBudgetPolicy('team', teamId);
    const currentAllowed = existingPolicy?.allowedModelIds ?? null;
    // NEVER convert an unrestricted team (`allowedModelIds === null` or empty) into a hardcoded static allowlist!
    // Pilot visibility for unrestricted teams is enforced via `pilotTeamIds` without restricting future active models.
    if (!currentAllowed || currentAllowed.length === 0) {
      continue;
    }
    if (currentAllowed.includes(modelId)) {
      continue;
    }
    const nextAllowed = Array.from(new Set([...currentAllowed, modelId])).slice(0, 64);

    const saved = await services.repo.upsertBudgetPolicy('team', teamId, {
      monthlyUsdLimit: existingPolicy?.monthlyUsdLimit ?? 1_000,
      monthlyUncapped: existingPolicy?.monthlyUncapped,
      dailyUsdLimit: existingPolicy?.dailyUsdLimit ?? null,
      alertPct1: existingPolicy?.alertPct1,
      alertPct2: existingPolicy?.alertPct2,
      downgradePct: existingPolicy?.downgradePct,
      hardStopPct: existingPolicy?.hardStopPct,
      downgradeMap: existingPolicy?.downgradeMap,
      tempTopupUsd: existingPolicy?.tempTopupUsd,
      tempTopupExpiresAt: existingPolicy?.tempTopupExpiresAt,
      activeTopupGrants: existingPolicy?.activeTopupGrants,
      resetTimezone: existingPolicy?.resetTimezone,
      tpmLimit: existingPolicy?.tpmLimit,
      rpmLimit: existingPolicy?.rpmLimit,
      maxParallelRequests: existingPolicy?.maxParallelRequests,
      allowedModelIds: nextAllowed,
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(saved);
    updatedTeams.push(teamId);
  }
  return updatedTeams;
}

async function findDowngradeTargetReferences(
  services: AppServices,
  modelId: string,
): Promise<{ referencingModels: string[]; referencingPoliciesCount: number }> {
  const [allModels, allPolicies] = await Promise.all([
    services.repo.listModels(),
    services.repo.listBudgetPolicies(),
  ]);
  const referencingModels = allModels
    .filter(
      (m) => m.enabled && m.modelId !== modelId && m.downgradeTargetModelId === modelId,
    )
    .map((m) => m.modelId);
  const referencingPolicies = allPolicies.filter((p) =>
    Object.values(p.downgradeMap ?? {}).includes(modelId),
  );
  return {
    referencingModels,
    referencingPoliciesCount: referencingPolicies.length,
  };
}

export interface ResolvedEnabledSsoProvider {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  protocol: 'oidc' | 'saml';
  isPrimary: boolean;
  priority: number;
  startUrl: string;
  allowedDomains: string[];
  routingDomains: string[];
}

export function isLocalAuthEnabledForDeployment(
  config: AppServices['config'],
  idpConfig: Pick<IdpConfig, 'bootstrapAdminRetired' | 'localAuthEnabled'>,
): boolean {
  if (config.authMode === 'gcp_identity') {
    return false;
  }
  if (idpConfig.bootstrapAdminRetired === true) {
    return false;
  }
  if (idpConfig.localAuthEnabled === false) {
    return false;
  }
  return true;
}

export function isSamlSourceReadyForLogin(
  source: Pick<IdpSourceConfig, 'provider' | 'samlEntityId' | 'samlSsoUrl' | 'samlCertificatePem' | 'samlCertPem'>,
): boolean {
  if (source.provider !== 'saml_sso') return false;
  const entityId = (source.samlEntityId ?? '').trim();
  const ssoUrl = (source.samlSsoUrl ?? '').trim();
  const certPem = (source.samlCertificatePem ?? source.samlCertPem ?? '').trim();
  return Boolean(entityId && ssoUrl && isSafeHttpsIssuerUrl(ssoUrl) && certPem);
}

function normalizeSourceRoutingDomains(
  source: Pick<IdpSourceConfig, 'allowedDomains' | 'gcpDomain' | 'provider'>,
): string[] {
  const explicit = (source.allowedDomains ?? [])
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
    .filter((d) => d.length > 0);
  if (explicit.length > 0) {
    return Array.from(new Set(explicit));
  }
  const gcpDomain = (source.gcpDomain ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (source.provider === 'gcp_cloud_identity' && gcpDomain) {
    return [gcpDomain];
  }
  return [];
}

export function resolveEnabledSsoLoginProviders(
  idpConfig: IdpConfig,
  allIdpSources: readonly IdpSourceConfig[],
  config: AppServices['config'],
): ResolvedEnabledSsoProvider[] {
  const providers: ResolvedEnabledSsoProvider[] = [];
  for (const source of allIdpSources) {
    if (!source.enabled || !isExternalIdpProvider(source.provider)) continue;

    if (source.provider === 'saml_sso') {
      if (!isSamlSourceReadyForLogin(source)) continue;
      const routingDomains = normalizeSourceRoutingDomains(source);
      providers.push({
        sourceId: source.sourceId,
        name: source.name,
        provider: source.provider,
        protocol: 'saml',
        isPrimary: source.isPrimary,
        priority: source.priority,
        startUrl: `/api/v1/auth/saml/start?sourceId=${encodeURIComponent(source.sourceId)}`,
        allowedDomains: source.allowedDomains ?? [],
        routingDomains,
      });
      continue;
    }

    const sourceOidcCfg = resolveOidcClientConfigForSource(source, idpConfig, config);
    if (
      sourceOidcCfg &&
      sourceOidcCfg.clientId.length > 0 &&
      sourceOidcCfg.issuer.length > 0 &&
      isSafeHttpsIssuerUrl(sourceOidcCfg.issuer)
    ) {
      const routingDomains = normalizeSourceRoutingDomains(source);
      providers.push({
        sourceId: source.sourceId,
        name: source.name,
        provider: source.provider,
        protocol: 'oidc',
        isPrimary: source.isPrimary,
        priority: source.priority,
        startUrl: `/api/v1/auth/oidc/start?sourceId=${encodeURIComponent(source.sourceId)}`,
        allowedDomains: source.allowedDomains ?? [],
        routingDomains,
      });
    }
  }

  // Fallback ONLY for legacy singleton idp_config deployments where idp_sources table is empty
  if (
    allIdpSources.length === 0 &&
    providers.length === 0 &&
    isExternalIdpProvider(idpConfig.activeProvider)
  ) {
    if (idpConfig.activeProvider === 'saml_sso') {
      const certPem = (idpConfig.samlCertificatePem ?? idpConfig.samlCertPem ?? '').trim();
      const ssoUrl = (idpConfig.samlSsoUrl ?? '').trim();
      const entityId = (idpConfig.samlEntityId ?? '').trim();
      if (entityId && ssoUrl && isSafeHttpsIssuerUrl(ssoUrl) && certPem) {
        providers.push({
          sourceId: 'idp-primary',
          name: getOidcProviderLabel('saml_sso'),
          provider: 'saml_sso',
          protocol: 'saml',
          isPrimary: true,
          priority: 10,
          startUrl: '/api/v1/auth/saml/start',
          allowedDomains: [],
          routingDomains: [],
        });
      }
    } else {
      const oidcCfg = resolveOidcClientConfig(idpConfig, config);
      if (
        oidcCfg &&
        oidcCfg.clientId.length > 0 &&
        oidcCfg.issuer.length > 0 &&
        isSafeHttpsIssuerUrl(oidcCfg.issuer)
      ) {
        const gcpDomain = (idpConfig.gcpDomain || config.oidcGcpDomain || '')
          .trim()
          .toLowerCase()
          .replace(/^@+/, '');
        const routingDomains =
          idpConfig.activeProvider === 'gcp_cloud_identity' && gcpDomain ? [gcpDomain] : [];
        providers.push({
          sourceId: 'idp-primary',
          name: getOidcProviderLabel(idpConfig.activeProvider),
          provider: idpConfig.activeProvider,
          protocol: 'oidc',
          isPrimary: true,
          priority: 10,
          startUrl: '/api/v1/auth/oidc/start',
          allowedDomains: routingDomains,
          routingDomains,
        });
      }
    }
  }

  providers.sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.priority - b.priority ||
      a.name.localeCompare(b.name),
  );
  return providers;
}

export function toPublicAuthLoginMethodProvider(
  p: ResolvedEnabledSsoProvider,
): AuthLoginMethodProvider {
  return {
    sourceId: p.sourceId,
    name: p.name,
    provider: p.provider,
    protocol: p.protocol,
    isPrimary: p.isPrimary,
    startUrl: p.startUrl,
    domainCount: p.routingDomains.length,
  };
}

export function computeAuthPostureMode(params: {
  config: AppServices['config'];
  localAuthEnabled: boolean;
  enabledExternalSourceCount: number;
}): AuthPostureMode {
  if (params.config.authMode === 'gcp_identity') {
    return 'iap_enforced';
  }
  if (!params.localAuthEnabled) {
    return 'idp_only';
  }
  if (params.enabledExternalSourceCount > 0) {
    return 'hybrid';
  }
  return 'platform_only';
}

export async function buildOpsCapabilities(
  services: AppServices,
  options: { authenticated?: boolean } = {},
): Promise<OpsCapabilities> {
  const includeSensitive = options.authenticated !== false;
  const [
    opsSettings,
    onboardingState,
    idpConfig,
    allIdpSources,
    controlPlaneServiceAccountEmail,
    activePhase1KeyCount,
    activeEnrolledDevices,
  ] = await Promise.all([
    services.repo.getOpsSettings(),
    services.repo.getOnboardingState(),
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    includeSensitive
      ? services.idpDirectorySync.getControlPlaneServiceAccountEmail()
      : Promise.resolve(null),
    includeSensitive
      ? services.repo.countActivePhase1Keys()
      : Promise.resolve(0),
    includeSensitive
      ? services.repo.listEnrolledDevices({ status: 'active', page: 1, pageSize: 1 })
      : Promise.resolve({ items: [], total: 0, page: 1, pageSize: 1 }),
  ]);
  const billingExportConfigured = Boolean(
    (opsSettings.bqBillingExportTable || services.config.bqBillingExportTable || '').trim(),
  );
  const directVertexPaygConfigured = Boolean(
    (
      opsSettings.bqAgyVertexDirectTable ||
      services.config.bqAgyVertexDirectTable ||
      opsSettings.bqAgyVertexAuditTable ||
      services.config.bqAgyVertexAuditTable ||
      ''
    ).trim(),
  );

  const resolvedSsoProviders = resolveEnabledSsoLoginProviders(
    idpConfig,
    allIdpSources,
    services.config,
  );
  const enabledOidcSources: EnabledOidcSourceSummary[] = resolvedSsoProviders
    .filter((p) => p.protocol === 'oidc')
    .map((p) => ({
      sourceId: p.sourceId,
      name: p.name,
      provider: p.provider,
      isPrimary: p.isPrimary,
      ...(includeSensitive ? { allowedDomains: p.allowedDomains } : {}),
    }));
  const enabledSsoSources: EnabledSsoSourceSummary[] = resolvedSsoProviders.map((p) => ({
    sourceId: p.sourceId,
    name: p.name,
    provider: p.provider,
    protocol: p.protocol,
    isPrimary: p.isPrimary,
    startUrl: p.startUrl,
    ...(includeSensitive ? { allowedDomains: p.allowedDomains } : {}),
  }));

  const oidcCfg = resolveOidcClientConfig(idpConfig, services.config);
  const primaryOidcSsoReady = Boolean(
    oidcCfg &&
      oidcCfg.clientId.length > 0 &&
      oidcCfg.issuer.length > 0 &&
      isSafeHttpsIssuerUrl(oidcCfg.issuer),
  );
  const oidcSsoReady = primaryOidcSsoReady || enabledSsoSources.length > 0;
  const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
  const authPosture = computeAuthPostureMode({
    config: services.config,
    localAuthEnabled,
    enabledExternalSourceCount: enabledSsoSources.length,
  });
  const autoRedirectSso =
    Boolean(idpConfig.autoRedirectSso) && !localAuthEnabled && enabledSsoSources.length === 1;
  const endpoints = resolvePublicEndpoints(opsSettings, services.config);
  const agyConnectBinariesAvailable = hasAgyConnectBinaries(services.config.clientDownloadsDir);
  const resolvedGcpProjectId = resolveDeploymentGcpProjectId(services);
  return {
    authMode: services.config.authMode,
    authPosture,
    seedMode: services.config.seedMode,
    enableGatewaySimulator: services.config.enableGatewaySimulator,
    liveGatewayConnected: services.litellmClient.isRemote,
    telemetrySource: services.bqTelemetry.isFinOpsEnabled ? 'bigquery' : 'sql',
    socViewerEnabled: services.bqTelemetry.isSocEnabled || !services.bqTelemetry.isFinOpsEnabled,
    billingExportConfigured,
    selfServeInviteRequired: services.config.selfServeInviteCode.length > 0,
    ...(includeSensitive
      ? { selfServeAllowedDomains: services.config.selfServeAllowedDomains }
      : {}),
    onboardingCompleted: onboardingState.completed,
    activeIdpProvider: idpConfig.activeProvider,
    oidcSsoReady,
    oidcProviderLabel: primaryOidcSsoReady
      ? getOidcProviderLabel(idpConfig.activeProvider)
      : enabledSsoSources.length > 0
        ? getOidcProviderLabel(enabledSsoSources[0].provider)
        : getOidcProviderLabel(idpConfig.activeProvider),
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
    localAuthEnabled,
    autoRedirectSso,
    allowBootstrapRecovery: services.config.allowBootstrapRecovery === true,
    ...(includeSensitive
      ? {
          controlPlaneServiceAccountEmail,
          gcpProjectId: resolvedGcpProjectId,
        }
      : {}),
    directVertexPaygConfigured,
    billingModel: 'vertex_payg',
    allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
    allowManagedVaultApiKeys: opsSettings.allowManagedVaultApiKeys ?? true,
    allowPrivateVpcEndpoints: opsSettings.allowPrivateVpcEndpoints ?? false,
    ...(includeSensitive
      ? {
          allowedPrivateEndpointHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
        }
      : {}),
    mtlsEnabled: services.config.mtlsEnabled,
    ...(includeSensitive
      ? {
          activePhase1KeyCount,
          activeEnrolledDeviceCount: activeEnrolledDevices.total,
        }
      : {}),
    orgTimeZone: opsSettings.defaultResetTimezone || 'UTC',
    deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
    zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
    brokerPublicUrl: endpoints.brokerPublicUrl,
    setupBaseUrl: endpoints.setupBaseUrl,
    maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
    brokerAccessTokenTtlSeconds: opsSettings.brokerAccessTokenTtlSeconds ?? 900,
    agyConnectBinariesAvailable,
    distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
    distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? true,
    distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
    distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
    distTerminalAgentEnabled: opsSettings.distTerminalAgentEnabled ?? false,
    allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
    copilotEnabled: opsSettings.copilotEnabled ?? true,
    copilotDefaultModelId: opsSettings.copilotDefaultModelId ?? null,
    copilotSmallTaskModelId:
      opsSettings.copilotSmallTaskModelId !== undefined
        ? opsSettings.copilotSmallTaskModelId
        : 'gemini-4-hydrogen',
    claudeCodeEnabled: opsSettings.claudeCodeEnabled ?? false,
    claudeCodeDefaultModelId: opsSettings.claudeCodeDefaultModelId ?? null,
    claudeCodeSmallTaskModelId: opsSettings.claudeCodeSmallTaskModelId ?? null,
    claudeCodeOpusModelId: opsSettings.claudeCodeOpusModelId ?? null,
    claudeCodeSonnetModelId: opsSettings.claudeCodeSonnetModelId ?? null,
    claudeCodeDisableNonessentialTraffic: opsSettings.claudeCodeDisableNonessentialTraffic ?? false,
    codexEnabled: opsSettings.codexEnabled ?? false,
    codexDefaultModelId: opsSettings.codexDefaultModelId ?? null,
    codexReasoningEffort: opsSettings.codexReasoningEffort ?? null,
    primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
    extensionPublisherId: resolveEffectiveExtensionPublisherId(
      opsSettings.extensionPublisherId,
      services.config,
    ),
    extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
    officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
    hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
    displayCurrency: opsSettings.displayCurrency ?? 'USD',
    exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
    billingCycleStartDay: opsSettings.billingCycleStartDay ?? 1,
    deployedPromptAuditRetentionDays: services.config.deployedPromptAuditRetentionDays,
    enabledOidcSources,
    enabledSsoSources,
    ...(includeSensitive
      ? {
          emailTransport: getEmailTransport(),
          scimBaseUrl: resolveScimBaseUrl(opsSettings, services.config),
        }
      : {}),
    iapProtected: services.config.trustIapHeaders,
    modelGardenMaasOnly: services.config.modelGardenMaasOnly,
    canEnableModelGardenModels:
      services.config.enableModelGardenManagement && Boolean(resolvedGcpProjectId),
  };
}

const MTLS_DEFAULT_PATHS: Record<
  WorkstationOs,
  { certPath: string; keyPath: string; caCertPath: string }
> = {
  macos: {
    certPath: '/Library/Application Support/Antigravity/certs/client.pem',
    keyPath: '/Library/Application Support/Antigravity/certs/client.key',
    caCertPath: '/Library/Application Support/Antigravity/certs/corp-ca.pem',
  },
  linux: {
    certPath: '/etc/antigravity/certs/client.pem',
    keyPath: '/etc/antigravity/certs/client.key',
    caCertPath: '/etc/antigravity/certs/corp-ca.pem',
  },
  windows: {
    certPath: 'C:\\ProgramData\\Antigravity\\certs\\client.pem',
    keyPath: 'C:\\ProgramData\\Antigravity\\certs\\client.key',
    caCertPath: 'C:\\ProgramData\\Antigravity\\certs\\corp-ca.pem',
  },
};

export function mapMdmProvider(
  provider: ModelCatalogEntry['provider'],
): 'google' | 'anthropic' | 'openai' {
  // Antigravity MDM admin_settings.schema.json accepts 'google' | 'openai' | 'anthropic'
  switch (provider) {
    case 'google':
      return 'google';
    case 'anthropic':
      return 'anthropic';
    case 'openai':
    case 'xai':
    case 'meta':
    case 'mistral':
    case 'deepseek':
    case 'azure_openai':
    case 'custom_openai':
    case 'qwen':
    case 'aws_bedrock':
    case 'groq':
    case 'together':
    case 'openrouter':
    case 'ai21':
    case 'zai':
    case 'writer':
    case 'moonshot':
    case 'minimax':
    case 'vertex_partner':
      return 'openai';
  }
}

/**
 * Whether the gateway's own Model Armor checks worked. Null when nothing was sent, or when the
 * source of these figures does not record the checks.
 */
export function didModelArmorWork(
  slo: Pick<
    ExtendedGatewaySloSummary,
    'successCount' | 'modelArmorChecksCount' | 'modelArmorFailuresCount'
  >,
): boolean | null {
  const { modelArmorChecksCount: checks, modelArmorFailuresCount: failures } = slo;
  if (checks === null || checks === undefined) return null;
  if ((failures ?? 0) > 0) return false;
  if (checks > 0) return true;
  return slo.successCount > 0 ? false : null;
}

function computePercentile(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((percentile / 100) * sorted.length)),
  );
  return Number(sorted[idx].toFixed(1));
}

function computeEffectiveAllowedModelSet(
  lists: Array<string[] | null | undefined>,
): Set<string> | null {
  let effective: Set<string> | null = null;
  for (const rawList of lists) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const normalized = new Set(
      rawList
        .map((id) => resolveModelAlias(id.trim()))
        .filter((id) => id.length > 0),
    );
    if (normalized.size === 0) continue;
    if (effective === null) {
      effective = normalized;
    } else {
      const prev: Set<string> = effective;
      const next = new Set<string>();
      for (const id of prev) {
        if (normalized.has(id)) next.add(id);
      }
      effective = next;
    }
  }
  return effective;
}

const CREDENTIAL_EXPIRY_WINDOW_DAYS = 30;

async function scanExpiringProviderCredentials(services: AppServices): Promise<{
  expiringCredentials: ExpiringCredentialAlert[];
  expiredBoundToActiveModels: ExpiringCredentialAlert[];
  expiredCount: number;
  expiringSoonCount: number;
}> {
  const [credentials, models] = await Promise.all([
    services.repo.listProviderCredentials(),
    services.repo.listModels(),
  ]);

  const activeBoundCredentialIds = new Set<string>();
  for (const m of models) {
    if (m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft' && m.credentialId) {
      activeBoundCredentialIds.add(m.credentialId);
    }
  }

  const nowMs = Date.now();
  const windowMs = CREDENTIAL_EXPIRY_WINDOW_DAYS * 86_400_000;
  const expiringCredentials: ExpiringCredentialAlert[] = [];
  const expiredBoundToActiveModels: ExpiringCredentialAlert[] = [];

  for (const cred of credentials) {
    if (cred.status === 'disabled' || !cred.expiresAt) continue;
    const isBoundToActiveModel = activeBoundCredentialIds.has(cred.credentialId);
    // When streamlined to Vertex AI Model Garden MaaS only, suppress noise from unbound/unused
    // legacy external provider credentials while still surfacing actively bound expiring keys.
    if (services.config.modelGardenMaasOnly && !isBoundToActiveModel) {
      continue;
    }
    const expMs = Date.parse(cred.expiresAt);
    if (!Number.isFinite(expMs)) continue;
    const diffMs = expMs - nowMs;
    if (diffMs > windowMs) continue;

    const expired = diffMs <= 0;
    const daysRemaining = expired ? 0 : Math.max(0, Math.ceil(diffMs / 86_400_000));
    const entry: ExpiringCredentialAlert = {
      credentialId: cred.credentialId,
      displayName: cred.name,
      provider: cred.provider,
      expiresAt: cred.expiresAt,
      expired,
      daysRemaining,
    };
    expiringCredentials.push(entry);
    if (expired && isBoundToActiveModel) {
      expiredBoundToActiveModels.push(entry);
    }
  }

  expiringCredentials.sort(
    (a, b) =>
      Number(b.expired) - Number(a.expired) ||
      a.daysRemaining - b.daysRemaining ||
      a.displayName.localeCompare(b.displayName),
  );

  const expiredCount = expiringCredentials.filter((c) => c.expired).length;
  const expiringSoonCount = expiringCredentials.length - expiredCount;

  return {
    expiringCredentials,
    expiredBoundToActiveModels,
    expiredCount,
    expiringSoonCount,
  };
}

function isRoutableCatalogModel(m: ModelCatalogEntry): boolean {
  return m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft';
}

function isStrictlyCheaperModel(
  target: Pick<ModelCatalogEntry, 'inputUsdPer1m' | 'outputUsdPer1m'>,
  source: Pick<ModelCatalogEntry, 'inputUsdPer1m' | 'outputUsdPer1m'>,
): boolean {
  return (
    target.outputUsdPer1m < source.outputUsdPer1m ||
    (target.outputUsdPer1m === source.outputUsdPer1m && target.inputUsdPer1m < source.inputUsdPer1m)
  );
}

function computeDowngradeSavingsPct(
  source: Pick<ModelCatalogEntry, 'inputUsdPer1m' | 'outputUsdPer1m'>,
  target: Pick<ModelCatalogEntry, 'inputUsdPer1m' | 'outputUsdPer1m'>,
): number | null {
  const denom = source.outputUsdPer1m > 0 ? source.outputUsdPer1m : source.inputUsdPer1m;
  if (denom <= 0) return null;
  const numer = source.outputUsdPer1m > 0 ? target.outputUsdPer1m : target.inputUsdPer1m;
  const pct = ((denom - numer) / denom) * 100;
  if (!Number.isFinite(pct) || pct <= 0) return null;
  return Number(Math.min(100, Math.max(0, pct)).toFixed(1));
}

async function buildModelRoutingRulesResponse(
  services: AppServices,
): Promise<ModelRoutingRulesResponse> {
  const [opsSettings, allModels, orgs] = await Promise.all([
    services.repo.getOpsSettings(),
    services.repo.listModels(),
    services.repo.listOrganizations(),
  ]);
  const orgPolicy = orgs[0] ? await services.repo.getBudgetPolicy('org', orgs[0].orgId) : null;
  const downgradeThresholdPct =
    orgPolicy?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;

  const activeModels = allModels.filter(isRoutableCatalogModel);
  const routableById = new Map<string, ModelCatalogEntry>();
  for (const m of activeModels) {
    routableById.set(m.modelId, m);
    routableById.set(resolveModelAlias(m.modelId), m);
  }

  const defaultDowngradeModelId = opsSettings.defaultDowngradeModelId ?? null;
  const defaultFallbackModelIds = (opsSettings.defaultFallbackModelIds ?? []).filter((id) =>
    routableById.has(id) || routableById.has(resolveModelAlias(id)),
  );

  const items: ModelRoutingRuleItem[] = activeModels.map((m) => {
    const rawTarget = m.downgradeTargetModelId?.trim() || null;
    const explicitFallbacks = Array.isArray(m.fallbackModelIds)
      ? m.fallbackModelIds.filter((id) => id !== m.modelId)
      : [];

    let effectiveDowngradeModelId: string | null = null;
    let effectiveDowngradeSource: ModelRoutingRuleItem['effectiveDowngradeSource'] = 'global';

    if (rawTarget === NO_DOWNGRADE_SENTINEL) {
      effectiveDowngradeModelId = null;
      effectiveDowngradeSource = 'never';
    } else if (rawTarget) {
      const targetEntry =
        routableById.get(rawTarget) ?? routableById.get(resolveModelAlias(rawTarget)) ?? null;
      if (!targetEntry || targetEntry.modelId === m.modelId) {
        effectiveDowngradeModelId = null;
        effectiveDowngradeSource = 'custom';
      } else if (!isStrictlyCheaperModel(targetEntry, m)) {
        effectiveDowngradeModelId = null;
        effectiveDowngradeSource = 'economy_floor';
      } else {
        effectiveDowngradeModelId = targetEntry.modelId;
        effectiveDowngradeSource = 'custom';
      }
    } else if (!opsSettings.autoDowngradeEnabled) {
      effectiveDowngradeModelId = null;
      effectiveDowngradeSource = 'global';
    } else {
      const globalTarget = defaultDowngradeModelId
        ? (routableById.get(defaultDowngradeModelId) ??
          routableById.get(resolveModelAlias(defaultDowngradeModelId)) ??
          null)
        : pickCheapestEconomyModel(activeModels, m);
      if (
        !globalTarget ||
        globalTarget.modelId === m.modelId ||
        !isStrictlyCheaperModel(globalTarget, m)
      ) {
        effectiveDowngradeModelId = null;
        effectiveDowngradeSource = 'economy_floor';
      } else {
        effectiveDowngradeModelId = globalTarget.modelId;
        effectiveDowngradeSource = 'global';
      }
    }

    const effectiveTargetEntry = effectiveDowngradeModelId
      ? (routableById.get(effectiveDowngradeModelId) ?? null)
      : null;
    const downgradeSavingsPct =
      effectiveTargetEntry ? computeDowngradeSavingsPct(m, effectiveTargetEntry) : null;

    const effectiveFallbackModelIds =
      explicitFallbacks.length > 0
        ? explicitFallbacks
        : defaultFallbackModelIds.filter((id) => id !== m.modelId);

    return {
      modelId: m.modelId,
      downgradeTargetModelId: rawTarget,
      fallbackModelIds: explicitFallbacks,
      displayName: m.displayName,
      provider: m.provider,
      tier: m.tier,
      enabled: m.enabled,
      inputUsdPer1m: m.inputUsdPer1m,
      outputUsdPer1m: m.outputUsdPer1m,
      effectiveDowngradeModelId,
      effectiveDowngradeSource,
      effectiveFallbackModelIds,
      downgradeSavingsPct,
    };
  });

  return {
    autoDowngradeEnabled: opsSettings.autoDowngradeEnabled,
    defaultDowngradeModelId,
    defaultFallbackModelIds,
    downgradeThresholdPct,
    items,
    updatedAt: opsSettings.updatedAt,
  };
}

export function registerModelAndOpsRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Model Garden Catalog, Onboarding Pre-Flight Gate & Pricing CRUD
  // -------------------------------------------------------------------------

  app.get('/api/v1/models', async (req) => {
    const authUser = getAuthenticatedUser(req);
    const [allModels, detailedModels, served] = await Promise.all([
      services.repo.listModels(),
      services.litellmClient.isRemote
        ? services.litellmClient.listDetailedModels().catch(() => null)
        : Promise.resolve(null),
      services.litellmClient.isRemote
        ? services.litellmClient.readServedModels().catch(() => null)
        : Promise.resolve(null),
    ]);
    const servedSet = served?.ids ?? null;

    const gatewayReachable =
      services.litellmClient.isRemote && (detailedModels !== null || servedSet !== null);

    let enrichedModels: ModelCatalogEntry[] = allModels.map((m) => ({
      ...enrichModelWithGatewaySync(m, detailedModels, servedSet, gatewayReachable),
      detectedLimits: findDetectedLimits(served, m.modelId),
    }));

    if (authUser?.role === 'developer') {
      const [orgPolicy, buPolicy, teamPolicy, userPolicy] = await Promise.all([
        services.repo.getBudgetPolicy('org', authUser.orgId),
        services.repo.getBudgetPolicy('bu', authUser.buId),
        services.repo.getBudgetPolicy('team', authUser.teamId),
        services.repo.getBudgetPolicy('user', authUser.userId),
      ]);
      const effectiveAllowed = computeEffectiveAllowedModelSet([
        orgPolicy?.allowedModelIds,
        buPolicy?.allowedModelIds,
        teamPolicy?.allowedModelIds,
        userPolicy?.allowedModelIds,
      ]);
      enrichedModels = enrichedModels.filter((m) =>
        isModelVisibleToUser(m, {
          teamId: authUser.teamId,
          allowedModelIds: effectiveAllowed,
        }),
      );
    }

    const isAdmin =
      !authUser || authUser.role === 'org_admin' || authUser.role === 'bu_admin';

    return {
      models: isAdmin
        ? enrichedModels
        : enrichedModels.map((m) => stripInternalRoutingFieldsForNonAdmin(m)),
    };
  });

  app.get('/api/v1/models/routing-rules', async () => {
    return buildModelRoutingRulesResponse(services);
  });

  app.put('/api/v1/models/routing-rules', async (req, reply) => {
    const input = parseOrReply(UpdateModelRoutingRulesSchema, req.body, reply);
    if (!input) return;

    const [allModels, beforeOps, orgs] = await Promise.all([
      services.repo.listModels(),
      services.repo.getOpsSettings(),
      services.repo.listOrganizations(),
    ]);
    const modelById = new Map<string, ModelCatalogEntry>();
    for (const m of allModels) {
      modelById.set(m.modelId, m);
      modelById.set(resolveModelAlias(m.modelId), m);
    }

    const lookupModel = (id: string): ModelCatalogEntry | null =>
      modelById.get(id) ?? modelById.get(resolveModelAlias(id)) ?? null;

    let resolvedDefaultDowngradeId: string | null | undefined = input.defaultDowngradeModelId;
    if (input.defaultDowngradeModelId !== undefined && input.defaultDowngradeModelId !== null) {
      const target = lookupModel(input.defaultDowngradeModelId);
      if (!target || !isRoutableCatalogModel(target)) {
        return reply.code(400).send({
          error: `Default downgrade target '${input.defaultDowngradeModelId}' does not exist or is not an enabled active model.`,
          code: 'INVALID_ROUTING_TARGET',
        });
      }
      resolvedDefaultDowngradeId = target.modelId;
    }

    let resolvedDefaultFallbacks: string[] | undefined = input.defaultFallbackModelIds;
    if (input.defaultFallbackModelIds !== undefined) {
      const normalized: string[] = [];
      for (const rawId of input.defaultFallbackModelIds) {
        const target = lookupModel(rawId);
        if (!target || !isRoutableCatalogModel(target)) {
          return reply.code(400).send({
            error: `Default failover target '${rawId}' does not exist or is not an enabled active model.`,
            code: 'INVALID_ROUTING_TARGET',
          });
        }
        if (!normalized.includes(target.modelId)) {
          normalized.push(target.modelId);
        }
      }
      resolvedDefaultFallbacks = normalized;
    }

    const validatedOverrides: Array<{
      model: ModelCatalogEntry;
      downgradeTargetModelId?: string | null;
      fallbackModelIds?: string[];
    }> = [];

    if (input.overrides !== undefined) {
      for (const ov of input.overrides) {
        const model = lookupModel(ov.modelId);
        if (!model) {
          return reply.code(404).send({
            error: `Model '${ov.modelId}' not found`,
            code: 'MODEL_NOT_FOUND',
          });
        }
        let nextDowngradeTarget: string | null | undefined = ov.downgradeTargetModelId;
        if (
          ov.downgradeTargetModelId !== undefined &&
          ov.downgradeTargetModelId !== null &&
          ov.downgradeTargetModelId !== NO_DOWNGRADE_SENTINEL
        ) {
          const target = lookupModel(ov.downgradeTargetModelId);
          if (!target || !isRoutableCatalogModel(target)) {
            return reply.code(400).send({
              error: `Downgrade target '${ov.downgradeTargetModelId}' for '${model.modelId}' does not exist or is not an enabled active model.`,
              code: 'INVALID_ROUTING_TARGET',
            });
          }
          if (target.modelId === model.modelId) {
            return reply.code(400).send({
              error: `Model '${model.modelId}' cannot downgrade to itself.`,
              code: 'INVALID_ROUTING_TARGET',
            });
          }
          nextDowngradeTarget = target.modelId;
        }

        let nextFallbacks: string[] | undefined = ov.fallbackModelIds;
        if (ov.fallbackModelIds !== undefined) {
          const normalized: string[] = [];
          for (const rawId of ov.fallbackModelIds) {
            const target = lookupModel(rawId);
            if (!target || !isRoutableCatalogModel(target)) {
              return reply.code(400).send({
                error: `Failover target '${rawId}' for '${model.modelId}' does not exist or is not an enabled active model.`,
                code: 'INVALID_ROUTING_TARGET',
              });
            }
            if (target.modelId !== model.modelId && !normalized.includes(target.modelId)) {
              normalized.push(target.modelId);
            }
          }
          nextFallbacks = normalized;
        }

        validatedOverrides.push({
          model,
          ...(nextDowngradeTarget !== undefined
            ? { downgradeTargetModelId: nextDowngradeTarget }
            : {}),
          ...(nextFallbacks !== undefined ? { fallbackModelIds: nextFallbacks } : {}),
        });
      }
    }

    const org = orgs[0] ?? null;
    const orgPolicy = org ? await services.repo.getBudgetPolicy('org', org.orgId) : null;
    if (
      input.downgradeThresholdPct !== undefined &&
      orgPolicy &&
      input.downgradeThresholdPct > orgPolicy.hardStopPct
    ) {
      return reply.code(400).send({
        error: `downgradeThresholdPct (${input.downgradeThresholdPct}) cannot exceed hardStopPct (${orgPolicy.hardStopPct}).`,
        code: 'VALIDATION_ERROR',
      });
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const { updatedOps, updatedOrgPolicy, updatedModels } = await services.repo.withTransaction(
      async () => {
        const shouldUpdateOps =
          input.autoDowngradeEnabled !== undefined ||
          resolvedDefaultDowngradeId !== undefined ||
          resolvedDefaultFallbacks !== undefined;
        const nextOps = shouldUpdateOps
          ? await services.repo.upsertOpsSettings({
              ...(input.autoDowngradeEnabled !== undefined
                ? { autoDowngradeEnabled: input.autoDowngradeEnabled }
                : {}),
              ...(resolvedDefaultDowngradeId !== undefined
                ? { defaultDowngradeModelId: resolvedDefaultDowngradeId }
                : {}),
              ...(resolvedDefaultFallbacks !== undefined
                ? { defaultFallbackModelIds: resolvedDefaultFallbacks }
                : {}),
              updatedBy: actorEmail,
            })
          : beforeOps;

        let nextOrgPolicy = null;
        if (input.downgradeThresholdPct !== undefined && orgPolicy) {
          const nextDowngrade = input.downgradeThresholdPct;
          const nextAlert2 = Math.min(orgPolicy.alertPct2, nextDowngrade);
          const nextAlert1 = Math.min(orgPolicy.alertPct1, nextAlert2);
          nextOrgPolicy = await services.repo.upsertBudgetPolicy('org', orgPolicy.scopeId, {
            monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
            monthlyUncapped: orgPolicy.monthlyUncapped,
            alertPct1: nextAlert1,
            alertPct2: nextAlert2,
            downgradePct: nextDowngrade,
            hardStopPct: orgPolicy.hardStopPct,
            updatedBy: actorEmail,
          });
        }

        const savedModels: ModelCatalogEntry[] = [];
        for (const ov of validatedOverrides) {
          if (ov.downgradeTargetModelId === undefined && ov.fallbackModelIds === undefined) {
            continue;
          }
          const saved = await services.repo.updateModel(ov.model.modelId, {
            ...(ov.downgradeTargetModelId !== undefined
              ? { downgradeTargetModelId: ov.downgradeTargetModelId }
              : {}),
            ...(ov.fallbackModelIds !== undefined
              ? { fallbackModelIds: ov.fallbackModelIds }
              : {}),
          });
          if (saved) savedModels.push(saved);
        }

        return {
          updatedOps: nextOps,
          updatedOrgPolicy: nextOrgPolicy,
          updatedModels: savedModels,
        };
      },
    );

    await services.budgetEngine.syncOpsSettingsToRedis(updatedOps);
    if (updatedOrgPolicy) {
      await services.budgetEngine.syncPolicyToRedis(updatedOrgPolicy);
    }
    await Promise.all(
      updatedModels.map((m) => services.budgetEngine.syncModelToRedis(m)),
    );

    await recordAdminAudit(services, req, {
      action: 'model.routing_rules_update',
      targetType: 'ops_settings',
      targetId: 'routing_rules',
      summary: `Updated model routing rules (autoDowngrade=${updatedOps.autoDowngradeEnabled}, defaultDowngrade=${updatedOps.defaultDowngradeModelId ?? 'auto'}, globalFallbacks=${(updatedOps.defaultFallbackModelIds ?? []).length}, modelOverrides=${updatedModels.length})`,
      before: {
        autoDowngradeEnabled: beforeOps.autoDowngradeEnabled,
        defaultDowngradeModelId: beforeOps.defaultDowngradeModelId ?? null,
        defaultFallbackModelIds: beforeOps.defaultFallbackModelIds ?? [],
      },
      after: {
        autoDowngradeEnabled: updatedOps.autoDowngradeEnabled,
        defaultDowngradeModelId: updatedOps.defaultDowngradeModelId ?? null,
        defaultFallbackModelIds: updatedOps.defaultFallbackModelIds ?? [],
        overrideModelIds: updatedModels.map((m) => m.modelId),
      },
    });

    return buildModelRoutingRulesResponse(services);
  });

  app.get('/api/v1/models/onboarding-readiness', async () => {
    const [readiness, credScan] = await Promise.all([
      checkModelOnboardingReadiness(services),
      scanExpiringProviderCredentials(services),
    ]);

    if (credScan.expiringCredentials.length === 0) {
      return {
        ...readiness,
        expiringCredentials: [],
      };
    }

    const activeExpiredNames = credScan.expiredBoundToActiveModels
      .map((c) => `${c.displayName} (${c.provider})`)
      .join(', ');
    const expiringNames = credScan.expiringCredentials
      .map((c) =>
        c.expired
          ? `${c.displayName} (expired)`
          : `${c.displayName} (${c.daysRemaining}d remaining)`,
      )
      .join(', ');

    const checks = readiness.checks.map((check) => {
      if (check.id !== 'credential_vault') return check;
      if (credScan.expiredBoundToActiveModels.length > 0) {
        const expCount = credScan.expiredBoundToActiveModels.length;
        return {
          ...check,
          severity: 'warning' as const,
          status: 'warn' as const,
          detail: `${check.detail} ${expCount} expired ${expCount === 1 ? 'credential' : 'credentials'} bound to active models: ${activeExpiredNames}.`,
          remediation:
            'Rotate expired provider credentials immediately in Models -> Provider keys.',
        };
      }
      const totalExp = credScan.expiringCredentials.length;
      return {
        ...check,
        severity: 'warning' as const,
        status: 'warn' as const,
        detail: `${check.detail} ${totalExp} provider ${totalExp === 1 ? 'credential' : 'credentials'} expired or expiring within ${CREDENTIAL_EXPIRY_WINDOW_DAYS} days: ${expiringNames}.`,
        remediation:
          'Plan rotation for expiring provider credentials in Models -> Provider keys.',
      };
    });

    const overallStatus =
      readiness.overallStatus === 'blocked' ? 'blocked' : 'degraded';

    return {
      ...readiness,
      overallStatus,
      readyToOnboard: overallStatus !== 'blocked',
      checks,
      expiringCredentials: credScan.expiringCredentials,
    };
  });

  app.get<{
    Querystring: {
      projectId?: string;
      location?: string;
      publisher?: string;
      includeNonChat?: string;
      refresh?: string;
    };
  }>('/api/v1/models/discover-model-garden', async (req, reply) => {
    const projectId = req.query?.projectId?.trim() || undefined;
    if (!assertPinnedGcpProjectId(services, projectId, reply)) return;
    const location = req.query?.location?.trim() || undefined;
    const rawPublisher = req.query?.publisher?.trim().toLowerCase() || '';
    const rawIncludeNonChat = req.query?.includeNonChat?.trim().toLowerCase() || '';
    const includeNonChat = rawIncludeNonChat === 'true' || rawIncludeNonChat === '1';
    const rawRefresh = req.query?.refresh?.trim().toLowerCase() || '';
    const refresh = rawRefresh === 'true' || rawRefresh === '1';

    const result = await discoverModelGardenCatalog(services, {
      projectId,
      location,
      includeNonChat,
      refresh,
    });

    if (rawPublisher && rawPublisher !== 'all') {
      const normalizedPub = mapPublisherToModelProvider(rawPublisher);
      return {
        ...result,
        presets: result.presets.filter(
          (p) =>
            (p.publisher ?? '').toLowerCase() === rawPublisher ||
            p.provider.toLowerCase() === rawPublisher ||
            (normalizedPub !== 'vertex_partner' && p.provider.toLowerCase() === normalizedPub) ||
            p.upstreamModelId.toLowerCase().includes(`/${rawPublisher}/`),
        ),
      };
    }

    return result;
  });

  app.get('/api/v1/models/model-garden/status', async (req, reply) => {
    const query = parseOrReply(ModelGardenModelStatusQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    if (!assertPinnedGcpProjectId(services, query.projectId, reply)) return;
    const status: ModelGardenModelStatusResponse = await checkModelGardenModelStatus(
      services,
      query,
    );
    return status;
  });

  app.post('/api/v1/models/model-garden/enable', async (req, reply) => {
    const input = parseOrReply(EnableModelGardenModelInputSchema, req.body ?? {}, reply);
    if (!input) return;
    if (!assertPinnedGcpProjectId(services, input.projectId, reply)) return;

    if (input.enableDataSharingProvider && input.confirmDataSharingConsent !== true) {
      return reply.code(400).send({
        error:
          'Administrator consent confirmation is required before enabling publisher data sharing.',
        code: 'DATA_SHARING_CONSENT_REQUIRED',
      });
    }

    const result: EnableModelGardenModelResponse = await enableModelGardenModel(services, input);

    await recordAdminAudit(services, req, {
      action: 'model.garden_enable',
      targetType: 'model_garden',
      targetId: `${input.publisher}/${input.modelSlug}`,
      summary: `Model Garden enablement for '${input.publisher}/${input.modelSlug}' (${input.location}): status=${result.status}`,
      after: {
        publisher: input.publisher,
        modelSlug: input.modelSlug,
        location: input.location,
        projectId: input.projectId ?? resolveDeploymentGcpProjectId(services),
        partnerServiceName: input.partnerServiceName ?? null,
        acceptEula: Boolean(input.acceptEula),
        enablePartnerService: Boolean(input.enablePartnerService),
        enableDataSharingProvider: input.enableDataSharingProvider ?? null,
        confirmDataSharingConsent: Boolean(input.confirmDataSharingConsent),
        ok: result.ok,
        status: result.status,
        steps: result.steps,
      },
    });

    return result;
  });

  app.post('/api/v1/models/model-garden/quick-activate', async (req, reply) => {
    const input = parseOrReply(QuickActivateModelGardenInputSchema, req.body ?? {}, reply);
    if (!input) return;
    if (!assertPinnedGcpProjectId(services, input.projectId, reply)) return;

    const publisher = input.publisher.trim().toLowerCase();
    const modelSlug = input.modelSlug.trim();
    const rawCanonicalId = (input.modelId ?? modelSlug).trim().toLowerCase();
    const canonicalModelId =
      rawCanonicalId.length > 64
        ? rawCanonicalId.slice(0, 64).replace(/[._-]+$/, '') || rawCanonicalId.slice(0, 64)
        : rawCanonicalId;
    const provider = mapPublisherToModelProvider(publisher);
    const wireProtocol =
      publisher === 'google' ? 'genai' : publisher === 'anthropic' ? 'anthropic' : 'openai';
    const upstreamModelId =
      publisher === 'google' || publisher === 'anthropic'
        ? `vertex_ai/${modelSlug}`
        : `vertex_ai/${publisher}/${modelSlug}`;

    const lifecycleStatus = input.lifecycleStatus ?? 'active';
    const pilotTeamIds = lifecycleStatus === 'pilot' ? (input.pilotTeamIds ?? []) : [];
    if (lifecycleStatus === 'pilot' && pilotTeamIds.length === 0) {
      return reply.code(400).send({
        error: 'Select at least one pilot team before activating a pilot model.',
        code: 'PILOT_TEAMS_REQUIRED',
      });
    }

    const [opsSettings, existingModel, discovery] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getModel(canonicalModelId),
      discoverModelGardenCatalog(services, {
        projectId: input.projectId,
        location: input.location,
      }).catch(() => null),
    ]);

    if (
      existingModel &&
      (existingModel.deploymentBackend ?? 'vertex_model_garden_maas') !== 'vertex_model_garden_maas'
    ) {
      return reply.code(409).send({
        error: `Model '${canonicalModelId}' already exists with backend '${existingModel.deploymentBackend}'. Choose a custom modelId alias to activate this Model Garden model alongside it.`,
        code: 'MODEL_EXISTS',
      });
    }

    const targetResourceName = `publishers/${publisher}/models/${modelSlug.toLowerCase()}`;
    const matchedPreset = discovery?.presets.find(
      (p) =>
        p.resourceName?.toLowerCase() === targetResourceName ||
        (p.publisher?.toLowerCase() === publisher &&
          p.modelId.toLowerCase() === modelSlug.toLowerCase()) ||
        p.modelId.toLowerCase() === canonicalModelId,
    );

    const effectiveProjectId =
      input.projectId ?? existingModel?.vertexProject ?? resolveDeploymentGcpProjectId(services);
    const consoleEnableUrl =
      matchedPreset?.consoleEnableUrl ??
      buildModelGardenConsoleUrl(publisher, modelSlug, effectiveProjectId);
    const discoveredSupportedLocations = Array.from(
      new Set(
        (matchedPreset?.supportedLocations ?? [])
          .map((loc) => loc.trim().toLowerCase())
          .filter((loc) => loc.length > 0),
      ),
    );
    let effectiveLocation = (
      input.location ??
      matchedPreset?.defaultLocation ??
      existingModel?.vertexLocation ??
      'global'
    )
      .trim()
      .toLowerCase();
    const tier = input.tier ?? matchedPreset?.tier ?? existingModel?.tier ?? inferTierFromModelSlug(modelSlug);
    const fallbackDisplayName =
      modelSlug
        .replace(/-maas$/i, '')
        .split(/[-_]+/)
        .filter(Boolean)
        .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
        .join(' ')
        .trim() || modelSlug;
    const displayName = (
      input.displayName ??
      matchedPreset?.displayName ??
      existingModel?.displayName ??
      fallbackDisplayName
    ).slice(0, 120);

    const inputUsdPer1m =
      input.inputUsdPer1m ?? matchedPreset?.inputUsdPer1m ?? existingModel?.inputUsdPer1m ?? 2.0;
    const outputUsdPer1m =
      input.outputUsdPer1m ?? matchedPreset?.outputUsdPer1m ?? existingModel?.outputUsdPer1m ?? 10.0;
    const cachedInputUsdPer1m =
      input.cachedInputUsdPer1m ??
      matchedPreset?.cachedInputUsdPer1m ??
      existingModel?.cachedInputUsdPer1m ??
      Number((inputUsdPer1m * 0.1).toFixed(6));
    const thinkingOutputUsdPer1m =
      input.thinkingOutputUsdPer1m ??
      matchedPreset?.thinkingOutputUsdPer1m ??
      existingModel?.thinkingOutputUsdPer1m ??
      outputUsdPer1m;
    const longContextThreshold =
      matchedPreset?.longContextThreshold ?? existingModel?.longContextThreshold ?? 200_000;
    const longContextMultiplier =
      matchedPreset?.longContextMultiplier ?? existingModel?.longContextMultiplier ?? 1.0;
    const catalogModelsForDowngrade =
      input.downgradeTargetModelId === undefined && existingModel?.downgradeTargetModelId === undefined
        ? await services.repo.listModels()
        : [];
    const downgradeTargetModelId =
      input.downgradeTargetModelId !== undefined
        ? input.downgradeTargetModelId
        : existingModel?.downgradeTargetModelId !== undefined
          ? existingModel.downgradeTargetModelId
          : pickDefaultDowngradeTargetId(
              catalogModelsForDowngrade,
              { modelId: canonicalModelId, inputUsdPer1m, outputUsdPer1m },
              opsSettings.defaultDowngradeModelId ?? null,
            );

    const runQuickActivateProbe = (vertexLocation: string) =>
      runModelCandidateLiveTest(
        {
          modelId: canonicalModelId,
          displayName,
          provider,
          publisherId: publisher,
          tier,
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol,
          upstreamModelId,
          vertexProject: effectiveProjectId,
          vertexLocation,
          inputUsdPer1m,
          outputUsdPer1m,
          cachedInputUsdPer1m,
          thinkingOutputUsdPer1m,
          longContextThreshold,
          longContextMultiplier,
          lifecycleStatus,
          allowExisting: true,
        },
        services,
        req,
      );

    // Mandatory zero-bypass Through-Gateway live verification probe
    const triedLocations: string[] = [effectiveLocation];
    let probe = await runQuickActivateProbe(effectiveLocation);

    // If first probe fails with Vertex HTTP 404 (access/region unavailable) and another
    // discovered region is available in supportedLocations, automatically probe it once.
    if (!probe.canPublish) {
      const firstLiveFail = probe.checks.find(
        (c) => c.id === 'live_inference_smoke_test' && c.status === 'fail',
      );
      const firstCombined = firstLiveFail
        ? `${firstLiveFail.detail} ${firstLiveFail.rawDetail ?? ''} ${firstLiveFail.remediation ?? ''}`
        : '';
      const isRetryableVertex404 =
        Boolean(firstLiveFail) &&
        (/\bVERTEX_MODEL_ACCESS_UNAVAILABLE\b|\bVERTEX_REGION_UNSUPPORTED\b/i.test(firstCombined) ||
          (/\bHTTP\s+404\b/i.test(firstLiveFail?.detail ?? '') &&
            /not found|does not have access|doesn't have access|not supported|unsupported|location|region/i.test(
              firstCombined,
            )));
      const alternateLocation = isRetryableVertex404
        ? discoveredSupportedLocations.find((loc) => loc !== effectiveLocation)
        : undefined;
      if (alternateLocation) {
        triedLocations.push(alternateLocation);
        const retryProbe = await runQuickActivateProbe(alternateLocation);
        probe = retryProbe;
        effectiveLocation = alternateLocation;
      }
    }

    if (!probe.canPublish) {
      if (triedLocations.length > 1) {
        probe = {
          ...probe,
          checks: probe.checks.map((check) => {
            if (check.id !== 'live_inference_smoke_test' || check.status !== 'fail') {
              return check;
            }
            const httpMatch = /HTTP\s+(\d{3})/i.exec(check.detail);
            const codeMatch = /\(\s*HTTP\s+\d{3}\s*,\s*([A-Z0-9_]+)\s*\)/i.exec(check.detail);
            const reclassified = classifyProbeError({
              httpStatus: httpMatch ? Number(httpMatch[1]) : 404,
              errorCode: codeMatch ? codeMatch[1] : null,
              errorMessage: check.detail,
              rawErrorMessage: check.rawDetail ?? check.detail,
              gatewayRemediation: check.remediation ?? null,
              deploymentBackend: 'vertex_model_garden_maas',
              provider,
              publisher,
              triedLocations,
            });
            return {
              ...check,
              remediation: reclassified.remediation,
            };
          }),
        };
      }
      const enablementActionRequired = extractEnablementActionFromProbe(probe, {
        publisher,
        modelSlug,
        projectId: effectiveProjectId,
        partnerServiceName: matchedPreset?.partnerServiceName ?? null,
        consoleEnableUrl,
        triedLocations,
        supportedLocations: discoveredSupportedLocations,
      });
      const failedResp: QuickActivateModelGardenResponse = {
        ok: false,
        activated: false,
        probe,
        enablementActionRequired,
        triedLocations,
      };
      return failedResp;
    }

    // Register or update route on LiteLLM OSS Gateway when remote
    let nextLitellmModelId: string | null = existingModel?.litellmModelId ?? null;
    let newlyRegisteredLitellmModelId: string | null = null;
    if (services.litellmClient.isRemote) {
      const payload = buildLiteLlmPayloadFromModel(
        {
          modelId: canonicalModelId,
          provider,
          publisherId: publisher,
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol,
          upstreamModelId,
          vertexProject: effectiveProjectId,
          vertexLocation: effectiveLocation,
          enabled: true,
          lifecycleStatus,
          inputUsdPer1m,
          outputUsdPer1m,
          cachedInputUsdPer1m,
          longContextThreshold,
          longContextMultiplier,
        },
        null,
        opsSettings,
        services,
        null,
      );

      let targetId = nextLitellmModelId;
      if (!targetId) {
        const detailed = await services.litellmClient.listDetailedModels().catch(() => null);
        const matchedDb = detailed?.find(
          (d) =>
            d.isDbModel &&
            d.litellmModelId &&
            (d.modelName === canonicalModelId || resolveModelAlias(d.modelName) === canonicalModelId),
        );
        if (matchedDb?.litellmModelId) {
          targetId = matchedDb.litellmModelId;
        }
      }

      if (targetId) {
        try {
          await services.litellmClient.updateRegisteredModel(targetId, {
            model_name: payload.model_name,
            litellm_params: payload.litellm_params,
            model_info: {
              ...(payload.model_info ?? {}),
              agy_enabled: true,
            },
          });
          nextLitellmModelId = targetId;
        } catch (err) {
          if (!isLiteLlmRouteNotFoundError(err)) {
            throw err;
          }
          const registered = await services.litellmClient.registerModel({
            ...payload,
            model_info: {
              ...(payload.model_info ?? {}),
              agy_enabled: true,
            },
          });
          nextLitellmModelId = registered.litellmModelId;
          newlyRegisteredLitellmModelId = registered.litellmModelId;
        }
      } else {
        const registered = await services.litellmClient.registerModel(payload);
        nextLitellmModelId = registered.litellmModelId;
        newlyRegisteredLitellmModelId = registered.litellmModelId;
      }
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    let saved: ModelCatalogEntry | null = null;
    let pilotTeamsSynced: string[] = [];
    try {
      if (existingModel) {
        saved = await services.repo.updateModel(canonicalModelId, {
          displayName,
          provider,
          publisherId: publisher,
          tier,
          enabled: true,
          inputUsdPer1m,
          outputUsdPer1m,
          cachedInputUsdPer1m,
          thinkingOutputUsdPer1m,
          longContextThreshold,
          longContextMultiplier,
          downgradeTargetModelId,
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol,
          upstreamModelId,
          vertexProject: effectiveProjectId,
          vertexLocation: effectiveLocation,
          egressBoundary: 'in_perimeter_gcp',
          billingReconciliation: 'gcp_billing_export',
          lifecycleStatus,
          pilotTeamIds,
          litellmModelId: nextLitellmModelId,
          lastLiveTestAt: probe.testedAt,
          lastLiveTestStatus: 'passed',
          lastLiveTestLatencyMs: probe.totalLatencyMs,
          lastLiveTestError: null,
          lastLiveTestRemediation: null,
        });
      } else {
        saved = await services.repo.createModel({
          modelId: canonicalModelId,
          displayName,
          provider,
          publisherId: publisher,
          tier,
          enabled: true,
          inputUsdPer1m,
          outputUsdPer1m,
          cachedInputUsdPer1m,
          thinkingOutputUsdPer1m,
          longContextThreshold,
          longContextMultiplier,
          downgradeTargetModelId,
          deploymentBackend: 'vertex_model_garden_maas',
          wireProtocol,
          upstreamModelId,
          vertexProject: effectiveProjectId,
          vertexLocation: effectiveLocation,
          egressBoundary: 'in_perimeter_gcp',
          billingReconciliation: 'gcp_billing_export',
          lifecycleStatus,
          pilotTeamIds,
          litellmModelId: nextLitellmModelId,
          lastLiveTestAt: probe.testedAt,
          lastLiveTestStatus: 'passed',
          lastLiveTestLatencyMs: probe.totalLatencyMs,
          lastLiveTestError: null,
          lastLiveTestRemediation: null,
        });
      }

      if (!saved) {
        throw new Error(`Failed to persist activated model '${canonicalModelId}'.`);
      }

      if (lifecycleStatus === 'pilot' && pilotTeamIds.length > 0) {
        pilotTeamsSynced = await ensureModelInPilotTeamAllowlists(
          services,
          saved.modelId,
          pilotTeamIds,
          actorEmail,
        );
      }

      await services.budgetEngine.syncModelToRedis(saved);
    } catch (err) {
      if (newlyRegisteredLitellmModelId && services.litellmClient.isRemote) {
        await services.litellmClient
          .deleteRegisteredModel(newlyRegisteredLitellmModelId)
          .catch(() => {});
      }
      throw err;
    }

    if (services.litellmClient.isRemote) {
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
    }
    clearModelGardenDiscoveryCache();

    await recordAdminAudit(services, req, {
      action: 'model.quick_activate',
      targetType: 'model',
      targetId: saved.modelId,
      summary:
        `Quick-activated Model Garden MaaS model '${saved.modelId}' (${publisher}/${modelSlug}, ${effectiveLocation}, lifecycle=${lifecycleStatus})` +
        (pilotTeamsSynced.length > 0 ? `; synced pilot teams: ${pilotTeamsSynced.join(', ')}` : ''),
      after: {
        ...saved,
        ...(pilotTeamsSynced.length > 0 ? { pilotTeamsSynced } : {}),
      },
    });

    const successResp: QuickActivateModelGardenResponse = {
      ok: true,
      activated: true,
      model: saved,
      probe,
      enablementActionRequired: null,
      triedLocations,
    };
    return successResp;
  });

  app.post('/api/v1/models/test-candidate', async (req, reply) => {
    const input = parseOrReply(ModelCandidateTestInputSchema, req.body, reply);
    if (!input) return;

    const rawQuery =
      req.query && typeof req.query === 'object' ? (req.query as Record<string, unknown>) : null;
    const explicitAllowExisting =
      input.allowExisting !== undefined
        ? input.allowExisting
        : rawQuery?.allowExisting !== undefined
          ? rawQuery.allowExisting === true || rawQuery.allowExisting === 'true'
          : undefined;

    let allowExisting = explicitAllowExisting ?? false;
    if (explicitAllowExisting === undefined) {
      const existing = await services.repo.getModel(input.modelId.trim().toLowerCase());
      if (existing && (existing.lifecycleStatus ?? 'active') === 'draft') {
        allowExisting = true;
      }
    }

    return runModelCandidateLiveTest({ ...input, allowExisting }, services, req);
  });

  app.post('/api/v1/models', async (req, reply) => {
    const input = parseOrReply(CreateModelCatalogInputSchema, req.body, reply);
    if (!input) return;

    const canonicalModelId = input.modelId.trim().toLowerCase();
    const defaultGcpRegion = resolveDefaultGcpRegion();

    const [opsSettings, existing, boundCredential] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getModel(canonicalModelId),
      input.credentialId
        ? services.repo.getProviderCredential(input.credentialId)
        : Promise.resolve(null),
    ]);

    if (input.credentialId && !boundCredential) {
      return reply.code(400).send({
        error: `Bound provider credential '${input.credentialId}' was not found.`,
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }
    if (boundCredential && boundCredential.status === 'disabled') {
      return reply.code(400).send({
        error: `Bound provider credential '${boundCredential.name}' is disabled.`,
        code: 'CREDENTIAL_DISABLED',
      });
    }
    if (boundCredential && isCredentialExpired(boundCredential)) {
      return reply.code(400).send({
        error: `Bound provider credential '${boundCredential.name}' has expired (${boundCredential.expiresAt}). Rotate it before binding to a model.`,
        code: 'CREDENTIAL_EXPIRED',
      });
    }

    const usesManagedVault =
      Boolean(input.inlineApiKey) || boundCredential?.storageMode === 'litellm_encrypted_vault';
    if (usesManagedVault && opsSettings.allowManagedVaultApiKeys === false) {
      return reply.code(403).send({
        error:
          'Managed vault and inline API keys are disabled by organization policy. Use Secret Manager references or keyless Google Cloud authentication instead.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (existing) {
      return reply
        .code(409)
        .send({ error: `Model '${canonicalModelId}' already exists`, code: 'MODEL_EXISTS' });
    }

    const deploymentBackend: ModelDeploymentBackend =
      input.deploymentBackend ?? 'vertex_model_garden_maas';
    const boundaries = classifyModelBoundaries(deploymentBackend, input.provider);
    const wireProtocol = input.wireProtocol ?? boundaries.defaultWireProtocol;
    const egressBoundary = boundaries.egressBoundary;
    const billingReconciliation = boundaries.billingReconciliation;
    const lifecycleStatus: ModelLifecycleStatus =
      input.lifecycleStatus ?? (input.enabled === false ? 'draft' : 'active');
    const effectiveEnabled = lifecycleStatus === 'draft' ? false : input.enabled;

    if (lifecycleStatus === 'pilot' && (!input.pilotTeamIds || input.pilotTeamIds.length === 0)) {
      return reply.code(400).send({
        error: 'Select at least one pilot team before activating a pilot model.',
        code: 'PILOT_TEAMS_REQUIRED',
      });
    }

    if (input.allowKeylessAuth && deploymentBackend !== 'openai_compatible_custom') {
      return reply.code(400).send({
        error: 'Keyless authentication is only supported for custom OpenAI-compatible endpoints.',
        code: 'INVALID_MODEL_ROUTE',
      });
    }

    const effectiveApiBase = input.apiBase ?? boundCredential?.apiBase ?? null;
    const safeApiBase = await validateModelApiBaseInput(
      effectiveApiBase,
      deploymentBackend,
      opsSettings,
      services,
    );
    if (!safeApiBase.ok) {
      return reply.code(400).send({
        error: safeApiBase.error,
        code: 'INVALID_API_BASE',
      });
    }

    if (
      deploymentBackend === 'vertex_model_garden_maas' ||
      deploymentBackend === 'vertex_dedicated_endpoint'
    ) {
      try {
        resolveEffectiveVertexLocation(
          {
            modelId: canonicalModelId,
            deploymentBackend,
            vertexLocation: input.vertexLocation ?? null,
            vertexEndpointId: input.vertexEndpointId ?? null,
          },
          defaultGcpRegion,
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid Vertex AI location.',
            input.inlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }
    }

    if (input.extraHeaders !== undefined) {
      try {
        validateAndNormalizeExtraHeaders(input.extraHeaders);
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid custom extraHeaders.',
            input.inlineApiKey,
          ),
          code: 'INVALID_EXTRA_HEADERS',
        });
      }
    }

    // HARD PRE-FLIGHT CHECK GATE: strictly enforced for ALL non-draft or enabled models (including deprecated)
    const requiresPreFlightGate = lifecycleStatus !== 'draft' || effectiveEnabled === true;

    let verifiedMeta: { testedAt: string; latencyMs: number } | null = null;
    if (requiresPreFlightGate) {
      if (!input.verificationToken) {
        return reply.code(412).send({
          error:
            'Run and pass connection verification before publishing or enabling this model.',
          code: 'PREFLIGHT_CHECK_INCOMPLETE',
        });
      }
      const expectedFingerprint = computeCandidateSpecFingerprint({
        modelId: canonicalModelId,
        provider: input.provider,
        publisherId: input.publisherId ?? null,
        deploymentBackend,
        wireProtocol,
        upstreamModelId: input.upstreamModelId ?? null,
        vertexProject: input.vertexProject ?? null,
        vertexLocation: input.vertexLocation ?? null,
        vertexEndpointId: input.vertexEndpointId ?? null,
        apiBase: input.apiBase ?? null,
        apiVersion: input.apiVersion ?? null,
        awsRegion: input.awsRegion ?? null,
        credentialId: input.credentialId ?? null,
        allowKeylessAuth: Boolean(input.allowKeylessAuth),
        extraHeaders: input.extraHeaders ?? null,
        authHeaderName: input.authHeaderName ?? null,
        authHeaderPrefix: input.authHeaderPrefix ?? null,
        inlineApiKey: input.inlineApiKey ?? null,
        boundCredential: buildCredentialSnapshot(boundCredential),
        defaultLocation: defaultGcpRegion,
      });
      const verified = verifyModelVerificationToken(
        services.sessionSecret,
        input.verificationToken,
        expectedFingerprint,
        { actorUserId: resolveVerificationActorId(req) },
      );
      if (!verified.valid) {
        return reply.code(412).send({
          error: verified.reason,
          code: verified.code,
        });
      }
      verifiedMeta = { testedAt: verified.testedAt, latencyMs: verified.latencyMs };

      if (egressBoundary === 'external_egress' && !input.complianceAcknowledged) {
        return reply.code(400).send({
          error:
            'External egress models require explicit compliance acknowledgement (prompts leave the GCP VPC perimeter and spend uses gateway estimates).',
          code: 'COMPLIANCE_ACK_REQUIRED',
        });
      }
    }

    // Dynamic LiteLLM OSS registration for verified non-draft/enabled models
    let registeredLitellmModelId: string | null = null;
    if (requiresPreFlightGate && services.litellmClient.isRemote) {
      let payload: LiteLlmRegisterModelPayload;
      try {
        payload = buildLiteLlmPayloadFromModel(
          {
            modelId: canonicalModelId,
            provider: input.provider,
            publisherId: input.publisherId ?? null,
            deploymentBackend,
            wireProtocol,
            upstreamModelId: input.upstreamModelId ?? null,
            vertexProject: input.vertexProject ?? null,
            vertexLocation: input.vertexLocation ?? null,
            vertexEndpointId: input.vertexEndpointId ?? null,
            apiBase: safeApiBase.normalized,
            apiVersion: input.apiVersion ?? boundCredential?.apiVersion ?? null,
            awsRegion: input.awsRegion ?? null,
            extraHeaders: input.extraHeaders ?? null,
            authHeaderName: input.authHeaderName ?? null,
            authHeaderPrefix: input.authHeaderPrefix ?? null,
            allowKeylessAuth: Boolean(input.allowKeylessAuth),
            enabled: effectiveEnabled,
            lifecycleStatus,
            inputUsdPer1m: input.inputUsdPer1m,
            outputUsdPer1m: input.outputUsdPer1m,
            cachedInputUsdPer1m: input.cachedInputUsdPer1m,
            longContextThreshold: input.longContextThreshold,
            longContextMultiplier: input.longContextMultiplier,
          },
          boundCredential,
          opsSettings,
          services,
          input.inlineApiKey ?? null,
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
            input.inlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }

      const registered = await services.litellmClient.registerModel(payload);
      registeredLitellmModelId = registered.litellmModelId;
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const {
      inlineApiKey: _redactedInlineApiKey,
      verificationToken: _verificationToken,
      enforcePreFlightCheck: _enforcePreFlightCheck,
      complianceAcknowledged: _complianceAcknowledged,
      ...safeModelFields
    } = input;

    let created: ModelCatalogEntry | null = null;
    let pilotTeamsSynced: string[] = [];
    const sanitizedFallbackModelIds =
      input.fallbackModelIds !== undefined
        ? input.fallbackModelIds === null
          ? null
          : Array.from(
              new Set(
                input.fallbackModelIds
                  .map((id) => id.trim())
                  .filter((id) => id.length > 0 && id !== canonicalModelId),
              ),
            )
        : undefined;
    try {
      created = await services.repo.createModel({
        ...safeModelFields,
        modelId: canonicalModelId,
        ...(sanitizedFallbackModelIds !== undefined
          ? { fallbackModelIds: sanitizedFallbackModelIds }
          : {}),
        enabled: effectiveEnabled,
        deploymentBackend,
        wireProtocol,
        egressBoundary,
        billingReconciliation,
        lifecycleStatus,
        litellmModelId: registeredLitellmModelId,
        complianceApprovedBy:
          egressBoundary === 'external_egress' && input.complianceAcknowledged ? actorEmail : null,
        complianceApprovedAt:
          egressBoundary === 'external_egress' && input.complianceAcknowledged
            ? new Date().toISOString()
            : null,
        lastLiveTestAt: verifiedMeta ? verifiedMeta.testedAt : null,
        lastLiveTestStatus: verifiedMeta ? 'passed' : null,
        lastLiveTestLatencyMs: verifiedMeta ? verifiedMeta.latencyMs : null,
        lastLiveTestError: null,
        lastLiveTestRemediation: null,
      });

      if (lifecycleStatus === 'pilot' && input.pilotTeamIds && input.pilotTeamIds.length > 0) {
        pilotTeamsSynced = await ensureModelInPilotTeamAllowlists(
          services,
          created.modelId,
          input.pilotTeamIds,
          actorEmail,
        );
      }

      await services.budgetEngine.syncModelToRedis(created);
    } catch (err) {
      if (created) {
        await services.repo.deleteModel(created.modelId).catch(() => {});
      }
      if (registeredLitellmModelId && services.litellmClient.isRemote) {
        await services.litellmClient.deleteRegisteredModel(registeredLitellmModelId).catch(() => {});
      }
      throw err;
    }

    if (requiresPreFlightGate && services.litellmClient.isRemote) {
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
    }

    await recordAdminAudit(services, req, {
      action: 'model.create',
      targetType: 'model',
      targetId: created.modelId,
      summary:
        `Added model '${created.modelId}' (${created.provider}, ${created.lifecycleStatus ?? 'active'}, ${created.deploymentBackend ?? 'vertex_model_garden_maas'}, $${created.inputUsdPer1m}/$${created.outputUsdPer1m} per 1M)` +
        (pilotTeamsSynced.length > 0
          ? `; added to pilot team ${pilotTeamsSynced.length === 1 ? 'allowlist' : 'allowlists'}: ${pilotTeamsSynced.join(', ')}`
          : ''),
      after: {
        ...created,
        ...(pilotTeamsSynced.length > 0 ? { pilotTeamsSynced } : {}),
      },
    });
    return reply.code(201).send(created);
  });

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/sync-gateway',
    async (req, reply) => {
      const model = await services.repo.getModel(req.params.modelId);
      if (!model) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      const modelLifecycle: ModelLifecycleStatus = model.lifecycleStatus ?? 'active';
      if (modelLifecycle === 'draft' || model.lastLiveTestStatus === 'failed') {
        return reply.code(412).send({
          error:
            modelLifecycle === 'draft'
              ? `Model '${model.modelId}' is in 'draft' lifecycle and cannot be synced to the Gateway until verified and promoted.`
              : `Model '${model.modelId}' failed its latest live verification test and cannot be synced to the Gateway until repaired and re-verified.`,
          code: 'MODEL_NOT_VERIFIED_FOR_SYNC',
        });
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const rawInlineApiKey =
        typeof rawBody?.inlineApiKey === 'string' && rawBody.inlineApiKey.trim().length > 0
          ? rawBody.inlineApiKey.trim()
          : null;

      if (
        rawInlineApiKey &&
        (containsEnvInterpolation(rawInlineApiKey) || /[\r\n\0]/.test(rawInlineApiKey))
      ) {
        return reply.code(400).send({
          error:
            'inlineApiKey must not contain environment variable interpolation or control characters.',
          code: 'INVALID_API_KEY',
        });
      }

      const [opsSettings, boundCredential] = await Promise.all([
        services.repo.getOpsSettings(),
        model.credentialId
          ? services.repo.getProviderCredential(model.credentialId)
          : Promise.resolve(null),
      ]);

      if (model.credentialId && !boundCredential) {
        return reply.code(400).send({
          error: `Bound provider credential '${model.credentialId}' was not found.`,
          code: 'CREDENTIAL_NOT_FOUND',
        });
      }
      if (boundCredential && boundCredential.status === 'disabled') {
        return reply.code(400).send({
          error: `Bound provider credential '${boundCredential.name}' is disabled.`,
          code: 'CREDENTIAL_DISABLED',
        });
      }
      if (boundCredential && isCredentialExpired(boundCredential)) {
        return reply.code(400).send({
          error: `Bound provider credential '${boundCredential.name}' has expired (${boundCredential.expiresAt}).`,
          code: 'CREDENTIAL_EXPIRED',
        });
      }

      const usesManagedVault =
        Boolean(rawInlineApiKey) || boundCredential?.storageMode === 'litellm_encrypted_vault';
      if (usesManagedVault && opsSettings.allowManagedVaultApiKeys === false) {
        return reply.code(403).send({
          error:
            'Managed vault and inline API keys are disabled by organization policy.',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      if (!services.litellmClient.isRemote) {
        await services.budgetEngine.syncModelToRedis(model);
        return {
          synced: false,
          model,
          litellmModelId: model.litellmModelId ?? null,
          routeSyncStatus: 'offline' as ModelRouteSyncStatus,
          message: 'Remote AI Gateway is not configured (local dev mode).',
        };
      }

      const deploymentBackend: ModelDeploymentBackend =
        model.deploymentBackend ?? 'vertex_model_garden_maas';
      const isExternalBackend =
        deploymentBackend === 'external_provider_key' ||
        deploymentBackend === 'openai_compatible_custom';

      const safeApiBase = await validateModelApiBaseInput(
        model.apiBase ?? boundCredential?.apiBase ?? null,
        deploymentBackend,
        opsSettings,
        services,
      );
      if (!safeApiBase.ok) {
        return reply.code(400).send({
          error: safeApiBase.error,
          code: 'INVALID_API_BASE',
        });
      }

      if (
        isExternalBackend &&
        boundCredential?.storageMode === 'litellm_encrypted_vault' &&
        !rawInlineApiKey &&
        !boundCredential.litellmCredentialName
      ) {
        return reply.code(400).send({
          error:
            'Drifted external models using managed vault credentials require a one-time API key to re-register unless backed by a registered gateway credential.',
          code: 'API_KEY_REQUIRED_FOR_SYNC',
        });
      }

      let payload: LiteLlmRegisterModelPayload;
      try {
        payload = buildLiteLlmPayloadFromModel(
          {
            modelId: model.modelId,
            provider: model.provider,
            publisherId: model.publisherId ?? null,
            deploymentBackend,
            wireProtocol: model.wireProtocol,
            upstreamModelId: model.upstreamModelId ?? null,
            vertexProject: model.vertexProject ?? null,
            vertexLocation: model.vertexLocation ?? null,
            vertexEndpointId: model.vertexEndpointId ?? null,
            apiBase: safeApiBase.normalized,
            apiVersion: model.apiVersion ?? boundCredential?.apiVersion ?? null,
            awsRegion: model.awsRegion ?? null,
            extraHeaders: model.extraHeaders ?? null,
            authHeaderName: model.authHeaderName ?? null,
            authHeaderPrefix: model.authHeaderPrefix ?? null,
            allowKeylessAuth: Boolean(model.allowKeylessAuth),
            enabled: model.enabled,
            lifecycleStatus: modelLifecycle,
            inputUsdPer1m: model.inputUsdPer1m,
            outputUsdPer1m: model.outputUsdPer1m,
            cachedInputUsdPer1m: model.cachedInputUsdPer1m,
            longContextThreshold: model.longContextThreshold,
            longContextMultiplier: model.longContextMultiplier,
          },
          boundCredential,
          opsSettings,
          services,
          rawInlineApiKey,
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
            rawInlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }

      const detailedModels = await services.litellmClient.listDetailedModels().catch(() => null);
      const existingDbDeployment =
        model.litellmModelId && detailedModels
          ? detailedModels.find((d) => d.litellmModelId === model.litellmModelId)
          : null;

      let resolvedLitellmModelId: string;
      let synced = true;
      if (existingDbDeployment && existingDbDeployment.litellmModelId) {
        await services.litellmClient.updateRegisteredModel(existingDbDeployment.litellmModelId, {
          model_name: payload.model_name,
          litellm_params: payload.litellm_params,
          model_info: {
            ...(payload.model_info ?? {}),
            agy_enabled: model.enabled,
          },
        });
        resolvedLitellmModelId = existingDbDeployment.litellmModelId;
      } else {
        const registered = await services.litellmClient.registerModel(payload);
        resolvedLitellmModelId = registered.litellmModelId;
        synced = registered.synced;
      }

      const updated =
        (await services.repo.updateModel(model.modelId, {
          litellmModelId: resolvedLitellmModelId,
        })) ?? model;
      await services.budgetEngine.syncModelToRedis(updated);
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});

      await recordAdminAudit(services, req, {
        action: 'model.sync_gateway',
        targetType: 'model',
        targetId: model.modelId,
        summary: `Reconciled model '${model.modelId}' into AI Gateway (litellmModelId=${resolvedLitellmModelId})`,
        before: { litellmModelId: model.litellmModelId ?? null },
        after: { litellmModelId: resolvedLitellmModelId, synced },
      });

      return {
        synced,
        model: updated,
        litellmModelId: resolvedLitellmModelId,
        routeSyncStatus: 'synced' as ModelRouteSyncStatus,
      };
    },
  );

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/promote',
    async (req, reply) => {
      const input = parseOrReply(PromoteModelLifecycleInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getModel(req.params.modelId);
      if (!before) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      const defaultGcpRegion = resolveDefaultGcpRegion();
      const [opsSettings, boundCredential] = await Promise.all([
        services.repo.getOpsSettings(),
        before.credentialId
          ? services.repo.getProviderCredential(before.credentialId)
          : Promise.resolve(null),
      ]);

      const prevLifecycle: ModelLifecycleStatus = before.lifecycleStatus ?? 'active';
      const nextLifecycle: ModelLifecycleStatus = input.lifecycleStatus;
      const deploymentBackend: ModelDeploymentBackend =
        before.deploymentBackend ?? 'vertex_model_garden_maas';
      const boundaries = classifyModelBoundaries(deploymentBackend, before.provider);
      const wireProtocol = before.wireProtocol ?? boundaries.defaultWireProtocol;
      const egressBoundary = before.egressBoundary ?? boundaries.egressBoundary;

      const nextPilotTeamIds =
        input.pilotTeamIds !== undefined
          ? input.pilotTeamIds
          : nextLifecycle === 'active' || nextLifecycle === 'draft'
            ? []
            : (before.pilotTeamIds ?? []);

      if (nextLifecycle === 'pilot' && nextPilotTeamIds.length === 0) {
        return reply.code(400).send({
          error: 'Select at least one pilot team before activating a pilot model.',
          code: 'PILOT_TEAMS_REQUIRED',
        });
      }

      if (nextLifecycle !== 'draft') {
        if (before.credentialId && !boundCredential) {
          return reply.code(400).send({
            error: `Bound provider credential '${before.credentialId}' was not found.`,
            code: 'CREDENTIAL_NOT_FOUND',
          });
        }
        if (boundCredential && boundCredential.status === 'disabled') {
          return reply.code(400).send({
            error: `Bound provider credential '${boundCredential.name}' is disabled.`,
            code: 'CREDENTIAL_DISABLED',
          });
        }
        if (boundCredential && isCredentialExpired(boundCredential)) {
          return reply.code(400).send({
            error: `Bound provider credential '${boundCredential.name}' has expired (${boundCredential.expiresAt}).`,
            code: 'CREDENTIAL_EXPIRED',
          });
        }
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const rawInlineApiKey =
        typeof rawBody?.inlineApiKey === 'string' && rawBody.inlineApiKey.trim().length > 0
          ? rawBody.inlineApiKey.trim()
          : null;
      if (
        rawInlineApiKey &&
        (containsEnvInterpolation(rawInlineApiKey) || /[\r\n\0]/.test(rawInlineApiKey))
      ) {
        return reply.code(400).send({
          error:
            'inlineApiKey must not contain environment variable interpolation or control characters.',
          code: 'INVALID_API_KEY',
        });
      }

      let isDriftedInGateway = false;
      let servedSet: Set<string> | null = null;
      if (services.litellmClient.isRemote && nextLifecycle !== 'draft') {
        const [detailedModels, served] = await Promise.all([
          services.litellmClient.listDetailedModels().catch(() => null),
          services.litellmClient.listServedModels().catch(() => null),
        ]);
        servedSet = served;
        const gatewayReachable = detailedModels !== null || served !== null;
        if (gatewayReachable) {
          const enriched = enrichModelWithGatewaySync(before, detailedModels, served, true);
          isDriftedInGateway =
            enriched.routeSyncStatus === 'drift_missing_in_gateway' ||
            enriched.routeSyncStatus === 'draft_not_routed';
        }
      }

      const isPromotingFromDraft = prevLifecycle === 'draft' && nextLifecycle !== 'draft';
      const isActivatingUnverifiedOrDrifted =
        (nextLifecycle === 'pilot' || nextLifecycle === 'active') &&
        (before.lastLiveTestStatus !== 'passed' || isDriftedInGateway);

      // Enforce Pre-Flight Verification Token on draft -> any non-draft (including deprecated),
      // on activating unverified/drifted models, or whenever a token is supplied
      let verifiedMeta: { testedAt: string; latencyMs: number } | null = null;
      if (isPromotingFromDraft || isActivatingUnverifiedOrDrifted || Boolean(input.verificationToken)) {
        if (!input.verificationToken) {
          return reply.code(412).send({
            error:
              'Run and pass connection verification before promoting or activating this model.',
            code: 'PREFLIGHT_CHECK_INCOMPLETE',
          });
        }
        const expectedFingerprint = computeCandidateSpecFingerprint({
          modelId: before.modelId,
          provider: before.provider,
          publisherId: before.publisherId ?? null,
          deploymentBackend,
          wireProtocol,
          upstreamModelId: before.upstreamModelId ?? null,
          vertexProject: before.vertexProject ?? null,
          vertexLocation: before.vertexLocation ?? null,
          vertexEndpointId: before.vertexEndpointId ?? null,
          apiBase: before.apiBase ?? null,
          apiVersion: before.apiVersion ?? null,
          awsRegion: before.awsRegion ?? null,
          credentialId: before.credentialId ?? null,
          allowKeylessAuth: Boolean(before.allowKeylessAuth),
          extraHeaders: before.extraHeaders ?? null,
          authHeaderName: before.authHeaderName ?? null,
          authHeaderPrefix: before.authHeaderPrefix ?? null,
          inlineApiKey: rawInlineApiKey,
          boundCredential: buildCredentialSnapshot(boundCredential),
          defaultLocation: defaultGcpRegion,
        });
        const verified = verifyModelVerificationToken(
          services.sessionSecret,
          input.verificationToken,
          expectedFingerprint,
          { actorUserId: resolveVerificationActorId(req) },
        );
        if (!verified.valid) {
          return reply.code(412).send({
            error: verified.reason,
            code: verified.code,
          });
        }
        verifiedMeta = { testedAt: verified.testedAt, latencyMs: verified.latencyMs };
      }

      if (
        isPromotingFromDraft &&
        egressBoundary === 'external_egress' &&
        !before.complianceApprovedAt &&
        !input.complianceAcknowledged
      ) {
        return reply.code(400).send({
          error:
            'External egress models require compliance acknowledgement before promoting from draft.',
          code: 'COMPLIANCE_ACK_REQUIRED',
        });
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin');
      const nextEnabled =
        nextLifecycle === 'draft'
          ? false
          : nextLifecycle === 'pilot' || nextLifecycle === 'active'
            ? true
            : before.enabled;
      const nextDeprecationNotice =
        input.deprecationNotice !== undefined
          ? input.deprecationNotice
          : nextLifecycle === 'active' || nextLifecycle === 'pilot' || nextLifecycle === 'draft'
            ? null
            : (before.deprecationNotice ?? null);
      const nextReplacementModelId =
        input.replacementModelId !== undefined
          ? input.replacementModelId
          : nextLifecycle === 'active' || nextLifecycle === 'pilot' || nextLifecycle === 'draft'
            ? null
            : (before.replacementModelId ?? null);

      // Handle LiteLLM route removal when demoting to draft, or registration when activating
      let nextLitellmModelId: string | null = before.litellmModelId ?? null;
      let newlyRegisteredLitellmModelId: string | null = null;

      if (nextLifecycle === 'draft') {
        if (services.litellmClient.isRemote && before.litellmModelId) {
          await services.litellmClient.deleteRegisteredModel(before.litellmModelId);
        }
        nextLitellmModelId = null;
      } else if (
        (nextLifecycle === 'pilot' || nextLifecycle === 'active' || isPromotingFromDraft) &&
        services.litellmClient.isRemote &&
        !nextLitellmModelId
      ) {
        const alreadyServed = Boolean(
          servedSet &&
            (servedSet.has(before.modelId) || servedSet.has(resolveModelAlias(before.modelId))),
        );
        if (!alreadyServed) {
          if (
            (Boolean(rawInlineApiKey) ||
              boundCredential?.storageMode === 'litellm_encrypted_vault') &&
            opsSettings.allowManagedVaultApiKeys === false
          ) {
            return reply.code(403).send({
              error:
                'Managed vault credentials are disabled by organization policy.',
              code: 'MANAGED_VAULT_DISABLED',
            });
          }

          const safeApiBase = await validateModelApiBaseInput(
            before.apiBase ?? boundCredential?.apiBase ?? null,
            deploymentBackend,
            opsSettings,
            services,
          );
          if (!safeApiBase.ok) {
            return reply.code(400).send({
              error: safeApiBase.error,
              code: 'INVALID_API_BASE',
            });
          }

          let payload: LiteLlmRegisterModelPayload;
          try {
            payload = buildLiteLlmPayloadFromModel(
              {
                modelId: before.modelId,
                provider: before.provider,
                publisherId: before.publisherId ?? null,
                deploymentBackend,
                wireProtocol,
                upstreamModelId: before.upstreamModelId ?? null,
                vertexProject: before.vertexProject ?? null,
                vertexLocation: before.vertexLocation ?? null,
                vertexEndpointId: before.vertexEndpointId ?? null,
                apiBase: safeApiBase.normalized,
                apiVersion: before.apiVersion ?? boundCredential?.apiVersion ?? null,
                awsRegion: before.awsRegion ?? null,
                extraHeaders: before.extraHeaders ?? null,
                authHeaderName: before.authHeaderName ?? null,
                authHeaderPrefix: before.authHeaderPrefix ?? null,
                allowKeylessAuth: Boolean(before.allowKeylessAuth),
                enabled: nextEnabled,
                lifecycleStatus: nextLifecycle,
                inputUsdPer1m: before.inputUsdPer1m,
                outputUsdPer1m: before.outputUsdPer1m,
                cachedInputUsdPer1m: before.cachedInputUsdPer1m,
                longContextThreshold: before.longContextThreshold,
                longContextMultiplier: before.longContextMultiplier,
              },
              boundCredential,
              opsSettings,
              services,
              rawInlineApiKey,
            );
          } catch (err) {
            return reply.code(400).send({
              error: sanitizeRouteError(
                err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
                rawInlineApiKey,
              ),
              code: 'INVALID_MODEL_ROUTE',
            });
          }

          const registered = await services.litellmClient.registerModel(payload);
          nextLitellmModelId = registered.litellmModelId;
          newlyRegisteredLitellmModelId = registered.litellmModelId;
        }
      }

      let updated: ModelCatalogEntry | null = null;
      let pilotTeamsSynced: string[] = [];
      try {
        updated = await services.repo.updateModel(before.modelId, {
          lifecycleStatus: nextLifecycle,
          enabled: nextEnabled,
          pilotTeamIds: nextPilotTeamIds,
          deprecationNotice: nextDeprecationNotice,
          replacementModelId: nextReplacementModelId,
          litellmModelId: nextLitellmModelId,
          ...(egressBoundary === 'external_egress' &&
          input.complianceAcknowledged &&
          !before.complianceApprovedAt
            ? {
                complianceApprovedBy: actorEmail,
                complianceApprovedAt: new Date().toISOString(),
              }
            : {}),
          ...(verifiedMeta
            ? {
                lastLiveTestAt: verifiedMeta.testedAt,
                lastLiveTestStatus: 'passed' as const,
                lastLiveTestLatencyMs: verifiedMeta.latencyMs,
                lastLiveTestError: null,
                lastLiveTestRemediation: null,
              }
            : {}),
        });
        if (!updated) {
          if (newlyRegisteredLitellmModelId) {
            await services.litellmClient
              .deleteRegisteredModel(newlyRegisteredLitellmModelId)
              .catch(() => {});
          }
          return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
        }

        if (nextLifecycle === 'pilot' && nextPilotTeamIds.length > 0) {
          pilotTeamsSynced = await ensureModelInPilotTeamAllowlists(
            services,
            updated.modelId,
            nextPilotTeamIds,
            actorEmail,
          );
        }

        await services.budgetEngine.syncModelToRedis(updated);
      } catch (err) {
        if (newlyRegisteredLitellmModelId && services.litellmClient.isRemote) {
          await services.litellmClient
            .deleteRegisteredModel(newlyRegisteredLitellmModelId)
            .catch(() => {});
        }
        throw err;
      }

      if (services.litellmClient.isRemote) {
        await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
      }

      await recordAdminAudit(services, req, {
        action: 'model.promote',
        targetType: 'model',
        targetId: updated.modelId,
        summary:
          `Promoted model '${updated.modelId}' lifecycle from '${prevLifecycle}' to '${nextLifecycle}' (enabled=${updated.enabled})` +
          (pilotTeamsSynced.length > 0
            ? `; added to pilot team ${pilotTeamsSynced.length === 1 ? 'allowlist' : 'allowlists'}: ${pilotTeamsSynced.join(', ')}`
            : ''),
        before: {
          lifecycleStatus: prevLifecycle,
          enabled: before.enabled,
          pilotTeamIds: before.pilotTeamIds ?? [],
          litellmModelId: before.litellmModelId ?? null,
          deprecationNotice: before.deprecationNotice ?? null,
          replacementModelId: before.replacementModelId ?? null,
        },
        after: {
          lifecycleStatus: updated.lifecycleStatus ?? nextLifecycle,
          enabled: updated.enabled,
          pilotTeamIds: updated.pilotTeamIds ?? [],
          litellmModelId: updated.litellmModelId ?? null,
          deprecationNotice: updated.deprecationNotice ?? null,
          replacementModelId: updated.replacementModelId ?? null,
          ...(pilotTeamsSynced.length > 0 ? { pilotTeamsSynced } : {}),
        },
      });
      return updated;
    },
  );

  app.patch<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const input = parseOrReply(UpdateModelCatalogInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getModel(req.params.modelId);
    if (!before) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    // Checked before the gateway route changes, so a refused change leaves nothing behind.
    await checkModelLimits(services, input, before);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const force = String(q.force ?? 'false').toLowerCase() === 'true';
    const defaultGcpRegion = resolveDefaultGcpRegion();

    const opsSettings = await services.repo.getOpsSettings();
    const prevBackend: ModelDeploymentBackend =
      before.deploymentBackend ?? 'vertex_model_garden_maas';
    const nextProvider = input.provider ?? before.provider;
    const nextPublisherId =
      input.publisherId !== undefined ? input.publisherId : (before.publisherId ?? null);
    const nextBackend: ModelDeploymentBackend = input.deploymentBackend ?? prevBackend;
    const backendOrProviderChanged =
      (input.deploymentBackend !== undefined && input.deploymentBackend !== prevBackend) ||
      (input.provider !== undefined && input.provider !== before.provider);

    const boundaries = classifyModelBoundaries(nextBackend, nextProvider);
    const nextWireProtocol =
      input.wireProtocol ??
      (backendOrProviderChanged
        ? boundaries.defaultWireProtocol
        : (before.wireProtocol ?? boundaries.defaultWireProtocol));
    const nextEgressBoundary = backendOrProviderChanged
      ? boundaries.egressBoundary
      : (before.egressBoundary ?? boundaries.egressBoundary);
    const nextBillingReconciliation = backendOrProviderChanged
      ? boundaries.billingReconciliation
      : (before.billingReconciliation ?? boundaries.billingReconciliation);

    const prevLifecycle: ModelLifecycleStatus = before.lifecycleStatus ?? 'active';
    const nextLifecycle: ModelLifecycleStatus = input.lifecycleStatus ?? prevLifecycle;
    const isDemotingToDraft = nextLifecycle === 'draft';
    const nextEnabled = isDemotingToDraft ? false : (input.enabled ?? before.enabled);
    const nextPilotTeamIds =
      input.pilotTeamIds !== undefined
        ? input.pilotTeamIds
        : nextLifecycle === 'draft' || nextLifecycle === 'active'
          ? []
          : (before.pilotTeamIds ?? []);

    const nextCredentialId =
      input.credentialId !== undefined ? input.credentialId : (before.credentialId ?? null);
    const nextApiBase = input.apiBase !== undefined ? input.apiBase : (before.apiBase ?? null);
    const nextApiVersion =
      input.apiVersion !== undefined ? input.apiVersion : (before.apiVersion ?? null);
    const nextAwsRegion =
      input.awsRegion !== undefined ? input.awsRegion : (before.awsRegion ?? null);
    const nextUpstreamModelId =
      input.upstreamModelId !== undefined
        ? input.upstreamModelId
        : (before.upstreamModelId ?? null);
    const nextVertexProject =
      input.vertexProject !== undefined ? input.vertexProject : (before.vertexProject ?? null);
    const nextVertexLocation =
      input.vertexLocation !== undefined ? input.vertexLocation : (before.vertexLocation ?? null);
    const nextVertexEndpointId =
      input.vertexEndpointId !== undefined
        ? input.vertexEndpointId
        : (before.vertexEndpointId ?? null);
    const nextExtraHeaders =
      input.extraHeaders !== undefined ? input.extraHeaders : (before.extraHeaders ?? null);
    if (input.extraHeaders !== undefined) {
      try {
        validateAndNormalizeExtraHeaders(input.extraHeaders);
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid custom extraHeaders.',
            input.inlineApiKey,
          ),
          code: 'INVALID_EXTRA_HEADERS',
        });
      }
    }
    const nextAuthHeaderName =
      input.authHeaderName !== undefined ? input.authHeaderName : (before.authHeaderName ?? null);
    const nextAuthHeaderPrefix =
      input.authHeaderPrefix !== undefined
        ? input.authHeaderPrefix
        : (before.authHeaderPrefix ?? null);
    const nextAllowKeylessAuth =
      input.allowKeylessAuth !== undefined
        ? Boolean(input.allowKeylessAuth)
        : Boolean(before.allowKeylessAuth);

    const routingChanged = hasModelRoutingChanges(before, input);

    const boundCredential = nextCredentialId
      ? await services.repo.getProviderCredential(nextCredentialId)
      : null;

    if (nextCredentialId && !boundCredential) {
      return reply.code(400).send({
        error: `Bound provider credential '${nextCredentialId}' was not found.`,
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }
    if (
      boundCredential &&
      (input.credentialId !== undefined || routingChanged || !isDemotingToDraft || nextEnabled)
    ) {
      if (boundCredential.status === 'disabled') {
        return reply.code(400).send({
          error: `Bound provider credential '${boundCredential.name}' is disabled.`,
          code: 'CREDENTIAL_DISABLED',
        });
      }
      if (isCredentialExpired(boundCredential)) {
        return reply.code(400).send({
          error: `Bound provider credential '${boundCredential.name}' has expired (${boundCredential.expiresAt}).`,
          code: 'CREDENTIAL_EXPIRED',
        });
      }
    }

    const usesManagedVault =
      Boolean(input.inlineApiKey) || boundCredential?.storageMode === 'litellm_encrypted_vault';
    if (
      usesManagedVault &&
      opsSettings.allowManagedVaultApiKeys === false &&
      (input.credentialId !== undefined || Boolean(input.inlineApiKey) || routingChanged)
    ) {
      return reply.code(403).send({
        error:
          'Managed vault credentials are disabled by organization policy.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (nextAllowKeylessAuth && nextBackend !== 'openai_compatible_custom') {
      return reply.code(400).send({
        error: 'Keyless authentication is only supported for custom OpenAI-compatible endpoints.',
        code: 'INVALID_MODEL_ROUTE',
      });
    }

    if (nextLifecycle === 'pilot' && nextPilotTeamIds.length === 0) {
      return reply.code(400).send({
        error: 'Select at least one pilot team before activating a pilot model.',
        code: 'PILOT_TEAMS_REQUIRED',
      });
    }

    let normalizedApiBase = nextApiBase ?? boundCredential?.apiBase ?? null;
    if (
      input.apiBase !== undefined ||
      routingChanged ||
      (prevLifecycle === 'draft' && !isDemotingToDraft) ||
      (!before.enabled && nextEnabled)
    ) {
      const safeApiBase = await validateModelApiBaseInput(
        normalizedApiBase,
        nextBackend,
        opsSettings,
        services,
      );
      if (!safeApiBase.ok) {
        return reply.code(400).send({
          error: safeApiBase.error,
          code: 'INVALID_API_BASE',
        });
      }
      normalizedApiBase = safeApiBase.normalized;
    }

    if (
      (nextBackend === 'vertex_model_garden_maas' || nextBackend === 'vertex_dedicated_endpoint') &&
      (routingChanged || (prevLifecycle === 'draft' && !isDemotingToDraft))
    ) {
      try {
        resolveEffectiveVertexLocation(
          {
            modelId: before.modelId,
            deploymentBackend: nextBackend,
            vertexLocation: nextVertexLocation,
            vertexEndpointId: nextVertexEndpointId,
          },
          defaultGcpRegion,
        );
      } catch (err) {
        return reply.code(400).send({
          error: sanitizeRouteError(
            err instanceof Error ? err.message : 'Invalid Vertex AI location.',
            input.inlineApiKey,
          ),
          code: 'INVALID_MODEL_ROUTE',
        });
      }
    }

    // Guard against disabling a model that is actively configured as a 90% downgrade target
    if (!nextEnabled && before.enabled && !force) {
      const { referencingModels, referencingPoliciesCount } = await findDowngradeTargetReferences(
        services,
        req.params.modelId,
      );
      if (referencingModels.length > 0 || referencingPoliciesCount > 0) {
        return reply.code(409).send({
          error:
            `Cannot disable '${req.params.modelId}' because it is an active 90% auto-downgrade target` +
            (referencingModels.length > 0
              ? ` for ${referencingModels.length === 1 ? 'model' : 'models'}: ${referencingModels.join(', ')}`
              : ` in ${referencingPoliciesCount} budget policy downgrade ${referencingPoliciesCount === 1 ? 'map' : 'maps'}`) +
            '. Reassign fallback targets first, or confirm forced removal.',
          code: 'DOWNGRADE_TARGET_IN_USE',
          referencingModels,
          referencingPoliciesCount,
        });
      }
    }

    const isDraftToNonDraft = prevLifecycle === 'draft' && !isDemotingToDraft;
    const isReEnabling = !before.enabled && nextEnabled;

    let detailedModels: LiteLlmDetailedModelInfo[] | null = null;
    let servedSet: Set<string> | null = null;
    let isDriftedInGateway = false;
    if (
      services.litellmClient.isRemote &&
      !isDemotingToDraft &&
      (isDraftToNonDraft || isReEnabling || routingChanged)
    ) {
      [detailedModels, servedSet] = await Promise.all([
        services.litellmClient.listDetailedModels().catch(() => null),
        services.litellmClient.listServedModels().catch(() => null),
      ]);
      const gatewayReachable = detailedModels !== null || servedSet !== null;
      if (gatewayReachable) {
        const enriched = enrichModelWithGatewaySync(before, detailedModels, servedSet, true);
        isDriftedInGateway =
          enriched.routeSyncStatus === 'drift_missing_in_gateway' ||
          enriched.routeSyncStatus === 'draft_not_routed';
      }
    }

    const isEnablingUnverifiedOrDrifted =
      isReEnabling && (before.lastLiveTestStatus !== 'passed' || isDriftedInGateway);
    const isEditingRoutingOnLiveModel = routingChanged && (!isDemotingToDraft || nextEnabled);
    const requiresVerification =
      !isDemotingToDraft &&
      (isDraftToNonDraft || isEnablingUnverifiedOrDrifted || isEditingRoutingOnLiveModel);

    let verifiedMeta: { testedAt: string; latencyMs: number } | null = null;
    if (requiresVerification || Boolean(input.verificationToken)) {
      if (!input.verificationToken) {
        return reply.code(412).send({
          error:
            'Run and pass connection verification before activating a model or modifying routing or authentication on a live model.',
          code: 'PREFLIGHT_CHECK_INCOMPLETE',
        });
      }
      const expectedFingerprint = computeCandidateSpecFingerprint({
        modelId: before.modelId,
        provider: nextProvider,
        publisherId: nextPublisherId,
        deploymentBackend: nextBackend,
        wireProtocol: nextWireProtocol,
        upstreamModelId: nextUpstreamModelId,
        vertexProject: nextVertexProject,
        vertexLocation: nextVertexLocation,
        vertexEndpointId: nextVertexEndpointId,
        apiBase: nextApiBase,
        apiVersion: nextApiVersion,
        awsRegion: nextAwsRegion,
        credentialId: nextCredentialId,
        allowKeylessAuth: nextAllowKeylessAuth,
        extraHeaders: nextExtraHeaders,
        authHeaderName: nextAuthHeaderName,
        authHeaderPrefix: nextAuthHeaderPrefix,
        inlineApiKey: input.inlineApiKey ?? null,
        boundCredential: buildCredentialSnapshot(boundCredential),
        defaultLocation: defaultGcpRegion,
      });
      const verified = verifyModelVerificationToken(
        services.sessionSecret,
        input.verificationToken,
        expectedFingerprint,
        { actorUserId: resolveVerificationActorId(req) },
      );
      if (!verified.valid) {
        return reply.code(412).send({
          error: verified.reason,
          code: verified.code,
        });
      }
      verifiedMeta = { testedAt: verified.testedAt, latencyMs: verified.latencyMs };
    }

    if (
      nextEgressBoundary === 'external_egress' &&
      !isDemotingToDraft &&
      (isDraftToNonDraft || isEnablingUnverifiedOrDrifted || isEditingRoutingOnLiveModel) &&
      !before.complianceApprovedAt &&
      !input.complianceAcknowledged
    ) {
      return reply.code(400).send({
        error:
          'External egress models require explicit compliance acknowledgement before activating or modifying live routing.',
        code: 'COMPLIANCE_ACK_REQUIRED',
      });
    }

    // LiteLLM Gateway synchronization (strict — NEVER swallow /model/update or /model/new errors!)
    let nextLitellmModelId: string | null = before.litellmModelId ?? null;
    let newlyRegisteredLitellmModelId: string | null = null;

    if (isDemotingToDraft) {
      if (services.litellmClient.isRemote && before.litellmModelId) {
        try {
          await services.litellmClient.deleteRegisteredModel(before.litellmModelId);
        } catch (err) {
          return reply.code(502).send({
            error: sanitizeRouteError(
              err instanceof Error ? err.message : 'Failed to remove model route from the AI Gateway.',
              input.inlineApiKey,
            ),
            code: 'LITELLM_SYNC_FAILED',
          });
        }
      }
      nextLitellmModelId = null;
    } else if (services.litellmClient.isRemote) {
      const metadataOrPricingChanged =
        input.inputUsdPer1m !== undefined ||
        input.outputUsdPer1m !== undefined ||
        input.cachedInputUsdPer1m !== undefined ||
        input.longContextThreshold !== undefined ||
        input.longContextMultiplier !== undefined ||
        input.enabled !== undefined ||
        input.lifecycleStatus !== undefined;

      if (routingChanged || metadataOrPricingChanged || isDraftToNonDraft || isReEnabling) {
        let targetLitellmModelId: string | null = before.litellmModelId ?? null;
        if (!targetLitellmModelId) {
          if (detailedModels === null) {
            detailedModels = await services.litellmClient.listDetailedModels().catch(() => null);
          }
          const matched = findDetailedModelMatch(before, detailedModels);
          if (matched?.isDbModel && matched.litellmModelId) {
            targetLitellmModelId = matched.litellmModelId;
            nextLitellmModelId = matched.litellmModelId;
          }
        }

        const payloadSpec = {
          modelId: before.modelId,
          provider: nextProvider,
          publisherId: nextPublisherId,
          deploymentBackend: nextBackend,
          wireProtocol: nextWireProtocol,
          upstreamModelId: nextUpstreamModelId,
          vertexProject: nextVertexProject,
          vertexLocation: nextVertexLocation,
          vertexEndpointId: nextVertexEndpointId,
          apiBase: normalizedApiBase,
          apiVersion: nextApiVersion ?? boundCredential?.apiVersion ?? null,
          awsRegion: nextAwsRegion,
          extraHeaders: nextExtraHeaders,
          authHeaderName: nextAuthHeaderName,
          authHeaderPrefix: nextAuthHeaderPrefix,
          allowKeylessAuth: nextAllowKeylessAuth,
          enabled: nextEnabled,
          lifecycleStatus: nextLifecycle,
          inputUsdPer1m: input.inputUsdPer1m ?? before.inputUsdPer1m,
          outputUsdPer1m: input.outputUsdPer1m ?? before.outputUsdPer1m,
          cachedInputUsdPer1m: input.cachedInputUsdPer1m ?? before.cachedInputUsdPer1m,
          longContextThreshold: input.longContextThreshold ?? before.longContextThreshold,
          longContextMultiplier: input.longContextMultiplier ?? before.longContextMultiplier,
        };

        if (targetLitellmModelId) {
          let payload: LiteLlmRegisterModelPayload;
          try {
            payload = buildLiteLlmPayloadFromModel(
              payloadSpec,
              boundCredential,
              opsSettings,
              services,
              input.inlineApiKey ?? null,
            );
          } catch (err) {
            return reply.code(400).send({
              error: sanitizeRouteError(
                err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
                input.inlineApiKey,
              ),
              code: 'INVALID_MODEL_ROUTE',
            });
          }

          // Preserve existing LiteLLM encrypted `api_key` on metadata/pricing-only updates by omitting `litellm_params`
          const updateBody: Record<string, unknown> =
            !routingChanged && !input.inlineApiKey
              ? {
                  model_name: payload.model_name,
                  model_info: {
                    ...(payload.model_info ?? {}),
                    agy_enabled: nextEnabled,
                  },
                }
              : {
                  model_name: payload.model_name,
                  litellm_params: payload.litellm_params,
                  model_info: {
                    ...(payload.model_info ?? {}),
                    agy_enabled: nextEnabled,
                  },
                };

          try {
            await services.litellmClient.updateRegisteredModel(targetLitellmModelId, updateBody);
          } catch (err) {
            if (isLiteLlmRouteNotFoundError(err)) {
              try {
                const registered = await services.litellmClient.registerModel({
                  ...payload,
                  model_info: {
                    ...(payload.model_info ?? {}),
                    agy_enabled: nextEnabled,
                  },
                });
                nextLitellmModelId = registered.litellmModelId;
                newlyRegisteredLitellmModelId = registered.litellmModelId;
              } catch (regErr) {
                return reply.code(502).send({
                  error: sanitizeRouteError(
                    regErr instanceof Error
                      ? regErr.message
                      : 'Failed to re-register model route with the AI Gateway.',
                    input.inlineApiKey,
                  ),
                  code: 'LITELLM_SYNC_FAILED',
                });
              }
            } else {
              return reply.code(502).send({
                error: sanitizeRouteError(
                  err instanceof Error ? err.message : 'Failed to sync model configuration with the AI Gateway.',
                  input.inlineApiKey,
                ),
                code: 'LITELLM_SYNC_FAILED',
              });
            }
          }
        } else if (isDraftToNonDraft || isReEnabling || routingChanged) {
          const alreadyServed = Boolean(
            servedSet &&
              (servedSet.has(before.modelId) || servedSet.has(resolveModelAlias(before.modelId))),
          );
          if (!alreadyServed || routingChanged) {
            let payload: LiteLlmRegisterModelPayload;
            try {
              payload = buildLiteLlmPayloadFromModel(
                payloadSpec,
                boundCredential,
                opsSettings,
                services,
                input.inlineApiKey ?? null,
              );
            } catch (err) {
              return reply.code(400).send({
                error: sanitizeRouteError(
                  err instanceof Error ? err.message : 'Invalid LiteLLM model routing parameters.',
                  input.inlineApiKey,
                ),
                code: 'INVALID_MODEL_ROUTE',
              });
            }
            try {
              const registered = await services.litellmClient.registerModel(payload);
              nextLitellmModelId = registered.litellmModelId;
              newlyRegisteredLitellmModelId = registered.litellmModelId;
            } catch (err) {
              return reply.code(502).send({
                error: sanitizeRouteError(
                  err instanceof Error ? err.message : 'Failed to register model route with the AI Gateway.',
                  input.inlineApiKey,
                ),
                code: 'LITELLM_SYNC_FAILED',
              });
            }
          }
        }
      }
    }

    const sanitizedPatchFallbackModelIds =
      input.fallbackModelIds !== undefined
        ? input.fallbackModelIds === null
          ? null
          : Array.from(
              new Set(
                input.fallbackModelIds
                  .map((id) => id.trim())
                  .filter((id) => id.length > 0 && id !== req.params.modelId),
              ),
            )
        : undefined;

    const {
      inlineApiKey: _redactedInlineApiKey,
      verificationToken: _verificationToken,
      complianceAcknowledged: _complianceAcknowledged,
      ...safePatchInput
    } = input;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const clearDraftTestFields = isDemotingToDraft && routingChanged;

    let updated: ModelCatalogEntry | null = null;
    try {
      updated = await services.repo.updateModel(req.params.modelId, {
        ...safePatchInput,
        ...(sanitizedPatchFallbackModelIds !== undefined
          ? { fallbackModelIds: sanitizedPatchFallbackModelIds }
          : {}),
        enabled: nextEnabled,
        lifecycleStatus: nextLifecycle,
        pilotTeamIds: nextPilotTeamIds,
        wireProtocol: nextWireProtocol,
        egressBoundary: nextEgressBoundary,
        billingReconciliation: nextBillingReconciliation,
        litellmModelId: nextLitellmModelId,
        ...(nextEgressBoundary === 'external_egress' &&
        input.complianceAcknowledged &&
        !before.complianceApprovedAt
          ? {
              complianceApprovedBy: actorEmail,
              complianceApprovedAt: new Date().toISOString(),
            }
          : {}),
        ...(clearDraftTestFields
          ? {
              lastLiveTestAt: null,
              lastLiveTestStatus: null,
              lastLiveTestLatencyMs: null,
              lastLiveTestError: null,
              lastLiveTestRemediation: null,
            }
          : verifiedMeta
            ? {
                lastLiveTestAt: verifiedMeta.testedAt,
                lastLiveTestStatus: 'passed' as const,
                lastLiveTestLatencyMs: verifiedMeta.latencyMs,
                lastLiveTestError: null,
                lastLiveTestRemediation: null,
              }
            : {}),
      });
      if (!updated) {
        if (newlyRegisteredLitellmModelId) {
          await services.litellmClient
            .deleteRegisteredModel(newlyRegisteredLitellmModelId)
            .catch(() => {});
        }
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }

      if (nextLifecycle === 'pilot' && nextPilotTeamIds.length > 0) {
        await ensureModelInPilotTeamAllowlists(
          services,
          updated.modelId,
          nextPilotTeamIds,
          actorEmail,
        );
      }

      await services.budgetEngine.syncModelToRedis(updated);
    } catch (err) {
      if (newlyRegisteredLitellmModelId && services.litellmClient.isRemote) {
        await services.litellmClient
          .deleteRegisteredModel(newlyRegisteredLitellmModelId)
          .catch(() => {});
      }
      throw err;
    }

    if (services.litellmClient.isRemote) {
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
    }

    await recordAdminAudit(services, req, {
      action: 'model.update',
      targetType: 'model',
      targetId: updated.modelId,
      summary: `Updated model '${updated.modelId}' (lifecycle=${updated.lifecycleStatus ?? 'active'}, enabled=${updated.enabled}, $${updated.inputUsdPer1m}/$${updated.outputUsdPer1m})`,
      before: {
        enabled: before.enabled,
        lifecycleStatus: prevLifecycle,
        inputUsdPer1m: before.inputUsdPer1m,
        outputUsdPer1m: before.outputUsdPer1m,
        cacheWriteUsdPer1m: before.cacheWriteUsdPer1m ?? null,
        cacheWriteEffectiveAt: before.cacheWriteEffectiveAt ?? null,
        downgradeTargetModelId: before.downgradeTargetModelId,
        fallbackModelIds: before.fallbackModelIds ?? null,
        effortLevels: before.effortLevels ?? null,
        contextWindowTokens: before.contextWindowTokens ?? null,
        maxOutputTokens: before.maxOutputTokens ?? null,
        supportsImages: before.supportsImages ?? null,
      },
      after: {
        enabled: updated.enabled,
        lifecycleStatus: updated.lifecycleStatus ?? nextLifecycle,
        inputUsdPer1m: updated.inputUsdPer1m,
        outputUsdPer1m: updated.outputUsdPer1m,
        cacheWriteUsdPer1m: updated.cacheWriteUsdPer1m ?? null,
        cacheWriteEffectiveAt: updated.cacheWriteEffectiveAt ?? null,
        downgradeTargetModelId: updated.downgradeTargetModelId,
        fallbackModelIds: updated.fallbackModelIds ?? null,
        effortLevels: updated.effortLevels ?? null,
        contextWindowTokens: updated.contextWindowTokens ?? null,
        maxOutputTokens: updated.maxOutputTokens ?? null,
        supportsImages: updated.supportsImages ?? null,
      },
    });
    return updated;
  });

  app.delete<{ Params: { modelId: string } }>('/api/v1/models/:modelId', async (req, reply) => {
    const before = await services.repo.getModel(req.params.modelId);
    if (!before) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const force = String(q.force ?? 'false').toLowerCase() === 'true';

    // Guard against deleting a model actively referenced as a 90% auto-downgrade target
    if (!force) {
      const { referencingModels, referencingPoliciesCount } = await findDowngradeTargetReferences(
        services,
        req.params.modelId,
      );
      if (referencingModels.length > 0 || referencingPoliciesCount > 0) {
        return reply.code(409).send({
          error:
            `Cannot delete '${req.params.modelId}' because it is an active 90% auto-downgrade target` +
            (referencingModels.length > 0
              ? ` for ${referencingModels.length === 1 ? 'model' : 'models'}: ${referencingModels.join(', ')}`
              : ` in ${referencingPoliciesCount} budget policy downgrade ${referencingPoliciesCount === 1 ? 'map' : 'maps'}`) +
            '. Reassign fallback targets first, or confirm forced removal.',
          code: 'DOWNGRADE_TARGET_IN_USE',
          referencingModels,
          referencingPoliciesCount,
        });
      }
    }

    if (before.litellmModelId) {
      await services.litellmClient.deleteRegisteredModel(before.litellmModelId);
    }

    const deleted = await services.repo.deleteModel(req.params.modelId);
    if (!deleted) {
      return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
    }

    if (before.litellmModelId) {
      await services.budgetEngine.deleteModelFromRedis(req.params.modelId);
    } else {
      // Static config.yaml model: write explicit Redis tombstone so the Gateway never fails open
      await services.budgetEngine.tombstoneDeletedModelInRedis(req.params.modelId);
    }

    if (services.litellmClient.isRemote) {
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
    }

    await recordAdminAudit(services, req, {
      action: 'model.delete',
      targetType: 'model',
      targetId: req.params.modelId,
      summary: `Deleted model '${req.params.modelId}' from catalog`,
      before,
    });
    return { deleted: true, modelId: req.params.modelId };
  });

  app.post<{ Params: { modelId: string } }>(
    '/api/v1/models/:modelId/test',
    async (req, reply) => {
      const input = parseOrReply(ModelLiveTestInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const model = await services.repo.getModel(req.params.modelId);
      if (!model) {
        return reply.code(404).send({ error: 'Model not found', code: 'NOT_FOUND' });
      }
      if (!model.enabled) {
        return reply.code(403).send({
          error: `Model '${model.modelId}' is disabled by enterprise policy.`,
          code: 'MODEL_DISABLED',
        });
      }

      const prompt = input.prompt ?? 'Reply with OK and your model name in one short sentence.';
      // Gemini 4 thinking models allocate thinkingTokens out of maxOutputTokens; default to 1024
      // so short live probes never exhaust the budget during reasoning and return empty text.
      const maxOutputTokens = input.maxOutputTokens ?? 1_024;

      // Resolve an active user from signed-in session/IAP or fall back to first active DB user
      const authUser = getAuthenticatedUser(req);
      let actorUser: User | null = null;
      if (authUser) {
        const byId = await services.repo.getUser(authUser.userId);
        if (byId && byId.status === 'active') {
          actorUser = byId;
        } else {
          const byEmail = await services.repo.getUserByEmail(authUser.email);
          if (byEmail && byEmail.status === 'active') {
            actorUser = byEmail;
          }
        }
      }
      if (!actorUser) {
        const activeUsers = await services.repo.listUsers({ status: 'active', limit: 1 });
        actorUser = activeUsers[0] ?? null;
      }
      if (!actorUser) {
        return reply.code(400).send({
          error: 'No active user available to execute live model test.',
          code: 'NO_ACTIVE_USER',
        });
      }

      // Remote Live Gateway Path: prefer zero-key Through-Gateway /agy-internal/model-probe,
      // falling back cleanly to legacy ephemeral temp-key probe only when Gateway returns 404.
      if (services.litellmClient.isRemote) {
        const [opsSettings, boundCredential] = await Promise.all([
          services.repo.getOpsSettings(),
          model.credentialId
            ? services.repo.getProviderCredential(model.credentialId)
            : Promise.resolve(null),
        ]);

        const deploymentBackend: ModelDeploymentBackend =
          model.deploymentBackend ?? 'vertex_model_garden_maas';
        const wireProtocol = model.wireProtocol ?? 'genai';

        let probePayload: LiteLlmRegisterModelPayload | null = null;
        try {
          probePayload = buildLiteLlmPayloadFromModel(
            {
              modelId: model.modelId,
              provider: model.provider,
              publisherId: model.publisherId ?? null,
              deploymentBackend,
              wireProtocol,
              upstreamModelId: model.upstreamModelId ?? null,
              vertexProject: model.vertexProject ?? null,
              vertexLocation: model.vertexLocation ?? null,
              vertexEndpointId: model.vertexEndpointId ?? null,
              apiBase: model.apiBase ?? boundCredential?.apiBase ?? null,
              apiVersion: model.apiVersion ?? boundCredential?.apiVersion ?? null,
              awsRegion: model.awsRegion ?? null,
              extraHeaders: model.extraHeaders ?? null,
              authHeaderName: model.authHeaderName ?? null,
              authHeaderPrefix: model.authHeaderPrefix ?? null,
              allowKeylessAuth: Boolean(model.allowKeylessAuth),
              enabled: model.enabled,
              lifecycleStatus: model.lifecycleStatus ?? 'active',
              inputUsdPer1m: model.inputUsdPer1m,
              outputUsdPer1m: model.outputUsdPer1m,
              cachedInputUsdPer1m: model.cachedInputUsdPer1m,
              longContextThreshold: model.longContextThreshold,
              longContextMultiplier: model.longContextMultiplier,
            },
            boundCredential,
            opsSettings,
            services,
            null,
          );
        } catch {
          probePayload = null;
        }

        if (probePayload) {
          let internalProbe: Awaited<
            ReturnType<typeof services.litellmClient.probeCandidateModel>
          > | null = null;
          try {
            internalProbe = await services.litellmClient.probeCandidateModel({
              litellmParams: probePayload.litellm_params,
              wireProtocol,
              prompt,
              maxOutputTokens,
              verifyStreaming: true,
              allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
              allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
            });
          } catch {
            internalProbe = null;
          }

          if (internalProbe && !internalProbe.routeNotFound) {
            const rawProbeErr =
              internalProbe.errorMessage ?? `Gateway probe failed (HTTP ${internalProbe.httpStatus})`;
            const cleanedProbeErr = cleanUpstreamProbeDetail(rawProbeErr) || rawProbeErr;
            const classified = !internalProbe.ok
              ? classifyProbeError({
                  httpStatus: internalProbe.httpStatus,
                  errorCode: internalProbe.errorCode,
                  errorMessage: cleanedProbeErr,
                  rawErrorMessage: rawProbeErr,
                  gatewayRemediation: internalProbe.remediation,
                  provider: model.provider,
                  publisher: model.publisherId ?? null,
                  deploymentBackend,
                  triedLocations: model.vertexLocation ? [model.vertexLocation] : undefined,
                })
              : null;
            const persistedError = internalProbe.ok
              ? null
              : sanitizeRouteError(cleanedProbeErr).slice(0, 500);
            const persistedRemediation = internalProbe.ok
              ? null
              : (classified?.remediation ?? internalProbe.remediation ?? null);

            const updatedModel = await services.repo
              .updateModel(model.modelId, {
                lastLiveTestAt: new Date().toISOString(),
                lastLiveTestStatus: internalProbe.ok ? 'passed' : 'failed',
                lastLiveTestLatencyMs: internalProbe.latencyMs,
                lastLiveTestError: persistedError,
                lastLiveTestRemediation: persistedRemediation,
              })
              .catch(() => null);
            if (updatedModel) {
              await services.budgetEngine.syncModelToRedis(updatedModel).catch(() => {});
            }
            await services.litellmClient
              .invalidateGatewayCache({ reloadRouter: false })
              .catch(() => {});

            const servedModel = resolveModelAlias(internalProbe.modelVersion || model.modelId);
            const servedCatalog = (await services.repo.getModel(servedModel)) ?? model;
            const cost = computeCostBreakdown({
              modelId: servedModel,
              inputTokens: internalProbe.usageMetadata.inputTokens,
              cachedTokens: internalProbe.usageMetadata.cachedInputTokens,
              outputTokens: internalProbe.usageMetadata.outputTokens,
              thinkingTokens: internalProbe.usageMetadata.thinkingTokens,
              pricingEntry: servedCatalog,
            });

            const response: ModelLiveTestResponse = {
              ok: internalProbe.ok,
              executionMode: 'live_gateway',
              modelId: model.modelId,
              requestedModel: model.modelId,
              servedModel,
              responseText: internalProbe.responseText,
              latencyMs: internalProbe.latencyMs,
              httpStatus: internalProbe.httpStatus,
              budgetAction: internalProbe.httpStatus === 429 ? 'BLOCK' : 'ALLOW',
              modelArmorVerdict: 'PASS',
              detectedFindings: [],
              usage: {
                inputTokens: internalProbe.usageMetadata.inputTokens,
                cachedInputTokens: internalProbe.usageMetadata.cachedInputTokens,
                outputTokens: internalProbe.usageMetadata.outputTokens,
                thinkingTokens: internalProbe.usageMetadata.thinkingTokens,
                costMicroUsd: cost.costMicroUsd,
                estimatedUsd: cost.costUsd,
                cacheSavingsUsd: cost.cacheSavingsUsd,
              },
              error: persistedError,
              errorCode: classified?.code ?? null,
              remediation: persistedRemediation,
            };
            return response;
          }
        }

        // Legacy fallback: Gateway does not expose /agy-internal/model-probe (HTTP 404)
        const tempKey = await services.litellmClient.generateKey({
          user: actorUser,
          alias: `ops-model-test-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
          authPhase: 'phase2_broker',
          durationSeconds: 300,
        });

        try {
          const liveRes = await services.litellmClient.invokeModelProbe({
            modelId: model.modelId,
            apiKey: tempKey.apiKey,
            prompt,
            maxOutputTokens,
            clientSurface: 'ops-model-test',
            wireProtocol,
          });

          const rawLegacyErr =
            liveRes.errorMessage ?? `Live model test failed (HTTP ${liveRes.httpStatus})`;
          const cleanedLegacyErr = cleanUpstreamProbeDetail(rawLegacyErr) || rawLegacyErr;
          const classified = !liveRes.ok
            ? classifyProbeError({
                httpStatus: liveRes.httpStatus,
                errorMessage: cleanedLegacyErr,
                rawErrorMessage: rawLegacyErr,
                provider: model.provider,
                publisher: model.publisherId ?? null,
                deploymentBackend,
                triedLocations: model.vertexLocation ? [model.vertexLocation] : undefined,
              })
            : null;
          const persistedError = liveRes.ok
            ? null
            : sanitizeRouteError(cleanedLegacyErr).slice(0, 500);
          const persistedRemediation = liveRes.ok ? null : (classified?.remediation ?? null);

          const updatedModel = await services.repo
            .updateModel(model.modelId, {
              lastLiveTestAt: new Date().toISOString(),
              lastLiveTestStatus: liveRes.ok ? 'passed' : 'failed',
              lastLiveTestLatencyMs: liveRes.latencyMs,
              lastLiveTestError: persistedError,
              lastLiveTestRemediation: persistedRemediation,
            })
            .catch(() => null);
          if (updatedModel) {
            await services.budgetEngine.syncModelToRedis(updatedModel).catch(() => {});
          }
          await services.litellmClient
            .invalidateGatewayCache({ reloadRouter: false })
            .catch(() => {});

          const rawServed =
            liveRes.agyHeaders['X-AGY-Served-Model'] || liveRes.modelVersion || model.modelId;
          const servedModel = resolveModelAlias(rawServed);
          const headerAction = (liveRes.agyHeaders['X-AGY-Budget-Action'] ?? '').toLowerCase();
          let budgetAction: BudgetDecision = 'ALLOW';
          if (liveRes.httpStatus === 429 || headerAction === 'blocked' || headerAction === 'block') {
            budgetAction = 'BLOCK';
          } else if (
            headerAction === 'downgraded' ||
            headerAction === 'downgrade' ||
            (liveRes.ok && servedModel !== model.modelId)
          ) {
            budgetAction = 'DOWNGRADE';
          }

          const rawVerdict = (liveRes.agyHeaders['X-AGY-Model-Armor-Verdict'] ?? '').toUpperCase();
          const modelArmorVerdict: ModelArmorVerdict =
            rawVerdict === 'BLOCKED' ||
            (liveRes.httpStatus === 400 && /model armor/i.test(liveRes.errorMessage ?? ''))
              ? 'BLOCKED'
              : rawVerdict === 'MASKED'
                ? 'MASKED'
                : 'PASS';

          const detectedFindings = liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
            ? liveRes.agyHeaders['X-AGY-Model-Armor-Findings']
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [];

          const servedCatalog = (await services.repo.getModel(servedModel)) ?? model;
          const cost = computeCostBreakdown({
            modelId: servedModel,
            inputTokens: liveRes.usageMetadata.inputTokens,
            cachedTokens: liveRes.usageMetadata.cachedInputTokens,
            outputTokens: liveRes.usageMetadata.outputTokens,
            thinkingTokens: liveRes.usageMetadata.thinkingTokens,
            pricingEntry: servedCatalog,
          });

          const response: ModelLiveTestResponse = {
            ok: liveRes.ok,
            executionMode: 'live_gateway',
            modelId: model.modelId,
            requestedModel: model.modelId,
            servedModel,
            responseText: liveRes.responseText,
            latencyMs: liveRes.latencyMs,
            httpStatus: liveRes.httpStatus,
            budgetAction,
            modelArmorVerdict,
            detectedFindings,
            usage: {
              inputTokens: liveRes.usageMetadata.inputTokens,
              cachedInputTokens: liveRes.usageMetadata.cachedInputTokens,
              outputTokens: liveRes.usageMetadata.outputTokens,
              thinkingTokens: liveRes.usageMetadata.thinkingTokens,
              costMicroUsd: cost.costMicroUsd,
              estimatedUsd: cost.costUsd,
              cacheSavingsUsd: cost.cacheSavingsUsd,
            },
            error: liveRes.errorMessage,
            errorCode: classified?.code ?? null,
            remediation: persistedRemediation,
          };
          return response;
        } finally {
          await services.litellmClient.deleteKey(tempKey.keyHash).catch((err) => {
            console.error(
              '[models/test] Failed to revoke temporary 5m virtual key:',
              err instanceof Error ? err.message : String(err),
            );
          });
        }
      }

      // Offline Local Dev / Unit Test Path (explicitly marked `local_dev`)
      const startedMs = Date.now();
      const estInputTokens = Math.max(16, Math.ceil(prompt.length / 4));
      const estOutputTokens = Math.min(maxOutputTokens, 64);
      const estCost = computeCostBreakdown({
        modelId: model.modelId,
        inputTokens: estInputTokens,
        cachedTokens: 0,
        outputTokens: estOutputTokens,
        thinkingTokens: 0,
        pricingEntry: model,
      });
      const reservation = await services.budgetEngine.checkAndReserve({
        user: actorUser,
        requestedModel: model.modelId,
        estReserveMicroUsd: Math.max(1_000, estCost.costMicroUsd),
      });

      if (reservation.action === 'BLOCK') {
        const isInflightHold = reservation.rateLimitReason === 'BUDGET_RESERVED_IN_FLIGHT';
        const retryAfterSec = reservation.retryAfterSec ?? 5;
        if (isInflightHold) {
          reply.header('Retry-After', String(retryAfterSec));
          reply.header('X-AGY-Rate-Limit-Reason', 'BUDGET_RESERVED_IN_FLIGHT');
        }
        const remediation = isInflightHold
          ? 'Wait a few seconds for in-flight calls to finish and try again.'
          : 'Increase budget limit or wait for budget cycle reset.';
        const response: ModelLiveTestResponse = {
          ok: false,
          executionMode: 'local_dev',
          modelId: model.modelId,
          requestedModel: model.modelId,
          servedModel: model.modelId,
          responseText: '',
          latencyMs: Math.max(1, Date.now() - startedMs),
          httpStatus: 429,
          budgetAction: 'BLOCK',
          modelArmorVerdict: 'PASS',
          detectedFindings: [],
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            costMicroUsd: 0,
            estimatedUsd: 0,
            cacheSavingsUsd: 0,
          },
          error: isInflightHold
            ? 'Too many calls are running at once. Try again in a few seconds.'
            : `Enterprise AI budget exhausted at scope '${reservation.triggeredScope}' (${reservation.highestPct}% used).`,
          ...(isInflightHold ? { errorCode: 'BUDGET_RESERVED_IN_FLIGHT', remediation } : {}),
        };
        const blockedModel = await services.repo
          .updateModel(model.modelId, {
            lastLiveTestAt: new Date().toISOString(),
            lastLiveTestStatus: 'failed',
            lastLiveTestLatencyMs: response.latencyMs,
            lastLiveTestError: response.error ?? null,
            lastLiveTestRemediation: remediation,
          })
          .catch(() => null);
        if (blockedModel) {
          await services.budgetEngine.syncModelToRedis(blockedModel).catch(() => {});
        }
        return response;
      }

      const servedCatalog = (await services.repo.getModel(reservation.servedModel)) ?? model;
      const actualCost = computeCostBreakdown({
        modelId: reservation.servedModel,
        inputTokens: estInputTokens,
        cachedTokens: 0,
        outputTokens: estOutputTokens,
        thinkingTokens: 0,
        pricingEntry: servedCatalog,
      });
      await services.budgetEngine.settle(reservation, actualCost.costMicroUsd);

      const response: ModelLiveTestResponse = {
        ok: true,
        executionMode: 'local_dev',
        modelId: model.modelId,
        requestedModel: model.modelId,
        servedModel: reservation.servedModel,
        responseText: `Local development mode: budget check succeeded for ${reservation.servedModel} (no remote AI Gateway configured).`,
        latencyMs: Math.max(1, Date.now() - startedMs),
        httpStatus: 200,
        budgetAction: reservation.wasDowngraded ? 'DOWNGRADE' : 'ALLOW',
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        usage: {
          inputTokens: estInputTokens,
          cachedInputTokens: 0,
          outputTokens: estOutputTokens,
          thinkingTokens: 0,
          costMicroUsd: actualCost.costMicroUsd,
          estimatedUsd: actualCost.costUsd,
          cacheSavingsUsd: actualCost.cacheSavingsUsd,
        },
        error: null,
      };
      const passedModel = await services.repo
        .updateModel(model.modelId, {
          lastLiveTestAt: new Date().toISOString(),
          lastLiveTestStatus: 'passed',
          lastLiveTestLatencyMs: response.latencyMs,
          lastLiveTestError: null,
          lastLiveTestRemediation: null,
        })
        .catch(() => null);
      if (passedModel) {
        await services.budgetEngine.syncModelToRedis(passedModel).catch(() => {});
      }
      return response;
    },
  );

  // -------------------------------------------------------------------------
  // Provider Credential Vault Endpoints (org_admin-only, Zero Plaintext in DB)
  // -------------------------------------------------------------------------

  app.get('/api/v1/model-credentials', async () => {
    const [credentials, opsSettings] = await Promise.all([
      services.repo.listProviderCredentials(),
      services.repo.getOpsSettings(),
    ]);
    return {
      credentials,
      allowManagedVaultApiKeys: opsSettings.allowManagedVaultApiKeys ?? true,
    };
  });

  app.post('/api/v1/model-credentials/test', async (req, reply) => {
    const input = parseOrReply(TestProviderCredentialInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    let effectiveStorageMode = input.storageMode;
    if (!effectiveStorageMode && input.credentialId) {
      const existing = await services.repo.getProviderCredential(input.credentialId);
      effectiveStorageMode = existing?.storageMode;
    }

    if (
      opsSettings.allowManagedVaultApiKeys === false &&
      (effectiveStorageMode === 'litellm_encrypted_vault' || Boolean(input.apiKey))
    ) {
      return reply.code(403).send({
        error:
          'Managed vault API keys are disabled by organization policy.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (input.apiBase !== undefined) {
      const safeApiBase = await assertSafeModelApiBaseWithDns(input.apiBase, {
        allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
        allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
        skipDnsLookup: services.config.nodeEnv === 'test',
      });
      if (!safeApiBase.ok) {
        return reply.code(400).send({
          error: safeApiBase.error,
          code: 'INVALID_API_BASE',
        });
      }
    }

    return testProviderCredentialLive(input, services);
  });

  app.post('/api/v1/model-credentials', async (req, reply) => {
    const input = parseOrReply(CreateProviderCredentialInputSchema, req.body, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (
      input.storageMode === 'litellm_encrypted_vault' &&
      opsSettings.allowManagedVaultApiKeys === false
    ) {
      return reply.code(403).send({
        error:
          'Managed vault API keys are disabled by organization policy. Use Secret Manager references instead.',
        code: 'MANAGED_VAULT_DISABLED',
      });
    }

    if (input.credentialId) {
      const existing = await services.repo.getProviderCredential(input.credentialId);
      if (existing) {
        return reply.code(409).send({
          error: `Provider credential '${input.credentialId}' already exists.`,
          code: 'CREDENTIAL_EXISTS',
        });
      }
    }

    const safeApiBase = await assertSafeModelApiBaseWithDns(input.apiBase, {
      allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
      allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
      skipDnsLookup: services.config.nodeEnv === 'test',
    });
    if (!safeApiBase.ok) {
      return reply.code(400).send({
        error: safeApiBase.error,
        code: 'INVALID_API_BASE',
      });
    }

    const resolvedCredentialId =
      input.credentialId?.trim() || `cred-${crypto.randomUUID().slice(0, 12)}`;

    let canonicalSecretRef: string | null = null;
    let maskedKeyPreview: string | null = null;
    let keyFingerprintSha256: string | null = null;
    // Ignore caller-supplied litellmCredentialName for vault-managed credentials to prevent slot collisions.
    let resolvedLitellmCredentialName: string | null =
      input.storageMode === 'litellm_encrypted_vault' ? null : (input.litellmCredentialName ?? null);

    if (input.storageMode === 'gcp_secret_manager') {
      const refCheck = validateExternalSecretManagerRef(
        input.secretManagerRef,
        resolveDeploymentGcpProjectId(services),
      );
      if (!refCheck.ok) {
        return reply.code(400).send({
          error: refCheck.error,
          code: 'INVALID_SECRET_MANAGER_REF',
          remediation: refCheck.remediation,
        });
      }
      canonicalSecretRef = refCheck.canonicalRef;
    } else if (input.storageMode === 'litellm_encrypted_vault' && input.apiKey) {
      const masked = maskApiKey(input.apiKey);
      maskedKeyPreview = masked.maskedKeyPreview;
      keyFingerprintSha256 = masked.keyFingerprintSha256;

      if (services.litellmClient.isRemote) {
        const candidateCredName = `agy-cred-${resolvedCredentialId}`;
        const credRes = await services.litellmClient.createCredential({
          credentialName: candidateCredName,
          credentialValues: {
            api_key: input.apiKey,
            ...(safeApiBase.normalized ? { api_base: safeApiBase.normalized } : {}),
            ...(input.apiVersion ? { api_version: input.apiVersion } : {}),
          },
          credentialInfo: {
            provider: input.provider,
            agy_credential_id: resolvedCredentialId,
          },
        });
        if (credRes.conflict) {
          return reply.code(409).send({
            error: sanitizeRouteError(
              credRes.error || `Gateway vault credential slot '${candidateCredName}' already exists.`,
              input.apiKey,
            ),
            code: 'CREDENTIAL_EXISTS',
          });
        }
        if (!credRes.ok && !credRes.unsupported) {
          return reply.code(502).send({
            error: sanitizeRouteError(
              credRes.error || 'Failed to store credential in the encrypted vault.',
              input.apiKey,
            ),
            code: 'LITELLM_CREDENTIAL_SYNC_FAILED',
          });
        }
        if (credRes.ok) {
          resolvedLitellmCredentialName = credRes.credentialName;
        }
      }
    }

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const verifyLive = rawBody?.verifyLive === true;

    let status: ProviderCredentialStatus = 'unverified';
    let lastTestedAt: string | null = null;
    let lastTestStatus: 'passed' | 'failed' | null = null;
    let lastTestMessage: string | null = null;

    if (verifyLive) {
      const liveTest = await testProviderCredentialLive(
        {
          provider: input.provider,
          storageMode: input.storageMode,
          secretManagerRef: canonicalSecretRef,
          apiKey: input.apiKey ?? null,
          apiBase: safeApiBase.normalized,
          apiVersion: input.apiVersion ?? null,
          persistStatus: false,
        },
        services,
      );
      status = liveTest.ok ? 'verified' : 'error';
      lastTestedAt = new Date().toISOString();
      lastTestStatus = liveTest.ok ? 'passed' : 'failed';
      lastTestMessage = sanitizeRouteError(liveTest.message, input.apiKey).slice(0, 500);
    }

    const actorEmail = resolveActorEmail(req, 'org-admin');
    const created = await services.repo.createProviderCredential({
      credentialId: resolvedCredentialId,
      name: input.name,
      provider: input.provider,
      storageMode: input.storageMode,
      secretManagerRef: canonicalSecretRef,
      maskedKeyPreview,
      keyFingerprintSha256,
      litellmCredentialName: resolvedLitellmCredentialName,
      apiBase: safeApiBase.normalized,
      apiVersion: input.apiVersion ?? null,
      status,
      lastTestedAt,
      lastTestStatus,
      lastTestMessage,
      expiresAt: input.expiresAt ?? null,
      createdBy: actorEmail,
    });

    await recordAdminAudit(services, req, {
      action: 'model_credential.create',
      targetType: 'provider_credential',
      targetId: created.credentialId,
      summary: `Created provider credential '${created.name}' (${created.provider}, ${created.storageMode}, status=${created.status})`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  app.patch<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId',
    async (req, reply) => {
      const input = parseOrReply(UpdateProviderCredentialInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const nextStorageMode = input.storageMode ?? before.storageMode;
      const opsSettings = await services.repo.getOpsSettings();
      if (
        nextStorageMode === 'litellm_encrypted_vault' &&
        opsSettings.allowManagedVaultApiKeys === false
      ) {
        return reply.code(403).send({
          error:
            'Managed vault API keys are disabled by organization policy.',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const forceDisable =
        String(q.force ?? 'false').toLowerCase() === 'true' ||
        rawBody?.forceDisableBoundModels === true;

      if (input.status === 'disabled' && before.status !== 'disabled' && !forceDisable) {
        const boundModels = await services.repo.listModelsByCredential(req.params.credentialId);
        const activeBound = boundModels.filter(
          (m) => m.enabled || (m.lifecycleStatus ?? 'active') !== 'draft',
        );
        if (activeBound.length > 0) {
          const boundModelIds = activeBound.map((m) => m.modelId);
          return reply.code(409).send({
            error: `Cannot disable credential '${before.name}' because it is bound to ${boundModelIds.length} active ${boundModelIds.length === 1 ? 'model' : 'models'}: ${boundModelIds.join(', ')}. Reassign or demote those models first, or confirm forced disablement.`,
            code: 'CREDENTIAL_IN_USE',
            boundModelIds,
          });
        }
      }

      let nextSecretRef = input.secretManagerRef;
      if (nextStorageMode === 'gcp_secret_manager' && input.secretManagerRef !== undefined) {
        const refCheck = validateExternalSecretManagerRef(
          input.secretManagerRef,
          resolveDeploymentGcpProjectId(services),
        );
        if (!refCheck.ok) {
          return reply.code(400).send({
            error: refCheck.error,
            code: 'INVALID_SECRET_MANAGER_REF',
            remediation: refCheck.remediation,
          });
        }
        nextSecretRef = refCheck.canonicalRef;
      }

      let nextApiBase: string | null | undefined = undefined;
      if (input.apiBase !== undefined) {
        const safeApiBase = await assertSafeModelApiBaseWithDns(input.apiBase, {
          allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
          allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
          skipDnsLookup: services.config.nodeEnv === 'test',
        });
        if (!safeApiBase.ok) {
          return reply.code(400).send({
            error: safeApiBase.error,
            code: 'INVALID_API_BASE',
          });
        }
        nextApiBase = safeApiBase.normalized;
      }

      const updated = await services.repo.updateProviderCredential(req.params.credentialId, {
        ...input,
        ...(nextSecretRef !== undefined ? { secretManagerRef: nextSecretRef } : {}),
        ...(nextApiBase !== undefined ? { apiBase: nextApiBase } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const secretRefChanged = updated.secretManagerRef !== before.secretManagerRef;
      const apiBaseChanged = updated.apiBase !== before.apiBase;
      const apiVersionChanged = updated.apiVersion !== before.apiVersion;
      const statusChanged = updated.status !== before.status;
      const disabledNow = updated.status === 'disabled' && before.status !== 'disabled';
      let updatedGatewayModels = 0;
      const modelSyncResults: Array<{ modelId: string; synced: boolean; error?: string }> = [];

      if (secretRefChanged || apiBaseChanged || apiVersionChanged || statusChanged) {
        const boundModels = await services.repo.listModelsByCredential(updated.credentialId);
        for (const boundModel of boundModels) {
          let effectiveModel = boundModel;
          if (disabledNow && forceDisable && boundModel.enabled) {
            const disabledModel = await services.repo.updateModel(boundModel.modelId, {
              enabled: false,
            });
            if (disabledModel) {
              effectiveModel = disabledModel;
              await services.budgetEngine.syncModelToRedis(disabledModel);
            }
          }

          if (!services.litellmClient.isRemote || !effectiveModel.litellmModelId) {
            continue;
          }

          try {
            const payload = buildLiteLlmPayloadFromModel(
              {
                modelId: effectiveModel.modelId,
                provider: effectiveModel.provider,
                publisherId: effectiveModel.publisherId ?? null,
                deploymentBackend: effectiveModel.deploymentBackend ?? 'external_provider_key',
                wireProtocol: effectiveModel.wireProtocol,
                upstreamModelId: effectiveModel.upstreamModelId ?? null,
                vertexProject: effectiveModel.vertexProject ?? null,
                vertexLocation: effectiveModel.vertexLocation ?? null,
                vertexEndpointId: effectiveModel.vertexEndpointId ?? null,
                apiBase: effectiveModel.apiBase ?? updated.apiBase ?? null,
                apiVersion: effectiveModel.apiVersion ?? updated.apiVersion ?? null,
                awsRegion: effectiveModel.awsRegion ?? null,
                extraHeaders: effectiveModel.extraHeaders ?? null,
                authHeaderName: effectiveModel.authHeaderName ?? null,
                authHeaderPrefix: effectiveModel.authHeaderPrefix ?? null,
                allowKeylessAuth: Boolean(effectiveModel.allowKeylessAuth),
                enabled: effectiveModel.enabled,
                lifecycleStatus: effectiveModel.lifecycleStatus ?? 'active',
                inputUsdPer1m: effectiveModel.inputUsdPer1m,
                outputUsdPer1m: effectiveModel.outputUsdPer1m,
                cachedInputUsdPer1m: effectiveModel.cachedInputUsdPer1m,
                longContextThreshold: effectiveModel.longContextThreshold,
                longContextMultiplier: effectiveModel.longContextMultiplier,
              },
              updated,
              opsSettings,
              services,
              null,
            );
            const updateBody: Record<string, unknown> =
              updated.storageMode === 'litellm_encrypted_vault' &&
              !apiBaseChanged &&
              !apiVersionChanged
                ? {
                    model_name: payload.model_name,
                    model_info: {
                      ...(payload.model_info ?? {}),
                      agy_enabled: effectiveModel.enabled,
                    },
                  }
                : {
                    model_name: payload.model_name,
                    litellm_params: payload.litellm_params,
                    model_info: {
                      ...(payload.model_info ?? {}),
                      agy_enabled: effectiveModel.enabled,
                    },
                  };
            await services.litellmClient.updateRegisteredModel(
              effectiveModel.litellmModelId,
              updateBody,
            );
            updatedGatewayModels += 1;
            modelSyncResults.push({ modelId: effectiveModel.modelId, synced: true });
          } catch (err) {
            modelSyncResults.push({
              modelId: effectiveModel.modelId,
              synced: false,
              error: sanitizeRouteError(
                err instanceof Error ? err.message : 'Bound model Gateway sync failed',
              ),
            });
          }
        }

        if (services.litellmClient.isRemote) {
          const refsToInvalidate = Array.from(
            new Set(
              [before.secretManagerRef, updated.secretManagerRef].filter(
                (r): r is string => typeof r === 'string' && r.trim().length > 0,
              ),
            ),
          );
          if (refsToInvalidate.length > 0) {
            for (const ref of refsToInvalidate) {
              await services.litellmClient
                .invalidateGatewayCache({ secretManagerRef: ref, reloadRouter: true })
                .catch(() => {});
            }
          } else if (boundModels.length > 0) {
            await services.litellmClient
              .invalidateGatewayCache({ reloadRouter: true })
              .catch(() => {});
          }
        }
      }

      await recordAdminAudit(services, req, {
        action: 'model_credential.update',
        targetType: 'provider_credential',
        targetId: updated.credentialId,
        summary: `Updated provider credential '${updated.name}' (${updated.provider}, status=${updated.status})`,
        before,
        after: {
          ...updated,
          ...(modelSyncResults.length > 0 ? { updatedGatewayModels, modelSyncResults } : {}),
        },
      });

      return modelSyncResults.length > 0
        ? { ...updated, updatedGatewayModels, modelSyncResults }
        : updated;
    },
  );

  app.post<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId/rotate',
    async (req, reply) => {
      const input = parseOrReply(RotateProviderCredentialInputSchema, req.body, reply);
      if (!input) return;

      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const opsSettings = await services.repo.getOpsSettings();
      if (input.apiKey && opsSettings.allowManagedVaultApiKeys === false) {
        return reply.code(403).send({
          error:
            'Managed vault API keys are disabled by organization policy.',
          code: 'MANAGED_VAULT_DISABLED',
        });
      }

      if (input.apiKey && before.storageMode !== 'litellm_encrypted_vault') {
        return reply.code(400).send({
          error: `Cannot rotate a '${before.storageMode}' credential with a raw API key.`,
          code: 'INVALID_ROTATION_MODE',
        });
      }
      if (input.secretManagerRef && before.storageMode !== 'gcp_secret_manager') {
        return reply.code(400).send({
          error: `Cannot rotate a '${before.storageMode}' credential with a Secret Manager reference.`,
          code: 'INVALID_ROTATION_MODE',
        });
      }

      let canonicalSecretRef: string | null = before.secretManagerRef;
      if (input.secretManagerRef) {
        const refCheck = validateExternalSecretManagerRef(
          input.secretManagerRef,
          resolveDeploymentGcpProjectId(services),
        );
        if (!refCheck.ok) {
          return reply.code(400).send({
            error: refCheck.error,
            code: 'INVALID_SECRET_MANAGER_REF',
            remediation: refCheck.remediation,
          });
        }
        canonicalSecretRef = refCheck.canonicalRef;
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const requestedSkipLiveTest = rawBody?.skipLiveTest === true;
      const skipLiveTest =
        requestedSkipLiveTest &&
        (!services.litellmClient.isRemote || services.config.nodeEnv === 'test');

      let testResult: Awaited<ReturnType<typeof testProviderCredentialLive>> | null = null;
      if (!skipLiveTest) {
        testResult = await testProviderCredentialLive(
          {
            provider: before.provider,
            storageMode: before.storageMode,
            secretManagerRef: canonicalSecretRef,
            apiKey: input.apiKey ?? null,
            apiBase: before.apiBase,
            apiVersion: before.apiVersion,
            persistStatus: false,
          },
          services,
        );
        if (!testResult.ok) {
          return reply.code(400).send({
            error: sanitizeRouteError(testResult.message, input.apiKey),
            code: 'CREDENTIAL_TEST_FAILED',
            remediation: testResult.remediation ?? null,
          });
        }
      }

      // Create a NEW versioned LiteLLM credential before updating bound models so the existing
      // credential remains live until every route syncs cleanly (never delete-before-create).
      const previousLitellmCredName = before.litellmCredentialName ?? null;
      let updatedLitellmCredName = previousLitellmCredName;
      let createdNewVersionedCred = false;
      if (
        before.storageMode === 'litellm_encrypted_vault' &&
        input.apiKey &&
        services.litellmClient.isRemote
      ) {
        const targetCredName = previousLitellmCredName
          ? `agy-cred-${before.credentialId}-r${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
          : `agy-cred-${before.credentialId}`;
        const credUpdate = await services.litellmClient.createCredential({
          credentialName: targetCredName,
          credentialValues: {
            api_key: input.apiKey,
            ...(before.apiBase ? { api_base: before.apiBase } : {}),
            ...(before.apiVersion ? { api_version: before.apiVersion } : {}),
          },
          credentialInfo: {
            provider: before.provider,
            agy_credential_id: before.credentialId,
          },
        });
        if (!credUpdate.ok && !credUpdate.unsupported) {
          return reply.code(502).send({
            error: sanitizeRouteError(
              credUpdate.error || 'Failed to rotate credential in the encrypted vault.',
              input.apiKey,
            ),
            code: 'LITELLM_CREDENTIAL_SYNC_FAILED',
          });
        }
        if (credUpdate.ok) {
          updatedLitellmCredName = credUpdate.credentialName;
          createdNewVersionedCred =
            Boolean(previousLitellmCredName) &&
            credUpdate.credentialName !== previousLitellmCredName;
        }
      }

      const boundModels = await services.repo.listModelsByCredential(before.credentialId);
      const effectiveCredForPayload: ProviderCredential = {
        ...before,
        secretManagerRef: canonicalSecretRef,
        litellmCredentialName: updatedLitellmCredName,
      };
      let updatedGatewayModels = 0;
      const modelSyncResults: Array<{ modelId: string; synced: boolean; error?: string }> = [];

      for (const boundModel of boundModels) {
        if (!boundModel.litellmModelId || !services.litellmClient.isRemote) {
          modelSyncResults.push({ modelId: boundModel.modelId, synced: false });
          continue;
        }
        let payload: LiteLlmRegisterModelPayload;
        try {
          payload = buildLiteLlmPayloadFromModel(
            {
              modelId: boundModel.modelId,
              provider: boundModel.provider,
              publisherId: boundModel.publisherId ?? null,
              deploymentBackend: boundModel.deploymentBackend ?? 'external_provider_key',
              wireProtocol: boundModel.wireProtocol,
              upstreamModelId: boundModel.upstreamModelId ?? null,
              vertexProject: boundModel.vertexProject ?? null,
              vertexLocation: boundModel.vertexLocation ?? null,
              vertexEndpointId: boundModel.vertexEndpointId ?? null,
              apiBase: boundModel.apiBase ?? before.apiBase ?? null,
              apiVersion: boundModel.apiVersion ?? before.apiVersion ?? null,
              awsRegion: boundModel.awsRegion ?? null,
              extraHeaders: boundModel.extraHeaders ?? null,
              authHeaderName: boundModel.authHeaderName ?? null,
              authHeaderPrefix: boundModel.authHeaderPrefix ?? null,
              allowKeylessAuth: Boolean(boundModel.allowKeylessAuth),
              enabled: boundModel.enabled,
              lifecycleStatus: boundModel.lifecycleStatus ?? 'active',
              inputUsdPer1m: boundModel.inputUsdPer1m,
              outputUsdPer1m: boundModel.outputUsdPer1m,
              cachedInputUsdPer1m: boundModel.cachedInputUsdPer1m,
              longContextThreshold: boundModel.longContextThreshold,
              longContextMultiplier: boundModel.longContextMultiplier,
            },
            effectiveCredForPayload,
            opsSettings,
            services,
            input.apiKey ?? null,
          );
        } catch (err) {
          return reply.code(400).send({
            error: sanitizeRouteError(
              err instanceof Error ? err.message : 'Invalid bound model routing parameters.',
              input.apiKey,
            ),
            code: 'INVALID_MODEL_ROUTE',
          });
        }
        try {
          await services.litellmClient.updateRegisteredModel(boundModel.litellmModelId, {
            model_name: payload.model_name,
            litellm_params: payload.litellm_params,
            model_info: payload.model_info,
          });
          updatedGatewayModels += 1;
          modelSyncResults.push({ modelId: boundModel.modelId, synced: true });
        } catch (err) {
          modelSyncResults.push({
            modelId: boundModel.modelId,
            synced: false,
            error: sanitizeRouteError(
              err instanceof Error ? err.message : 'Gateway route update failed',
              input.apiKey,
            ),
          });
        }
      }

      // Immediately invalidate Gateway secret & router caches so rotated secrets take effect without TTL delay
      if (services.litellmClient.isRemote) {
        const refsToInvalidate = Array.from(
          new Set(
            [before.secretManagerRef, canonicalSecretRef].filter(
              (r): r is string => typeof r === 'string' && r.trim().length > 0,
            ),
          ),
        );
        if (refsToInvalidate.length > 0) {
          for (const ref of refsToInvalidate) {
            await services.litellmClient
              .invalidateGatewayCache({ secretManagerRef: ref, reloadRouter: true })
              .catch(() => {});
          }
        } else {
          await services.litellmClient.invalidateGatewayCache({ reloadRouter: true }).catch(() => {});
        }
      }

      const failedModelSyncs = modelSyncResults.filter((r) => !r.synced && Boolean(r.error));
      const allRemoteModelsFailed =
        failedModelSyncs.length > 0 && updatedGatewayModels === 0;
      const partialSyncFailure = failedModelSyncs.length > 0;
      const failedSummary = failedModelSyncs
        .map((f) => `${f.modelId}: ${f.error}`)
        .join('; ');

      // Delete old versioned credential ONLY after all bound routes succeed; on total failure,
      // remove the unused new credential and preserve the previous active slot.
      if (services.litellmClient.isRemote && createdNewVersionedCred) {
        if (!partialSyncFailure && previousLitellmCredName) {
          await services.litellmClient.deleteCredential(previousLitellmCredName).catch(() => {});
        } else if (allRemoteModelsFailed && updatedLitellmCredName) {
          await services.litellmClient.deleteCredential(updatedLitellmCredName).catch(() => {});
          updatedLitellmCredName = previousLitellmCredName;
        }
      }

      const rotatedAt = new Date().toISOString();
      const masked = input.apiKey ? maskApiKey(input.apiKey) : null;
      const updated = await services.repo.updateProviderCredential(before.credentialId, {
        secretManagerRef: canonicalSecretRef,
        ...(updatedLitellmCredName !== before.litellmCredentialName
          ? { litellmCredentialName: updatedLitellmCredName }
          : {}),
        ...(masked
          ? {
              maskedKeyPreview: masked.maskedKeyPreview,
              keyFingerprintSha256: masked.keyFingerprintSha256,
            }
          : {}),
        status: partialSyncFailure ? 'error' : testResult ? 'verified' : before.status,
        lastTestedAt: testResult || partialSyncFailure ? rotatedAt : before.lastTestedAt,
        lastTestStatus: partialSyncFailure
          ? 'failed'
          : testResult
            ? 'passed'
            : before.lastTestStatus,
        lastTestMessage: partialSyncFailure
          ? sanitizeRouteError(
              `Gateway route sync failed for ${failedModelSyncs.length} ${failedModelSyncs.length === 1 ? 'model' : 'models'}: ${failedSummary}`,
              input.apiKey,
            ).slice(0, 500)
          : testResult
            ? sanitizeRouteError(testResult.message, input.apiKey).slice(0, 500)
            : before.lastTestMessage,
        ...(allRemoteModelsFailed ? {} : { rotatedAt }),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const boundModelIds = boundModels.map((m) => m.modelId);
      await recordAdminAudit(services, req, {
        action: 'model_credential.rotate',
        targetType: 'provider_credential',
        targetId: updated.credentialId,
        summary: partialSyncFailure
          ? `Rotated provider credential '${updated.name}' (${updated.provider}) with partial sync failure: updated ${updatedGatewayModels}, failed ${failedModelSyncs.length} gateway ${failedModelSyncs.length === 1 ? 'route' : 'routes'}`
          : `Rotated provider credential '${updated.name}' (${updated.provider}); updated ${updatedGatewayModels} live gateway ${updatedGatewayModels === 1 ? 'route' : 'routes'}`,
        before: {
          maskedKeyPreview: before.maskedKeyPreview,
          keyFingerprintSha256: before.keyFingerprintSha256,
          secretManagerRef: before.secretManagerRef,
          rotatedAt: before.rotatedAt,
        },
        after: {
          maskedKeyPreview: updated.maskedKeyPreview,
          keyFingerprintSha256: updated.keyFingerprintSha256,
          secretManagerRef: updated.secretManagerRef,
          rotatedAt: updated.rotatedAt,
          updatedGatewayModels,
          boundModelIds,
          modelSyncResults,
          ...(partialSyncFailure ? { partialSyncFailure: true, failedModels: failedModelSyncs } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });

      const responseBody = {
        ...updated,
        credential: { ...updated },
        updatedGatewayModels,
        boundModelIds,
        modelSyncResults,
        ...(partialSyncFailure
          ? {
              ok: false,
              partialSyncFailure: true,
              failedModels: failedModelSyncs,
              error: `Gateway route sync failed for ${failedModelSyncs.length} bound ${failedModelSyncs.length === 1 ? 'model' : 'models'}: ${failedSummary}`,
              code: 'LITELLM_PARTIAL_SYNC_FAILED',
            }
          : {}),
      };
      if (allRemoteModelsFailed) {
        return reply.code(502).send(responseBody);
      }
      if (partialSyncFailure) {
        return reply.code(207).send(responseBody);
      }
      return responseBody;
    },
  );

  app.delete<{ Params: { credentialId: string } }>(
    '/api/v1/model-credentials/:credentialId',
    async (req, reply) => {
      const before = await services.repo.getProviderCredential(req.params.credentialId);
      if (!before) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      const boundModels = await services.repo.listModelsByCredential(req.params.credentialId);
      if (boundModels.length > 0) {
        const boundModelIds = boundModels.map((m) => m.modelId);
        return reply.code(409).send({
          error: `Cannot delete credential '${before.name}' because it is actively bound to ${boundModelIds.length} ${boundModelIds.length === 1 ? 'model' : 'models'}: ${boundModelIds.join(', ')}. Reassign or delete those models first.`,
          code: 'CREDENTIAL_IN_USE',
          boundModelIds,
        });
      }

      let deleted: boolean;
      try {
        deleted = await services.repo.deleteProviderCredential(req.params.credentialId);
      } catch (err) {
        if (err instanceof CredentialInUseError) {
          return reply.code(409).send({
            error: err.message,
            code: err.code,
            boundModelIds: err.boundModelIds,
          });
        }
        throw err;
      }
      if (!deleted) {
        return reply.code(404).send({ error: 'Provider credential not found', code: 'NOT_FOUND' });
      }

      if (before.litellmCredentialName && services.litellmClient.isRemote) {
        await services.litellmClient.deleteCredential(before.litellmCredentialName).catch(() => {});
      }

      await recordAdminAudit(services, req, {
        action: 'model_credential.delete',
        targetType: 'provider_credential',
        targetId: req.params.credentialId,
        summary: `Deleted provider credential '${before.name}' (${before.provider}, ${before.storageMode})`,
        before,
      });

      return { deleted: true, credentialId: req.params.credentialId };
    },
  );

  // -------------------------------------------------------------------------
  // Runtime Capabilities (public endpoint driving production vs. demo UI)
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/capabilities', async (req) => {
    let isAuthenticated = Boolean(
      req.authContext ||
        getAuthenticatedUser(req) ||
        getIapIdentity(req) ||
        services.config.authMode === 'dev_open',
    );
    if (!isAuthenticated) {
      const authHeader = req.headers.authorization;
      const bearer =
        typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
          ? authHeader.slice(7).trim()
          : '';
      if (bearer) {
        if (bearer.startsWith('pat_agy_')) {
          const tokenHash = crypto.createHash('sha256').update(bearer, 'utf8').digest('hex');
          const apiToken = await services.repo.findActiveAdminApiTokenByHash(tokenHash);
          if (
            apiToken &&
            apiToken.status === 'active' &&
            (!apiToken.expiresAt || Date.parse(apiToken.expiresAt) > Date.now())
          ) {
            isAuthenticated = true;
          }
        } else {
          try {
            const [idpConfig, allSources] = await Promise.all([
              services.repo.getIdpConfig(),
              services.repo.listIdpSources(),
            ]);
            const claims = await services.idpAdapter.verifyOidcToken(
              bearer,
              idpConfig,
              undefined,
              allSources,
            );
            if (claims.subject || claims.email) {
              isAuthenticated = true;
            }
          } catch {
            // Invalid bearer stays unauthenticated -> sensitive fields omitted
          }
        }
      }
    }
    return buildOpsCapabilities(services, { authenticated: isAuthenticated });
  });

  // -------------------------------------------------------------------------
  // SRE System Health & 24h Gateway SLO Summary (30s per-instance probe cache)
  // -------------------------------------------------------------------------

  const HEALTH_SUMMARY_CACHE_TTL_MS = 30_000;
  const CLOUD_TRACE_PROBE_TIMEOUT_MS = 4_000;
  const MODEL_ARMOR_PROBE_TIMEOUT_MS = 3_000;

  type ModelArmorProbeResult = Pick<
    ComponentHealthCheck,
    'status' | 'latencyMs' | 'detail' | 'missingRole'
  >;

  interface CachedHealthProbes {
    cachedAtMs: number;
    generatedAt: string;
    gcpProjectId: string | null;
    modelArmorConfigKey: string;
    dbProbe: { value: boolean; latencyMs: number };
    redisProbe: { value: boolean; latencyMs: number };
    gatewayProbe: {
      value: { ok: true; count: number; error: null } | { ok: false; count: number; error: string };
      latencyMs: number;
    } | null;
    bqFinopsProbe: { value: { ok: boolean; message: string }; latencyMs: number } | null;
    bqSocProbe: { value: { ok: boolean; message: string }; latencyMs: number } | null;
    cloudTraceProbe: { ok: boolean; latencyMs: number; detail: string } | null;
    modelArmorProbe: ModelArmorProbeResult;
    lastMaintenanceRun: MaintenanceRun | null;
    bqSlo24h: ExtendedGatewaySloSummary | null;
    usageRowGap: UsageRowGapSummary;
  }

  let healthProbesCache: CachedHealthProbes | null = null;
  let healthProbesInFlight: {
    cacheKey: string;
    promise: Promise<CachedHealthProbes>;
  } | null = null;

  const probeModelArmorEndpoint = async (
    projectId: string | null,
    templateId: string,
    location: string,
    enabled: boolean,
  ): Promise<ModelArmorProbeResult> => {
    if (!enabled) {
      return {
        status: 'unconfigured',
        latencyMs: null,
        detail: 'Model Armor prompt protection is disabled',
      };
    }
    const cleanTpl = templateId.trim();
    if (!cleanTpl) {
      return {
        status: 'unconfigured',
        latencyMs: null,
        detail: 'Prompt protection template not configured',
      };
    }

    if (!isValidModelArmorTemplateId(cleanTpl)) {
      return {
        status: 'degraded',
        latencyMs: 0,
        detail: 'Model Armor template ID format is invalid',
      };
    }

    const resMatch = SAFE_MODEL_ARMOR_RESOURCE_RE.exec(cleanTpl);
    const cleanLoc = (resMatch?.[2] || location || resolveDefaultGcpRegion()).trim();
    if (cleanLoc !== 'global' && !SAFE_VERTEX_LOCATION_REGEX.test(cleanLoc)) {
      return {
        status: 'degraded',
        latencyMs: 0,
        detail: 'Model Armor location format is invalid',
      };
    }

    const pinnedProjectId = resolveDeploymentGcpProjectId(services);
    if (resMatch && pinnedProjectId && resMatch[1] !== pinnedProjectId) {
      return {
        status: 'degraded',
        latencyMs: 0,
        detail: 'Model Armor template must belong to the deployment Google Cloud project',
      };
    }

    const effectiveProjectId = resMatch?.[1] ?? pinnedProjectId ?? projectId;
    const shortId = resMatch?.[3] ?? cleanTpl;
    if (!effectiveProjectId) {
      return {
        status: 'degraded',
        latencyMs: 1,
        detail: `Model Armor template '${cleanTpl}' requires a Google Cloud project ID (or a full resource name)`,
      };
    }

    const host =
      cleanLoc === 'global'
        ? 'https://modelarmor.googleapis.com'
        : `https://modelarmor.${cleanLoc}.rep.googleapis.com`;
    const templateUrl = `${host}/v1/projects/${encodeURIComponent(effectiveProjectId)}/locations/${encodeURIComponent(cleanLoc)}/templates/${encodeURIComponent(shortId)}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(templateUrl);
    } catch {
      return {
        status: 'degraded',
        latencyMs: 0,
        detail: 'Model Armor template URL is invalid',
      };
    }
    if (
      parsedUrl.protocol !== 'https:' ||
      !parsedUrl.hostname.endsWith('.googleapis.com') ||
      parsedUrl.username ||
      parsedUrl.password
    ) {
      return {
        status: 'degraded',
        latencyMs: 0,
        detail: 'Model Armor template URL host is not allowed',
      };
    }

    const started = Date.now();
    try {
      let accessToken = (process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN ?? '').trim();
      if (!accessToken) {
        try {
          const metaRes = await fetch(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
            {
              method: 'GET',
              headers: { 'Metadata-Flavor': 'Google' },
              signal: AbortSignal.timeout(1_500),
            },
          );
          if (metaRes.ok) {
            const metaJson = (await metaRes.json().catch(() => ({}))) as {
              access_token?: string;
            };
            accessToken = metaJson.access_token?.trim() ?? '';
          }
        } catch {
          // Local/non-GCE environments may not have metadata server; proceed to probe or report cleanly
        }
      }

      const headers: Record<string, string> = {};
      if (accessToken) {
        headers.Authorization = `Bearer ${accessToken}`;
      }

      const res = await safeFetchPublicHttps(
        parsedUrl.toString(),
        {
          method: 'GET',
          headers,
        },
        {
          label: 'Model Armor probe',
          redirect: 'error',
          timeoutMs: MODEL_ARMOR_PROBE_TIMEOUT_MS,
          maxBytes: 2 * 1024 * 1024,
          skipDnsLookup: services.config.nodeEnv === 'test',
          fetchImpl: resolveOptionalTestFetch(),
        },
      );
      const latencyMs = Math.max(1, Date.now() - started);

      if (res.ok) {
        const tplJson = (await res.json().catch(() => null)) as unknown;
        if (tplJson && typeof tplJson === 'object' && !Array.isArray(tplJson)) {
          const rec = tplJson as Record<string, unknown>;
          const updateTime = readNonEmptyStr(rec.updateTime ?? rec.update_time);
          if (updateTime) {
            await services.budgetEngine.setModelArmorTemplateUpdatedAt(updateTime);
          }
        }
        return {
          status: 'healthy',
          latencyMs,
          detail: `Template reachable (${cleanLoc})`,
        };
      }
      if (res.status === 404) {
        return {
          status: 'degraded',
          latencyMs,
          detail: `Model Armor template '${cleanTpl}' not found in ${cleanLoc}`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        const body = await res.text().catch(() => '');
        if (/SERVICE_DISABLED/.test(body)) {
          return {
            status: 'degraded',
            latencyMs,
            detail: 'The Model Armor API is disabled in this Google Cloud project.',
          };
        }
        // The console may not read the template. The gateway uses its own account, so this says
        // nothing about whether prompts are protected.
        return {
          status: 'needs_access',
          latencyMs,
          ...(res.status === 403
            ? {
                detail:
                  'The console may not read the status of Model Armor. Give its service account the role Model Armor Viewer.',
                missingRole: { role: 'roles/modelarmor.viewer', name: 'Model Armor Viewer' },
              }
            : {
                detail:
                  'The console could not authenticate to Model Armor to check its status. Verify that it runs with a service account.',
              }),
        };
      }
      const statusClass = res.status >= 400 && res.status < 500 ? '4xx' : '5xx';
      const detail =
        statusClass === '4xx'
          ? `Model Armor status check rejected request (HTTP ${res.status} client error)`
          : `Model Armor status check failed — service unavailable (HTTP ${res.status} server error)`;
      console.warn(
        `[health-summary] Model Armor probe ${statusClass} response (status=${res.status}, location=${cleanLoc}): ${statusClass === '4xx' ? 'client/request error (not a service outage)' : 'upstream server error'}`,
      );
      return {
        status: 'degraded',
        latencyMs,
        detail,
      };
    } catch (err) {
      return {
        status: 'degraded',
        latencyMs: Math.max(1, Date.now() - started),
        detail: `Model Armor status check failed: ${err instanceof Error ? err.message : 'unreachable'}`,
      };
    }
  };

  const probeCloudTraceWithTimeout = async (
    projectId: string,
  ): Promise<{ ok: boolean; latencyMs: number; detail: string }> => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pingPromise = services.cloudTraceClient.ping(projectId).catch((err) => ({
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      detail: err instanceof Error ? err.message : 'Cloud Trace API probe failed',
    }));
    const timeoutPromise = new Promise<{ ok: boolean; latencyMs: number; detail: string }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            latencyMs: Math.max(1, Date.now() - started),
            detail: `Cloud Trace API probe timed out after ${CLOUD_TRACE_PROBE_TIMEOUT_MS}ms`,
          });
        }, CLOUD_TRACE_PROBE_TIMEOUT_MS);
      },
    );
    try {
      return await Promise.race([pingPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const computeLocalSqlSlo24h = async (since24hIso: string): Promise<ExtendedGatewaySloSummary> =>
    services.repo.getGatewaySloSummary(since24hIso, 24);

  app.get<{ Querystring: { force?: string | boolean } }>(
    '/api/v1/ops/health-summary',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (!authUser && services.config.authMode !== 'dev_open') {
        return reply.code(401).send({
          error: 'Authentication is required to view system health summary',
          code: 'UNAUTHORIZED',
        });
      }
      if (
        authUser &&
        authUser.role !== 'org_admin' &&
        authUser.role !== 'bu_admin' &&
        authUser.role !== 'finops_viewer' &&
        authUser.role !== 'security_auditor'
      ) {
        return reply.code(403).send({
          error:
            'Only org_admin, bu_admin, finops_viewer, or security_auditor can view system health summary',
          code: 'FORBIDDEN_ROLE',
        });
      }
      const rawForce = req.query?.force;
      const force =
        rawForce === true ||
        (typeof rawForce === 'string' &&
          (rawForce.trim() === '1' || rawForce.trim().toLowerCase() === 'true'));
      const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const opsSettingsForHealth = await services.repo.getOpsSettings();
      const gcpProjectId = resolveDeploymentGcpProjectId(services);
      const opsTpl = (opsSettingsForHealth.modelArmorTemplateId ?? '').trim();
      const envTpl = (process.env.MODEL_ARMOR_TEMPLATE_ID ?? '').trim();
      const hasCustomOpsTpl = Boolean(opsTpl && opsTpl !== DEFAULT_OPS_SETTINGS.modelArmorTemplateId);
      const envModelArmorTemplate = hasCustomOpsTpl
        ? opsTpl
        : envTpl || (gcpProjectId || opsTpl.startsWith('projects/') ? opsTpl : '');
      const parsedTplLoc = /^projects\/[^/]+\/locations\/([^/]+)\/templates\//.exec(
        envModelArmorTemplate,
      )?.[1];
      const envModelArmorLocation = (
        parsedTplLoc ||
        process.env.MODEL_ARMOR_LOCATION ||
        resolveDefaultGcpRegion()
      ).trim();
      const envModelArmorEnabled =
        opsSettingsForHealth.modelArmorMode !== 'disabled' &&
        (process.env.MODEL_ARMOR_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
      const modelArmorConfigKey = `${envModelArmorEnabled}:${envModelArmorLocation}:${envModelArmorTemplate}`;
      const cacheKey = `${gcpProjectId ?? ''}|${modelArmorConfigKey}`;

      const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; latencyMs: number }> => {
        const t0 = Date.now();
        const value = await fn();
        return { value, latencyMs: Math.max(1, Date.now() - t0) };
      };

      const runLiveHealthProbes = async (): Promise<CachedHealthProbes> => {
        const [
          dbProbe,
          redisProbe,
          gatewayProbe,
          bqFinopsProbe,
          bqSocProbe,
          cloudTraceProbe,
          modelArmorProbe,
          lastMaintenanceRun,
          bqSlo24h,
          usageRowGap,
        ] = await Promise.all([
          timed(() => services.repo.ping(2_500).catch(() => false)),
          timed(() => services.budgetEngine.ping(2_500).catch(() => false)),
          services.litellmClient.isRemote
            ? timed(() =>
                services.litellmClient
                  .listServedModels()
                  .then((set) =>
                    set
                      ? { ok: true as const, count: set.size, error: null }
                      : {
                          ok: false as const,
                          count: 0,
                          error: 'Gateway /v1/models returned unavailable response',
                        },
                  )
                  .catch((err) => ({
                    ok: false as const,
                    count: 0,
                    error: err instanceof Error ? err.message : 'AI Gateway unreachable',
                  })),
              )
            : Promise.resolve(null),
          services.bqTelemetry.isFinOpsEnabled
            ? timed(() => services.bqTelemetry.testTableAccess(services.bqTelemetry.finopsTableFqn))
            : Promise.resolve(null),
          services.bqTelemetry.isSocEnabled
            ? timed(() => services.bqTelemetry.testTableAccess(services.bqTelemetry.socTableFqn))
            : Promise.resolve(null),
          gcpProjectId ? probeCloudTraceWithTimeout(gcpProjectId) : Promise.resolve(null),
          probeModelArmorEndpoint(
            gcpProjectId,
            envModelArmorTemplate,
            envModelArmorLocation,
            envModelArmorEnabled,
          ),
          getLastMaintenanceRun(services),
          services.bqTelemetry.isFinOpsEnabled
            ? services.bqTelemetry.getGatewaySloSummary(since24hIso, 24).catch(() => ({
                windowHours: 24,
                totalRequests: 0,
                successCount: 0,
                successRatePct: 100,
                availabilityPct: 100,
                success2xxSharePct: 100,
                governanceBlocksCount: 0,
                error5xxCount: 0,
                budgetBlock429Count: 0,
                policyBlock403Count: 0,
                modelArmorBlock400Count: 0,
                downgradeCount: 0,
                p50LatencyMs: null,
                p95LatencyMs: null,
                p50TtftMs: null,
                p95TtftMs: null,
                avgBudgetCheckMs: null,
                avgModelArmorMs: null,
                authMethodCounts: {},
              }))
            : Promise.resolve(null),
          readUsageRowGap(services.budgetEngine),
        ]);
        const doneMs = Date.now();
        return {
          cachedAtMs: doneMs,
          generatedAt: new Date(doneMs).toISOString(),
          gcpProjectId,
          modelArmorConfigKey,
          dbProbe,
          redisProbe,
          gatewayProbe,
          bqFinopsProbe,
          bqSocProbe,
          cloudTraceProbe,
          modelArmorProbe,
          lastMaintenanceRun,
          bqSlo24h,
          usageRowGap,
        };
      };

      const checkNowMs = Date.now();
      const cacheFresh =
        !force &&
        healthProbesCache !== null &&
        healthProbesCache.gcpProjectId === gcpProjectId &&
        healthProbesCache.modelArmorConfigKey === modelArmorConfigKey &&
        checkNowMs - healthProbesCache.cachedAtMs < HEALTH_SUMMARY_CACHE_TTL_MS;

      let probes: CachedHealthProbes;
      if (cacheFresh && healthProbesCache) {
        probes = healthProbesCache;
      } else if (
        !force &&
        healthProbesInFlight !== null &&
        healthProbesInFlight.cacheKey === cacheKey
      ) {
        probes = await healthProbesInFlight.promise;
      } else {
        if (force) {
          services.litellmClient.invalidateServedModelsCache();
        }
        const promise = runLiveHealthProbes().then((fresh) => {
          healthProbesCache = fresh;
          return fresh;
        });
        if (!force) {
          healthProbesInFlight = { cacheKey, promise };
        }
        try {
          probes = await promise;
        } finally {
          if (healthProbesInFlight?.promise === promise) {
            healthProbesInFlight = null;
          }
        }
      }

      const [opsSettings, idpConfig, keyCounts, localSlo24h, credScan] = await Promise.all([
        services.repo.getOpsSettings(),
        services.repo.getIdpConfig(),
        services.repo.getActiveKeyCountsSummary(),
        probes.bqSlo24h !== null ? Promise.resolve(null) : computeLocalSqlSlo24h(since24hIso),
        scanExpiringProviderCredentials(services),
      ]);

      const {
        dbProbe,
        redisProbe,
        gatewayProbe,
        bqFinopsProbe,
        bqSocProbe,
        cloudTraceProbe,
        modelArmorProbe,
        usageRowGap,
      } = probes;
      const slo24h: ExtendedGatewaySloSummary = probes.bqSlo24h ?? localSlo24h!;

      const components: ComponentHealthCheck[] = [];

      components.push({
        id: 'postgres',
        label: 'Primary database',
        status: dbProbe.value ? 'healthy' : 'down',
        latencyMs: dbProbe.latencyMs,
        detail: dbProbe.value
          ? 'Database connected and responding'
          : 'Database health check failed',
      });

      const redisConfigured = services.budgetEngine.mode === 'redis';
      components.push({
        id: 'redis',
        label: 'Budget enforcement store',
        status: !redisConfigured
          ? 'healthy'
          : redisProbe.value && services.budgetEngine.policiesSynced
            ? 'healthy'
            : redisProbe.value
              ? 'degraded'
              : 'down',
        latencyMs: redisConfigured ? redisProbe.latencyMs : null,
        detail: !redisConfigured
          ? 'In-memory budget store active (local dev mode)'
          : redisProbe.value
            ? services.budgetEngine.policiesSynced
              ? 'Connected; policies and model allowlists synced'
              : 'Connected; initial policy sync pending'
            : 'Unavailable — requests are blocked until connectivity is restored',
      });

      components.push({
        id: 'gateway',
        label: 'AI Gateway',
        status:
          gatewayProbe === null
            ? 'unconfigured'
            : gatewayProbe.value.ok
              ? 'healthy'
              : 'down',
        latencyMs: gatewayProbe?.latencyMs ?? null,
        detail:
          gatewayProbe === null
            ? 'Local simulator active (remote gateway not configured)'
            : gatewayProbe.value.ok
              ? `Live gateway reachable (${gatewayProbe.value.count} ${gatewayProbe.value.count === 1 ? 'model' : 'models'} served)`
              : gatewayProbe.value.error ?? 'Gateway health check failed',
      });

      components.push({
        id: 'bigquery_finops',
        label: 'Usage analytics warehouse',
        status:
          bqFinopsProbe === null
            ? 'unconfigured'
            : bqFinopsProbe.value.ok
              ? 'healthy'
              : 'degraded',
        latencyMs: bqFinopsProbe?.latencyMs ?? null,
        detail:
          bqFinopsProbe === null
            ? 'Using local database for usage telemetry (warehouse not configured)'
            : bqFinopsProbe.value.message,
      });

      components.push({
        id: 'bigquery_soc',
        label: 'Security audit warehouse',
        status:
          bqSocProbe === null
            ? 'unconfigured'
            : bqSocProbe.value.ok
              ? 'healthy'
              : 'degraded',
        latencyMs: bqSocProbe?.latencyMs ?? null,
        detail:
          bqSocProbe === null
            ? 'Dedicated security audit store not configured'
            : bqSocProbe.value.message,
      });

      const cloudTraceEmptyWithTraffic = Boolean(
        cloudTraceProbe?.ok &&
          slo24h.totalRequests > 0 &&
          /\bno recent traces\b/i.test(cloudTraceProbe.detail),
      );
      components.push({
        id: 'cloud_trace',
        label: 'Request tracing',
        status:
          cloudTraceProbe === null
            ? 'unconfigured'
            : cloudTraceProbe.ok && !cloudTraceEmptyWithTraffic
              ? 'healthy'
              : 'degraded',
        latencyMs: cloudTraceProbe?.latencyMs ?? null,
        detail:
          cloudTraceProbe === null
            ? 'Project tracing not configured'
            : cloudTraceEmptyWithTraffic
              ? `${cloudTraceProbe.detail} — ${slo24h.totalRequests} ${slo24h.totalRequests === 1 ? 'request' : 'requests'} recorded in the last 24h with 0 traces; check the OpenTelemetry collector sidecar`
              : cloudTraceProbe.detail,
      });

      const modelArmorWorked = didModelArmorWork(slo24h);
      const modelArmorModeLabel =
        opsSettings.modelArmorMode === 'enforce_mask' ? 'mask and block' : 'monitor only';
      components.push({
        id: 'model_armor',
        label: 'Model Armor prompt protection',
        ...(opsSettings.modelArmorMode === 'disabled'
          ? {
              status: 'unconfigured' as const,
              latencyMs: null,
              detail: 'Disabled in guardrail settings',
            }
          : {
              ...modelArmorProbe,
              detail:
                modelArmorProbe.status === 'needs_access' ||
                modelArmorProbe.status === 'unconfigured'
                  ? modelArmorProbe.detail
                  : `${modelArmorProbe.detail} — ${modelArmorModeLabel}`,
              workedLast24h: modelArmorWorked,
            }),
      });

      const isStandaloneLocal = idpConfig.activeProvider === 'standalone_local';
      const isLocalIdp = isStandaloneLocal || idpConfig.activeProvider === 'self_serve';
      const roleManagementMode = idpConfig.roleManagementMode ?? 'platform_managed';
      const lastSyncMs = idpConfig.lastSyncAt ? Date.parse(idpConfig.lastSyncAt) : Number.NaN;
      const lastSyncFailedMs = idpConfig.lastSyncFailedAt
        ? Date.parse(idpConfig.lastSyncFailedAt)
        : Number.NaN;
      const hasSyncReadFailure =
        !isLocalIdp &&
        Number.isFinite(lastSyncFailedMs) &&
        (!Number.isFinite(lastSyncMs) || lastSyncFailedMs >= lastSyncMs);
      const staleThresholdMs = Math.max(idpConfig.syncIntervalMinutes * 3, 120) * 60_000;
      const idpSyncFresh = Number.isFinite(lastSyncMs) && Date.now() - lastSyncMs <= staleThresholdMs;
      const isJitClaimsOnly = idpConfig.lastSyncMode === 'jit_claims_only';
      const zeroGroupsDiscovered =
        roleManagementMode !== 'platform_managed' &&
        !isLocalIdp &&
        idpConfig.lastSyncMode === 'directory_api_live' &&
        idpConfig.lastSyncGroupsDiscovered === 0;
      const offboardSkippedReason = (idpConfig.lastOffboardSkippedReason ?? '').trim();

      const idpDegradedReasons: string[] = [];
      if (hasSyncReadFailure && idpConfig.lastSyncFailedAt) {
        const failedSince = formatSyncFailureTimestampUtc(idpConfig.lastSyncFailedAt);
        const syncErr = (idpConfig.lastSyncError ?? '').trim();
        idpDegradedReasons.push(
          syncErr
            ? `Directory could not be read since ${failedSince}: ${syncErr}`
            : `Directory could not be read since ${failedSince}`,
        );
      }
      if (isJitClaimsOnly) {
        idpDegradedReasons.push('Directory API unavailable — using sign-in claims only');
      }
      if (zeroGroupsDiscovered) {
        idpDegradedReasons.push('Directory sync discovered 0 groups');
      }
      if (offboardSkippedReason) {
        idpDegradedReasons.push(`Auto-offboarding skipped: ${offboardSkippedReason}`);
      }
      if (!isLocalIdp && !idpSyncFresh) {
        idpDegradedReasons.push(
          idpConfig.lastSyncAt
            ? `Last synced ${idpConfig.lastSyncAt} (exceeds ${Math.round(staleThresholdMs / 60_000)}m staleness window)`
            : 'Enterprise SSO provider configured but directory sync has not run yet',
        );
      }

      const idpStatus: ComponentHealthCheck['status'] =
        idpDegradedReasons.length > 0
          ? 'degraded'
          : isLocalIdp
            ? 'unconfigured'
            : 'healthy';
      components.push({
        id: 'idp_sync',
        label: 'Directory sync',
        status: idpStatus,
        latencyMs: null,
        detail:
          idpDegradedReasons.length > 0
            ? idpDegradedReasons.join('; ')
            : isLocalIdp
              ? 'Local directory active'
              : `Last synced ${idpConfig.lastSyncAt} (interval ${idpConfig.syncIntervalMinutes}m)`,
      });

      if (credScan.expiringCredentials.length > 0) {
        const hasExpiredActive = credScan.expiredBoundToActiveModels.length > 0;
        const summaryNames = (
          hasExpiredActive ? credScan.expiredBoundToActiveModels : credScan.expiringCredentials
        )
          .map((c) =>
            c.expired
              ? `${c.displayName} (${c.provider}, expired)`
              : `${c.displayName} (${c.provider}, ${c.daysRemaining}d left)`,
          )
          .join(', ');
        const expiredCount = credScan.expiredBoundToActiveModels.length;
        const expiringCount = credScan.expiringCredentials.length;
        components.push({
          id: 'provider_credentials',
          label: 'Provider credentials',
          status: hasExpiredActive ? 'degraded' : 'healthy',
          latencyMs: null,
          detail: hasExpiredActive
            ? `${expiredCount} expired provider ${expiredCount === 1 ? 'credential' : 'credentials'} bound to active models: ${summaryNames}`
            : `${expiringCount} provider ${expiringCount === 1 ? 'credential' : 'credentials'} expiring within ${CREDENTIAL_EXPIRY_WINDOW_DAYS} days: ${summaryNames}`,
        });
      }

      components.push({
        id: 'scheduled_checks',
        label: 'Scheduled checks',
        latencyMs: null,
        ...describeScheduledChecks(probes.lastMaintenanceRun),
      });

      const hasConfiguredAlertEmailRecipients = (opsSettings.alertEmailRecipients ?? []).some(
        (recipient) => recipient.trim().length > 0,
      );
      const alertEmailRecipientsUnreachable =
        hasConfiguredAlertEmailRecipients && getEmailTransport() === 'none';
      const alertDeliverySummary = await describeAlertDelivery(services, opsSettings);
      components.push({
        id: 'alert_delivery',
        label: 'Alert delivery',
        latencyMs: null,
        ...alertDeliverySummary,
        detail: alertEmailRecipientsUnreachable
          ? `${alertDeliverySummary.detail} Alert email recipients are configured, so outbound alert emails are currently dropped.`
          : alertDeliverySummary.detail,
      });

      const [activeDevicesRes] = await Promise.all([
        services.repo.listEnrolledDevices({ status: 'active', page: 1, pageSize: 1 }),
      ]);
      const activeEnrolledDevices = activeDevicesRes.total;
      const { activePhase1Keys, activeLoopbackKeys, expiringWithin7dKeys } = keyCounts;

      const criticalDown =
        components.some((c) => c.id === 'postgres' && c.status === 'down') ||
        (redisConfigured &&
          opsSettings.failClosedOnRedisError &&
          components.some((c) => c.id === 'redis' && c.status === 'down')) ||
        components.some((c) => c.id === 'gateway' && c.status === 'down');
      // A status the console may not read is a fault only when the gateway shows one as well.
      const anyDegraded =
        components.some(
          (c) =>
            c.status === 'degraded' ||
            c.status === 'down' ||
            (c.status === 'needs_access' && c.workedLast24h === false),
        ) ||
        alertEmailRecipientsUnreachable ||
        slo24h.error5xxCount > 0 ||
        usageRowGap.last7Days > 0;

      const response: Omit<OpsHealthSummaryResponse, 'slo24h'> & {
        slo24h: ExtendedGatewaySloSummary;
        usageRowGap: UsageRowGapSummary;
        bqDroppedRowsToday: number;
        bqDroppedRows7d: number;
      } = {
        generatedAt: probes.generatedAt,
        overallStatus: criticalDown ? 'down' : anyDegraded ? 'degraded' : 'healthy',
        components,
        slo24h,
        workstationAuth: {
          mtlsEnabled: services.config.mtlsEnabled,
          allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
          activePhase1Keys,
          expiringWithin7dKeys,
          activeLoopbackKeys,
          activeEnrolledDevices,
        },
        lastIdpSyncAt: idpConfig.lastSyncAt,
        expiringCredentials: credScan.expiringCredentials,
        usageRowGap,
        bqDroppedRowsToday: usageRowGap.today,
        bqDroppedRows7d: usageRowGap.last7Days,
      };
      return response;
    },
  );

  type ModelArmorTemplateInspectionWithVerification = ModelArmorTemplateInspectionResponse & {
    modelArmorMode: ModelArmorMode;
    liveVerified: boolean;
    reason: string | null;
  };

  const MODEL_ARMOR_INSPECT_CACHE_TTL_MS = 60_000;
  const MAX_MODEL_ARMOR_INSPECT_CACHE_ENTRIES = 64;
  const modelArmorInspectCache = new Map<
    string,
    { expiresAtMs: number; value: ModelArmorTemplateInspectionWithVerification }
  >();

  const MDM_MODELS_CACHE_TTL_MS = 15_000;
  let mdmModelsCache: {
    expiresAtMs: number;
    detailedModels: LiteLlmDetailedModelInfo[] | null;
    servedSet: Set<string> | null;
  } | null = null;

  const resolveModelArmorAccessToken = async (
    fetchFn: typeof fetch,
  ): Promise<string> => {
    const envToken = (process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN ?? '').trim();
    if (envToken) return envToken;
    try {
      const metaRes = await fetchFn(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          method: 'GET',
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(1_500),
        },
      );
      if (metaRes.ok) {
        const metaJson = (await metaRes.json().catch(() => ({}))) as {
          access_token?: string;
        };
        return metaJson.access_token?.trim() ?? '';
      }
    } catch {
      // Local/non-GCE environments may not expose metadata server
    }
    return '';
  };

  app.get<{
    Querystring: {
      templateId?: string;
      projectId?: string;
      includeList?: string | boolean;
      force?: string | boolean;
    };
  }>('/api/v1/ops/model-armor/template', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (
      authUser &&
      authUser.role !== 'org_admin' &&
      authUser.role !== 'bu_admin' &&
      authUser.role !== 'security_auditor'
    ) {
      return reply.code(403).send({
        error: 'Only org_admin, bu_admin, or security_auditor can inspect Model Armor templates',
        code: 'FORBIDDEN_ROLE',
      });
    }

    if (req.query?.projectId && !assertPinnedGcpProjectId(services, req.query.projectId, reply)) {
      return;
    }

    const rawQueryTemplate =
      typeof req.query?.templateId === 'string' ? req.query.templateId.trim() : '';
    const includeList =
      req.query?.includeList === true ||
      (typeof req.query?.includeList === 'string' &&
        (req.query.includeList.trim() === '1' ||
          req.query.includeList.trim().toLowerCase() === 'true'));
    const force =
      req.query?.force === true ||
      (typeof req.query?.force === 'string' &&
        (req.query.force.trim() === '1' || req.query.force.trim().toLowerCase() === 'true'));

    if (rawQueryTemplate && !isValidModelArmorTemplateId(rawQueryTemplate)) {
      return reply.code(400).send({
        error: 'Invalid Model Armor templateId format',
        code: 'INVALID_TEMPLATE_ID',
      });
    }

    const opsSettings = await services.repo.getOpsSettings();
    const modelArmorMode: ModelArmorMode =
      opsSettings.modelArmorMode === 'enforce_mask' ||
      opsSettings.modelArmorMode === 'observe_only' ||
      opsSettings.modelArmorMode === 'disabled'
        ? opsSettings.modelArmorMode
        : 'observe_only';
    const gcpProjectId = resolveDeploymentGcpProjectId(services);
    const opsTpl = (opsSettings.modelArmorTemplateId ?? '').trim();
    const envTpl = (process.env.MODEL_ARMOR_TEMPLATE_ID ?? '').trim();
    const hasCustomOpsTpl = Boolean(opsTpl && opsTpl !== DEFAULT_OPS_SETTINGS.modelArmorTemplateId);
    const configuredTemplate = hasCustomOpsTpl
      ? opsTpl
      : envTpl || (gcpProjectId || opsTpl.startsWith('projects/') ? opsTpl : '');

    const targetTpl = rawQueryTemplate || configuredTemplate;
    const resMatch = SAFE_MODEL_ARMOR_RESOURCE_RE.exec(targetTpl);
    if (
      rawQueryTemplate &&
      resMatch &&
      ((gcpProjectId && resMatch[1] !== gcpProjectId) ||
        (!gcpProjectId && services.config.nodeEnv === 'production'))
    ) {
      return reply.code(400).send({
        error: 'Model Armor template must belong to the deployment Google Cloud project',
        code: 'INVALID_TEMPLATE_ID',
      });
    }
    const resolvedProjectId = resMatch?.[1] || gcpProjectId;
    const resolvedLocation = (
      resMatch?.[2] ||
      process.env.MODEL_ARMOR_LOCATION ||
      resolveDefaultGcpRegion()
    ).trim();
    const shortTemplateId = resMatch?.[3] || (targetTpl || null);

    const canViewSoc = Boolean(getRoleCapabilities(authUser?.role ?? 'org_admin').canViewSocPromptAudit);
    const socScopeKey = canViewSoc
      ? authUser?.role === 'bu_admin'
        ? `bu:${authUser.buId}`
        : 'org'
      : 'none';
    const baseCacheKey = `${resolvedProjectId ?? ''}|${resolvedLocation}|${targetTpl}|${includeList}|${modelArmorMode}`;
    const socCachePrefix = `${baseCacheKey}|soc:`;
    const scopedCacheKey = `${socCachePrefix}${socScopeKey}`;
    const nowMs = Date.now();
    if (!force) {
      const cachedScoped = modelArmorInspectCache.get(scopedCacheKey);
      if (cachedScoped && nowMs < cachedScoped.expiresAtMs) {
        modelArmorInspectCache.delete(scopedCacheKey);
        modelArmorInspectCache.set(scopedCacheKey, cachedScoped);
        return { ...cachedScoped.value, modelArmorMode };
      }
      const cachedShared = modelArmorInspectCache.get(baseCacheKey);
      if (cachedShared && nowMs < cachedShared.expiresAtMs) {
        modelArmorInspectCache.delete(baseCacheKey);
        modelArmorInspectCache.set(baseCacheKey, cachedShared);
        return { ...cachedShared.value, modelArmorMode };
      }
    } else {
      modelArmorInspectCache.delete(baseCacheKey);
      for (const key of Array.from(modelArmorInspectCache.keys())) {
        if (key.startsWith(socCachePrefix)) {
          modelArmorInspectCache.delete(key);
        }
      }
    }

    const checkedAt = new Date(nowMs).toISOString();
    const emptyState = buildEmptyModelArmorFilterState(resolvedLocation);
    const rawFetchFn: typeof fetch =
      services.oidcFetchImpl ?? resolveOptionalTestFetch() ?? ((u, init) => fetch(u, init));
    const safeFetchImplOpt = services.oidcFetchImpl ?? resolveOptionalTestFetch();
    const fetchFn: typeof fetch = (input, init) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('http://metadata.google.internal/')) {
        return rawFetchFn(input, init);
      }
      return safeFetchPublicHttps(urlStr, init, {
        label: 'Model Armor inspection',
        redirect: 'error',
        timeoutMs: 4_000,
        maxBytes: 2 * 1024 * 1024,
        skipDnsLookup: services.config.nodeEnv === 'test',
        fetchImpl: safeFetchImplOpt,
      });
    };

    const host =
      resolvedLocation === 'global'
        ? 'https://modelarmor.googleapis.com'
        : `https://modelarmor.${resolvedLocation}.rep.googleapis.com`;

    const fetchAvailableTemplates = async (
      token: string,
      projId: string | null,
    ): Promise<ModelArmorTemplateOption[] | undefined> => {
      if (!includeList || !token || !projId) return undefined;
      try {
        const listUrl = `${host}/v1/projects/${encodeURIComponent(projId)}/locations/${encodeURIComponent(resolvedLocation)}/templates?pageSize=50`;
        const listRes = await fetchFn(listUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(4_000),
        });
        if (!listRes.ok) {
          await listRes.text().catch(() => '');
          return undefined;
        }
        const body = (await listRes.json().catch(() => ({}))) as { templates?: unknown };
        const rawTemplates = Array.isArray(body.templates) ? body.templates : [];
        const options: ModelArmorTemplateOption[] = [];
        for (const item of rawTemplates) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const resourceName = readNonEmptyStr(rec.name);
          if (!resourceName) continue;
          const m = SAFE_MODEL_ARMOR_RESOURCE_RE.exec(resourceName);
          const id = m?.[3] || resourceName.split('/').pop() || resourceName;
          const loc = m?.[2] || resolvedLocation;
          options.push({
            templateId: id,
            location: loc,
            resourceName,
            displayName: id,
            updatedAt: readNonEmptyStr(rec.updateTime ?? rec.createTime) ?? null,
          });
        }
        return options;
      } catch {
        return undefined;
      }
    };

    const loadObservedSdpCategories = async (): Promise<string[]> => {
      if (!canViewSoc) return [];
      const buFilter = authUser?.role === 'bu_admin' ? authUser.buId : undefined;
      try {
        const socRes = services.bqTelemetry.isSocEnabled
          ? await services.bqTelemetry.listSocAuditEvents({
              limit: 100,
              ...(buFilter ? { buId: buFilter } : {}),
            })
          : await services.repo.listSocAuditEvents({
              limit: 100,
              ...(buFilter ? { buId: buFilter } : {}),
            });
        const seen = new Set<string>();
        for (const ev of socRes.events ?? []) {
          for (const rawFinding of ev.detectedFindings ?? []) {
            const clean = String(rawFinding ?? '').trim();
            if (!clean) continue;
            const upper = clean.toUpperCase();
            if (NON_SDP_FINDING_MARKERS.has(upper) || upper.startsWith('RAI_')) continue;
            seen.add(clean);
          }
        }
        await recordAdminAudit(services, req, {
          action: 'soc.view',
          targetType: 'model_armor_template',
          targetId: shortTemplateId ?? 'default',
          buId: buFilter ?? null,
          summary: `Inspected observed SDP infoType categories for Model Armor template (${seen.size} found)`,
          after: { count: seen.size, buScoped: Boolean(buFilter) },
        });
        return Array.from(seen).sort();
      } catch {
        return [];
      }
    };

    const cacheAndReturn = (
      result: ModelArmorTemplateInspectionResponse,
      isSocScoped = false,
    ): ModelArmorTemplateInspectionWithVerification => {
      const liveVerified = result.status === 'live';
      const reason = liveVerified
        ? null
        : result.note?.trim() || 'Model Armor template could not be verified.';
      const enriched: ModelArmorTemplateInspectionWithVerification = {
        ...result,
        modelArmorMode,
        liveVerified,
        reason,
      };
      const targetCacheKey = isSocScoped ? scopedCacheKey : baseCacheKey;
      if (isSocScoped) {
        modelArmorInspectCache.delete(baseCacheKey);
      } else {
        for (const key of Array.from(modelArmorInspectCache.keys())) {
          if (key.startsWith(socCachePrefix)) {
            modelArmorInspectCache.delete(key);
          }
        }
      }
      if (
        modelArmorInspectCache.size >= MAX_MODEL_ARMOR_INSPECT_CACHE_ENTRIES &&
        !modelArmorInspectCache.has(targetCacheKey)
      ) {
        const oldestKey = modelArmorInspectCache.keys().next().value;
        if (oldestKey !== undefined) modelArmorInspectCache.delete(oldestKey);
      }
      modelArmorInspectCache.delete(targetCacheKey);
      modelArmorInspectCache.set(targetCacheKey, {
        expiresAtMs: Date.now() + MODEL_ARMOR_INSPECT_CACHE_TTL_MS,
        value: enriched,
      });
      return enriched;
    };

    const modelArmorDisabled =
      !rawQueryTemplate &&
      (opsSettings.modelArmorMode === 'disabled' ||
        (process.env.MODEL_ARMOR_ENABLED ?? 'true').trim().toLowerCase() === 'false');

    if (targetTpl && !isValidModelArmorTemplateId(targetTpl)) {
      return cacheAndReturn({
        ...emptyState,
        status: 'unconfigured',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: null,
        checkedAt,
        note: 'Configured Model Armor template ID is invalid.',
      });
    }

    if (resMatch && gcpProjectId && resMatch[1] !== gcpProjectId) {
      return cacheAndReturn({
        ...emptyState,
        status: 'unconfigured',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: null,
        checkedAt,
        note: 'Configured Model Armor template must belong to the deployment Google Cloud project.',
      });
    }

    if (resolvedLocation !== 'global' && !SAFE_VERTEX_LOCATION_REGEX.test(resolvedLocation)) {
      return cacheAndReturn({
        ...emptyState,
        status: 'unconfigured',
        templateId: shortTemplateId,
        location: null,
        latencyMs: null,
        checkedAt,
        note: 'Configured Model Armor location is invalid.',
      });
    }

    if (modelArmorDisabled || !targetTpl) {
      const accessToken = includeList ? await resolveModelArmorAccessToken(fetchFn) : '';
      const availableTemplates = await fetchAvailableTemplates(accessToken, gcpProjectId ?? resolvedProjectId);
      return cacheAndReturn({
        ...emptyState,
        status: 'unconfigured',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: null,
        checkedAt,
        ...(availableTemplates ? { availableTemplates } : {}),
        note: modelArmorDisabled
          ? 'Model Armor prompt protection is disabled in workspace settings.'
          : 'No Model Armor template is configured yet.',
      });
    }

    const accessToken = await resolveModelArmorAccessToken(fetchFn);
    if (!accessToken) {
      return cacheAndReturn({
        ...emptyState,
        status: services.litellmClient.isRemote ? 'needs_access' : 'local_dev',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: null,
        checkedAt,
        note: services.litellmClient.isRemote
          ? 'Could not obtain Google Cloud access credentials to inspect Model Armor. Verify the service account is attached and granted roles/modelarmor.viewer.'
          : 'Running in local development without Google Cloud credentials. Live Model Armor template filters load automatically on Cloud Run.',
      });
    }

    if (!resMatch && !resolvedProjectId) {
      return cacheAndReturn({
        ...emptyState,
        status: services.litellmClient.isRemote ? 'unconfigured' : 'local_dev',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: null,
        checkedAt,
        note: `Model Armor template '${targetTpl}' requires a Google Cloud project ID or full resource name.`,
      });
    }

    const templateResource = resMatch
      ? targetTpl
      : `projects/${encodeURIComponent(resolvedProjectId!)}/locations/${encodeURIComponent(resolvedLocation)}/templates/${encodeURIComponent(targetTpl)}`;
    const templateUrl = `${host}/v1/${templateResource}`;

    const startedMs = Date.now();
    try {
      const [tplRes, availableTemplates] = await Promise.all([
        fetchFn(templateUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(4_000),
        }),
        fetchAvailableTemplates(accessToken, resolvedProjectId),
      ]);
      const latencyMs = Math.max(1, Date.now() - startedMs);

      if (tplRes.status === 401 || tplRes.status === 403) {
        const errBody = await tplRes.text().catch(() => '');
        const isDisabled = /SERVICE_DISABLED/.test(errBody);
        return cacheAndReturn({
          ...emptyState,
          status: 'needs_access',
          templateId: shortTemplateId,
          location: resolvedLocation || null,
          latencyMs,
          checkedAt,
          ...(availableTemplates ? { availableTemplates } : {}),
          note: isDisabled
            ? 'The Model Armor API is disabled in this Google Cloud project.'
            : 'The console service account lacks permission to read Model Armor templates (grant roles/modelarmor.viewer).',
        });
      }

      if (tplRes.status === 404) {
        await tplRes.text().catch(() => '');
        return cacheAndReturn({
          ...emptyState,
          status: 'unconfigured',
          templateId: shortTemplateId,
          location: resolvedLocation || null,
          latencyMs,
          checkedAt,
          ...(availableTemplates ? { availableTemplates } : {}),
          note: `Model Armor template '${shortTemplateId ?? targetTpl}' was not found in ${resolvedLocation}.`,
        });
      }

      if (!tplRes.ok) {
        await tplRes.text().catch(() => '');
        const statusClass = tplRes.status >= 400 && tplRes.status < 500 ? '4xx' : '5xx';
        console.warn(
          `[model-armor-inspect] Template lookup ${statusClass} response (status=${tplRes.status}, location=${resolvedLocation}): ${statusClass === '4xx' ? 'client/request error' : 'upstream server error'}`,
        );
        return cacheAndReturn({
          ...emptyState,
          status: 'needs_access',
          templateId: shortTemplateId,
          location: resolvedLocation || null,
          latencyMs,
          checkedAt,
          ...(availableTemplates ? { availableTemplates } : {}),
          note:
            statusClass === '4xx'
              ? `Model Armor template lookup rejected request (HTTP ${tplRes.status} client error).`
              : `Model Armor template lookup failed — upstream unavailable (HTTP ${tplRes.status} server error).`,
        });
      }

      const rawJson = (await tplRes.json().catch(() => null)) as unknown;
      const parsedFilters = parseModelArmorTemplateFilterConfig(rawJson, resolvedLocation);

      const configuredMatch = SAFE_MODEL_ARMOR_RESOURCE_RE.exec(configuredTemplate);
      const configuredShortId = configuredMatch?.[3] || configuredTemplate;
      const isActiveTemplate =
        !rawQueryTemplate ||
        rawQueryTemplate === configuredTemplate ||
        (Boolean(shortTemplateId) &&
          Boolean(configuredShortId) &&
          shortTemplateId === configuredShortId &&
          (!configuredMatch?.[1] || resolvedProjectId === configuredMatch[1]) &&
          (!configuredMatch?.[2] || resolvedLocation === configuredMatch[2]));
      if (isActiveTemplate && rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
        const rec = rawJson as Record<string, unknown>;
        const updateTime = readNonEmptyStr(rec.updateTime ?? rec.update_time);
        if (updateTime) {
          await services.budgetEngine.setModelArmorTemplateUpdatedAt(updateTime);
        }
      }

      // Best-effort Cloud DLP inspectTemplate lookup for configured infoTypes
      let dlpResolved = false;
      const inspectTemplatePath = parsedFilters.sdp.inspectTemplate;
      const dlpProjectMatch = inspectTemplatePath
        ? /^projects\/([^/]+)\//.exec(inspectTemplatePath)
        : null;
      const dlpProjectAllowed =
        !dlpProjectMatch || !gcpProjectId || dlpProjectMatch[1] === gcpProjectId;
      if (
        inspectTemplatePath &&
        dlpProjectAllowed &&
        !inspectTemplatePath.includes('..') &&
        SAFE_DLP_INSPECT_TEMPLATE_RE.test(inspectTemplatePath)
      ) {
        try {
          const dlpRes = await fetchFn(
            `https://dlp.googleapis.com/v2/${inspectTemplatePath}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
              redirect: 'error',
              signal: AbortSignal.timeout(3_000),
            },
          );
          if (dlpRes.ok) {
            const dlpJson = (await dlpRes.json().catch(() => ({}))) as {
              inspectConfig?: { infoTypes?: Array<{ name?: unknown }> };
            };
            const rawInfoTypes = dlpJson?.inspectConfig?.infoTypes;
            if (Array.isArray(rawInfoTypes)) {
              const infoTypeNames = Array.from(
                new Set(
                  rawInfoTypes
                    .map((it) => readNonEmptyStr(it?.name))
                    .filter((n): n is string => Boolean(n)),
                ),
              );
              if (infoTypeNames.length > 0) {
                parsedFilters.sdp.infoTypes = infoTypeNames;
                parsedFilters.sdp.infoTypesSource = 'dlp_api';
                dlpResolved = true;
              }
            }
          } else {
            await dlpRes.text().catch(() => '');
          }
        } catch {
          // Fall through cleanly to observed SOC findings
        }
      }

      let usedObservedSocFallback = false;
      if (!dlpResolved && parsedFilters.sdp.mode !== 'disabled') {
        usedObservedSocFallback = true;
        const observed = await loadObservedSdpCategories();
        if (observed.length > 0) {
          parsedFilters.sdp.infoTypes = observed;
          parsedFilters.sdp.infoTypesSource = 'observed';
        } else {
          parsedFilters.sdp.infoTypes = [];
          parsedFilters.sdp.infoTypesSource = 'none';
        }
      }

      const regionalNote = !parsedFilters.maliciousUris.regionSupported
        ? `Malicious URI scanning is not available in ${resolvedLocation}.`
        : undefined;

      return cacheAndReturn(
        {
          ...parsedFilters,
          status: 'live',
          templateId: shortTemplateId,
          location: resolvedLocation || null,
          latencyMs,
          checkedAt,
          ...(availableTemplates ? { availableTemplates } : {}),
          ...(regionalNote ? { note: regionalNote } : {}),
        },
        usedObservedSocFallback,
      );
    } catch (err) {
      return cacheAndReturn({
        ...emptyState,
        status: 'needs_access',
        templateId: shortTemplateId,
        location: resolvedLocation || null,
        latencyMs: Math.max(1, Date.now() - startedMs),
        checkedAt,
        note: `Model Armor inspection failed: ${err instanceof Error ? err.message : 'unreachable'}`,
      });
    }
  });

  // -------------------------------------------------------------------------
  // Operations & Guardrail Settings CRUD
  // -------------------------------------------------------------------------

  const OpsSettingsRouteUpdateSchema = UpdateOpsSettingsInputSchema.extend({
    modelArmorTemplateId: z
      .string()
      .trim()
      .min(1)
      .max(288)
      .refine(isValidModelArmorTemplateId, {
        message:
          'Model Armor template ID must be a valid short ID or full projects/<project>/locations/<location>/templates/<id> resource name.',
      })
      .optional(),
    evalDefaultMaxBudgetUsd: z.number().min(0.1).max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
    evalHardMaxBudgetUsd: z.number().min(0.1).max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
  });

  app.get('/api/v1/ops/settings', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser && services.config.authMode !== 'dev_open') {
      return reply.code(401).send({
        error: 'Authentication is required to view operations settings',
        code: 'UNAUTHORIZED',
      });
    }
    if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
      return reply.code(403).send({
        error: 'Only org_admin or bu_admin can view operations settings',
        code: 'FORBIDDEN_ROLE',
      });
    }
    let settings = await services.repo.getOpsSettings();
    const now = new Date();
    if (resolveEffectiveBillingCycleStartDay(settings, now).shouldPromote) {
      try {
        await services.budgetEngine.getOrgPeriodConfig(now);
        settings = await services.repo.getOpsSettings();
      } catch (err) {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Could not promote due billing cycle rollover while reading settings',
        );
      }
    }
    const plainSlack = decryptWebhookUrl(
      settings.slackWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    const plainTeams = decryptWebhookUrl(
      settings.teamsWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    const isNonOrgAdmin = Boolean(authUser && authUser.role !== 'org_admin');
    const slackWebhookUrl = plainSlack
      ? isNonOrgAdmin
        ? redactSecretUrlForAudit(plainSlack)
        : plainSlack
      : settings.slackWebhookUrl?.trim()
        ? isNonOrgAdmin
          ? '[REDACTED]'
          : null
        : null;
    const teamsWebhookUrl = plainTeams
      ? isNonOrgAdmin
        ? redactSecretUrlForAudit(plainTeams)
        : plainTeams
      : settings.teamsWebhookUrl?.trim()
        ? isNonOrgAdmin
          ? '[REDACTED]'
          : null
        : null;
    return {
      ...settings,
      slackWebhookUrl,
      teamsWebhookUrl,
      slackWebhookConfigured: Boolean(plainSlack || settings.slackWebhookUrl?.trim()),
      teamsWebhookConfigured: Boolean(plainTeams || settings.teamsWebhookUrl?.trim()),
      evalDefaultMaxBudgetUsd: settings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD,
      evalHardMaxBudgetUsd: settings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
    };
  });

  const handleUpdateOpsSettings = async (req: FastifyRequest, reply: FastifyReply) => {
    const input = parseOrReply(OpsSettingsRouteUpdateSchema, req.body, reply);
    if (!input) return;
    if (input.modelArmorTemplateId) {
      const tplMatch = SAFE_MODEL_ARMOR_RESOURCE_RE.exec(input.modelArmorTemplateId);
      const deploymentProject = resolveDeploymentGcpProjectId(services);
      if (tplMatch && deploymentProject && tplMatch[1] !== deploymentProject) {
        return reply.code(400).send({
          code: 'INVALID_TEMPLATE_ID',
          error: `Model Armor template must belong to deployment project '${deploymentProject}'.`,
        });
      }
    }
    const before = await services.repo.getOpsSettings();
    if (
      input.expectedUpdatedAt &&
      input.expectedUpdatedAt.trim().length > 0 &&
      input.expectedUpdatedAt.trim() !== before.updatedAt
    ) {
      return reply.code(409).send({
        code: 'STALE_SETTINGS',
        error: 'Settings were modified in another tab or panel. Reload and retry.',
        currentUpdatedAt: before.updatedAt,
      });
    }
    const nextEvalHardMaxBudgetUsd =
      input.evalHardMaxBudgetUsd ?? before.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD;
    const nextEvalDefaultMaxBudgetUsd =
      input.evalDefaultMaxBudgetUsd ?? before.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD;
    if (nextEvalDefaultMaxBudgetUsd > nextEvalHardMaxBudgetUsd) {
      return reply.code(400).send({
        code: 'INVALID_EVAL_BUDGET_BOUNDS',
        error: `evalDefaultMaxBudgetUsd ($${nextEvalDefaultMaxBudgetUsd.toFixed(2)}) cannot exceed evalHardMaxBudgetUsd ($${nextEvalHardMaxBudgetUsd.toFixed(2)}).`,
      });
    }
    if (typeof input.minClientVersion === 'string' && input.minClientVersion.length > 0) {
      const servedVersion = await resolveServedClientVersion(services, before);
      if (
        /^\d+\.\d+\.\d+$/.test(servedVersion) &&
        compareSemver(input.minClientVersion, servedVersion) > 0
      ) {
        return reply.code(400).send({
          code: 'MIN_VERSION_TOO_HIGH',
          error: `Your server hands out version ${servedVersion}. A higher minimum would stop everyone.`,
        });
      }
    }
    for (const [field, modelId] of [
      ['copilotDefaultModelId', input.copilotDefaultModelId],
      ['copilotSmallTaskModelId', input.copilotSmallTaskModelId],
      ['claudeCodeDefaultModelId', input.claudeCodeDefaultModelId],
      ['claudeCodeSmallTaskModelId', input.claudeCodeSmallTaskModelId],
      ['claudeCodeOpusModelId', input.claudeCodeOpusModelId],
      ['claudeCodeSonnetModelId', input.claudeCodeSonnetModelId],
      ['codexDefaultModelId', input.codexDefaultModelId],
    ] as const) {
      if (typeof modelId === 'string' && modelId.length > 0 && modelId !== (before[field] ?? null)) {
        const found = await services.repo.getModel(modelId);
        if (!found) {
          return reply.code(400).send({
            code: 'MODEL_NOT_FOUND',
            error: `Model '${modelId}' in ${field} was not found in the model catalog.`,
          });
        }
      }
    }
    const { expectedUpdatedAt: _expectedUpdatedAt, ...updatePayload } = input;
    const plainBeforeSlack = decryptWebhookUrl(
      before.slackWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    const plainBeforeTeams = decryptWebhookUrl(
      before.teamsWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    // Schedule billing-cycle start day changes for the end of the active period so counters
    // never jump to a prior month or merge two periods mid-month.
    const now = new Date();
    const effectiveBefore = resolveEffectiveBillingCycleStartDay(before, now);
    const activeBillingDay = effectiveBefore.billingCycleStartDay;
    const prevResetTz = normalizeTimeZone(before.defaultResetTimezone);
    const nextResetTz = normalizeTimeZone(
      updatePayload.defaultResetTimezone ?? before.defaultResetTimezone,
    );
    const resetTzChanged =
      updatePayload.defaultResetTimezone !== undefined && nextResetTz !== prevResetTz;
    const nextOpsPayload = { ...updatePayload };
    for (const [field, prevPlain, prevRaw] of [
      ['slackWebhookUrl', plainBeforeSlack, before.slackWebhookUrl],
      ['teamsWebhookUrl', plainBeforeTeams, before.teamsWebhookUrl],
    ] as const) {
      const incoming = nextOpsPayload[field];
      if (incoming === undefined) continue;
      const trimmed = typeof incoming === 'string' ? incoming.trim() : '';
      if (!trimmed) {
        nextOpsPayload[field] = null;
        continue;
      }
      if (prevPlain && (trimmed === redactSecretUrlForAudit(prevPlain) || trimmed === '[REDACTED]')) {
        delete nextOpsPayload[field];
        continue;
      }
      if (prevPlain && trimmed === prevPlain && isEncryptedWebhookUrl(prevRaw)) {
        delete nextOpsPayload[field];
        continue;
      }
      nextOpsPayload[field] = encryptWebhookUrl(
        trimmed,
        services.config,
        services.sessionSecret,
      );
    }
    if (effectiveBefore.shouldPromote) {
      nextOpsPayload.billingCycleStartDay = activeBillingDay;
      if (nextOpsPayload.pendingBillingCycleStartDay === undefined) {
        nextOpsPayload.pendingBillingCycleStartDay = null;
        nextOpsPayload.pendingBillingCycleEffectiveAt = null;
      }
    }
    if (updatePayload.billingCycleStartDay !== undefined) {
      const requestedDay = normalizeBillingCycleStartDay(updatePayload.billingCycleStartDay);
      nextOpsPayload.billingCycleStartDay = activeBillingDay;
      if (requestedDay !== activeBillingDay) {
        nextOpsPayload.pendingBillingCycleStartDay = requestedDay;
        nextOpsPayload.pendingBillingCycleEffectiveAt = getNextBillingCycleResetIso(
          now,
          nextResetTz,
          activeBillingDay,
        );
      } else if (updatePayload.pendingBillingCycleStartDay === undefined) {
        nextOpsPayload.pendingBillingCycleStartDay = null;
        nextOpsPayload.pendingBillingCycleEffectiveAt = null;
      }
    }
    if (nextOpsPayload.pendingBillingCycleStartDay === null) {
      nextOpsPayload.pendingBillingCycleEffectiveAt = null;
    } else if (
      nextOpsPayload.pendingBillingCycleStartDay !== undefined &&
      updatePayload.billingCycleStartDay === undefined
    ) {
      const requestedPending = normalizeBillingCycleStartDay(
        nextOpsPayload.pendingBillingCycleStartDay,
      );
      if (requestedPending === activeBillingDay) {
        nextOpsPayload.pendingBillingCycleStartDay = null;
        nextOpsPayload.pendingBillingCycleEffectiveAt = null;
      } else if (!nextOpsPayload.pendingBillingCycleEffectiveAt) {
        nextOpsPayload.pendingBillingCycleStartDay = requestedPending;
        nextOpsPayload.pendingBillingCycleEffectiveAt = getNextBillingCycleResetIso(
          now,
          nextResetTz,
          activeBillingDay,
        );
      }
    }
    if (resetTzChanged && nextOpsPayload.pendingBillingCycleStartDay !== null) {
      const finalPendingRaw =
        nextOpsPayload.pendingBillingCycleStartDay !== undefined
          ? nextOpsPayload.pendingBillingCycleStartDay
          : effectiveBefore.pendingBillingCycleStartDay;
      if (
        finalPendingRaw !== null &&
        finalPendingRaw !== undefined &&
        normalizeBillingCycleStartDay(finalPendingRaw) !== activeBillingDay
      ) {
        nextOpsPayload.pendingBillingCycleEffectiveAt = getNextBillingCycleResetIso(
          now,
          nextResetTz,
          activeBillingDay,
        );
      }
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin', updatePayload.updatedBy);
    const updated = await services.repo.upsertOpsSettings({
      ...nextOpsPayload,
      updatedBy: actorEmail,
    });
    if (
      updatePayload.modelArmorMode !== undefined ||
      updatePayload.modelArmorTemplateId !== undefined
    ) {
      modelArmorInspectCache.clear();
    }
    if (
      updatePayload.modelArmorTemplateId !== undefined &&
      updatePayload.modelArmorTemplateId !== before.modelArmorTemplateId
    ) {
      await services.budgetEngine.setModelArmorTemplateUpdatedAt(null);
    }
    await services.budgetEngine.syncOpsSettingsToRedis(updated);
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    // Keep the organization's default member allowance aligned when Settings -> General edits defaults
    if (
      updatePayload.defaultUserMonthlyUsdLimit !== undefined ||
      updatePayload.defaultUserDailyUsdLimit !== undefined
    ) {
      const orgs = await services.repo.listOrganizations();
      const org = orgs[0];
      if (org) {
        const orgPol = await services.repo.getBudgetPolicy('org', org.orgId);
        if (orgPol) {
          const syncedOrgPol = await services.repo.upsertBudgetPolicy('org', org.orgId, {
            monthlyUsdLimit: orgPol.monthlyUsdLimit,
            monthlyUncapped: orgPol.monthlyUncapped,
            dailyUsdLimit: orgPol.dailyUsdLimit,
            ...(updatePayload.defaultUserDailyUsdLimit !== undefined
              ? { defaultMemberDailyUsdLimit: updated.defaultUserDailyUsdLimit ?? null }
              : {}),
            ...(updatePayload.defaultUserMonthlyUsdLimit !== undefined
              ? {
                  defaultMemberMonthlyUsdLimit: updated.defaultUserMonthlyUsdLimit ?? 200,
                  defaultMemberMonthlyUncapped: false,
                }
              : {}),
            updatedBy: actorEmail,
          });
          await services.budgetEngine.syncPolicyToRedis(syncedOrgPol);
        }
      }
    }

    const plainUpdatedSlack = decryptWebhookUrl(
      updated.slackWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    const plainUpdatedTeams = decryptWebhookUrl(
      updated.teamsWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    const settingsDiff = buildOpsSettingsAuditDiff(
      { ...before, slackWebhookUrl: plainBeforeSlack, teamsWebhookUrl: plainBeforeTeams },
      { ...updated, slackWebhookUrl: plainUpdatedSlack, teamsWebhookUrl: plainUpdatedTeams },
    );
    await recordAdminAudit(services, req, {
      action: 'ops.settings_update',
      targetType: 'ops_settings',
      targetId: 'global',
      buId: null,
      summary:
        settingsDiff.changedFields.length > 0
          ? `Updated Ops guardrails (changed: ${settingsDiff.changedFields.join(', ')})`
          : 'Updated Ops guardrails (no field changes)',
      before: settingsDiff.before,
      after: settingsDiff.after,
    });
    return {
      ...updated,
      slackWebhookUrl: plainUpdatedSlack,
      teamsWebhookUrl: plainUpdatedTeams,
      slackWebhookConfigured: Boolean(plainUpdatedSlack),
      teamsWebhookConfigured: Boolean(plainUpdatedTeams),
    };
  };

  app.put('/api/v1/ops/settings', handleUpdateOpsSettings);
  app.patch('/api/v1/ops/settings', handleUpdateOpsSettings);

  // Live Slack / Microsoft Teams Alert Webhook Test (SSRF-guarded public HTTPS only)
  app.post('/api/v1/ops/test-webhook', async (req, reply) => {
    const input = parseOrReply(TestWebhookInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    const storedChannelUrl =
      input.channel === 'slack' ? opsSettings.slackWebhookUrl : opsSettings.teamsWebhookUrl;
    const targetUrl = (
      input.webhookUrl?.trim() ||
      decryptWebhookUrl(storedChannelUrl, services.config, services.sessionSecret) ||
      ''
    ).trim();

    if (!targetUrl) {
      return reply.code(400).send({
        error: `No ${input.channel === 'slack' ? 'Slack' : 'Microsoft Teams'} webhook URL configured or provided`,
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }
    if (!isSafeHttpsIssuerUrl(targetUrl)) {
      return reply.code(400).send({
        error: 'Webhook URL must be a public HTTPS endpoint (private/link-local hosts are blocked)',
        code: 'UNSAFE_WEBHOOK_URL',
      });
    }

    const hostLabel = opsSettings.controlPlaneHost || services.config.controlPlaneHost;
    const payload =
      input.channel === 'slack'
        ? {
            text: `${BRAND_NAME} webhook test — connection verified (${hostLabel}).`,
          }
        : {
            '@type': 'MessageCard',
            '@context': 'http://schema.org/extensions',
            summary: `${BRAND_NAME} Webhook Test`,
            themeColor: '2E6FFF',
            title: `${BRAND_NAME} Alert Webhook Verified`,
            text: `Budget guardrail notifications from ${hostLabel} are connected and delivering properly.`,
          };

    try {
      const res = await safeFetchPublicHttps(
        targetUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        {
          label: `${input.channel} webhook`,
          redirect: 'error',
          timeoutMs: 8_000,
          maxBytes: 1 * 1024 * 1024,
          skipDnsLookup: services.config.nodeEnv === 'test',
          fetchImpl: resolveOptionalTestFetch(),
        },
      );
      const response: TestWebhookResponse = {
        ok: res.ok,
        channel: input.channel,
        statusCode: res.status,
        message: res.ok
          ? `Test alert delivered to ${input.channel === 'slack' ? 'Slack' : 'Microsoft Teams'}.`
          : `Webhook returned an error (status ${res.status}). Verify the channel webhook URL and permissions.`,
      };
      return response;
    } catch (err) {
      if (
        err instanceof SsrfGuardError &&
        (err.code === 'SSRF_BLOCKED' || err.code === 'SSRF_REDIRECT_BLOCKED')
      ) {
        return reply.code(400).send({
          error: `Webhook URL did not pass security validation: ${err.message}`,
          code: 'UNSAFE_WEBHOOK_URL',
        });
      }
      const response: TestWebhookResponse = {
        ok: false,
        channel: input.channel,
        message: `Webhook delivery failed: ${err instanceof Error ? err.message : 'network error'}`,
      };
      return response;
    }
  });

  // Sends a real email to the saved alert recipients and reports what the mail server answered
  app.post('/api/v1/ops/test-email', async (req) => {
    const result = await sendTestEmail(services, { log: req.log });
    await recordAdminAudit(services, req, {
      action: 'ops.test_email',
      targetType: 'ops_settings',
      targetId: 'alert_email',
      summary: `Test email: ${result.message}`,
      after: { ok: result.ok, transport: result.transport, recipients: result.recipients },
    });
    return result;
  });

  // Bulk-revoke all active Phase 1 static virtual keys (Testing / POC Only -> Production mTLS cutover)
  app.post('/api/v1/ops/revoke-phase1-keys', async (req, reply) => {
    const input = parseOrReply(RevokePhase1KeysInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const activePhase1 = await services.repo.listIssuedKeys({
      activeOnly: true,
      authPhase: 'phase1_portal',
    });

    const revokedAt = new Date().toISOString();
    let revokedCount = 0;
    let litellmRevokedCount = 0;
    const failedKeyIds: string[] = [];
    let firstDeleteError: unknown = null;
    let opsSettings: OpsSettings | null = null;

    try {
      for (const key of activePhase1) {
        const updated = await services.repo.revokeIssuedKey(key.keyId, input.reason, revokedAt);
        if (updated) {
          revokedCount += 1;
        }
        try {
          await services.litellmClient.deleteKey(key.litellmKeyHash);
          litellmRevokedCount += 1;
        } catch (err) {
          failedKeyIds.push(key.keyId);
          if (!firstDeleteError) firstDeleteError = err;
          await services.repo
            .enqueueRevocationOutbox({
              kind: 'litellm_delete_key',
              targetId: key.litellmKeyHash,
              payload: {
                keyId: key.keyId,
                keyHash: key.litellmKeyHash,
                userId: key.userId,
                reason: input.reason,
              },
              lastError: err instanceof Error ? err.message : String(err),
            })
            .catch(() => {});
        }
      }

      opsSettings = await services.repo.getOpsSettings();
      if (input.disablePhase1 && opsSettings.allowPhase1StaticKeys) {
        opsSettings = await services.repo.upsertOpsSettings({
          allowPhase1StaticKeys: false,
          updatedBy: actorEmail,
        });
        await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
      }
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

      if (firstDeleteError) {
        throw firstDeleteError;
      }
    } finally {
      const partialFailure = failedKeyIds.length > 0 || Boolean(firstDeleteError);
      await recordAdminAudit(services, req, {
        action: 'ops.revoke_phase1_keys',
        targetType: 'phase1_keys',
        targetId: 'all',
        buId: null,
        summary: partialFailure
          ? `Revoked ${revokedCount} Phase 1 static ${revokedCount === 1 ? 'key' : 'keys'} with partial gateway failure (${failedKeyIds.length} queued for retry; disablePhase1=${input.disablePhase1}, reason=${input.reason})`
          : `Revoked ${revokedCount} Phase 1 static ${revokedCount === 1 ? 'key' : 'keys'} (disablePhase1=${input.disablePhase1}, reason=${input.reason})`,
        after: {
          revokedCount,
          litellmRevokedCount,
          failedCount: failedKeyIds.length,
          failedKeyIds,
          partialFailure,
          ...(firstDeleteError
            ? {
                error: sanitizeRouteError(
                  firstDeleteError instanceof Error
                    ? firstDeleteError.message
                    : String(firstDeleteError),
                ).slice(0, 300),
              }
            : {}),
          allowPhase1StaticKeys: opsSettings?.allowPhase1StaticKeys ?? null,
        },
      });
    }

    const response: RevokePhase1KeysResponse = {
      revokedCount,
      litellmRevokedCount,
      revokedAt,
      allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
    };
    return response;
  });

  /**
   * Validates live connectivity for any of the 3 Vertex AI Consumption PAYG telemetry sources:
   * - `custom_logs`: Plane A BigQuery FinOps table or local SQL repository
   * - `litellm`: LiteLLM OSS `/user/daily/activity/aggregated` & `/team/list`
   * - `antigravity_direct`: Direct Vertex AI PAYG Request-Response or Data Access Audit BigQuery table
   */
  app.post('/api/v1/ops/test-telemetry-source', async (req, reply) => {
    const input = parseOrReply(TestTelemetrySourceInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (input.source === 'custom_logs') {
      const target = services.bqTelemetry.finopsTableFqn;
      if (target) {
        const res = await services.bqTelemetry.testTableAccess(target);
        const out: TestTelemetrySourceResponse = {
          ok: res.ok,
          source: 'custom_logs',
          status: res.ok ? 'live' : 'degraded',
          billingModel: 'vertex_payg',
          target,
          rowCountSampled: res.rowCountSampled,
          message: res.message,
        };
        return out;
      }
      const ok = await services.repo.ping();
      const out: TestTelemetrySourceResponse = {
        ok,
        source: 'custom_logs',
        status: ok ? 'live' : 'degraded',
        billingModel: 'vertex_payg',
        target: `${services.repo.driver}:finops_events`,
        message: ok
          ? `Control Plane ${services.repo.driver} FinOps store is reachable (Vertex AI PAYG).`
          : `Control Plane ${services.repo.driver} FinOps store ping failed.`,
      };
      return out;
    }

    if (input.source === 'litellm') {
      if (!services.litellmClient.isRemote) {
        const out: TestTelemetrySourceResponse = {
          ok: false,
          source: 'litellm',
          status: 'not_configured',
          billingModel: 'vertex_payg',
          target: null,
          message: 'Remote AI Gateway URL is not configured on this deployment.',
        };
        return out;
      }
      const today = new Date().toISOString().slice(0, 10);
      const act = await services.litellmClient.getNativeDailyActivityBuckets({
        startDate: today,
        endDate: today,
        primaryOrgId: 'org-enterprise',
      });
      const out: TestTelemetrySourceResponse = {
        ok: act.summary.connected && !act.error,
        source: 'litellm',
        status: act.summary.connected && !act.error ? 'live' : 'degraded',
        billingModel: 'vertex_payg',
        target: services.config.litellmInternalUrl,
        rowCountSampled: act.buckets.length,
        message:
          act.summary.connected && !act.error
            ? `Connected to gateway proxy (${act.summary.syncedTeamsCount} ${act.summary.syncedTeamsCount === 1 ? 'team' : 'teams'}, ${act.summary.litellmRequests ?? 0} ${(act.summary.litellmRequests ?? 0) === 1 ? 'request' : 'requests'} today).`
            : (act.error ?? 'Unable to reach gateway telemetry API.'),
      };
      return out;
    }

    // Source 3: Direct Vertex AI PAYG (Cloud Identity / BYOID WIF)
    const candidateTable = (
      input.tableFqn ||
      opsSettings.bqAgyVertexDirectTable ||
      services.config.bqAgyVertexDirectTable ||
      opsSettings.bqAgyVertexAuditTable ||
      services.config.bqAgyVertexAuditTable ||
      ''
    ).trim();

    if (!candidateTable) {
      const out: TestTelemetrySourceResponse = {
        ok: false,
        source: 'antigravity_direct',
        status: 'not_configured',
        billingModel: 'vertex_payg',
        target: null,
        message:
          'No Direct Vertex AI usage table configured yet. Provide a Vertex AI Request-Response or Audit Sink table name.',
      };
      return out;
    }

    const res = await services.bqTelemetry.testTableAccess(candidateTable);
    const out: TestTelemetrySourceResponse = {
      ok: res.ok,
      source: 'antigravity_direct',
      status: res.ok ? 'live' : 'degraded',
      billingModel: 'vertex_payg',
      target: candidateTable,
      rowCountSampled: res.rowCountSampled,
      message: res.message,
    };
    return out;
  });

  // -------------------------------------------------------------------------
  // Dynamic Antigravity MDM `admin_settings.json` Generator
  // Profiles:
  //   - `mtls`         : Enterprise mTLS Workstation Certificate (Recommended Production — zero API key)
  //   - `phase1`       : Testing / POC Only via Enterprise Gateway + personal virtual key
  //   - `phase2`       : Governed PAYG via Enterprise Gateway + Loopback Corporate SSO
  //   - `direct_paygo` : Direct GCP Project PAYG (Standard Google Cloud or BYOID/WIF)
  // -------------------------------------------------------------------------

  app.get<{
    Params: { phase: string };
    Querystring: {
      gcpProjectId?: string;
      gcpLocation?: string;
      wifProvider?: string;
      os?: string;
      certPath?: string;
      keyPath?: string;
      caCertPath?: string;
      buId?: string;
      teamId?: string;
      routeWebFetch?: string;
    };
  }>('/api/v1/ops/mdm-config/:phase', async (req, reply) => {
    const phase = req.params.phase.trim().toLowerCase();
    if (
      phase !== 'mtls' &&
      phase !== 'phase1' &&
      phase !== 'phase2' &&
      phase !== 'direct_paygo'
    ) {
      return reply.code(400).send({
        error: "Phase must be 'mtls', 'phase1', 'phase2', or 'direct_paygo'",
        code: 'INVALID_PHASE',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'finops_viewer' || authUser?.role === 'security_auditor') {
      return reply.code(403).send({
        error: `Role '${authUser.role}' cannot generate MDM configuration profiles`,
        code: 'FORBIDDEN_ROLE',
      });
    }
    const mdmLimit = await getAppRateLimiter(app)?.consume(
      `mdm-config:${authUser?.userId ?? req.ip}`,
      120,
      60,
    );
    if (mdmLimit && !mdmLimit.allowed) {
      return sendRateLimitedReply(reply, mdmLimit, 'Too many MDM config requests; retry shortly.');
    }

    const caCertPath = services.config.corpCaCertPath.trim();

    if (phase === 'direct_paygo') {
      const parsed = parseOrReply(DirectPaygoMdmQuerySchema, req.query ?? {}, reply);
      if (!parsed) return;
      if (
        parsed.gcpProjectId?.trim() &&
        authUser &&
        authUser.role !== 'org_admin' &&
        !assertPinnedGcpProjectId(services, parsed.gcpProjectId, reply)
      ) {
        return;
      }

      const resolvedProject =
        parsed.gcpProjectId?.trim() || resolveDeploymentGcpProjectId(services) || '';
      if (!resolvedProject) {
        return reply.code(400).send({
          error:
            'gcpProjectId is required for direct_paygo MDM profiles (Antigravity requires gcpProjectId, gcpLocation, and licenseType to be pinned together).',
          code: 'MISSING_GCP_PROJECT_ID',
        });
      }

      const wifProvider = parsed.wifProvider?.trim() || '';
      const authControls: Record<string, unknown> = {
        disableConsumerLogin: true,
        ...(wifProvider ? { wifProvider } : {}),
        gcpProjectId: resolvedProject,
        gcpLocation: parsed.gcpLocation,
        licenseType: 'paygo',
      };

      return {
        gateway: {
          enabled: false,
        },
        authControls,
      };
    }

    const loadGatewayModelsForMdm = async (): Promise<{
      detailedModels: LiteLlmDetailedModelInfo[] | null;
      servedSet: Set<string> | null;
    }> => {
      if (!services.litellmClient.isRemote) {
        return { detailedModels: null, servedSet: null };
      }
      const nowMs = Date.now();
      if (mdmModelsCache && nowMs < mdmModelsCache.expiresAtMs) {
        return {
          detailedModels: mdmModelsCache.detailedModels,
          servedSet: mdmModelsCache.servedSet,
        };
      }
      const [detailedModels, servedSet] = await Promise.all([
        services.litellmClient.listDetailedModels().catch(() => null),
        services.litellmClient.listServedModels().catch(() => null),
      ]);
      mdmModelsCache = {
        expiresAtMs: nowMs + MDM_MODELS_CACHE_TTL_MS,
        detailedModels,
        servedSet,
      };
      return { detailedModels, servedSet };
    };

    const [opsSettings, models, orgs, gwModels] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
      services.repo.listOrganizations(),
      loadGatewayModelsForMdm(),
    ]);
    const { detailedModels, servedSet } = gwModels;

    let reqTeamId = req.query?.teamId?.trim() || '';
    let reqBuId = req.query?.buId?.trim() || '';

    // Enforce RBAC scope isolation so developers/team managers/BU admins cannot inspect another scope's pilot/allowlist config
    if (authUser?.role === 'developer') {
      if (reqTeamId && reqTeamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Developers can only generate MDM configs scoped to their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (reqBuId && reqBuId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Developers can only generate MDM configs scoped to their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      reqTeamId = authUser.teamId;
      reqBuId = authUser.buId;
    } else if (authUser?.role === 'team_manager') {
      if (reqTeamId && reqTeamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only generate MDM configs scoped to their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (reqBuId && reqBuId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Team managers can only generate MDM configs scoped to their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      reqTeamId = authUser.teamId;
      reqBuId = authUser.buId;
    } else if (authUser?.role === 'bu_admin') {
      if (reqBuId && reqBuId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only generate MDM configs scoped to their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      reqBuId = authUser.buId;
    }

    // Optional BU / Team scoping: strictly intersect org ∩ bu ∩ team allowedModelIds
    const scopedTeam = reqTeamId ? await services.repo.getTeam(reqTeamId) : null;
    if (reqTeamId && !scopedTeam) {
      return reply.code(404).send({ error: `Team '${reqTeamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    if (authUser?.role === 'bu_admin' && scopedTeam && scopedTeam.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only scope MDM configs to teams within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    const resolvedBuId = scopedTeam?.buId ?? reqBuId;
    const scopedBu = resolvedBuId ? await services.repo.getBusinessUnit(resolvedBuId) : null;
    if (reqBuId && !scopedBu) {
      return reply.code(404).send({ error: `Business unit '${reqBuId}' not found`, code: 'BU_NOT_FOUND' });
    }
    const resolvedOrgId = scopedTeam?.orgId ?? scopedBu?.orgId ?? orgs[0]?.orgId ?? '';

    const [orgPolicy, buPolicy, teamPolicy] = await Promise.all([
      resolvedOrgId ? services.repo.getBudgetPolicy('org', resolvedOrgId) : Promise.resolve(null),
      scopedBu ? services.repo.getBudgetPolicy('bu', scopedBu.buId) : Promise.resolve(null),
      scopedTeam ? services.repo.getBudgetPolicy('team', scopedTeam.teamId) : Promise.resolve(null),
    ]);

    const effectiveAllowed = computeEffectiveAllowedModelSet([
      orgPolicy?.allowedModelIds,
      buPolicy?.allowedModelIds,
      teamPolicy?.allowedModelIds,
    ]);

    const gatewayReachable =
      services.litellmClient.isRemote && (detailedModels !== null || servedSet !== null);

    const enabledModels = models
      .map((m) => enrichModelWithGatewaySync(m, detailedModels, servedSet, gatewayReachable))
      .filter((m) =>
        isModelVisibleToUser(m, {
          teamId: scopedTeam?.teamId ?? null,
          allowedModelIds: effectiveAllowed,
          allowPilot: Boolean(scopedTeam),
        }),
      );
    const configuredDefault = opsSettings.defaultDowngradeModelId
      ? enabledModels.find(
          (m) =>
            m.modelId === opsSettings.defaultDowngradeModelId ||
            resolveModelAlias(m.modelId) === resolveModelAlias(opsSettings.defaultDowngradeModelId!),
        )
      : undefined;
    const flashModels = enabledModels
      .filter((m) => m.tier === 'flash')
      .sort((a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m);
    const defaultFlash =
      configuredDefault ??
      flashModels.find((m) => m.provider === 'google') ??
      flashModels[0] ??
      pickCheapestEconomyModel(enabledModels) ??
      enabledModels[0];

    const flashTier = enabledModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
    const explicitFlashLite = enabledModels
      .filter((m) => m.tier === 'flash_lite')
      .map((m) => m.modelId);
    const flashLiteTier =
      explicitFlashLite.length > 0
        ? explicitFlashLite
        : defaultFlash
          ? [defaultFlash.modelId]
          : flashTier.slice(0, 1);
    const proTier = enabledModels
      .filter((m) => m.tier === 'pro' || m.tier === 'frontier')
      .map((m) => m.modelId);

    const modelList = enabledModels.map((m) => {
      const item: Record<string, unknown> = {
        modelId: m.modelId,
        displayName: m.displayName,
        provider: mapMdmProvider(m.provider),
      };
      if (m.tier !== 'flash_lite') {
        item.supportsThinking = true;
      }
      if (m.provider === 'anthropic') {
        item.supportsThoughtCirculation = true;
      }
      return item;
    });

    const routeWebFetchParam = req.query?.routeWebFetch?.trim().toLowerCase();
    const explicitRouteWebFetch =
      routeWebFetchParam === 'true' ? true : routeWebFetchParam === 'false' ? false : undefined;
    const scopeHeader = scopedTeam
      ? `team:${scopedTeam.teamId}`
      : scopedBu
        ? `bu:${scopedBu.buId}`
        : null;

    let gatewayConfig: Record<string, unknown>;
    let resolvedCaCertPath = caCertPath;

    if (phase === 'mtls') {
      const mtlsQuery = parseOrReply(MtlsMdmQuerySchema, req.query ?? {}, reply);
      if (!mtlsQuery) return;
      const defaults = MTLS_DEFAULT_PATHS[mtlsQuery.os];
      const certPath = mtlsQuery.certPath?.trim() || defaults.certPath;
      const keyPath = mtlsQuery.keyPath?.trim() || defaults.keyPath;
      // Avoid leaking Linux default `/etc/antigravity/corp-ca.pem` into macOS/Windows MDM configs
      const isDefaultLinuxCa = caCertPath === '/etc/antigravity/corp-ca.pem';
      resolvedCaCertPath =
        mtlsQuery.caCertPath !== undefined
          ? mtlsQuery.caCertPath.trim()
          : !caCertPath
            ? ''
            : isDefaultLinuxCa && mtlsQuery.os !== 'linux'
              ? defaults.caCertPath
              : caCertPath;

      // Non-secret sentinel triggers LiteLLM custom_auth.py; Gateway strictly rejects
      // unless ALB mTLS client cert verification + X-AGY-LB-Edge-Secret pass.
      gatewayConfig = {
        enabled: true,
        url: opsSettings.gatewayPublicHost,
        wireProtocol: 'genai',
        apiKey: 'mtls-workstation-managed',
        clientCertPath: certPath,
        clientKeyPath: keyPath,
        routeWebFetch: explicitRouteWebFetch ?? true,
        customHeaders: {
          'X-Enterprise-Deployment': 'mtls-workstation-cert',
          ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
        },
      };
    } else if (phase === 'phase1') {
      gatewayConfig = {
        enabled: true,
        url: opsSettings.gatewayPublicHost,
        wireProtocol: 'genai',
        routeWebFetch: explicitRouteWebFetch ?? false,
        customHeaders: {
          'X-Enterprise-Deployment': 'phase1-testing-portal',
          ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
        },
      };
    } else {
      gatewayConfig = {
        enabled: true,
        url: 'http://127.0.0.1:8787',
        wireProtocol: 'genai',
        apiKey: 'local-loopback-managed-by-agy-auth-helper',
        routeWebFetch: explicitRouteWebFetch ?? false,
        customHeaders: {
          'X-Enterprise-Deployment': 'phase2-loopback-sso',
          ...(scopeHeader ? { 'X-Enterprise-Scope': scopeHeader } : {}),
        },
      };
    }

    const mdmConfig: Record<string, unknown> = {
      ...(resolvedCaCertPath ? { caCertPath: resolvedCaCertPath } : {}),
      gateway: gatewayConfig,
      models: {
        defaultModelId: defaultFlash?.modelId ?? enabledModels[0]?.modelId ?? '',
        list: modelList,
        tiers: {
          flashLite: flashLiteTier,
          flash: flashTier,
          pro: proTier,
        },
      },
      authControls: {
        disableConsumerLogin: true,
      },
    };

    return mdmConfig;
  });
}
