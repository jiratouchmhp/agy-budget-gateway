/**
 * Typed HTTP & Server-Sent Events client for the AI Enterprise Gateway Control Plane API
 * and Live Gateway SSE Endpoint. Zero hardcoded mocks; all reads and mutations
 * execute live against `/api/v1/*` and `/gateway/v1beta/*`.
 */

import { isSafeRelativePath } from '../utils/url';

import type {
  AccessReviewCampaign,
  AccessReviewCampaignStatus,
  AccessReviewItem,
  AccessReviewItemDecision,
  AccessReviewScopeType,
  AccessReviewWithItems,
  AccountLinkingPolicy,
  AddUserMembershipInput,
  AdminApiToken,
  AdminApiTokenStatus,
  AdminAuditEvent,
  AdminChangeKind,
  AuthDiscoverResponse,
  AuthLoginInput,
  AuthLoginMethodProvider,
  AuthMethod,
  AuthMode,
  AuthPosture,
  AuthPostureMode,
  AuthPostureReadinessResponse,
  AuthRegisterInput,
  AuthSessionResponse,
  BillingPeriodClosure,
  BillingPeriodClosureStatus,
  BudgetAlertEvent,
  BudgetDecision,
  BudgetPolicy,
  BudgetStatus,
  BulkApplyBudgetInput,
  BulkApplyBudgetResponse,
  BulkApplyDailyCapMode,
  BulkAssignUsersInput,
  BulkAssignUsersResponse,
  BusinessUnit,
  ChargebackReportResponse,
  CommitmentPool,
  CommitmentPoolStatus,
  CreateAccessReviewCampaignInput,
  CreateAdminApiTokenInput,
  CreateBUInput,
  CreateCommitmentPoolInput,
  CreateIdpGroupMappingInput,
  CreateIdpSourceInput,
  CreateModelCatalogInput,
  CreateModelPricingHistoryInput,
  CreateOrgInput,
  CreatePartnerFederationInput,
  CreateProviderCredentialInput,
  CreateServiceAccountInput,
  CreateTeamInput,
  CreateTopUpInput,
  CreateUserInput,
  CrossSourceOffboardPolicy,
  DecideAccessReviewItemInput,
  DecideTopUpInput,
  DeleteScopeResponse,
  DeveloperAllowanceDefaultsResponse,
  DiscoveredIdpGroup,
  DisplayCurrency,
  EmergencyTopUpInput,
  EnableModelGardenModelInput,
  EnableModelGardenModelResponse,
  EnabledSsoSourceSummary,
  EnforcementScope,
  EnrollmentDeepLinks,
  ExecutionMode,
  FinOpsAnomaly,
  FinOpsAnomalySeverity,
  FinOpsAnomalyStatus,
  FinOpsAnomalyType,
  FinOpsDigestPayload,
  FinOpsEfficiencyResponse,
  FinOpsEvent,
  FinOpsStatusClass,
  GatewaySimulateDeclaredTool,
  GatewaySimulateRequest,
  GatewaySimulateResult,
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSourceConfig,
  IdpStatusSummary,
  IdpSyncCandidateConfig,
  IdpSyncMode,
  IdpSyncResult,
  IdpTestConnectionInput,
  IssueKeyInput,
  IssueKeyResponse,
  IssuedKey,
  MdmBundleMode,
  MdmBundleResponse,
  MdmConfigProfile,
  MfaEnrollResponse,
  MfaVerifyResponse,
  ModelArmorMode,
  ModelArmorTemplateInspectionResponse,
  ModelArmorTemplateOption,
  ModelArmorVerdict,
  ModelCandidateTestInput,
  ModelCandidateTestResponse,
  ModelCatalogEntry,
  ModelGardenDiscoveryResponse,
  ModelGardenModelStatusResponse,
  ModelLiveTestInput,
  ModelLiveTestResponse,
  ModelOnboardingReadinessResponse,
  ModelPricingHistoryEntry,
  ModelProvider,
  MultiIdpConflictPolicy,
  OnboardingCompleteInput,
  OnboardingHierarchySummary,
  OnboardingState,
  OnboardingStatusResponse,
  OnboardingTestBillingResponse,
  OnboardingTestIdpResponse,
  OpsCapabilities,
  OpsHealthSummaryResponse,
  OpsSettings,
  Organization,
  PaginatedDevicesResponse,
  PaginatedKeysResponse,
  PaginatedToolLogsResponse,
  PaginatedUsersResponse,
  PartnerFederationConfig,
  PartnerHandoffDownloads,
  PartnerHandoffInstallCommands,
  PartnerHandoffResponse,
  PartnerLiveTestResponse,
  PartnerTestConnectionInput,
  PendingDeviceEnrollmentResponse,
  PortalMeResponse,
  PortalScopeSummary,
  PortalWhoAmIResponse,
  PrimaryDistributionChannel,
  PromoteModelLifecycleInput,
  ProviderCredential,
  ProviderCredentialTestResponse,
  PublicLoginMethodsResponse,
  PublicTeamOption,
  QuickActivateModelGardenInput,
  QuickActivateModelGardenResponse,
  RevokePhase1KeysResponse,
  RevokeUserInput,
  RevokeUserResponse,
  RolesMatrixResponse,
  RotateProviderCredentialInput,
  ScopeCheckSnapshot,
  ScopeDeleteImpact,
  ScopeType,
  SeedMode,
  SelfBootstrapResponse,
  SelfEnrollInput,
  SelfEnrollResponse,
  SendDigestResponse,
  ServiceAccount,
  ServiceAccountStatus,
  SetupManifestArtifact,
  SetupManifestResponse,
  SocAuditEvent,
  SocCaseTriage,
  SocTriageStatus,
  StagedIdpGroupMappingInput,
  Team,
  TelemetrySourceId,
  TenantConfigExport,
  TenantConfigImportInput,
  TenantConfigImportResult,
  TestProviderCredentialInput,
  TestEmailResponse,
  TestTelemetrySourceInput,
  TestTelemetrySourceResponse,
  TestWebhookInput,
  TestWebhookResponse,
  TokenExchangeInput,
  TokenExchangeResponse,
  TokenUsageAnalyticsResponse,
  ToolCategory,
  ToolEventKind,
  ToolExecutionStatus,
  ToolTelemetrySource,
  ToolUsageAnalyticsResponse,
  TopSpenderRow,
  TopSpendersResponse,
  TopUpRequest,
  UserStatus,
  TopUpScopeType,
  TopUpStatus,
  TraceDetailResponse,
  TraceSpan,
  UnmappedUserPolicy,
  UpdateAuthPostureInput,
  UpdateBUInput,
  UpdateDeveloperAllowanceDefaultsInput,
  UpdateDeveloperAllowanceDefaultsResponse,
  UpdateIdpConfigInput,
  UpdateIdpGroupMappingInput,
  UpdateIdpSourceInput,
  UpdateModelCatalogInput,
  UpdateOpsSettingsInput,
  UpdateOrgInput,
  UpdatePartnerFederationInput,
  UpdateProviderCredentialInput,
  UpdateServiceAccountInput,
  UpdateTeamInput,
  UpdateUserInput,
  UpsertBillingPeriodClosureInput,
  UpsertBudgetPolicyInput,
  UpsertSocCaseTriageInput,
  UsageTimeRange,
  User,
  UserIdentityLink,
  UserOffboardImpact,
  UserRole,
  UserTeamMembership,
  WorkstationOs,
} from '@agy/shared';

export type {
  AddUserMembershipInput,
  AuthDiscoverResponse,
  AuthLoginMethodProvider,
  AuthMethod,
  AuthPosture,
  AuthPostureMode,
  AuthPostureReadinessResponse,
  BulkApplyDailyCapMode,
  BulkAssignUsersInput,
  BulkAssignUsersResponse,
  DeleteScopeResponse,
  DisplayCurrency,
  EnabledSsoSourceSummary,
  EnrollmentDeepLinks,
  GatewaySimulateDeclaredTool,
  IdpRoleManagementMode,
  MdmBundleMode,
  MfaEnrollResponse,
  MfaVerifyResponse,
  ModelArmorTemplateInspectionResponse,
  ModelArmorTemplateOption,
  PartnerHandoffDownloads,
  PartnerHandoffInstallCommands,
  PartnerHandoffResponse,
  PendingDeviceEnrollmentResponse,
  PortalMeResponse,
  PortalScopeSummary,
  PrimaryDistributionChannel,
  PublicLoginMethodsResponse,
  RevokeUserInput,
  RevokeUserResponse,
  RolesMatrixResponse,
  ScopeDeleteImpact,
  SelfBootstrapResponse,
  SetupManifestArtifact,
  SetupManifestResponse,
  TenantConfigExport,
  TenantConfigImportInput,
  TenantConfigImportResult,
  TopSpenderRow,
  TopSpendersResponse,
  UpdateAuthPostureInput,
  UserOffboardImpact,
  UserTeamMembership,
};

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Hierarchy requests that are still running, keyed by query string. See `getHierarchy`. */
const runningHierarchyRequests = new Map<string, Promise<HierarchyTreeResponse>>();

/** Clears any in-flight deduplicated hierarchy requests (called on session expiry or user switch). */
export function clearHierarchyRequestCache(): void {
  runningHierarchyRequests.clear();
}

export type SignalOption = AbortSignal | { signal?: AbortSignal };

function resolveSignal(options?: SignalOption): AbortSignal | undefined {
  if (!options) return undefined;
  return 'aborted' in options ? options : options.signal;
}

const unauthorizedListeners = new Set<() => void>();
const iapSessionExpiredListeners = new Set<() => void>();

export function onUnauthorizedSession(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function onIapSessionExpired(listener: () => void): () => void {
  iapSessionExpiredListeners.add(listener);
  return () => {
    iapSessionExpiredListeners.delete(listener);
  };
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };

  const res = await fetch(url, { ...init, credentials: 'include', headers });
  const text = await res.text();
  if (init?.method && init.method !== 'GET') {
    // A read that started before this change must not answer a reload that follows it.
    runningHierarchyRequests.clear();
  }
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    if (res.status === 401) {
      const isIapResponse = Boolean(res.headers.get('x-goog-iap-generated-response'));
      if (isIapResponse) {
        for (const listener of iapSessionExpiredListeners) {
          try {
            listener();
          } catch {
            // ignore listener errors
          }
        }
      } else if (
        !url.startsWith('/api/v1/auth/login') &&
        !url.startsWith('/api/v1/auth/register') &&
        !url.startsWith('/api/v1/auth/change-password') &&
        !url.startsWith('/api/v1/auth/methods') &&
        !url.startsWith('/api/v1/auth/discover') &&
        !url.startsWith('/api/v1/auth/mfa/') &&
        !url.startsWith('/api/v1/portal/whoami')
      ) {
        for (const listener of unauthorizedListeners) {
          try {
            listener();
          } catch {
            // ignore listener errors
          }
        }
      }
    }
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    const msg =
      (typeof errObj.error === 'string' && errObj.error) ||
      (typeof errObj.message === 'string' && errObj.message) ||
      `Request failed (${res.status})`;
    const resolvedCode =
      typeof errObj.code === 'string'
        ? errObj.code
        : res.status === 401 && errObj.mfaRequired === true
          ? 'MFA_REQUIRED'
          : undefined;
    throw new ApiError(msg, res.status, resolvedCode, errObj.details);
  }

  return parsed as T;
}

function unwrapArray<T>(data: unknown, keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(record[k])) return record[k] as T[];
    }
  }
  return [];
}

export function toQueryString(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

// ---------------------------------------------------------------------------
// Overview & Health
// ---------------------------------------------------------------------------

export interface HealthResponse {
  status: string;
  service?: string;
  authMode?: AuthMode;
  seedMode?: SeedMode;
  telemetrySource?: 'bigquery' | 'sql';
  dbDriver?: string;
  dbConnected?: boolean;
  redisMode?: string;
  redisConnected?: boolean;
  policiesSynced?: boolean;
  litellmMode?: string;
  timestamp?: string;
}

export async function getHealth(options?: SignalOption): Promise<HealthResponse> {
  return requestJson<HealthResponse>('/api/v1/health', { signal: resolveSignal(options) });
}

export async function getCapabilities(options?: SignalOption): Promise<OpsCapabilities> {
  return requestJson<OpsCapabilities>('/api/v1/ops/capabilities', {
    signal: resolveSignal(options),
  });
}

export interface UsageAnalyticsParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
  source?: TelemetrySourceId;
  provider?: 'all' | ModelProvider | string;
  modelId?: string;
  clientSurface?: string;
  childSearch?: string;
  childSort?: 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
  childPage?: number;
  childPageSize?: number;
}

export interface AttributionDimensionRow {
  key: string;
  label: string;
  requestCount: number;
  totalTokens: number;
  totalUsd: number;
  sharePct: number;
  activeUsersCount: number;
  conversationCount: number;
}

export interface UsageAttributionSummary {
  byRepo: AttributionDimensionRow[];
  byProject: AttributionDimensionRow[];
  byWorkflow: AttributionDimensionRow[];
}

export interface AiCoeOutcomesSummary {
  completedRequests: number;
  erroredRequests: number;
  errorLoopWasteUsd: number;
  costPerCompletedRequestUsd: number;
  successRatePct: number;
}

export type ExtendedTokenUsageAnalyticsResponse = TokenUsageAnalyticsResponse & {
  /** The prompt cache target saved in the settings. */
  cacheTargetPct?: number;
  attribution?: UsageAttributionSummary;
  aiCoeOutcomes?: AiCoeOutcomesSummary;
};

export async function getUsageAnalytics(
  params?: UsageAnalyticsParams,
  options?: { signal?: AbortSignal },
): Promise<ExtendedTokenUsageAnalyticsResponse> {
  const qs = toQueryString({
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
    source: params?.source,
    provider: params?.provider,
    modelId: params?.modelId,
    clientSurface: params?.clientSurface,
    childSearch: params?.childSearch,
    childSort: params?.childSort,
    childPage: params?.childPage,
    childPageSize: params?.childPageSize,
  });
  return requestJson<ExtendedTokenUsageAnalyticsResponse>(`/api/v1/analytics/usage${qs}`, {
    signal: options?.signal,
  });
}

export function buildUsageExportCsvUrl(params?: UsageAnalyticsParams): string {
  const qs = toQueryString({
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
    source: params?.source,
    provider: params?.provider,
    modelId: params?.modelId,
    clientSurface: params?.clientSurface,
  });
  return `/api/v1/analytics/usage/export.csv${qs}`;
}

export interface TopSpendersParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
  source?: TelemetrySourceId;
  search?: string;
  sortBy?: 'spend_desc' | 'utilization_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
  page?: number;
  pageSize?: number;
}

export type TopSpenderLeaderboardRow = TopSpenderRow & {
  userEmail?: string;
  costCenter?: string | null;
  monthlyLimitUsd?: number;
};

export type TopSpendersLeaderboardResponse = Omit<TopSpendersResponse, 'items'> & {
  items: TopSpenderLeaderboardRow[];
};

