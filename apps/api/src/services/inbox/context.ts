import type { FastifyBaseLogger } from 'fastify';
import {
  DEFAULT_MODEL_CATALOG,
  formatDisplayCurrency,
  getDefaultModelPricing,
  getRoleCapabilities,
  microUsdToUsd,
  resolveModelAlias,
  type BudgetAlertEvent,
  type BusinessUnit,
  type EnforcementScope,
  type InboxActionResponse,
  type InboxKind,
  type ModelCatalogEntry,
  type OpsSettings,
  type Organization,
  type ScopeType,
  type Team,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import type { AppServices } from '../../routes/context.js';
import type { TopUpCanDecideReason } from '../../routes/topups.js';
import {
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../budgetEngine.js';

export const DAY_MS = 86_400_000;
export const SECURITY_LOOKBACK_DAYS = 7;
export const CREDENTIAL_EXPIRY_WINDOW_DAYS = 14;
export const MAX_INDIVIDUAL_PEOPLE_ALERTS = 3;
export const MAX_INDIVIDUAL_IDENTITY_CONFLICTS = 3;
export const MAX_DETAIL_RECORDS = 20;

export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  google: 'Google Vertex AI',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  meta: 'Meta Llama',
  mistral: 'Mistral AI',
  deepseek: 'DeepSeek',
  qwen: 'Alibaba Qwen',
  aws_bedrock: 'Amazon Bedrock',
  groq: 'Groq',
  together: 'Together AI',
  openrouter: 'OpenRouter',
  azure_openai: 'Azure OpenAI',
  custom_openai: 'Custom provider',
  ai21: 'AI21 Labs',
  zai: 'Z.ai (Zhipu)',
  writer: 'Writer',
  moonshot: 'Moonshot AI',
  minimax: 'MiniMax',
  vertex_partner: 'Vertex AI Partner',
};

export const ROLE_DISPLAY_NAMES: Record<string, string> = {
  org_admin: 'Organization admin',
  bu_admin: 'Business unit admin',
  team_manager: 'Team manager',
  finops_viewer: 'FinOps viewer',
  security_auditor: 'Security auditor',
  developer: 'Developer',
};

export interface InboxListOptions {
  authUser?: User;
  kind?: InboxKind;
  page?: number;
  pageSize?: number;
  now?: Date;
  log?: Pick<FastifyBaseLogger, 'warn' | 'error'>;
}

export interface InboxCloseOptions {
  authUser?: User;
  actorEmail: string;
  action: 'acknowledge' | 'resolve';
  note?: string;
  now?: Date;
}

export interface InboxCloseResult {
  response: InboxActionResponse;
  audit?: {
    targetType: string;
    targetId: string;
    buId?: string | null;
    summary: string;
    after: Record<string, unknown>;
  };
}

export class InboxHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'InboxHttpError';
  }
}

export interface InboxSharedContext {
  now: Date;
  opsSettings: OpsSettings;
  timeZone: string;
  billingCycleStartDay: number;
  monthStartIso: string;
  dayStartIso: string;
  billingMonth: string;
  todayKey: string;
  orgById: Map<string, Organization>;
  buById: Map<string, BusinessUnit>;
  teamById: Map<string, Team>;
  teamBuById: Map<string, string>;
  userById: Map<string, User>;
  userByEmail: Map<string, User>;
  modelById: Map<string, ModelCatalogEntry>;
}

export async function hydrateUsersIntoContext(
  services: AppServices,
  ctx: InboxSharedContext,
  refs: { userIds?: readonly string[]; emails?: readonly string[] },
): Promise<void> {
  const missingIds = (refs.userIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !ctx.userById.has(id));
  const missingEmails = (refs.emails ?? [])
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0 && !ctx.userByEmail.has(e));
  if (missingIds.length === 0 && missingEmails.length === 0) return;
  const loaded = await services.repo.listUsersByIdsOrEmails({
    userIds: missingIds,
    emails: missingEmails,
  });
  for (const u of loaded) {
    ctx.userById.set(u.userId, u);
    ctx.userByEmail.set(u.email.toLowerCase(), u);
  }
}