export async function getTopSpenders(
  params?: TopSpendersParams,
  options?: { signal?: AbortSignal },
): Promise<TopSpendersLeaderboardResponse> {
  const qs = toQueryString({
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
    source: params?.source,
    search: params?.search,
    sortBy: params?.sortBy,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<TopSpendersLeaderboardResponse>(`/api/v1/analytics/top-spenders${qs}`, {
    signal: options?.signal,
  });
}

export function buildTopSpendersCsvUrl(params?: TopSpendersParams): string {
  const qs = toQueryString({
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
    source: params?.source,
    search: params?.search,
    sortBy: params?.sortBy,
  });
  return `/api/v1/analytics/top-spenders/export.csv${qs}`;
}

// ---------------------------------------------------------------------------
// Self-Serve Session Authentication & Dynamic Login
// ---------------------------------------------------------------------------

export async function getAuthMethods(
  options?: SignalOption,
): Promise<PublicLoginMethodsResponse> {
  return requestJson<PublicLoginMethodsResponse>('/api/v1/auth/methods', {
    signal: resolveSignal(options),
  });
}

export async function discoverAuthMethod(email: string): Promise<AuthDiscoverResponse> {
  return requestJson<AuthDiscoverResponse>('/api/v1/auth/discover', {
    method: 'POST',
    body: JSON.stringify({ email: email.trim() }),
  });
}

export async function getAuthTeams(options?: SignalOption): Promise<PublicTeamOption[]> {
  const data = await requestJson<{ teams?: PublicTeamOption[] }>('/api/v1/auth/teams', {
    signal: resolveSignal(options),
  });
  return unwrapArray<PublicTeamOption>(data, ['teams', 'items', 'data']);
}

export async function loginUser(input: AuthLoginInput): Promise<AuthSessionResponse> {
  const payload: AuthLoginInput = {
    email: input.email.trim(),
    password: input.password,
    ...(input.totpCode?.trim() ? { totpCode: input.totpCode.trim() } : {}),
    ...(input.recoveryCode?.trim() ? { recoveryCode: input.recoveryCode.trim() } : {}),
  };
  return requestJson<AuthSessionResponse>('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export const login = loginUser;

export async function registerUser(input: AuthRegisterInput): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>('/api/v1/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function logoutUser(): Promise<{ authenticated: boolean }> {
  return requestJson<{ authenticated: boolean }>('/api/v1/auth/logout', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function changeOwnPassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ updated: boolean }> {
  return requestJson<{ updated: boolean }>('/api/v1/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export interface SsoStartUrlOptions {
  sourceId?: string;
  returnTo?: string | null;
  mode?: 'login' | 'test';
  loginHint?: string | null;
}

/**
 * Appends validated same-origin `returnTo`, optional `mode`, and optional `login_hint`
 * onto an OIDC or SAML start URL without duplicating existing query params.
 */
export function buildSsoStartUrl(baseStartUrl: string, options?: SsoStartUrlOptions): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost';
  const url = new URL(baseStartUrl, origin);
  if (options?.sourceId?.trim()) {
    url.searchParams.set('sourceId', options.sourceId.trim());
  }
  const safeReturnTo = options?.returnTo?.trim();
  if (isSafeRelativePath(safeReturnTo)) {
    url.searchParams.set('returnTo', safeReturnTo);
  }
  if (options?.mode) {
    url.searchParams.set('mode', options.mode);
  }
  const hint = options?.loginHint?.trim();
  if (hint && !url.pathname.includes('/saml/')) {
    url.searchParams.set('login_hint', hint);
  }
  return `${url.pathname}${url.search}`;
}

export function getOidcLoginUrl(options?: SsoStartUrlOptions): string {
  if (!options) return '/api/v1/auth/oidc/start';
  return buildSsoStartUrl('/api/v1/auth/oidc/start', options);
}

export function getSamlLoginUrl(options?: SsoStartUrlOptions): string {
  if (!options) return '/api/v1/auth/saml/start';
  return buildSsoStartUrl('/api/v1/auth/saml/start', options);
}

// ---------------------------------------------------------------------------
// 4-Step First-Time Admin Onboarding Wizard
// ---------------------------------------------------------------------------

export interface OnboardingTestIdpInput {
  provider: IdpProvider;
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  gcpClientId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  samlEntityId?: string;
  samlSsoUrl?: string;
  samlCertificatePem?: string;
  samlCertPem?: string;
  samlMetadataUrl?: string;
  samlAllowIdpInitiated?: boolean;
}

export interface OnboardingSaveIdpInput {
  activeProvider: IdpProvider;
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpClientId?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  samlEntityId?: string;
  samlSsoUrl?: string;
  samlCertificatePem?: string;
  samlCertPem?: string;
  samlMetadataUrl?: string;
  samlAllowIdpInitiated?: boolean;
  allowLocalSelfRegistration?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  unmappedUserPolicy?: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId?: string | null;
  syncIntervalMinutes?: number;
  autoOffboardEnabled?: boolean;
}

export interface OnboardingRoleMappingRuleInput {
  idpProvider: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  orgId?: string;
  buId?: string;
  teamId: string;
  assignedRole?: UserRole;
  priority?: number;
}

export interface OnboardingSaveRoleMappingsInput {
  replaceExisting?: boolean;
  mappings: OnboardingRoleMappingRuleInput[];
  unmappedUserPolicy?: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId?: string | null;
}

export interface OnboardingTestBillingInput {
  bqBillingExportTable: string;
}

export interface OnboardingNewTeamInput {
  buId: string;
  teamId?: string;
  name: string;
  managerEmail?: string | null;
  monthlyUsdLimit: number;
}

export interface OnboardingSaveBillingInput {
  orgId?: string;
  orgName?: string;
  orgCostCenter?: string | null;
  orgMonthlyUsdLimit?: number;
  businessUnits?: Array<{
    buId: string;
    name?: string;
    monthlyUsdLimit: number;
  }>;
  teams?: Array<{
    teamId: string;
    name?: string;
    monthlyUsdLimit: number;
  }>;
  newTeams?: OnboardingNewTeamInput[];
  alertPct1?: number;
  alertPct2?: number;
  downgradePct?: number;
  hardStopPct?: number;
  bqBillingExportTable?: string | null;
}

export interface OnboardingUserItemInput {
  email: string;
  displayName: string;
  teamId: string;
  role?: UserRole;
  monthlyUsdLimit?: number;
  dailyUsdLimit?: number | null;
  tempPassword?: string;
}

export interface OnboardingSaveUsersInput {
  users: OnboardingUserItemInput[];
}

export interface OnboardingSyncIdpUsersResponse {
  syncResult: IdpSyncResult;
  hierarchySummary: OnboardingHierarchySummary;
  onboardingState: OnboardingState;
}

export async function getOnboardingStatus(
  options?: SignalOption,
): Promise<OnboardingStatusResponse> {
  return requestJson<OnboardingStatusResponse>('/api/v1/onboarding/status', {
    signal: resolveSignal(options),
  });
}

export async function testOnboardingIdp(
  input: OnboardingTestIdpInput,
): Promise<OnboardingTestIdpResponse> {
  return requestJson<OnboardingTestIdpResponse>('/api/v1/onboarding/test-idp', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function saveOnboardingIdp(
  input: OnboardingSaveIdpInput,
): Promise<{ idpConfig: IdpConfig; onboardingState: OnboardingState }> {
  return requestJson<{ idpConfig: IdpConfig; onboardingState: OnboardingState }>(
    '/api/v1/onboarding/idp',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function saveOnboardingRoleMappings(
  input: OnboardingSaveRoleMappingsInput,
): Promise<{ mappings: IdpGroupMapping[]; idpConfig: IdpConfig; onboardingState: OnboardingState }> {
  return requestJson<{
    mappings: IdpGroupMapping[];
    idpConfig: IdpConfig;
    onboardingState: OnboardingState;
  }>('/api/v1/onboarding/role-mappings', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function testOnboardingBilling(
  input: OnboardingTestBillingInput,
): Promise<OnboardingTestBillingResponse> {
  return requestJson<OnboardingTestBillingResponse>('/api/v1/onboarding/test-billing', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function saveOnboardingBilling(
  input: OnboardingSaveBillingInput,
): Promise<{
  organization: Organization;
  opsSettings: OpsSettings;
  createdTeams: Team[];
  syncedPoliciesCount: number;
  onboardingState: OnboardingState;
}> {
  return requestJson('/api/v1/onboarding/billing', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function syncOnboardingIdpUsers(): Promise<OnboardingSyncIdpUsersResponse> {
  return requestJson<OnboardingSyncIdpUsersResponse>('/api/v1/onboarding/sync-idp-users', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function saveOnboardingUsers(
  input: OnboardingSaveUsersInput,
): Promise<{
  createdCount: number;
  updatedCount: number;
  users: User[];
  onboardingState: OnboardingState;
}> {
  return requestJson('/api/v1/onboarding/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function completeOnboarding(
  input: OnboardingCompleteInput = {},
): Promise<{ onboardingState: OnboardingState; idpConfig: IdpConfig }> {
  return requestJson<{ onboardingState: OnboardingState; idpConfig: IdpConfig }>(
    '/api/v1/onboarding/complete',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function resetOnboarding(): Promise<{ onboardingState: OnboardingState }> {
  return requestJson<{ onboardingState: OnboardingState }>('/api/v1/onboarding/reset', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

// ---------------------------------------------------------------------------
// Hierarchy & Budget Policy CRUD
// ---------------------------------------------------------------------------

/**
 * The app frame (sidebar budget) and the page inside it both need this tree the moment a
 * section opens. A caller that asks while the same request is still running shares its answer.
 * A finished request is never reused, so every later call reads fresh data.
 */
export async function getHierarchy(options?: {
  includeUsers?: boolean;
}): Promise<HierarchyTreeResponse> {
  const qs =
    options?.includeUsers === false ? '?includeUsers=false' : '';
  const running = runningHierarchyRequests.get(qs);
  if (running) return running;

  const request = requestJson<HierarchyTreeResponse>(`/api/v1/hierarchy${qs}`).finally(() => {
    if (runningHierarchyRequests.get(qs) === request) runningHierarchyRequests.delete(qs);
  });
  runningHierarchyRequests.set(qs, request);
  return request;
}

export interface PaginatedUsersParams {
  q?: string;
  buId?: string;
  teamId?: string;
  role?: UserRole;
  userStatus?: UserStatus;
  budgetStatus?: BudgetStatus;
  idpProvider?: IdpProvider;
  sourceId?: string;
  hasConflict?: boolean;
  /** People who spent at least this much this month. */
  minSpendUsd?: number;
  /** People who spent less than this much this month. */
  maxSpendUsd?: number;
  sortBy?: 'spend_desc' | 'utilization_desc' | 'requests_desc' | 'name_asc';
  page?: number;
  pageSize?: number;
}

export async function getPaginatedUsers(
  params?: PaginatedUsersParams,
  options?: { signal?: AbortSignal },
): Promise<PaginatedUsersResponse> {
  const qs = toQueryString({
    q: params?.q,
    buId: params?.buId,
    teamId: params?.teamId,
    role: params?.role,
    userStatus: params?.userStatus,
    budgetStatus: params?.budgetStatus,
    idpProvider: params?.idpProvider,
    sourceId: params?.sourceId,
    hasConflict:
      params?.hasConflict === undefined ? undefined : params.hasConflict ? 'true' : 'false',
    minSpendUsd: params?.minSpendUsd,
    maxSpendUsd: params?.maxSpendUsd,
    sortBy: params?.sortBy,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<PaginatedUsersResponse>(`/api/v1/users${qs}`, {
    signal: options?.signal,
  });
}

export function buildUsersExportCsvUrl(params?: PaginatedUsersParams): string {
  const qs = toQueryString({
    q: params?.q,
    buId: params?.buId,
    teamId: params?.teamId,
    role: params?.role,
    userStatus: params?.userStatus,
    budgetStatus: params?.budgetStatus,
    idpProvider: params?.idpProvider,
    sourceId: params?.sourceId,
    hasConflict:
      params?.hasConflict === undefined ? undefined : params.hasConflict ? 'true' : 'false',
    minSpendUsd: params?.minSpendUsd,
    maxSpendUsd: params?.maxSpendUsd,
    sortBy: params?.sortBy,
  });
  return `/api/v1/users/export.csv${qs}`;
}

export async function createOrganization(input: CreateOrgInput): Promise<Organization> {
  const res = await requestJson<{ organization?: Organization } & Organization>(
    '/api/v1/hierarchy/orgs',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.organization ?? res;
}

export async function updateOrganization(
  orgId: string,
  input: UpdateOrgInput,
): Promise<Organization> {
  const res = await requestJson<{ organization?: Organization } & Organization>(
    `/api/v1/hierarchy/orgs/${encodeURIComponent(orgId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.organization ?? res;
}

export async function deleteOrganization(orgId: string): Promise<DeleteScopeResponse> {
  return requestJson<DeleteScopeResponse>(
    `/api/v1/hierarchy/orgs/${encodeURIComponent(orgId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function createBusinessUnit(input: CreateBUInput): Promise<BusinessUnit> {
  const res = await requestJson<{ businessUnit?: BusinessUnit } & BusinessUnit>(
    '/api/v1/hierarchy/bus',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.businessUnit ?? res;
}

export async function updateBusinessUnit(
  buId: string,
  input: UpdateBUInput,
): Promise<BusinessUnit> {
  return requestJson<BusinessUnit>(`/api/v1/hierarchy/bus/${encodeURIComponent(buId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function getBuDeleteImpact(buId: string): Promise<ScopeDeleteImpact> {
  return requestJson<ScopeDeleteImpact>(
    `/api/v1/hierarchy/bus/${encodeURIComponent(buId)}/delete-impact`,
  );
}

export async function deleteBusinessUnit(
  buId: string,
  reassignToBuId?: string,
): Promise<DeleteScopeResponse> {
  const qs = toQueryString({ reassignToBuId: reassignToBuId?.trim() || undefined });
  return requestJson<DeleteScopeResponse>(
    `/api/v1/hierarchy/bus/${encodeURIComponent(buId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

export async function createTeam(input: CreateTeamInput): Promise<Team> {
  const res = await requestJson<{ team?: Team } & Team>('/api/v1/hierarchy/teams', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.team ?? res;
}

export async function updateTeam(teamId: string, input: UpdateTeamInput): Promise<Team> {
  return requestJson<Team>(`/api/v1/hierarchy/teams/${encodeURIComponent(teamId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function getTeamDeleteImpact(teamId: string): Promise<ScopeDeleteImpact> {
  return requestJson<ScopeDeleteImpact>(
    `/api/v1/hierarchy/teams/${encodeURIComponent(teamId)}/delete-impact`,
  );
}

export async function deleteTeam(
  teamId: string,
  reassignToTeamId?: string,
): Promise<DeleteScopeResponse> {
  const qs = toQueryString({ reassignToTeamId: reassignToTeamId?.trim() || undefined });
  return requestJson<DeleteScopeResponse>(
    `/api/v1/hierarchy/teams/${encodeURIComponent(teamId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

export async function createUser(
  input: CreateUserInput & { password?: string },
): Promise<User> {
  const res = await requestJson<{ user?: User } & User>('/api/v1/hierarchy/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.user ?? res;
}

export async function updateUser(userId: string, input: UpdateUserInput): Promise<User> {
  return requestJson<User>(`/api/v1/hierarchy/users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function getUserOffboardImpact(userId: string): Promise<UserOffboardImpact> {
  return requestJson<UserOffboardImpact>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/offboard-impact`,
  );
}

export interface AddUserMembershipResponse {
  membership: UserTeamMembership;
  memberships: UserTeamMembership[];
  secondaryTeamIds: string[];
  user: User;
}

export interface RemoveUserMembershipResponse {
  removed: boolean;
  userId: string;
  teamId: string;
  memberships: UserTeamMembership[];
  secondaryTeamIds: string[];
}

export async function addUserMembership(
  userId: string,
  body: {
    teamId: string;
    membershipType?: 'primary' | 'secondary';
    scopeRole?: UserRole | null;
  },
): Promise<AddUserMembershipResponse> {
  const payload: AddUserMembershipInput = {
    teamId: body.teamId,
    ...(body.membershipType !== undefined ? { membershipType: body.membershipType } : {}),
    ...(body.scopeRole !== undefined ? { scopeRole: body.scopeRole } : {}),
  };
  return requestJson<AddUserMembershipResponse>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/memberships`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export async function removeUserMembership(
  userId: string,
  teamId: string,
): Promise<RemoveUserMembershipResponse> {
  return requestJson<RemoveUserMembershipResponse>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/memberships/${encodeURIComponent(teamId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function deleteUser(userId: string): Promise<DeleteScopeResponse> {
  return requestJson<DeleteScopeResponse>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function bulkAssignUsers(
  input: BulkAssignUsersInput,
): Promise<BulkAssignUsersResponse> {
  return requestJson<BulkAssignUsersResponse>('/api/v1/hierarchy/users/bulk-assign', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function setUserPassword(
  userId: string,
  password: string,
  options?: { mustChangePassword?: boolean },
): Promise<{ updated: boolean; userId: string }> {
  return requestJson<{ updated: boolean; userId: string }>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/password`,
    {
      method: 'POST',
      body: JSON.stringify({
        password,
        ...(options?.mustChangePassword !== undefined
          ? { mustChangePassword: options.mustChangePassword }
          : {}),
      }),
    },
  );
}

export async function resetUserMfa(
  userId: string,
): Promise<{ reset?: boolean; mfaEnabled: boolean; userId: string }> {
  return requestJson<{ reset?: boolean; mfaEnabled: boolean; userId: string }>(
    `/api/v1/hierarchy/users/${encodeURIComponent(userId)}/mfa/reset`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function upsertBudgetPolicy(
  scopeType: ScopeType,
  scopeId: string,
  input: UpsertBudgetPolicyInput,
): Promise<BudgetPolicy> {
  return requestJson<BudgetPolicy>(
    `/api/v1/budgets/${encodeURIComponent(scopeType)}/${encodeURIComponent(scopeId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
  );
}

export interface BulkApplyCapSampleUser {
  userId: string;
  email: string;
  displayName: string;
  currentMonthlyUsdLimit: number;
  currentMonthlyUncapped: boolean;
  currentDailyUsdLimit: number | null;
  nextMonthlyUsdLimit: number;
  nextDailyUsdLimit: number | null;
}

export interface BulkApplyCapResponse extends BulkApplyBudgetResponse {
  affectedCount?: number;
  customCapsOverriddenCount?: number;
  sampleUsers?: BulkApplyCapSampleUser[];
}

export async function bulkApplyBudget(
  input: BulkApplyBudgetInput,
): Promise<BulkApplyCapResponse> {
  return requestJson<BulkApplyCapResponse>('/api/v1/budgets/bulk-apply', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function bulkApplyCap(
  input: BulkApplyBudgetInput,
): Promise<BulkApplyCapResponse> {
  return requestJson<BulkApplyCapResponse>('/api/v1/hierarchy/bulk-apply-cap', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// Model Catalog & Pricing CRUD
// ---------------------------------------------------------------------------

export async function getModels(options?: SignalOption): Promise<ModelCatalogEntry[]> {
  const data = await requestJson<unknown>('/api/v1/models', { signal: resolveSignal(options) });
  return unwrapArray<ModelCatalogEntry>(data, ['models', 'items', 'data']);
}

export async function createModel(input: CreateModelCatalogInput): Promise<ModelCatalogEntry> {
  return requestJson<ModelCatalogEntry>('/api/v1/models', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateModel(
  modelId: string,
  input: UpdateModelCatalogInput,
  options?: { force?: boolean },
): Promise<ModelCatalogEntry> {
  const qs = options?.force ? '?force=true' : '';
  return requestJson<ModelCatalogEntry>(`/api/v1/models/${encodeURIComponent(modelId)}${qs}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function deleteModel(
  modelId: string,
  opts?: { force?: boolean },
): Promise<{ deleted: boolean; modelId: string }> {
  const qs = opts?.force ? '?force=true' : '';
  return requestJson<{ deleted: boolean; modelId: string }>(
    `/api/v1/models/${encodeURIComponent(modelId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

export async function testModelLive(
  modelId: string,
  input: ModelLiveTestInput = {},
): Promise<ModelLiveTestResponse> {
  return requestJson<ModelLiveTestResponse>(
    `/api/v1/models/${encodeURIComponent(modelId)}/test`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

// ---------------------------------------------------------------------------
// Guided Model Onboarding, Pre-Flight Verification & Provider Credential Vault
// ---------------------------------------------------------------------------

export async function getModelOnboardingReadiness(
  options?: SignalOption,
): Promise<ModelOnboardingReadinessResponse> {
  return requestJson<ModelOnboardingReadinessResponse>('/api/v1/models/onboarding-readiness', {
    signal: resolveSignal(options),
  });
}

export async function discoverModelGarden(params?: {
  projectId?: string;
  location?: string;
  publisher?: string;
  includeNonChat?: boolean;
  refresh?: boolean;
}): Promise<ModelGardenDiscoveryResponse> {
  const qs = toQueryString({
    projectId: params?.projectId?.trim() || undefined,
    location: params?.location?.trim() || undefined,
    publisher: params?.publisher?.trim() || undefined,
    includeNonChat: params?.includeNonChat ? 'true' : undefined,
    refresh: params?.refresh ? 'true' : undefined,
  });
  return requestJson<ModelGardenDiscoveryResponse>(`/api/v1/models/discover-model-garden${qs}`);
}

export async function getModelGardenStatus(
  params: {
    publisher: string;
    modelSlug: string;
    location?: string;
    projectId?: string;
    partnerServiceName?: string | null;
  },
  options?: { signal?: AbortSignal },
): Promise<ModelGardenModelStatusResponse> {
  const qs = toQueryString({
    publisher: params.publisher.trim(),
    modelSlug: params.modelSlug.trim(),
    location: params.location?.trim() || undefined,
    projectId: params.projectId?.trim() || undefined,
    partnerServiceName: params.partnerServiceName?.trim() || undefined,
  });
  return requestJson<ModelGardenModelStatusResponse>(`/api/v1/models/model-garden/status${qs}`, {
    signal: options?.signal,
  });
}

export async function enableModelGardenModel(
  input: EnableModelGardenModelInput,
): Promise<EnableModelGardenModelResponse> {
  return requestJson<EnableModelGardenModelResponse>('/api/v1/models/model-garden/enable', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function quickActivateModelGardenModel(
  input: QuickActivateModelGardenInput,
): Promise<QuickActivateModelGardenResponse> {
  return requestJson<QuickActivateModelGardenResponse>(
    '/api/v1/models/model-garden/quick-activate',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export type TestCandidateModelPayload =
  | (ModelCandidateTestInput & { allowExisting?: boolean })
  | Record<string, unknown>;

export async function testCandidateModel(
  payload: TestCandidateModelPayload,
  options?: { signal?: AbortSignal },
): Promise<ModelCandidateTestResponse> {
  return requestJson<ModelCandidateTestResponse>('/api/v1/models/test-candidate', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal: options?.signal,
  });
}

export async function syncModelToGateway(
  modelId: string,
  payload?: { inlineApiKey?: string },
): Promise<ModelCatalogEntry> {
  const res = await requestJson<
    { model?: ModelCatalogEntry; routeSyncStatus?: ModelCatalogEntry['routeSyncStatus'] } & ModelCatalogEntry
  >(`/api/v1/models/${encodeURIComponent(modelId)}/sync-gateway`, {
    method: 'POST',
    body: JSON.stringify(payload ?? {}),
  });
  if (res.model) {
    return {
      ...res.model,
      ...(res.routeSyncStatus ? { routeSyncStatus: res.routeSyncStatus } : {}),
    };
  }
  return res;
}

export async function promoteModelLifecycle(
  modelId: string,
  payload: PromoteModelLifecycleInput & { inlineApiKey?: string },
): Promise<ModelCatalogEntry> {
  const res = await requestJson<{ model?: ModelCatalogEntry } & ModelCatalogEntry>(
    `/api/v1/models/${encodeURIComponent(modelId)}/promote`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return res.model ?? res;
}

export async function getProviderCredentials(options?: SignalOption): Promise<{
  credentials: ProviderCredential[];
  allowManagedVaultApiKeys: boolean;
}> {
  const data = await requestJson<{
    credentials?: ProviderCredential[];
    allowManagedVaultApiKeys?: boolean;
  }>('/api/v1/model-credentials', { signal: resolveSignal(options) });
  return {
    credentials: unwrapArray<ProviderCredential>(data, ['credentials', 'items', 'data']),
    allowManagedVaultApiKeys: Boolean(data?.allowManagedVaultApiKeys),
  };
}

export async function testProviderCredential(
  payload: TestProviderCredentialInput | Record<string, unknown>,
): Promise<ProviderCredentialTestResponse> {
  return requestJson<ProviderCredentialTestResponse>('/api/v1/model-credentials/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function createProviderCredential(
  payload: (CreateProviderCredentialInput & { verifyLive?: boolean }) | Record<string, unknown>,
): Promise<ProviderCredential> {
  const res = await requestJson<{ credential?: ProviderCredential } & ProviderCredential>(
    '/api/v1/model-credentials',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return res.credential ?? res;
}

export async function updateProviderCredential(
  credentialId: string,
  payload: UpdateProviderCredentialInput,
): Promise<ProviderCredential> {
  const res = await requestJson<{ credential?: ProviderCredential } & ProviderCredential>(
    `/api/v1/model-credentials/${encodeURIComponent(credentialId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  return res.credential ?? res;
}

export async function rotateProviderCredential(
  credentialId: string,
  payload: RotateProviderCredentialInput | Record<string, unknown>,
): Promise<ProviderCredential> {
  const res = await requestJson<{ credential?: ProviderCredential } & ProviderCredential>(
    `/api/v1/model-credentials/${encodeURIComponent(credentialId)}/rotate`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return res.credential ?? res;
}

export async function deleteProviderCredential(
  credentialId: string,
): Promise<{ deleted: boolean; credentialId: string }> {
  return requestJson<{ deleted: boolean; credentialId: string }>(
    `/api/v1/model-credentials/${encodeURIComponent(credentialId)}`,
    {
      method: 'DELETE',
    },
  );
}

// ---------------------------------------------------------------------------
// Top-Up Approvals & Emergency Top-Up
// ---------------------------------------------------------------------------

export async function getTopUps(
  params?: {
    status?: TopUpStatus;
    scopeType?: TopUpScopeType;
    page?: number;
    pageSize?: number;
  },
  options?: SignalOption,
): Promise<TopUpRequest[]> {
  const qs = toQueryString({
    status: params?.status,
    scopeType: params?.scopeType,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  const data = await requestJson<unknown>(`/api/v1/topups${qs}`, {
    signal: resolveSignal(options),
  });
  return unwrapArray<TopUpRequest>(data, ['topups', 'requests', 'items', 'data']);
}

export function buildTopUpsExportCsvUrl(params?: {
  status?: TopUpStatus;
  scopeType?: TopUpScopeType;
  search?: string;
  from?: string;
  to?: string;
  day?: string;
}): string {
  const qs = toQueryString({
    status: params?.status,
    scopeType: params?.scopeType,
    search: params?.search?.trim() || undefined,
    from: params?.from,
    to: params?.to,
    day: params?.day,
  });
  return `/api/v1/topups/export.csv${qs}`;
}

export async function getTopUpsPage(
  params?: {
    status?: TopUpStatus;
    scopeType?: TopUpScopeType;
    search?: string;
    from?: string;
    to?: string;
    day?: string;
    page?: number;
    pageSize?: number;
  },
  options?: SignalOption,
): Promise<{ topups: TopUpRequest[]; total: number; page: number; pageSize: number; totalPages: number }> {
  const qs = toQueryString({
    status: params?.status,
    scopeType: params?.scopeType,
    search: params?.search?.trim() || undefined,
    from: params?.from,
    to: params?.to,
    day: params?.day,
    page: params?.page ?? 1,
    pageSize: params?.pageSize ?? 25,
  });
  const data = await requestJson<{
    topups?: TopUpRequest[];
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
  }>(`/api/v1/topups${qs}`, { signal: resolveSignal(options) });
  const topups = unwrapArray<TopUpRequest>(data, ['topups', 'requests', 'items', 'data']);
  return {
    topups,
    total: typeof data.total === 'number' ? data.total : topups.length,
    page: typeof data.page === 'number' ? data.page : (params?.page ?? 1),
    pageSize: typeof data.pageSize === 'number' ? data.pageSize : (params?.pageSize ?? 25),
    totalPages: typeof data.totalPages === 'number' ? data.totalPages : 1,
  };
}

export async function createTopUp(input: CreateTopUpInput): Promise<TopUpRequest> {
  return requestJson<TopUpRequest>('/api/v1/topups', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function decideTopUp(
  requestId: string,
  input: DecideTopUpInput,
): Promise<TopUpRequest> {
  const res = await requestJson<{ topup?: TopUpRequest } & TopUpRequest>(
    `/api/v1/topups/${encodeURIComponent(requestId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.topup ?? res;
}

export async function applyEmergencyTopUp(input: EmergencyTopUpInput): Promise<{
  policy?: BudgetPolicy;
  topup?: TopUpRequest;
  message?: string;
}> {
  return requestJson('/api/v1/topups/emergency', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface CancelOrRevokeTopUpResponse {
  requestId?: string;
  status?: TopUpStatus | string;
  canceled?: boolean;
  cancelled?: boolean;
  revoked?: boolean;
  revokedGrantUsd?: number;
  topup?: TopUpRequest;
  policy?: BudgetPolicy | null;
  message?: string;
}

export async function cancelOrRevokeTopUp(
  requestId: string,
  reason?: string,
): Promise<CancelOrRevokeTopUpResponse> {
  const qs = toQueryString({ reason: reason?.trim() || undefined });
  return requestJson<CancelOrRevokeTopUpResponse>(
    `/api/v1/topups/${encodeURIComponent(requestId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

// ---------------------------------------------------------------------------
// Identity & Access (Entra ID / GCP Cloud Identity)
// ---------------------------------------------------------------------------

export async function getIdpConfig(options?: SignalOption): Promise<IdpConfig> {
  return requestJson<IdpConfig>('/api/v1/identity/config', { signal: resolveSignal(options) });
}

export async function updateIdpConfig(
  input: UpdateIdpConfigInput & { roleManagementMode?: IdpRoleManagementMode },
): Promise<IdpConfig> {
  return requestJson<IdpConfig>('/api/v1/identity/config', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function getRolesMatrix(options?: SignalOption): Promise<RolesMatrixResponse> {
  return requestJson<RolesMatrixResponse>('/api/v1/roles/matrix', {
    signal: resolveSignal(options),
  });
}

export async function getIdpStatus(options?: SignalOption): Promise<IdpStatusSummary> {
  return requestJson<IdpStatusSummary>('/api/v1/identity/status', {
    signal: resolveSignal(options),
  });
}

export async function getAuthPostureReadiness(
  options?: SignalOption,
): Promise<AuthPostureReadinessResponse> {
  return requestJson<AuthPostureReadinessResponse>('/api/v1/identity/auth-posture/readiness', {
    signal: resolveSignal(options),
  });
}

export interface UpdateAuthPostureResponse {
  idpConfig?: IdpConfig;
  readiness?: AuthPostureReadinessResponse;
  authPosture?: AuthPostureMode;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  revokedLocalSessionsCount?: number;
  revokedLocalDevicesCount?: number;
}

export async function updateAuthPosture(
  input: UpdateAuthPostureInput,
): Promise<UpdateAuthPostureResponse> {
  return requestJson<UpdateAuthPostureResponse>('/api/v1/identity/auth-posture', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function testIdpConnection(
  payload: IdpTestConnectionInput | Record<string, unknown>,
): Promise<IdpLiveTestResponse> {
  return requestJson<IdpLiveTestResponse>('/api/v1/identity/test-connection', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateMultiIdpPolicies(payload: {
  accountLinkingPolicy: AccountLinkingPolicy;
  multiIdpConflictPolicy: MultiIdpConflictPolicy;
  crossSourceOffboardPolicy: CrossSourceOffboardPolicy;
}): Promise<IdpConfig> {
  return requestJson<IdpConfig>('/api/v1/identity/policies', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function getIdpSources(options?: SignalOption): Promise<IdpSourceConfig[]> {
  const data = await requestJson<{ sources?: IdpSourceConfig[] } | IdpSourceConfig[]>(
    '/api/v1/identity/sources',
    { signal: resolveSignal(options) },
  );
  return unwrapArray<IdpSourceConfig>(data, ['sources', 'items', 'data']);
}

export async function createIdpSource(
  payload: CreateIdpSourceInput & { roleManagementMode?: IdpRoleManagementMode },
): Promise<IdpSourceConfig> {
  return requestJson<IdpSourceConfig>('/api/v1/identity/sources', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateIdpSource(
  sourceId: string,
  payload: UpdateIdpSourceInput & { roleManagementMode?: IdpRoleManagementMode },
): Promise<IdpSourceConfig> {
  return requestJson<IdpSourceConfig>(
    `/api/v1/identity/sources/${encodeURIComponent(sourceId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export async function deleteIdpSource(
  sourceId: string,
): Promise<{ deleted: boolean; sourceId: string }> {
  return requestJson<{ deleted: boolean; sourceId: string }>(
    `/api/v1/identity/sources/${encodeURIComponent(sourceId)}`,
    { method: 'DELETE' },
  );
}

export interface RotateIdpSourceScimTokenResponse {
  sourceId: string;
  token: string;
  scimToken?: string;
  /** Null when no outside identity provider can reach this site. */
  scimBaseUrl?: string | null;
  scimEnabled?: boolean;
  rotatedAt?: string;
}

export async function rotateIdpSourceScimToken(
  sourceId: string,
): Promise<RotateIdpSourceScimTokenResponse> {
  const res = await requestJson<
    Partial<RotateIdpSourceScimTokenResponse> & {
      bearerToken?: string;
    }
  >(`/api/v1/identity/sources/${encodeURIComponent(sourceId)}/scim-token`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const token = res.token ?? res.scimToken ?? res.bearerToken ?? '';
  return {
    sourceId: res.sourceId ?? sourceId,
    token,
    scimToken: res.scimToken ?? token,
    scimBaseUrl: res.scimBaseUrl,
    scimEnabled: res.scimEnabled,
    rotatedAt: res.rotatedAt,
  };
}

// ---------------------------------------------------------------------------
// Workload Identities / CI-CD Service Accounts (`/api/v1/service-accounts`)
// ---------------------------------------------------------------------------

export interface ListServiceAccountsParams {
  status?: ServiceAccountStatus | 'all';
  buId?: string;
  teamId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface PaginatedServiceAccountsResponse {
  serviceAccounts: ServiceAccount[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export async function listServiceAccountsPage(
  params?: ListServiceAccountsParams,
  options?: SignalOption,
): Promise<PaginatedServiceAccountsResponse> {
  const qs = toQueryString({
    status: params?.status && params.status !== 'all' ? params.status : undefined,
    buId: params?.buId,
    teamId: params?.teamId,
    search: params?.search?.trim() || undefined,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  const data = await requestJson<{
    serviceAccounts?: ServiceAccount[];
    items?: ServiceAccount[];
    data?: ServiceAccount[];
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
  }>(`/api/v1/service-accounts${qs}`, { signal: resolveSignal(options) });
  const serviceAccounts = unwrapArray<ServiceAccount>(data, ['serviceAccounts', 'items', 'data']);
  const total = typeof data.total === 'number' ? data.total : serviceAccounts.length;
  const page = typeof data.page === 'number' ? data.page : (params?.page ?? 1);
  const pageSize = typeof data.pageSize === 'number' ? data.pageSize : (params?.pageSize ?? Math.max(serviceAccounts.length, 25));
  const totalPages =
    typeof data.totalPages === 'number'
      ? data.totalPages
      : Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  return { serviceAccounts, total, page, pageSize, totalPages };
}

export async function listServiceAccounts(
  params?: ListServiceAccountsParams,
  options?: SignalOption,
): Promise<ServiceAccount[]> {
  const res = await listServiceAccountsPage(params, options);
  return res.serviceAccounts;
}

export async function updateServiceAccount(
  saId: string,
  input: UpdateServiceAccountInput,
): Promise<ServiceAccount> {
  const res = await requestJson<{ serviceAccount?: ServiceAccount } & ServiceAccount>(
    `/api/v1/service-accounts/${encodeURIComponent(saId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.serviceAccount ?? res;
}

export async function createServiceAccount(
  input: CreateServiceAccountInput,
): Promise<ServiceAccount> {
  const res = await requestJson<{ serviceAccount?: ServiceAccount } & ServiceAccount>(
    '/api/v1/service-accounts',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.serviceAccount ?? res;
}

export async function revokeServiceAccount(
  saId: string,
  reason?: string,
): Promise<{ revoked: boolean; saId: string; serviceAccount?: ServiceAccount }> {
  const qs = toQueryString({ reason: reason?.trim() || undefined });
  const res = await requestJson<{
    revoked?: boolean;
    saId?: string;
    serviceAccount?: ServiceAccount;
  }>(`/api/v1/service-accounts/${encodeURIComponent(saId)}${qs}`, {
    method: 'DELETE',
  });
  return {
    revoked: res.revoked ?? true,
    saId: res.saId ?? saId,
    serviceAccount: res.serviceAccount,
  };
}

export interface DiscoverIdentityGroupsResponse {
  provider: IdpProvider;
  syncMode: IdpSyncMode;
  groups: DiscoveredIdpGroup[];
  warning: string | null;
  actionRequired: string | null;
  controlPlaneServiceAccountEmail: string | null;
  sourceId?: string | null;
  sourceName?: string | null;
}

export async function discoverIdentityGroups(): Promise<DiscoverIdentityGroupsResponse> {
  return requestJson<DiscoverIdentityGroupsResponse>('/api/v1/identity/discover-groups');
}

export async function discoverSourceGroups(
  sourceId: string,
): Promise<DiscoverIdentityGroupsResponse> {
  return requestJson<DiscoverIdentityGroupsResponse>(
    `/api/v1/identity/sources/${encodeURIComponent(sourceId)}/discover-groups`,
  );
}

export async function runIdpSync(options?: {
  dryRun?: boolean;
  forceOffboard?: boolean;
}): Promise<IdpSyncResult> {
  const qs = toQueryString({
    dryRun: options?.dryRun ? 'true' : undefined,
    forceOffboard: options?.forceOffboard ? 'true' : undefined,
  });
  return requestJson<IdpSyncResult>(`/api/v1/identity/sync${qs}`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function syncIdpSource(
  sourceId: string,
  opts?: { dryRun?: boolean; forceOffboard?: boolean },
): Promise<IdpSyncResult> {
  const qs = toQueryString({
    dryRun: opts?.dryRun ? 'true' : undefined,
    forceOffboard: opts?.forceOffboard ? 'true' : undefined,
  });
  return requestJson<IdpSyncResult>(
    `/api/v1/identity/sources/${encodeURIComponent(sourceId)}/sync${qs}`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...(opts?.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
        ...(opts?.forceOffboard !== undefined ? { forceOffboard: opts.forceOffboard } : {}),
      }),
    },
  );
}

export async function previewCandidateIdpSync(payload: {
  sourceId?: string | null;
  candidateConfig?: IdpSyncCandidateConfig | Record<string, unknown>;
  candidateMappings?: Array<StagedIdpGroupMappingInput | Record<string, unknown>>;
}): Promise<IdpSyncResult> {
  return requestJson<IdpSyncResult>('/api/v1/identity/sync?dryRun=true', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      dryRun: true,
    }),
  });
}

export async function getIdpMappings(options?: SignalOption): Promise<IdpGroupMapping[]> {
  const data = await requestJson<unknown>('/api/v1/identity/mappings', {
    signal: resolveSignal(options),
  });
  return unwrapArray<IdpGroupMapping>(data, ['mappings', 'items', 'data']);
}

export async function createIdpMapping(
  input: CreateIdpGroupMappingInput,
): Promise<IdpGroupMapping> {
  return requestJson<IdpGroupMapping>('/api/v1/identity/mappings', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateIdpMapping(
  mappingId: string,
  input: UpdateIdpGroupMappingInput,
): Promise<IdpGroupMapping> {
  return requestJson<IdpGroupMapping>(`/api/v1/identity/mappings/${encodeURIComponent(mappingId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function deleteIdpMapping(mappingId: string): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(
    `/api/v1/identity/mappings/${encodeURIComponent(mappingId)}`,
    { method: 'DELETE' },
  );
}

export async function getPortalMe(
  userIdOrParams?: string | { userId?: string; range?: string },
  range?: string,
  options?: SignalOption,
): Promise<PortalMeResponse> {
  const params =
    typeof userIdOrParams === 'object' && userIdOrParams !== null
      ? userIdOrParams
      : { userId: userIdOrParams, range };
  return requestJson<PortalMeResponse>(
    `/api/v1/portal/me${toQueryString({ userId: params.userId, range: params.range })}`,
    { signal: resolveSignal(options) },
  );
}

export async function getSetupManifest(options?: SignalOption): Promise<SetupManifestResponse> {
  return requestJson<SetupManifestResponse>('/api/v1/setup/manifest', {
    signal: resolveSignal(options),
  });
}

export async function createSelfBootstrap(): Promise<SelfBootstrapResponse> {
  return requestJson<SelfBootstrapResponse>('/api/v1/broker/self-bootstrap', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getIssuedKeys(userId?: string): Promise<IssuedKey[]> {
  if (!userId) return [];
  const data = await getPortalMe(userId);
  return Array.isArray(data.keys) ? data.keys : [];
}

export async function revokePersonalKey(
  keyId: string,
): Promise<{ revoked: boolean; keyId: string; revokedAt: string }> {
  return requestJson(`/api/v1/portal/keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
  });
}

export async function revokeUser(
  userId: string,
  input?: RevokeUserInput,
): Promise<RevokeUserResponse> {
  const payload: RevokeUserInput = {
    reason: input?.reason?.trim() || 'admin_manual_revocation',
    offboard: input?.offboard ?? true,
  };
  return requestJson<RevokeUserResponse>(
    `/api/v1/identity/users/${encodeURIComponent(userId)}/revoke`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export interface UserIdentitiesResponse {
  userId: string;
  authoritativeSourceId: string | null;
  identityConflict: boolean;
  identityConflictDetail: string | null;
  identities: UserIdentityLink[];
}

export async function getUserIdentities(userId: string): Promise<UserIdentitiesResponse> {
  return requestJson<UserIdentitiesResponse>(
    `/api/v1/identity/users/${encodeURIComponent(userId)}/identities`,
  );
}

export async function unlinkUserIdentity(
  userId: string,
  identityId: string,
): Promise<{ unlinked: boolean; identityId: string }> {
  const res = await requestJson<{
    unlinked?: boolean;
    identityId?: string;
    unlinkedIdentityId?: string;
  }>(
    `/api/v1/identity/users/${encodeURIComponent(userId)}/unlink-identity/${encodeURIComponent(identityId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  return {
    unlinked: res.unlinked ?? true,
    identityId: res.identityId ?? res.unlinkedIdentityId ?? identityId,
  };
}

export async function resolveUserIdentityConflict(
  userId: string,
  payload: {
    authoritativeSourceId: string;
    roleOverride?: UserRole;
    teamIdOverride?: string;
    note?: string;
  },
): Promise<User> {
  const res = await requestJson<{ user?: User } & User>(
    `/api/v1/identity/users/${encodeURIComponent(userId)}/resolve-conflict`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return res.user ?? res;
}

// ---------------------------------------------------------------------------
// Developer Self-Serve Portal & Auth Token Broker
// ---------------------------------------------------------------------------

export async function getPortalWhoAmI(options?: SignalOption): Promise<PortalWhoAmIResponse> {
  return requestJson<PortalWhoAmIResponse>('/api/v1/portal/whoami', {
    signal: resolveSignal(options),
  });
}

export async function selfEnrollDeveloper(
  input: SelfEnrollInput = {},
): Promise<SelfEnrollResponse> {
  return requestJson<SelfEnrollResponse>('/api/v1/portal/self-enroll', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function issuePersonalKey(input: IssueKeyInput): Promise<IssueKeyResponse> {
  return requestJson<IssueKeyResponse>('/api/v1/portal/keys/issue', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function exchangeOidcToken(input: TokenExchangeInput): Promise<TokenExchangeResponse> {
  return requestJson<TokenExchangeResponse>('/api/v1/auth/exchange', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// Operations & Guardrails + Live MDM Config Generator
// ---------------------------------------------------------------------------

export async function getOpsSettings(options?: SignalOption): Promise<OpsSettings> {
  return requestJson<OpsSettings>('/api/v1/ops/settings', { signal: resolveSignal(options) });
}

export type ExtendedOpsHealthSummaryResponse = Omit<OpsHealthSummaryResponse, 'slo24h'> & {
  slo24h: OpsHealthSummaryResponse['slo24h'] & {
    availabilityPct?: number;
    success2xxSharePct?: number;
    governanceBlocksCount?: number;
  };
};

export async function getOpsHealthSummary(
  force = false,
  options?: SignalOption,
): Promise<ExtendedOpsHealthSummaryResponse> {
  const qs = force ? '?force=1' : '';
  return requestJson<ExtendedOpsHealthSummaryResponse>(`/api/v1/ops/health-summary${qs}`, {
    signal: resolveSignal(options),
  });
}

export type ModelArmorTemplateInspection = ModelArmorTemplateInspectionResponse & {
  liveVerified?: boolean;
  reason?: string | null;
  modelArmorMode?: ModelArmorMode;
};

export async function getModelArmorTemplate(
  opts?: {
    templateId?: string;
    includeList?: boolean;
    force?: boolean;
  },
  options?: SignalOption,
): Promise<ModelArmorTemplateInspection> {
  const qs = toQueryString({
    templateId: opts?.templateId?.trim() || undefined,
    includeList: opts?.includeList ? '1' : undefined,
    force: opts?.force ? '1' : undefined,
  });
  return requestJson<ModelArmorTemplateInspection>(
    `/api/v1/ops/model-armor/template${qs}`,
    { signal: resolveSignal(options) },
  );
}

export interface TenantConfigImportResponse extends TenantConfigImportResult {
  diff?: {
    creates: string[];
    updates: string[];
  };
}

export async function exportTenantConfig(): Promise<TenantConfigExport> {
  return requestJson<TenantConfigExport>('/api/v1/ops/export-config');
}

export async function importTenantConfig(
  payload: TenantConfigExport | TenantConfigImportInput,
  dryRun = false,
): Promise<TenantConfigImportResponse> {
  const qs = dryRun ? '?dryRun=true' : '';
  const body =
    payload && typeof payload === 'object' && 'config' in payload
      ? { ...payload, dryRun }
      : { config: payload, dryRun };
  return requestJson<TenantConfigImportResponse>(`/api/v1/ops/import-config${qs}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export interface AdminKeysParams {
  status?: 'all' | 'active' | 'expiring_soon' | 'expired' | 'revoked';
  authPhase?: 'all' | 'phase1_portal' | 'phase2_broker' | 'mtls_cert';
  buId?: string;
  teamId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export async function getAdminKeys(
  params?: AdminKeysParams,
  options?: SignalOption,
): Promise<PaginatedKeysResponse> {
  const qs = toQueryString({
    status: params?.status,
    authPhase: params?.authPhase,
    buId: params?.buId,
    teamId: params?.teamId,
    search: params?.search,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<PaginatedKeysResponse>(`/api/v1/keys${qs}`, {
    signal: resolveSignal(options),
  });
}

export async function revokeAdminKey(
  keyId: string,
  reason = 'admin_single_key_revocation',
): Promise<{ revoked: boolean; keyId: string; revokedAt: string; reason: string }> {
  const qs = toQueryString({ reason });
  return requestJson(`/api/v1/keys/${encodeURIComponent(keyId)}${qs}`, {
    method: 'DELETE',
  });
}

export async function updateOpsSettings(input: UpdateOpsSettingsInput): Promise<OpsSettings> {
  return requestJson<OpsSettings>('/api/v1/ops/settings', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function revokePhase1Keys(
  input: { disablePhase1?: boolean; reason?: string } = { disablePhase1: true },
): Promise<RevokePhase1KeysResponse> {
  return requestJson<RevokePhase1KeysResponse>('/api/v1/ops/revoke-phase1-keys', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function testTelemetrySource(
  input: TestTelemetrySourceInput,
): Promise<TestTelemetrySourceResponse> {
  return requestJson<TestTelemetrySourceResponse>('/api/v1/ops/test-telemetry-source', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function testAlertWebhook(input: TestWebhookInput): Promise<TestWebhookResponse> {
  return requestJson<TestWebhookResponse>('/api/v1/ops/test-webhook', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Asks the server to email the saved alert recipients. The response says what really happened. */
export async function sendTestEmail(): Promise<TestEmailResponse> {
  return requestJson<TestEmailResponse>('/api/v1/ops/test-email', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getMdmConfig(
  phase: MdmConfigProfile,
  params?: {
    os?: WorkstationOs;
    certPath?: string;
    keyPath?: string;
    caCertPath?: string;
    gcpProjectId?: string;
    gcpLocation?: 'global' | 'us' | 'eu';
    wifProvider?: string;
    buId?: string;
    teamId?: string;
    routeWebFetch?: boolean;
  },
): Promise<Record<string, unknown>> {
  let qs = '';
  if (phase === 'direct_paygo' && params) {
    qs = toQueryString({
      gcpProjectId: params.gcpProjectId?.trim() || undefined,
      gcpLocation: params.gcpLocation || undefined,
      wifProvider: params.wifProvider?.trim() || undefined,
    });
  } else if (params) {
    qs = toQueryString({
      ...(phase === 'mtls'
        ? {
            os: params.os,
            certPath: params.certPath?.trim() || undefined,
            keyPath: params.keyPath?.trim() || undefined,
            caCertPath: params.caCertPath?.trim() || undefined,
          }
        : {}),
      buId: params.buId?.trim() || undefined,
      teamId: params.teamId?.trim() || undefined,
      routeWebFetch:
        params.routeWebFetch === undefined ? undefined : params.routeWebFetch ? 'true' : 'false',
    });
  }
  return requestJson<Record<string, unknown>>(`/api/v1/ops/mdm-config/${phase}${qs}`);
}

// ---------------------------------------------------------------------------
// Observability & Split-Plane Audit Logs
// ---------------------------------------------------------------------------

export interface FinOpsLogsFilterParams {
  buId?: string;
  teamId?: string;
  userId?: string;
  modelId?: string;
  budgetAction?: BudgetDecision;
  httpStatusClass?: FinOpsStatusClass;
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  page?: number;
}

export async function getFinOpsLogsPage(
  params?: FinOpsLogsFilterParams,
  options?: SignalOption,
): Promise<{ events: FinOpsEvent[]; total: number; page: number; limit: number }> {
  const limit = params?.limit ?? 50;
  const page = params?.page ?? 1;
  const qs = toQueryString({
    buId: params?.buId,
    teamId: params?.teamId,
    userId: params?.userId,
    modelId: params?.modelId,
    budgetAction: params?.budgetAction,
    httpStatusClass: params?.httpStatusClass,
    search: params?.search,
    from: params?.from,
    to: params?.to,
    limit,
    page,
  });
  const data = await requestJson<{ events?: FinOpsEvent[]; total?: number; page?: number; limit?: number }>(
    `/api/v1/logs/finops${qs}`,
    { signal: resolveSignal(options) },
  );
  const events = unwrapArray<FinOpsEvent>(data, ['events', 'logs', 'items', 'data']);
  return {
    events,
    total: typeof data.total === 'number' ? data.total : events.length,
    page: typeof data.page === 'number' ? data.page : page,
    limit: typeof data.limit === 'number' ? data.limit : limit,
  };
}

export function buildFinOpsExportCsvUrl(params?: FinOpsLogsFilterParams): string {
  const qs = toQueryString({
    buId: params?.buId,
    teamId: params?.teamId,
    userId: params?.userId,
    modelId: params?.modelId,
    budgetAction: params?.budgetAction,
    httpStatusClass: params?.httpStatusClass,
    search: params?.search,
    from: params?.from,
    to: params?.to,
  });
  return `/api/v1/logs/finops/export.csv${qs}`;
}

export async function getFinOpsLogs(
  params?: FinOpsLogsFilterParams,
  options?: SignalOption,
): Promise<FinOpsEvent[]> {
  const res = await getFinOpsLogsPage({ ...params, limit: params?.limit ?? 120 }, options);
  return res.events;
}

export async function getSocLogsPage(
  params?: {
    buId?: string;
    verdict?: ModelArmorVerdict;
    triageStatus?: SocTriageStatus;
    search?: string;
    from?: string;
    to?: string;
    limit?: number;
    page?: number;
    includeFullBody?: boolean;
    includeTest?: boolean;
    includeEval?: boolean;
  },
  options?: SignalOption,
): Promise<{ events: SocAuditEvent[]; total: number; page: number; limit: number }> {
  const limit = params?.limit ?? 50;
  const page = params?.page ?? 1;
  const qs = toQueryString({
    buId: params?.buId,
    verdict: params?.verdict,
    triageStatus: params?.triageStatus,
    search: params?.search,
    from: params?.from,
    to: params?.to,
    limit,
    page,
    includeFullBody: params?.includeFullBody ? 'true' : undefined,
    includeTest: params?.includeTest === undefined ? undefined : String(params.includeTest),
    includeEval: params?.includeEval === undefined ? undefined : String(params.includeEval),
  });
  const data = await requestJson<{ events?: SocAuditEvent[]; total?: number; page?: number; limit?: number }>(
    `/api/v1/logs/soc${qs}`,
    { signal: resolveSignal(options) },
  );
  const events = unwrapArray<SocAuditEvent>(data, ['events', 'logs', 'items', 'data']);
  return {
    events,
    total: typeof data.total === 'number' ? data.total : events.length,
    page: typeof data.page === 'number' ? data.page : page,
    limit: typeof data.limit === 'number' ? data.limit : limit,
  };
}

export async function getSocLogs(
  params?: {
    buId?: string;
    verdict?: ModelArmorVerdict;
    search?: string;
    from?: string;
    to?: string;
    limit?: number;
  },
  options?: SignalOption,
): Promise<SocAuditEvent[]> {
  const res = await getSocLogsPage({ ...params, limit: params?.limit ?? 100 }, options);
  return res.events;
}

export interface SocAuditLookupHints {
  eventTs?: string | null;
  buId?: string | null;
  userEmail?: string | null;
}

function socLookupQueryString(hints?: SocAuditLookupHints): string {
  return toQueryString({
    eventTs: hints?.eventTs?.trim() || undefined,
    buId: hints?.buId?.trim() || undefined,
    userEmail: hints?.userEmail?.trim() || undefined,
  });
}

export async function getSocLogDetail(
  auditId: string,
  hints?: SocAuditLookupHints,
  options?: SignalOption,
): Promise<SocAuditEvent> {
  return requestJson<SocAuditEvent>(
    `/api/v1/logs/soc/${encodeURIComponent(auditId)}${socLookupQueryString(hints)}`,
    { signal: resolveSignal(options) },
  );
}

export async function updateSocTriage(
  auditId: string,
  input: UpsertSocCaseTriageInput,
  hints?: SocAuditLookupHints,
): Promise<SocCaseTriage> {
  const res = await requestJson<{ triage?: SocCaseTriage } & SocCaseTriage>(
    `/api/v1/logs/soc/${encodeURIComponent(auditId)}/triage${socLookupQueryString(hints)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.triage ?? res;
}

export interface EnforceSocRetentionResponse {
  deletedRows?: number;
  deletedCount?: number;
  purgedCount?: number;
  retentionDays?: number;
  enforcedAt?: string;
  message?: string;
}

export async function enforceSocRetention(): Promise<EnforceSocRetentionResponse> {
  return requestJson<EnforceSocRetentionResponse>('/api/v1/logs/soc/enforce-retention', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export interface AdminAuditExportParams {
  action?: string;
  kind?: AdminChangeKind;
  actorEmail?: string;
  buId?: string;
  search?: string;
  from?: string;
  to?: string;
}

export function exportAdminAuditUrl(
  format: 'csv' | 'ndjson',
  params?: AdminAuditExportParams,
): string {
  const qs = toQueryString({
    action: params?.action,
    kind: params?.kind,
    actorEmail: params?.actorEmail,
    buId: params?.buId,
    search: params?.search,
    from: params?.from,
    to: params?.to,
  });
  return `/api/v1/logs/admin/export.${format}${qs}`;
}

export interface SocAuditExportParams {
  buId?: string;
  verdict?: ModelArmorVerdict;
  triageStatus?: SocTriageStatus;
  search?: string;
  from?: string;
  to?: string;
  includeTest?: boolean;
  includeEval?: boolean;
}

export function exportSocAuditUrl(params?: SocAuditExportParams): string {
  const qs = toQueryString({
    buId: params?.buId,
    verdict: params?.verdict,
    triageStatus: params?.triageStatus,
    search: params?.search,
    from: params?.from,
    to: params?.to,
    includeTest: params?.includeTest === undefined ? undefined : String(params.includeTest),
    includeEval: params?.includeEval === undefined ? undefined : String(params.includeEval),
  });
  return `/api/v1/logs/soc/export.json${qs}`;
}

export async function getAdminAuditLogs(
  params?: {
    action?: string;
    kind?: AdminChangeKind;
    actorEmail?: string;
    buId?: string;
    search?: string;
    from?: string;
    to?: string;
    limit?: number;
    page?: number;
  },
  options?: SignalOption,
): Promise<{ events: AdminAuditEvent[]; total: number; page: number; limit: number }> {
  const limit = params?.limit ?? 50;
  const page = params?.page ?? 1;
  const qs = toQueryString({
    action: params?.action,
    kind: params?.kind,
    actorEmail: params?.actorEmail,
    buId: params?.buId,
    search: params?.search,
    from: params?.from,
    to: params?.to,
    limit,
    page,
  });
  const data = await requestJson<{
    events?: AdminAuditEvent[];
    total?: number;
    page?: number;
    limit?: number;
  }>(`/api/v1/logs/admin${qs}`, { signal: resolveSignal(options) });
  const events = unwrapArray<AdminAuditEvent>(data, ['events', 'items', 'data']);
  return {
    events,
    total: typeof data.total === 'number' ? data.total : events.length,
    page: typeof data.page === 'number' ? data.page : page,
    limit: typeof data.limit === 'number' ? data.limit : limit,
  };
}

export async function getTraceDetail(
  traceId: string,
  options?: SignalOption,
): Promise<TraceDetailResponse> {
  return requestJson<TraceDetailResponse>(`/api/v1/logs/traces/${encodeURIComponent(traceId)}`, {
    signal: resolveSignal(options),
  });
}

export type AlertsLogKind = 'all' | 'alerts' | 'anomalies' | 'budget' | 'spend';

export function buildBudgetAlertsExportCsvUrl(params?: {
  buId?: string;
  kind?: AlertsLogKind;
  from?: string;
  to?: string;
  search?: string;
  acknowledged?: boolean;
}): string {
  const qs = toQueryString({
    buId: params?.buId?.trim() || undefined,
    kind: params?.kind && params.kind !== 'all' ? params.kind : undefined,
    from: params?.from,
    to: params?.to,
    search: params?.search?.trim() || undefined,
    acknowledged:
      params?.acknowledged === undefined ? undefined : params.acknowledged ? 'true' : 'false',
  });
  return `/api/v1/logs/alerts/export.csv${qs}`;
}

export async function getBudgetAlerts(
  params?: {
    limit?: number;
    page?: number;
    pageSize?: number;
    buId?: string;
    kind?: AlertsLogKind;
    from?: string;
    to?: string;
    search?: string;
    acknowledged?: boolean;
  },
  options?: SignalOption,
): Promise<{
  alerts: BudgetAlertEvent[];
  anomalies?: FinOpsAnomaly[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}> {
  const qs = toQueryString({
    limit: params?.limit ?? params?.pageSize ?? 100,
    page: params?.page,
    pageSize: params?.pageSize,
    buId: params?.buId?.trim() || undefined,
    kind: params?.kind && params.kind !== 'all' ? params.kind : undefined,
    from: params?.from,
    to: params?.to,
    search: params?.search?.trim() || undefined,
    acknowledged:
      params?.acknowledged === undefined ? undefined : params.acknowledged ? 'true' : 'false',
  });
  const data = await requestJson<{
    alerts?: BudgetAlertEvent[];
    anomalies?: FinOpsAnomaly[];
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
  }>(`/api/v1/logs/alerts${qs}`, { signal: resolveSignal(options) });
  const alerts = unwrapArray<BudgetAlertEvent>(data, ['alerts', 'items', 'data']);
  const total = typeof data.total === 'number' ? data.total : alerts.length;
  const page = typeof data.page === 'number' ? data.page : (params?.page ?? 1);
  const pageSize =
    typeof data.pageSize === 'number' ? data.pageSize : (params?.pageSize ?? params?.limit ?? 100);
  const totalPages =
    typeof data.totalPages === 'number'
      ? data.totalPages
      : Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  return {
    alerts,
    ...(Array.isArray(data.anomalies) ? { anomalies: data.anomalies } : {}),
    total,
    page,
    pageSize,
    totalPages,
  };
}

export async function acknowledgeBudgetAlert(alertId: string): Promise<BudgetAlertEvent> {
  return requestJson<BudgetAlertEvent>(
    `/api/v1/logs/alerts/${encodeURIComponent(alertId)}/ack`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function acknowledgeAllBudgetAlerts(): Promise<{ acknowledgedCount: number }> {
  return requestJson<{ acknowledgedCount: number }>('/api/v1/logs/alerts/ack-all', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

// ---------------------------------------------------------------------------
// Authenticated Live Gateway Execution (`POST /api/v1/gateway/simulate`)
// Routes directly to remote LiteLLM Enterprise Gateway -> Vertex AI -> Model Armor
// when `liveGatewayConnected === true`, or local budget engine when offline.
// ---------------------------------------------------------------------------

export async function simulateGatewayRequest(
  input: GatewaySimulateRequest,
): Promise<GatewaySimulateResult> {
  const { declaredTools, maxOutputTokens, ...rest } = input;
  const payload: GatewaySimulateRequest = {
    ...rest,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(declaredTools && declaredTools.length > 0 ? { declaredTools } : {}),
  };
  return requestJson<GatewaySimulateResult>('/api/v1/gateway/simulate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// Live Gateway SSE Streaming Client
// ---------------------------------------------------------------------------

export interface LiveGatewayStreamParams {
  userId: string;
  apiKey?: string;
  modelId: string;
  prompt: string;
  simulatedInputTokens?: number;
  simulatedCachedTokens?: number;
  simulatedOutputTokens?: number;
  simulatedThinkingTokens?: number;
  maxOutputTokens?: number;
  declaredTools?: GatewaySimulateDeclaredTool[];
  clientSurface?: string;
  signal?: AbortSignal;
  onHeaders?: (headers: Record<string, string>, httpStatus: number) => void;
  onChunk?: (delta: string, accumulated: string) => void;
}

export interface LiveGatewayStreamOutcome {
  executionMode?: ExecutionMode;
  requestId: string;
  traceId: string;
  httpStatus: number;
  budgetAction: BudgetDecision;
  triggeredScope: EnforcementScope | null;
  requestedModel: string;
  servedModel: string;
  wasDowngraded: boolean;
  responseHeaders: Record<string, string>;
  modelArmorVerdict: ModelArmorVerdict;
  detectedFindings: string[];
  redactedPrompt: string;
  responseText: string;
  errorMessage: string | null;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    costMicroUsd: number;
    estimatedUsd: number;
    cacheSavingsUsd: number;
  };
  latencyMs: number;
  scopes: ScopeCheckSnapshot[];
  alertsEmitted: BudgetAlertEvent[];
  spans: TraceSpan[];
}

function normalizeBudgetAction(raw: string | undefined, status: number): BudgetDecision {
  const lower = (raw ?? '').toLowerCase();
  if (status === 429 || lower === 'blocked' || lower === 'block') return 'BLOCK';
  if (lower === 'downgraded' || lower === 'downgrade') return 'DOWNGRADE';
  return 'ALLOW';
}

function normalizeVerdict(raw: string | undefined): ModelArmorVerdict {
  const upper = (raw ?? '').toUpperCase();
  if (upper === 'BLOCKED') return 'BLOCKED';
  if (upper === 'MASKED') return 'MASKED';
  return 'PASS';
}

export async function streamGatewayRequest(
  params: LiveGatewayStreamParams,
): Promise<LiveGatewayStreamOutcome> {
  const startedAt = performance.now();
  const url = `/gateway/v1beta/models/${encodeURIComponent(params.modelId)}:streamGenerateContent?alt=sse`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'X-AGY-Simulate-User-Id': params.userId,
    'X-AGY-Client-Surface': params.clientSurface ?? 'simulator',
  };
  if (params.apiKey) headers['X-Goog-Api-Key'] = params.apiKey;
  if (params.simulatedInputTokens !== undefined) {
    headers['X-AGY-Simulated-Input-Tokens'] = String(params.simulatedInputTokens);
  }
  if (params.simulatedCachedTokens !== undefined) {
    headers['X-AGY-Simulated-Cached-Tokens'] = String(params.simulatedCachedTokens);
  }
  if (params.simulatedOutputTokens !== undefined) {
    headers['X-AGY-Simulated-Output-Tokens'] = String(params.simulatedOutputTokens);
  }
  if (params.simulatedThinkingTokens !== undefined) {
    headers['X-AGY-Simulated-Thinking-Tokens'] = String(params.simulatedThinkingTokens);
  }

  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: params.prompt }],
      },
    ],
    userId: params.userId,
    clientSurface: params.clientSurface ?? 'simulator',
    stream: true,
    simulatedInputTokens: params.simulatedInputTokens,
    simulatedCachedTokens: params.simulatedCachedTokens,
    simulatedOutputTokens: params.simulatedOutputTokens,
    simulatedThinkingTokens: params.simulatedThinkingTokens,
    ...(params.maxOutputTokens !== undefined ? { maxOutputTokens: params.maxOutputTokens } : {}),
    ...(params.declaredTools && params.declaredTools.length > 0
      ? { declaredTools: params.declaredTools }
      : {}),
  };

  const res = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify(body),
    signal: params.signal,
  });

  const responseHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    responseHeaders[key.toLowerCase()] = value;
  });
  params.onHeaders?.(responseHeaders, res.status);

  const headerAction = normalizeBudgetAction(responseHeaders['x-agy-budget-action'], res.status);
  const headerRequestedModel = responseHeaders['x-agy-requested-model'] || params.modelId;
  const headerServedModel = responseHeaders['x-agy-served-model'] || params.modelId;
  const headerTraceId = responseHeaders['x-agy-trace-id'] || '';
  const headerRequestId = responseHeaders['x-agy-request-id'] || '';
  const headerScope = (responseHeaders['x-agy-triggered-scope'] || null) as EnforcementScope | null;
  const headerVerdict = normalizeVerdict(responseHeaders['x-agy-model-armor-verdict']);
  const headerFindings = responseHeaders['x-agy-model-armor-findings']
    ? responseHeaders['x-agy-model-armor-findings']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  // Handle non-2xx (e.g. HTTP 429 Hard Budget Stop, HTTP 400 Model Armor Block, HTTP 401 Revoked Key)
  if (!res.ok) {
    const rawErr = await res.text();
    let parsedErr: Record<string, unknown> = {};
    try {
      parsedErr = JSON.parse(rawErr) as Record<string, unknown>;
    } catch {
      parsedErr = { error: rawErr };
    }

    const nestedError =
      parsedErr.error && typeof parsedErr.error === 'object'
        ? (parsedErr.error as Record<string, unknown>)
        : null;
    const errorMessage =
      (nestedError && typeof nestedError.message === 'string' ? nestedError.message : null) ||
      (typeof parsedErr.errorMessage === 'string' ? parsedErr.errorMessage : null) ||
      (typeof parsedErr.message === 'string' ? parsedErr.message : null) ||
      (typeof parsedErr.error === 'string' ? parsedErr.error : null) ||
      `Gateway returned HTTP ${res.status}`;

    const agyMeta = (parsedErr._agyMetadata ?? parsedErr.agyMetadata ?? parsedErr) as Record<
      string,
      unknown
    >;

    return {
      executionMode: 'local_dev',
      requestId:
        (typeof agyMeta.requestId === 'string' && agyMeta.requestId) ||
        headerRequestId ||
        `req_${Date.now()}`,
      traceId: (typeof agyMeta.traceId === 'string' && agyMeta.traceId) || headerTraceId,
      httpStatus: res.status,
      budgetAction: res.status === 429 ? 'BLOCK' : headerAction,
      triggeredScope:
        (typeof agyMeta.triggeredScope === 'string'
          ? (agyMeta.triggeredScope as EnforcementScope)
          : headerScope) ?? null,
      requestedModel: headerRequestedModel,
      servedModel: headerServedModel,
      wasDowngraded: false,
      responseHeaders,
      modelArmorVerdict: normalizeVerdict(
        (typeof agyMeta.modelArmorVerdict === 'string' ? agyMeta.modelArmorVerdict : undefined) ??
          headerVerdict,
      ),
      detectedFindings: Array.isArray(agyMeta.detectedFindings)
        ? (agyMeta.detectedFindings as string[])
        : headerFindings,
      redactedPrompt:
        typeof agyMeta.redactedPrompt === 'string' ? agyMeta.redactedPrompt : params.prompt,
      responseText: '',
      errorMessage,
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costMicroUsd: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
      },
      latencyMs: Math.round(performance.now() - startedAt),
      scopes: Array.isArray(agyMeta.scopes) ? (agyMeta.scopes as ScopeCheckSnapshot[]) : [],
      alertsEmitted: Array.isArray(agyMeta.alertsEmitted)
        ? (agyMeta.alertsEmitted as BudgetAlertEvent[])
        : [],
      spans: Array.isArray(agyMeta.spans) ? (agyMeta.spans as TraceSpan[]) : [],
    };
  }

  // Stream SSE chunks live
  let accumulatedText = '';
  let inputTokens = params.simulatedInputTokens ?? 0;
  let cachedInputTokens = params.simulatedCachedTokens ?? 0;
  let outputTokens = 0;
  let thinkingTokens = params.simulatedThinkingTokens ?? 0;
  let costMicroUsd = 0;
  let estimatedUsd = Number(responseHeaders['x-agy-cost-usd'] || 0) || 0;
  let cacheSavingsUsd = Number(responseHeaders['x-agy-cache-savings-usd'] || 0) || 0;
  let traceId = headerTraceId;
  let requestId = headerRequestId;
  let budgetAction: BudgetDecision = headerAction;
  let triggeredScope: EnforcementScope | null = headerScope;
  let requestedModel = headerRequestedModel;
  let servedModel = headerServedModel;
  let modelArmorVerdict: ModelArmorVerdict = headerVerdict;
  let detectedFindings: string[] = [...headerFindings];
  let redactedPrompt = params.prompt;
  let scopes: ScopeCheckSnapshot[] = [];
  let alertsEmitted: BudgetAlertEvent[] = [];
  let spans: TraceSpan[] = [];
  let latencyMsFromMeta: number | null = null;

  const processEventPayload = (obj: Record<string, unknown>) => {
    // Standard Gemini genai candidates[].content.parts[].text
    if (Array.isArray(obj.candidates)) {
      for (const cand of obj.candidates as Array<Record<string, unknown>>) {
        const content = cand?.content as Record<string, unknown> | undefined;
        const parts = content?.parts as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (typeof part.text === 'string' && part.text.length > 0) {
              accumulatedText += part.text;
              params.onChunk?.(part.text, accumulatedText);
            }
          }
        }
      }
    } else if (typeof obj.delta === 'string' && obj.delta.length > 0) {
      accumulatedText += obj.delta;
      params.onChunk?.(obj.delta, accumulatedText);
    }

    // Standard Gemini usageMetadata
    const usageMeta = obj.usageMetadata as Record<string, unknown> | undefined;
    if (usageMeta) {
      if (typeof usageMeta.promptTokenCount === 'number') inputTokens = usageMeta.promptTokenCount;
      if (typeof usageMeta.cachedContentTokenCount === 'number') {
        cachedInputTokens = usageMeta.cachedContentTokenCount;
      }
      if (typeof usageMeta.candidatesTokenCount === 'number') {
        outputTokens = usageMeta.candidatesTokenCount;
      }
      if (typeof usageMeta.thoughtsTokenCount === 'number') {
        thinkingTokens = usageMeta.thoughtsTokenCount;
      }
    }

    // Enriched gateway telemetry metadata block (`_agyMetadata` emitted on final SSE frame)
    const meta = (obj._agyMetadata ?? obj.agyMetadata ?? obj.agyMeta ?? obj.x_agy_metadata) as
      | Record<string, unknown>
      | undefined;
    if (meta && typeof meta === 'object') {
      if (typeof meta.requestId === 'string') requestId = meta.requestId;
      if (typeof meta.traceId === 'string') traceId = meta.traceId;
      if (typeof meta.budgetAction === 'string') {
        budgetAction = normalizeBudgetAction(meta.budgetAction, res.status);
      }
      if (typeof meta.triggeredScope === 'string') {
        triggeredScope = meta.triggeredScope as EnforcementScope;
      }
      if (typeof meta.requestedModel === 'string') requestedModel = meta.requestedModel;
      if (typeof meta.servedModel === 'string') servedModel = meta.servedModel;
      if (typeof meta.modelArmorVerdict === 'string') {
        modelArmorVerdict = normalizeVerdict(meta.modelArmorVerdict);
      }
      if (Array.isArray(meta.detectedFindings)) {
        detectedFindings = meta.detectedFindings as string[];
      }
      if (typeof meta.redactedPrompt === 'string') redactedPrompt = meta.redactedPrompt;
      if (typeof meta.latencyMs === 'number') latencyMsFromMeta = meta.latencyMs;

      const metaUsage = meta.usage as Record<string, unknown> | undefined;
      if (metaUsage && typeof metaUsage === 'object') {
        if (typeof metaUsage.inputTokens === 'number') inputTokens = metaUsage.inputTokens;
        if (typeof metaUsage.cachedInputTokens === 'number') {
          cachedInputTokens = metaUsage.cachedInputTokens;
        }
        if (typeof metaUsage.outputTokens === 'number') outputTokens = metaUsage.outputTokens;
        if (typeof metaUsage.thinkingTokens === 'number') thinkingTokens = metaUsage.thinkingTokens;
        if (typeof metaUsage.costMicroUsd === 'number') costMicroUsd = metaUsage.costMicroUsd;
        if (typeof metaUsage.estimatedUsd === 'number') estimatedUsd = metaUsage.estimatedUsd;
        if (typeof metaUsage.cacheSavingsUsd === 'number') {
          cacheSavingsUsd = metaUsage.cacheSavingsUsd;
        }
      }
      if (typeof meta.costMicroUsd === 'number') costMicroUsd = meta.costMicroUsd;
      if (typeof meta.estimatedUsd === 'number') estimatedUsd = meta.estimatedUsd;
      if (typeof meta.cacheSavingsUsd === 'number') cacheSavingsUsd = meta.cacheSavingsUsd;
      if (Array.isArray(meta.scopes)) scopes = meta.scopes as ScopeCheckSnapshot[];
      if (Array.isArray(meta.alertsEmitted)) {
        alertsEmitted = meta.alertsEmitted as BudgetAlertEvent[];
      }
      if (Array.isArray(meta.spans)) spans = meta.spans as TraceSpan[];
    }
  };

  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;
        const payloadStr = dataLines.join('\n');
        if (!payloadStr || payloadStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payloadStr) as Record<string, unknown>;
          processEventPayload(parsed);
        } catch {
          // Ignore malformed keepalive lines
        }
      }
    }

    if (buffer.trim()) {
      const dataLines = buffer
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim());
      if (dataLines.length > 0) {
        const payloadStr = dataLines.join('\n');
        if (payloadStr && payloadStr !== '[DONE]') {
          try {
            processEventPayload(JSON.parse(payloadStr) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
      }
    }
  } else {
    const fallbackText = await res.text();
    if (fallbackText) {
      try {
        processEventPayload(JSON.parse(fallbackText) as Record<string, unknown>);
      } catch {
        accumulatedText = fallbackText;
      }
    }
  }

  return {
    executionMode: 'local_dev',
    requestId: requestId || `req_${Date.now()}`,
    traceId,
    httpStatus: res.status,
    budgetAction,
    triggeredScope,
    requestedModel,
    servedModel,
    wasDowngraded: budgetAction === 'DOWNGRADE' || servedModel !== requestedModel,
    responseHeaders,
    modelArmorVerdict,
    detectedFindings,
    redactedPrompt,
    responseText: accumulatedText,
    errorMessage: null,
    usage: {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      thinkingTokens,
      costMicroUsd: costMicroUsd || Math.round(estimatedUsd * 1_000_000),
      estimatedUsd,
      cacheSavingsUsd,
    },
    latencyMs: latencyMsFromMeta ?? Math.round(performance.now() - startedAt),
    scopes,
    alertsEmitted,
    spans,
  };
}

// ---------------------------------------------------------------------------
// FinOps for AI Coding Tools: Efficiency, Chargeback, FOCUS 1.2 & Executive Digest
// ---------------------------------------------------------------------------

export interface FinOpsEfficiencyParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
  source?: TelemetrySourceId;
  provider?: string;
  modelId?: string;
  clientSurface?: string;
}

export async function getFinOpsEfficiency(
  params: FinOpsEfficiencyParams = {},
  options?: { signal?: AbortSignal },
): Promise<FinOpsEfficiencyResponse> {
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
  });
  return requestJson<FinOpsEfficiencyResponse>(`/api/v1/analytics/efficiency${qs}`, {
    signal: options?.signal,
  });
}

export interface ChargebackParams {
  scopeType?: 'org' | 'bu' | 'team';
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  source?: TelemetrySourceId;
  provider?: string;
}

export async function getFinOpsChargeback(
  params: ChargebackParams = {},
  options?: { signal?: AbortSignal },
): Promise<ChargebackReportResponse> {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    source: params.source,
    provider: params.provider,
  });
  return requestJson<ChargebackReportResponse>(`/api/v1/analytics/chargeback${qs}`, {
    signal: options?.signal,
  });
}

export function buildFocusExportCsvUrl(params: ChargebackParams = {}): string {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    source: params.source,
    provider: params.provider,
  });
  return `/api/v1/analytics/focus/export.csv${qs}`;
}

export async function getFinOpsDigestPreview(
  params: ChargebackParams = {},
  options?: { signal?: AbortSignal },
): Promise<FinOpsDigestPayload> {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range ?? '7d',
    month: params.month,
    source: params.source,
    provider: params.provider,
  });
  return requestJson<FinOpsDigestPayload>(`/api/v1/analytics/digest/preview${qs}`, {
    signal: options?.signal,
  });
}

export async function sendFinOpsDigest(input: {
  target?: 'slack' | 'teams' | 'all';
  scopeType?: 'org' | 'bu' | 'team';
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
}): Promise<SendDigestResponse> {
  return requestJson<SendDigestResponse>('/api/v1/analytics/digest/send', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// FinOps Spend Anomaly Detection & Triage (`/api/v1/analytics/anomalies`)
// ---------------------------------------------------------------------------

export interface FinOpsAnomaliesParams {
  status?: FinOpsAnomalyStatus | 'all';
  severity?: FinOpsAnomalySeverity;
  scopeType?: ScopeType;
  scopeId?: string;
  anomalyType?: FinOpsAnomalyType;
  evaluate?: boolean;
  limit?: number;
  offset?: number;
}

export interface ListFinOpsAnomaliesResponse {
  anomalies: FinOpsAnomaly[];
  total: number;
  evaluated?: boolean;
  newlyDetectedCount?: number;
  newlyDetected?: number;
}

export async function listFinOpsAnomalies(
  params?: FinOpsAnomaliesParams,
  options?: { signal?: AbortSignal },
): Promise<ListFinOpsAnomaliesResponse> {
  const qs = toQueryString({
    status: params?.status && params.status !== 'all' ? params.status : undefined,
    severity: params?.severity,
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    anomalyType: params?.anomalyType,
    evaluate: params?.evaluate ? 'true' : undefined,
    limit: params?.limit,
    offset: params?.offset,
  });
  const data = await requestJson<{
    anomalies?: FinOpsAnomaly[];
    items?: FinOpsAnomaly[];
    total?: number;
    evaluated?: boolean;
    newlyDetectedCount?: number;
    newlyDetected?: number;
  }>(`/api/v1/analytics/anomalies${qs}`, {
    signal: options?.signal,
  });
  const anomalies = unwrapArray<FinOpsAnomaly>(data, ['anomalies', 'items', 'data']);
  const detected = data.newlyDetectedCount ?? data.newlyDetected;
  return {
    anomalies,
    total: typeof data.total === 'number' ? data.total : anomalies.length,
    evaluated: data.evaluated,
    newlyDetectedCount: detected,
    newlyDetected: detected,
  };
}

export async function updateFinOpsAnomalyStatus(
  anomalyId: string,
  status: FinOpsAnomalyStatus,
): Promise<FinOpsAnomaly> {
  const res = await requestJson<{ anomaly?: FinOpsAnomaly } & FinOpsAnomaly>(
    `/api/v1/analytics/anomalies/${encodeURIComponent(anomalyId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    },
  );
  return res.anomaly ?? res;
}

// ---------------------------------------------------------------------------
// Dual-Layer AI Enterprise Gateway Tool & Agentic Usage Telemetry
// ---------------------------------------------------------------------------

export interface ToolAnalyticsParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
  toolCategory?: 'all' | ToolCategory;
  mcpServer?: string;
  telemetrySource?: 'all' | ToolTelemetrySource;
  search?: string;
  sortBy?: 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc';
  page?: number;
  pageSize?: number;
}

export type ExtendedToolUsageAnalyticsResponse = Omit<ToolUsageAnalyticsResponse, 'coverage'> & {
  coverage: ToolUsageAnalyticsResponse['coverage'] & {
    truncated?: boolean;
  };
};

export async function getToolUsageAnalytics(
  params: ToolAnalyticsParams = {},
  options?: { signal?: AbortSignal },
): Promise<ExtendedToolUsageAnalyticsResponse> {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    from: params.from,
    to: params.to,
    toolCategory: params.toolCategory,
    mcpServer: params.mcpServer,
    telemetrySource: params.telemetrySource,
    search: params.search,
    sortBy: params.sortBy,
    page: params.page,
    pageSize: params.pageSize,
  });
  return requestJson<ExtendedToolUsageAnalyticsResponse>(`/api/v1/analytics/tools${qs}`, {
    signal: options?.signal,
  });
}

export function buildToolAnalyticsExportCsvUrl(params: ToolAnalyticsParams = {}): string {
  const qs = toQueryString({
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    from: params.from,
    to: params.to,
    toolCategory: params.toolCategory,
    mcpServer: params.mcpServer,
    telemetrySource: params.telemetrySource,
    search: params.search,
    sortBy: params.sortBy,
  });
  return `/api/v1/analytics/tools/export.csv${qs}`;
}

export interface ToolLogsParams {
  search?: string;
  toolCategory?: ToolCategory;
  mcpServer?: string;
  status?: ToolExecutionStatus;
  telemetrySource?: ToolTelemetrySource;
  eventKind?: ToolEventKind;
  buId?: string;
  teamId?: string;
  userId?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export async function getToolLogsPage(
  params: ToolLogsParams = {},
  options?: SignalOption,
): Promise<PaginatedToolLogsResponse> {
  const qs = toQueryString({
    search: params.search,
    toolCategory: params.toolCategory,
    mcpServer: params.mcpServer,
    status: params.status,
    telemetrySource: params.telemetrySource,
    eventKind: params.eventKind,
    buId: params.buId,
    teamId: params.teamId,
    userId: params.userId,
    from: params.from,
    to: params.to,
    page: params.page,
    pageSize: params.pageSize,
  });
  return requestJson<PaginatedToolLogsResponse>(`/api/v1/logs/tools${qs}`, {
    signal: resolveSignal(options),
  });
}

// ---------------------------------------------------------------------------
// Zero-Key-Exposure Broker (DPoP Enrolled Devices), Turnkey MDM Kits & Partner Federation
// ---------------------------------------------------------------------------

export interface BrokerDevicesParams {
  status?: 'all' | 'active' | 'revoked';
  buId?: string;
  teamId?: string;
  userId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export async function getBrokerDevices(
  params: BrokerDevicesParams = {},
  options?: { signal?: AbortSignal },
): Promise<PaginatedDevicesResponse> {
  const qs = toQueryString({
    status: params.status,
    buId: params.buId,
    teamId: params.teamId,
    userId: params.userId,
    search: params.search,
    page: params.page,
    pageSize: params.pageSize,
  });
  return requestJson<PaginatedDevicesResponse>(`/api/v1/broker/devices${qs}`, {
    signal: options?.signal,
  });
}

export async function revokeBrokerDevice(
  deviceId: string,
  reason?: string,
): Promise<{ revoked: boolean; deviceId: string; revokedAt: string }> {
  const qs = toQueryString({ reason: reason?.trim() || undefined });
  return requestJson<{ revoked: boolean; deviceId: string; revokedAt: string }>(
    `/api/v1/broker/devices/${encodeURIComponent(deviceId)}${qs}`,
    {
      method: 'DELETE',
    },
  );
}

export async function getPendingDeviceEnrollment(
  enrollmentId: string,
): Promise<PendingDeviceEnrollmentResponse> {
  const qs = toQueryString({ enrollmentId });
  return requestJson<PendingDeviceEnrollmentResponse>(`/api/v1/broker/device/pending${qs}`);
}

export interface ApproveBrokerDeviceInput {
  enrollmentId?: string;
  userCode?: string;
}

export interface ApproveBrokerDeviceResponse {
  approved: boolean;
  enrollmentId: string;
  deviceName: string;
  os: string;
  arch: string;
}

export async function approveBrokerDevice(
  input: ApproveBrokerDeviceInput,
): Promise<ApproveBrokerDeviceResponse> {
  return requestJson<ApproveBrokerDeviceResponse>('/api/v1/broker/device/approve', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface MdmBundleParams {
  mode?: MdmBundleMode;
  buId?: string;
  teamId?: string;
  gcpProjectId?: string;
  gcpLocation?: 'global' | 'us' | 'eu';
  wifProvider?: string;
  certPath?: string;
  keyPath?: string;
  caCertPath?: string;
  routeWebFetch?: boolean;
  includeToolPolicies?: boolean;
}

export async function getMdmBundle(
  os: WorkstationOs,
  params: MdmBundleParams = {},
): Promise<MdmBundleResponse> {
  const qs = toQueryString({
    mode: params.mode,
    buId: params.buId?.trim() || undefined,
    teamId: params.teamId?.trim() || undefined,
    gcpProjectId: params.gcpProjectId?.trim() || undefined,
    gcpLocation: params.gcpLocation || undefined,
    wifProvider: params.wifProvider?.trim() || undefined,
    certPath: params.certPath?.trim() || undefined,
    keyPath: params.keyPath?.trim() || undefined,
    caCertPath: params.caCertPath?.trim() || undefined,
    routeWebFetch:
      params.routeWebFetch === undefined ? undefined : params.routeWebFetch ? 'true' : 'false',
    includeToolPolicies: params.includeToolPolicies ? 'true' : undefined,
  });
  return requestJson<MdmBundleResponse>(`/api/v1/ops/mdm-bundle/${encodeURIComponent(os)}${qs}`);
}

export async function getPartnerConfigs(
  options?: SignalOption,
): Promise<PartnerFederationConfig[]> {
  const data = await requestJson<{ partners?: PartnerFederationConfig[] }>(
    '/api/v1/identity/partners',
    { signal: resolveSignal(options) },
  );
  return unwrapArray<PartnerFederationConfig>(data, ['partners', 'items', 'data']);
}

export async function createPartnerConfig(
  input: CreatePartnerFederationInput,
): Promise<PartnerFederationConfig> {
  return requestJson<PartnerFederationConfig>('/api/v1/identity/partners', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updatePartnerConfig(
  partnerId: string,
  input: UpdatePartnerFederationInput,
): Promise<PartnerFederationConfig> {
  return requestJson<PartnerFederationConfig>(
    `/api/v1/identity/partners/${encodeURIComponent(partnerId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
}

export async function deletePartnerConfig(
  partnerId: string,
): Promise<{ deleted: boolean; partnerId: string }> {
  return requestJson<{ deleted: boolean; partnerId: string }>(
    `/api/v1/identity/partners/${encodeURIComponent(partnerId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function testPartnerConnection(
  payload: PartnerTestConnectionInput | Record<string, unknown>,
): Promise<PartnerLiveTestResponse> {
  return requestJson<PartnerLiveTestResponse>('/api/v1/identity/partners/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// Wave 3: Scoped Admin API Tokens (`pat_agy_*`)
// ---------------------------------------------------------------------------

export interface ListAdminApiTokensParams {
  status?: AdminApiTokenStatus | 'all';
  buId?: string;
}

export interface CreateAdminApiTokenResponse {
  token: AdminApiToken;
  rawToken: string;
}

export interface ListAdminApiTokensParams {
  status?: AdminApiTokenStatus | 'all';
  buId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface PaginatedAdminApiTokensResponse {
  tokens: AdminApiToken[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export async function listAdminApiTokensPage(
  params?: ListAdminApiTokensParams,
  options?: SignalOption,
): Promise<PaginatedAdminApiTokensResponse> {
  const qs = toQueryString({
    status: params?.status && params.status !== 'all' ? params.status : undefined,
    buId: params?.buId,
    search: params?.search?.trim() || undefined,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  const data = await requestJson<{
    tokens?: AdminApiToken[];
    items?: AdminApiToken[];
    data?: AdminApiToken[];
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
  }>(`/api/v1/auth/api-tokens${qs}`, { signal: resolveSignal(options) });
  const tokens = unwrapArray<AdminApiToken>(data, ['tokens', 'items', 'data']);
  const total = typeof data.total === 'number' ? data.total : tokens.length;
  const page = typeof data.page === 'number' ? data.page : (params?.page ?? 1);
  const pageSize =
    typeof data.pageSize === 'number' ? data.pageSize : (params?.pageSize ?? Math.max(tokens.length, 25));
  const totalPages =
    typeof data.totalPages === 'number'
      ? data.totalPages
      : Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  return { tokens, total, page, pageSize, totalPages };
}

export async function listAdminApiTokens(
  params?: ListAdminApiTokensParams,
  options?: SignalOption,
): Promise<AdminApiToken[]> {
  const res = await listAdminApiTokensPage(params, options);
  return res.tokens;
}

export async function createAdminApiToken(
  input: CreateAdminApiTokenInput,
): Promise<CreateAdminApiTokenResponse> {
  const res = await requestJson<{
    token?: AdminApiToken;
    rawToken?: string;
    apiToken?: string;
  }>('/api/v1/auth/api-tokens', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return {
    token: res.token as AdminApiToken,
    rawToken: res.rawToken ?? res.apiToken ?? '',
  };
}

export async function revokeAdminApiToken(
  tokenId: string,
): Promise<{ revoked: boolean; token?: AdminApiToken }> {
  return requestJson<{ revoked: boolean; token?: AdminApiToken }>(
    `/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}`,
    { method: 'DELETE' },
  );
}

// ---------------------------------------------------------------------------
// Wave 3: Quarterly Access Certification Campaigns (`/api/v1/access-reviews`)
// ---------------------------------------------------------------------------

export interface EnrichedAccessReviewItem extends AccessReviewItem {
  monthlyUsdLimit?: number | null;
  monthlyUncapped?: boolean;
}

export interface EnrichedAccessReviewWithItems extends Omit<AccessReviewWithItems, 'items'> {
  items: EnrichedAccessReviewItem[];
}

export interface ListAccessReviewsParams {
  status?: AccessReviewCampaignStatus | 'all';
  scopeType?: AccessReviewScopeType;
  scopeId?: string;
}

export async function listAccessReviews(
  params?: ListAccessReviewsParams,
  options?: SignalOption,
): Promise<AccessReviewCampaign[]> {
  const qs = toQueryString({
    status: params?.status && params.status !== 'all' ? params.status : undefined,
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
  });
  const data = await requestJson<{ reviews?: AccessReviewCampaign[] } | AccessReviewCampaign[]>(
    `/api/v1/access-reviews${qs}`,
    { signal: resolveSignal(options) },
  );
  return unwrapArray<AccessReviewCampaign>(data, ['reviews', 'campaigns', 'items', 'data']);
}

export async function createAccessReviewCampaign(
  input: CreateAccessReviewCampaignInput,
): Promise<EnrichedAccessReviewWithItems> {
  return requestJson<EnrichedAccessReviewWithItems>('/api/v1/access-reviews', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getAccessReviewCampaign(
  reviewId: string,
  options?: { includeItems?: boolean; signal?: AbortSignal },
): Promise<EnrichedAccessReviewWithItems> {
  const qs = toQueryString({
    includeItems: options?.includeItems === false ? 'false' : undefined,
  });
  return requestJson<EnrichedAccessReviewWithItems>(
    `/api/v1/access-reviews/${encodeURIComponent(reviewId)}${qs}`,
    { signal: options?.signal },
  );
}

export interface DecideAccessReviewItemResponse {
  item: AccessReviewItem;
  review: EnrichedAccessReviewWithItems | null;
  revokedKeysCount?: number;
  revokedDevicesCount?: number;
}

export interface ListAccessReviewItemsParams {
  page?: number;
  pageSize?: number;
  status?: AccessReviewItemDecision | 'all';
  search?: string;
}

export interface PaginatedAccessReviewItemsResponse {
  review?: AccessReviewCampaign;
  items: EnrichedAccessReviewItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts?: Partial<Record<AccessReviewItemDecision, number>>;
}

export async function listAccessReviewItems(
  reviewId: string,
  params?: ListAccessReviewItemsParams,
  options?: SignalOption,
): Promise<PaginatedAccessReviewItemsResponse> {
  const qs = toQueryString({
    page: params?.page ?? 1,
    pageSize: params?.pageSize ?? 25,
    status: params?.status && params.status !== 'all' ? params.status : undefined,
    search: params?.search?.trim() || undefined,
  });
  const data = await requestJson<{
    review?: AccessReviewCampaign;
    items?: EnrichedAccessReviewItem[];
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
    counts?: Partial<Record<AccessReviewItemDecision, number>>;
  }>(`/api/v1/access-reviews/${encodeURIComponent(reviewId)}/items${qs}`, {
    signal: resolveSignal(options),
  });
  const items = unwrapArray<EnrichedAccessReviewItem>(data, ['items', 'data']);
  const total = typeof data.total === 'number' ? data.total : items.length;
  const page = typeof data.page === 'number' ? data.page : (params?.page ?? 1);
  const pageSize = typeof data.pageSize === 'number' ? data.pageSize : (params?.pageSize ?? 25);
  const totalPages =
    typeof data.totalPages === 'number'
      ? data.totalPages
      : Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  const counts = data.counts;
  return { review: data.review, items, total, page, pageSize, totalPages, counts };
}

export interface BulkDecideAccessReviewItemsInput {
  itemIds: string[];
  decision: Exclude<AccessReviewItemDecision, 'pending'>;
  newRole?: UserRole | null;
  rationale?: string | null;
  decisionNote?: string | null;
}

export interface BulkDecideAccessReviewItemsResponse {
  reviewId?: string;
  decision?: Exclude<AccessReviewItemDecision, 'pending'>;
  updatedCount: number;
  decidedCount: number;
  skippedCount: number;
  revokedKeysCount?: number;
  revokedDevicesCount?: number;
  skipped?: Array<{ itemId: string; reason: string }>;
  review?: AccessReviewCampaign | null;
}

export async function bulkDecideAccessReviewItems(
  reviewId: string,
  input: BulkDecideAccessReviewItemsInput,
): Promise<BulkDecideAccessReviewItemsResponse> {
  const data = await requestJson<
    Partial<BulkDecideAccessReviewItemsResponse> & { failedCount?: number }
  >(
    `/api/v1/access-reviews/${encodeURIComponent(reviewId)}/items/bulk-decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  const updatedCount =
    typeof data.updatedCount === 'number'
      ? data.updatedCount
      : typeof data.decidedCount === 'number'
        ? data.decidedCount
        : 0;
  const skippedCount =
    typeof data.skippedCount === 'number'
      ? data.skippedCount
      : typeof data.failedCount === 'number'
        ? data.failedCount
        : Array.isArray(data.skipped)
          ? data.skipped.length
          : 0;
  return {
    reviewId: data.reviewId ?? reviewId,
    decision: data.decision ?? input.decision,
    updatedCount,
    decidedCount: updatedCount,
    skippedCount,
    revokedKeysCount: data.revokedKeysCount ?? 0,
    revokedDevicesCount: data.revokedDevicesCount ?? 0,
    skipped: data.skipped ?? [],
    review: data.review ?? null,
  };
}

export async function decideAccessReviewItem(
  reviewId: string,
  itemId: string,
  input: DecideAccessReviewItemInput,
): Promise<DecideAccessReviewItemResponse> {
  return requestJson<DecideAccessReviewItemResponse>(
    `/api/v1/access-reviews/${encodeURIComponent(reviewId)}/items/${encodeURIComponent(itemId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

// ---------------------------------------------------------------------------
// Wave 3: Local TOTP MFA (RFC 6238)
// ---------------------------------------------------------------------------

export async function enrollMfa(): Promise<MfaEnrollResponse> {
  return requestJson<MfaEnrollResponse>('/api/v1/auth/mfa/enroll', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function verifyMfa(totpCode: string): Promise<MfaVerifyResponse> {
  return requestJson<MfaVerifyResponse>('/api/v1/auth/mfa/verify', {
    method: 'POST',
    body: JSON.stringify({ totpCode, code: totpCode }),
  });
}

export async function disableMfa(input: {
  currentPassword: string;
  totpCode: string;
}): Promise<{ mfaEnabled: boolean }> {
  return requestJson<{ mfaEnabled: boolean }>('/api/v1/auth/mfa/disable', {
    method: 'POST',
    body: JSON.stringify({
      currentPassword: input.currentPassword,
      password: input.currentPassword,
      totpCode: input.totpCode,
      code: input.totpCode,
    }),
  });
}

// ---------------------------------------------------------------------------
// Wave 3: Bulk CSV User Import (`POST /api/v1/users/import.csv`)
// ---------------------------------------------------------------------------

export interface BulkCsvUserImportError {
  row: number;
  email?: string;
  code: string;
  message: string;
}

export interface BulkCsvUserImportResponse {
  dryRun: boolean;
  totalRows: number;
  created: number;
  updated: number;
  skipped: number;
  errors: BulkCsvUserImportError[];
}

export async function importUsersCsv(
  csv: string,
  dryRun = false,
): Promise<BulkCsvUserImportResponse> {
  const qs = dryRun ? '?dryRun=true' : '';
  return requestJson<BulkCsvUserImportResponse>(`/api/v1/users/import.csv${qs}`, {
    method: 'POST',
    body: JSON.stringify({ csv, dryRun }),
  });
}

// ---------------------------------------------------------------------------
// Wave 3: Executive Report URL Builder
// ---------------------------------------------------------------------------

export interface ExecutiveReportParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
  from?: string;
  to?: string;
  format?: 'html' | 'json';
}

export function buildExecutiveReportUrl(params?: ExecutiveReportParams): string {
  const qs = toQueryString({
    format: params?.format ?? 'html',
    scopeType: params?.scopeType,
    scopeId: params?.scopeId,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
  });
  return `/api/v1/finops/executive-report${qs}`;
}

// ---------------------------------------------------------------------------
// Wave 3: Enterprise Rate Cards, Commitments, Period Locks & Budget Rebalance
// ---------------------------------------------------------------------------

export interface EnrichedRateCardEntry extends ModelPricingHistoryEntry {
  displayName?: string;
  provider?: string;
}

export async function listRateCards(
  modelId?: string,
  options?: SignalOption,
): Promise<EnrichedRateCardEntry[]> {
  const qs = toQueryString({ modelId: modelId?.trim() || undefined });
  const data = await requestJson<{
    rateCards?: EnrichedRateCardEntry[];
    items?: EnrichedRateCardEntry[];
  }>(`/api/v1/finops/rate-cards${qs}`, { signal: resolveSignal(options) });
  return unwrapArray<EnrichedRateCardEntry>(data, ['rateCards', 'items', 'data']);
}

export async function createRateCard(
  input: CreateModelPricingHistoryInput,
): Promise<ModelPricingHistoryEntry> {
  return requestJson<ModelPricingHistoryEntry>('/api/v1/finops/rate-cards', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface EnrichedCommitmentPool extends CommitmentPool {
  realizedSpendUsd: number;
  utilizationPct: number;
  burnRatioPct: number;
  idleWasteUsd: number;
  overageUsd: number;
  estimatedDiscountSavingsUsd: number;
  matchedModelIds: string[];
}

export interface ListCommitmentsResponse {
  generatedAt: string;
  billingMonth: string;
  summary: {
    activePoolsCount: number;
    totalMonthlyCommitmentUsd: number;
    totalRealizedSpendUsd: number;
    totalIdleWasteUsd: number;
    totalEstimatedDiscountSavingsUsd: number;
    overallUtilizationPct: number;
  };
  commitments: EnrichedCommitmentPool[];
  total: number;
}

export async function listCommitments(
  params?: {
    status?: CommitmentPoolStatus;
    provider?: string;
  },
  options?: { signal?: AbortSignal },
): Promise<ListCommitmentsResponse> {
  const qs = toQueryString({
    status: params?.status,
    provider: params?.provider?.trim() || undefined,
  });
  const data = await requestJson<Partial<ListCommitmentsResponse> & { items?: EnrichedCommitmentPool[] }>(
    `/api/v1/finops/commitments${qs}`,
    { signal: options?.signal },
  );
  const commitments = unwrapArray<EnrichedCommitmentPool>(data, ['commitments', 'items', 'data']);
  return {
    generatedAt: data.generatedAt ?? new Date().toISOString(),
    billingMonth: data.billingMonth ?? new Date().toISOString().slice(0, 7),
    summary: data.summary ?? {
      activePoolsCount: commitments.filter((c) => c.status === 'active').length,
      totalMonthlyCommitmentUsd: commitments.reduce((s, c) => s + c.monthlyCommitmentUsd, 0),
      totalRealizedSpendUsd: commitments.reduce((s, c) => s + (c.realizedSpendUsd ?? 0), 0),
      totalIdleWasteUsd: commitments.reduce((s, c) => s + (c.idleWasteUsd ?? 0), 0),
      totalEstimatedDiscountSavingsUsd: commitments.reduce(
        (s, c) => s + (c.estimatedDiscountSavingsUsd ?? 0),
        0,
      ),
      overallUtilizationPct: 0,
    },
    commitments,
    total: typeof data.total === 'number' ? data.total : commitments.length,
  };
}

export async function createCommitment(
  input: CreateCommitmentPoolInput,
): Promise<CommitmentPool> {
  return requestJson<CommitmentPool>('/api/v1/finops/commitments', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteCommitment(
  commitmentId: string,
): Promise<{ deleted: boolean; commitmentId: string }> {
  return requestJson<{ deleted: boolean; commitmentId: string }>(
    `/api/v1/finops/commitments/${encodeURIComponent(commitmentId)}`,
    { method: 'DELETE' },
  );
}

export async function listPeriodLocks(options?: SignalOption): Promise<BillingPeriodClosure[]> {
  const data = await requestJson<{
    periodLocks?: BillingPeriodClosure[];
    closures?: BillingPeriodClosure[];
    items?: BillingPeriodClosure[];
  }>('/api/v1/finops/period-locks', { signal: resolveSignal(options) });
  return unwrapArray<BillingPeriodClosure>(data, ['periodLocks', 'closures', 'items', 'data']);
}

export async function upsertPeriodLock(
  input: UpsertBillingPeriodClosureInput & { status: BillingPeriodClosureStatus },
): Promise<BillingPeriodClosure> {
  return requestJson<BillingPeriodClosure>('/api/v1/finops/period-locks', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface RebalanceBudgetInput {
  fromScopeType: ScopeType;
  fromScopeId: string;
  toScopeType: ScopeType;
  toScopeId: string;
  amountUsd: number;
  dryRun?: boolean;
  reason: string;
}

export interface RebalanceBudgetScopeSnapshot {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  currentSpendUsd: number;
  availableHeadroomUsd?: number;
  previousMonthlyUsdLimit: number;
  newMonthlyUsdLimit: number;
}

export interface RebalanceBudgetResponse {
  dryRun: boolean;
  applied: boolean;
  rebalancedAt?: string;
  amountUsd: number;
  reason: string;
  from: RebalanceBudgetScopeSnapshot;
  to: RebalanceBudgetScopeSnapshot;
}

export async function rebalanceBudget(
  input: RebalanceBudgetInput,
): Promise<RebalanceBudgetResponse> {
  return requestJson<RebalanceBudgetResponse>('/api/v1/finops/rebalance', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export type DeveloperAllowanceEffectiveMode = 'immediate' | 'tomorrow';

export interface PendingDeveloperAllowanceDefault {
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  resetCustomOverrides: boolean;
  effectiveDate: string;
  updatedBy: string | null;
  setAt: string;
}

export interface DeveloperAllowanceAlreadyOverUser {
  userId: string;
  email: string;
  displayName: string;
  todaySpendUsd: number;
}

export type ExtendedDeveloperAllowanceDefaultsResponse = DeveloperAllowanceDefaultsResponse & {
  pendingDefault?: PendingDeveloperAllowanceDefault | null;
};

export type ExtendedUpdateDeveloperAllowanceDefaultsInput =
  UpdateDeveloperAllowanceDefaultsInput & {
    effectiveMode?: DeveloperAllowanceEffectiveMode;
  };

export type ExtendedUpdateDeveloperAllowanceDefaultsResponse =
  UpdateDeveloperAllowanceDefaultsResponse & {
    alreadyOverNewLimitCount?: number;
    sampleAlreadyOverUsers?: DeveloperAllowanceAlreadyOverUser[];
    scheduledForDate?: string | null;
    pendingDefault?: PendingDeveloperAllowanceDefault | null;
    undoToken?: string | null;
  };

export interface UndoDeveloperAllowanceDefaultsResponse {
  restoredCount: number;
  skippedChangedCount: number;
  dailyUsdLimit?: number | null;
  monthlyUsdLimit?: number;
  monthlyUncapped?: boolean;
  summary?: ExtendedDeveloperAllowanceDefaultsResponse;
  message?: string;
}

export interface CancelPendingDeveloperAllowanceDefaultsResponse {
  canceled?: boolean;
  cancelled?: boolean;
  pendingDefault?: null;
  summary?: ExtendedDeveloperAllowanceDefaultsResponse;
  message?: string;
}

export async function undoDeveloperAllowanceDefaults(
  undoToken: string,
): Promise<UndoDeveloperAllowanceDefaultsResponse> {
  return requestJson<UndoDeveloperAllowanceDefaultsResponse>(
    '/api/v1/budgets/developer-defaults/undo',
    {
      method: 'POST',
      body: JSON.stringify({ undoToken }),
    },
  );
}

export async function cancelPendingDeveloperAllowanceDefaults(): Promise<CancelPendingDeveloperAllowanceDefaultsResponse> {
  return requestJson<CancelPendingDeveloperAllowanceDefaultsResponse>(
    '/api/v1/budgets/developer-defaults/pending',
    {
      method: 'DELETE',
    },
  );
}