export function formatDateKeyInTz(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function formatDayMonth(isoOrDate: string, timeZone: string): string {
  const trimmed = isoOrDate.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const parsed = new Date(isDateOnly ? `${trimmed}T12:00:00Z` : trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'long',
    timeZone: isDateOnly ? 'UTC' : timeZone,
  }).format(parsed);
}

export function formatDateTimeShort(iso: string, timeZone: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const datePart = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(parsed);
  const timePart = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(parsed);
  return `${datePart}, ${timePart}`;
}

export function fmtMoney(opsSettings: OpsSettings, usd: number): string {
  return formatDisplayCurrency(usd, {
    currency: opsSettings.displayCurrency,
    exchangeRateToUsd: opsSettings.exchangeRateToUsd,
    summary: true,
  });
}

export function deriveNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  const parts = local
    .split(/[._+-]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1));
  return parts.length > 0 ? parts.join(' ') : email;
}

export function firstNameOf(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return 'they';
  return trimmed.split(/\s+/)[0] ?? trimmed;
}

export function resolveModelDisplayName(
  rawModelId: string | null | undefined,
  modelById: ReadonlyMap<string, ModelCatalogEntry>,
): string {
  const trimmed = (rawModelId ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') {
    return 'Model not recorded';
  }
  const direct = modelById.get(trimmed);
  if (direct?.displayName) return direct.displayName;
  const resolved = resolveModelAlias(trimmed);
  const byAlias = modelById.get(resolved);
  if (byAlias?.displayName) return byAlias.displayName;
  const defaultEntry =
    getDefaultModelPricing(resolved) ??
    DEFAULT_MODEL_CATALOG.find((m) => m.modelId === resolved || m.modelId === trimmed);
  if (defaultEntry?.displayName) return defaultEntry.displayName;
  return trimmed
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function stripEmailSuffix(label: string): string {
  return label.replace(/\s*\([^()]*@[^()]*\)\s*$/, '').trim();
}

export function isEffectiveAdmin(authUser?: User): boolean {
  return !authUser || authUser.role === 'org_admin';
}

export function canAcknowledgeBudgetAlerts(authUser?: User): boolean {
  if (!authUser) return true;
  return (
    authUser.role === 'org_admin' ||
    authUser.role === 'bu_admin' ||
    authUser.role === 'team_manager'
  );
}

export function canResolveSpendAnomalies(authUser?: User): boolean {
  if (!authUser) return true;
  return authUser.role === 'org_admin' || authUser.role === 'bu_admin';
}

export function canTriageSecurityFindings(authUser?: User): boolean {
  if (!authUser) return true;
  const caps = getRoleCapabilities(authUser.role);
  return Boolean(caps.canViewSocPromptAudit && caps.canTriageSocAudit);
}

export function canSeeRequests(authUser?: User): boolean {
  if (!authUser) return true;
  return (
    authUser.role === 'org_admin' ||
    authUser.role === 'bu_admin' ||
    authUser.role === 'team_manager'
  );
}

export function policyScopeFromEnforcement(scope: EnforcementScope): ScopeType {
  switch (scope) {
    case 'org_monthly':
      return 'org';
    case 'bu_monthly':
      return 'bu';
    case 'team_monthly':
      return 'team';
    case 'user_daily':
    case 'user_monthly':
      return 'user';
  }
}

export function alertActionRank(action: BudgetAlertEvent['actionTaken']): number {
  switch (action) {
    case 'BLOCK':
      return 3;
    case 'DOWNGRADE':
      return 2;
    case 'NOTIFY':
      return 1;
  }
}

export function describeAlertActionShort(action: BudgetAlertEvent['actionTaken']): string {
  switch (action) {
    case 'BLOCK':
      return 'Limit reached';
    case 'DOWNGRADE':
      return 'Fallback model active';
    case 'NOTIFY':
      return 'Alert threshold reached';
  }
}

export async function loadSharedContext(
  services: AppServices,
  now: Date = new Date(),
): Promise<InboxSharedContext> {
  const [opsSettings, orgs, bus, teams, models] = await Promise.all([
    services.repo.getOpsSettings(),
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listModels(),
  ]);
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
  const period = getPeriodKeys(now, timeZone, billingCycleStartDay);
  const todayKey = formatDateKeyInTz(now, timeZone);

  const modelById = new Map<string, ModelCatalogEntry>();
  for (const m of DEFAULT_MODEL_CATALOG) {
    modelById.set(m.modelId, m);
  }
  for (const m of models) {
    modelById.set(m.modelId, m);
  }

  return {
    now,
    opsSettings,
    timeZone,
    billingCycleStartDay,
    monthStartIso: period.monthStartIso,
    dayStartIso: period.dayStartIso,
    billingMonth: getMonthKey(now, timeZone, billingCycleStartDay),
    todayKey,
    orgById: new Map(orgs.map((o) => [o.orgId, o])),
    buById: new Map(bus.map((b) => [b.buId, b])),
    teamById: new Map(teams.map((t) => [t.teamId, t])),
    teamBuById: new Map(teams.map((t) => [t.teamId, t.buId])),
    userById: new Map<string, User>(),
    userByEmail: new Map<string, User>(),
    modelById,
  };
}

export function resolveScopeDisplayName(
  ctx: InboxSharedContext,
  scopeType: ScopeType,
  scopeId: string,
  fallback?: string | null,
): string {
  switch (scopeType) {
    case 'org':
      return ctx.orgById.get(scopeId)?.name || fallback || scopeId;
    case 'bu':
      return ctx.buById.get(scopeId)?.name || fallback || scopeId;
    case 'team':
      return ctx.teamById.get(scopeId)?.name || fallback || scopeId;
    case 'user': {
      const user =
        ctx.userById.get(scopeId) ??
        ctx.userByEmail.get(scopeId.toLowerCase());
      if (user) return user.displayName;
      if (fallback) {
        const cleaned = stripEmailSuffix(fallback);
        if (cleaned) return cleaned;
      }
      return scopeId.includes('@') ? deriveNameFromEmail(scopeId) : scopeId;
    }
  }
}

export function isScopeVisibleToUser(
  ctx: InboxSharedContext,
  scopeType: ScopeType,
  scopeId: string,
  authUser?: User,
  extraUserEmail?: string | null,
): boolean {
  if (!authUser) return true;
  if (
    authUser.role === 'org_admin' ||
    authUser.role === 'finops_viewer' ||
    authUser.role === 'security_auditor'
  ) {
    return true;
  }
  if (authUser.role === 'bu_admin') {
    if (scopeType === 'org') return false;
    if (scopeType === 'bu') return scopeId === authUser.buId;
    if (scopeType === 'team') return ctx.teamBuById.get(scopeId) === authUser.buId;
    const user =
      ctx.userById.get(scopeId) ??
      (extraUserEmail ? ctx.userByEmail.get(extraUserEmail.toLowerCase()) : undefined);
    return user?.buId === authUser.buId;
  }
  if (authUser.role === 'team_manager') {
    if (scopeType === 'org' || scopeType === 'bu') return false;
    if (scopeType === 'team') return scopeId === authUser.teamId;
    const user =
      ctx.userById.get(scopeId) ??
      (extraUserEmail ? ctx.userByEmail.get(extraUserEmail.toLowerCase()) : undefined);
    return user?.teamId === authUser.teamId;
  }
  return false;
}

export function resolveUserForAlert(ctx: InboxSharedContext, alert: BudgetAlertEvent): User | undefined {
  return (
    ctx.userById.get(alert.scopeId) ??
    (alert.userEmail ? ctx.userByEmail.get(alert.userEmail.toLowerCase()) : undefined)
  );
}

export function explainCannotDecide(
  reason: TopUpCanDecideReason | null,
  request: TopUpRequest,
  opsSettings: OpsSettings,
  authUser?: User,
): string | null {
  switch (reason) {
    case null:
      return null;
    case 'self_requester':
      if (authUser?.role === 'org_admin' && opsSettings.allowOrgAdminSelfApproval === false) {
        return 'Strict two-admin approval is enabled, so another organization administrator must approve your request.';
      }
      return 'Requesters cannot approve their own budget requests.';
    case 'own_envelope':
      if (request.scopeType === 'user') {
        return 'You cannot approve increases to your own budget.';
      }
      if (request.scopeType === 'team') {
        return 'Requires an administrator to approve your team’s budget.';
      }
      return 'Requires an organization administrator to approve your business unit’s budget.';
    case 'exceeds_org_admin_threshold': {
      const cap = opsSettings.topupOrgAdminThresholdUsd ?? 0;
      return cap > 0
        ? `Amounts above ${fmtMoney(opsSettings, cap)} require organization administrator approval.`
        : 'This amount requires organization administrator approval.';
    }
    case 'exceeds_bu_admin_threshold': {
      const cap = opsSettings.topupBuAdminThresholdUsd ?? 0;
      return cap > 0
        ? `Amounts above ${fmtMoney(opsSettings, cap)} require business unit or organization administrator approval.`
        : 'This amount requires business unit or organization administrator approval.';
    }
    case 'not_pending':
      return 'This request has already been decided.';
    case 'out_of_scope':
    case 'role_cannot_decide':
      return 'Requires another authorized administrator to review.';
  }
}

export async function getScopeLiveMonthlySpendUsd(
  services: AppServices,
  ctx: InboxSharedContext,
  scopeType: ScopeType,
  scopeId: string,
  redisSnap?: Awaited<ReturnType<AppServices['budgetEngine']['getLiveRedisSpendSnapshot']>>,
  bqSummary?: Awaited<ReturnType<AppServices['bqTelemetry']['getScopeSpendSummary']>> | null,
): Promise<{ monthlyUsd: number; dailyUsd: number }> {
  const snap =
    redisSnap ??
    (await services.budgetEngine.getLiveRedisSpendSnapshot(
      {
        orgIds: scopeType === 'org' ? [scopeId] : [],
        buIds: scopeType === 'bu' ? [scopeId] : [],
        teamIds: scopeType === 'team' ? [scopeId] : [],
        userIds: scopeType === 'user' ? [scopeId] : [],
      },
      ctx.now,
    ));

  let monthlySqlMicro = 0;
  let dailySqlMicro = 0;

  if (services.bqTelemetry.isFinOpsEnabled) {
    const summary =
      bqSummary ??
      (await services.bqTelemetry.getScopeSpendSummary({
        monthStartIso: ctx.monthStartIso,
        dayStartIso: ctx.dayStartIso,
      }));
    if (scopeType === 'user') {
      monthlySqlMicro = summary.monthlyByUser.get(scopeId)?.spendMicroUsd ?? 0;
      dailySqlMicro = summary.dailyByUser.get(scopeId) ?? 0;
    } else if (scopeType === 'team') {
      monthlySqlMicro = summary.monthlyByTeam.get(scopeId)?.spendMicroUsd ?? 0;
    } else if (scopeType === 'bu') {
      monthlySqlMicro = summary.monthlyByBu.get(scopeId)?.spendMicroUsd ?? 0;
    } else {
      monthlySqlMicro = summary.monthlyByOrg.get(scopeId)?.spendMicroUsd ?? 0;
    }
  } else {
    const enfScope: EnforcementScope =
      scopeType === 'user'
        ? 'user_monthly'
        : scopeType === 'team'
          ? 'team_monthly'
          : scopeType === 'bu'
            ? 'bu_monthly'
            : 'org_monthly';
    monthlySqlMicro = await services.repo.getSingleScopeSpendMicroUsd(
      enfScope,
      scopeId,
      ctx.monthStartIso,
    );
    if (scopeType === 'user') {
      dailySqlMicro = await services.repo.getSingleScopeSpendMicroUsd(
        'user_daily',
        scopeId,
        ctx.dayStartIso,
      );
    }
  }

  const monthlyRedisMicro =
    scopeType === 'user'
      ? (snap.monthlyByUser.get(scopeId) ?? 0)
      : scopeType === 'team'
        ? (snap.monthlyByTeam.get(scopeId) ?? 0)
        : scopeType === 'bu'
          ? (snap.monthlyByBu.get(scopeId) ?? 0)
          : (snap.monthlyByOrg.get(scopeId) ?? 0);
  const dailyRedisMicro = scopeType === 'user' ? (snap.dailyByUser.get(scopeId) ?? 0) : 0;

  return {
    monthlyUsd: Number(microUsdToUsd(Math.max(monthlySqlMicro, monthlyRedisMicro)).toFixed(4)),
    dailyUsd: Number(microUsdToUsd(Math.max(dailySqlMicro, dailyRedisMicro)).toFixed(4)),
  };
}
