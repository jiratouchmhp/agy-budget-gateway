import type { FastifyBaseLogger } from 'fastify';
import {
  DEFAULT_MODEL_CATALOG,
  FORECAST_HISTORY_DAYS,
  addDaysToDateKey,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUsageCost,
  computeUtilizationPct,
  describeSecurityFinding,
  forecastMonthEnd,
  formatDisplayCurrency,
  getBillingMonthBounds,
  getDefaultModelPricing,
  getRoleCapabilities,
  microUsdToUsd,
  normalizeSecurityFindingCode,
  pickPrimarySecurityFindingCode,
  resolveModelAlias,
  type AccessReviewCampaign,
  type BudgetAlertEvent,
  type BudgetPolicy,
  type BusinessUnit,
  type EnforcementScope,
  type FinOpsAnomaly,
  type IdpSourceConfig,
  type InboxAction,
  type InboxActionResponse,
  type InboxCounts,
  type InboxEffect,
  type InboxFact,
  type InboxItem,
  type InboxItemDetail,
  type InboxKind,
  type InboxRecord,
  type InboxResponse,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type OpsSettings,
  type Organization,
  type ProviderCredential,
  type ScopeType,
  type Team,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import type { SocFindingMetadataRow, UsageAnalyticsBucketRow } from '../db/repository.js';
import type { AppServices } from '../routes/context.js';
import {
  evaluateTopUpCanDecide,
  type TopUpCanDecideReason,
} from '../routes/topups.js';
import {
  getLocalMidnightIsoInTz,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from './budgetEngine.js';

const DAY_MS = 86_400_000;
const SECURITY_LOOKBACK_DAYS = 7;
const CREDENTIAL_EXPIRY_WINDOW_DAYS = 14;
const MAX_INDIVIDUAL_PEOPLE_ALERTS = 3;
const MAX_INDIVIDUAL_IDENTITY_CONFLICTS = 3;
const MAX_DETAIL_RECORDS = 20;

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  google: 'Google Vertex AI',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  meta: 'Meta Llama',
  mistral: 'Mistral AI',
  deepseek: 'DeepSeek',
  azure_openai: 'Azure OpenAI',
  custom_openai: 'Custom provider',
};

const ROLE_DISPLAY_NAMES: Record<string, string> = {
  org_admin: 'Organization admin',
  bu_admin: 'Unit admin',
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

interface InboxSharedContext {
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

async function hydrateUsersIntoContext(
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

function formatDateKeyInTz(date: Date, timeZone: string): string {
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

function formatDayMonth(isoOrDate: string, timeZone: string): string {
  const trimmed = isoOrDate.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const parsed = new Date(isDateOnly ? `${trimmed}T12:00:00Z` : trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: isDateOnly ? 'UTC' : timeZone,
  }).format(parsed);
}

function formatDateTimeShort(iso: string, timeZone: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const datePart = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(parsed);
  const timePart = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(parsed);
  return `${datePart}, ${timePart}`;
}

function fmtMoney(opsSettings: OpsSettings, usd: number): string {
  return formatDisplayCurrency(usd, {
    currency: opsSettings.displayCurrency,
    exchangeRateToUsd: opsSettings.exchangeRateToUsd,
    summary: true,
  });
}

function deriveNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  const parts = local
    .split(/[._+-]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1));
  return parts.length > 0 ? parts.join(' ') : email;
}

function firstNameOf(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return 'they';
  return trimmed.split(/\s+/)[0] ?? trimmed;
}

function resolveModelDisplayName(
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

function isEffectiveAdmin(authUser?: User): boolean {
  return !authUser || authUser.role === 'org_admin';
}

function canAcknowledgeBudgetAlerts(authUser?: User): boolean {
  if (!authUser) return true;
  return (
    authUser.role === 'org_admin' ||
    authUser.role === 'bu_admin' ||
    authUser.role === 'team_manager'
  );
}

function canResolveSpendAnomalies(authUser?: User): boolean {
  if (!authUser) return true;
  return (
    authUser.role === 'org_admin' ||
    authUser.role === 'bu_admin' ||
    authUser.role === 'security_auditor'
  );
}

function canTriageSecurityFindings(authUser?: User): boolean {
  if (!authUser) return true;
  const caps = getRoleCapabilities(authUser.role);
  return Boolean(caps.canViewSocPromptAudit && caps.canTriageSocAudit);
}

function canSeeRequests(authUser?: User): boolean {
  if (!authUser) return true;
  return (
    authUser.role === 'org_admin' ||
    authUser.role === 'bu_admin' ||
    authUser.role === 'team_manager'
  );
}

function policyScopeFromEnforcement(scope: EnforcementScope): ScopeType {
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

function alertActionRank(action: BudgetAlertEvent['actionTaken']): number {
  switch (action) {
    case 'BLOCK':
      return 3;
    case 'DOWNGRADE':
      return 2;
    case 'NOTIFY':
      return 1;
  }
}

function describeAlertActionShort(action: BudgetAlertEvent['actionTaken']): string {
  switch (action) {
    case 'BLOCK':
      return 'Stopped at the cap';
    case 'DOWNGRADE':
      return 'Moved to a cheaper model';
    case 'NOTIFY':
      return 'Early warning';
  }
}

async function loadSharedContext(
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
    billingMonth: period.monthKey,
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

function resolveScopeDisplayName(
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

function isScopeVisibleToUser(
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

function resolveUserForAlert(ctx: InboxSharedContext, alert: BudgetAlertEvent): User | undefined {
  return (
    ctx.userById.get(alert.scopeId) ??
    (alert.userEmail ? ctx.userByEmail.get(alert.userEmail.toLowerCase()) : undefined)
  );
}

function explainCannotDecide(
  reason: TopUpCanDecideReason | null,
  request: TopUpRequest,
  opsSettings: OpsSettings,
): string | null {
  switch (reason) {
    case null:
      return null;
    case 'self_requester':
      return 'You asked for this, so someone else has to decide';
    case 'own_envelope':
      if (request.scopeType === 'user') {
        return 'You cannot decide on your own budget, so someone else has to decide';
      }
      if (request.scopeType === 'team') {
        return 'An administrator has to decide on your own team’s budget';
      }
      return 'An organization administrator has to decide on your own unit’s budget';
    case 'exceeds_org_admin_threshold': {
      const cap = opsSettings.topupOrgAdminThresholdUsd ?? 0;
      return cap > 0
        ? `Amounts above ${fmtMoney(opsSettings, cap)} need an organization administrator to decide`
        : 'This amount needs an organization administrator to decide';
    }
    case 'exceeds_bu_admin_threshold': {
      const cap = opsSettings.topupBuAdminThresholdUsd ?? 0;
      return cap > 0
        ? `Amounts above ${fmtMoney(opsSettings, cap)} need a unit or organization administrator to decide`
        : 'This amount needs a unit or organization administrator to decide';
    }
    case 'not_pending':
      return 'This request has already been decided';
    case 'out_of_scope':
    case 'role_cannot_decide':
      return 'Another administrator has to decide on this request';
  }
}

async function getScopeLiveMonthlySpendUsd(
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

interface RequestStatusSnapshot {
  policy: BudgetPolicy | null;
  spendUsd: number;
  dailySpendUsd: number;
  effLimitUsd: number;
  utilPct: number;
  dailyUtilPct: number | null;
  status: ReturnType<typeof computeBudgetStatus>;
  dailyBlocked: boolean;
}

async function computeRequestStatusSnapshots(
  services: AppServices,
  ctx: InboxSharedContext,
  requests: readonly TopUpRequest[],
): Promise<Map<string, RequestStatusSnapshot>> {
  const result = new Map<string, RequestStatusSnapshot>();
  if (requests.length === 0) return result;

  const uniqueTargets = new Map<string, { scopeType: TopUpRequest['scopeType']; scopeId: string }>();
  const buIds: string[] = [];
  const teamIds: string[] = [];
  const userIds: string[] = [];
  for (const r of requests) {
    const key = `${r.scopeType}:${r.scopeId}`;
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { scopeType: r.scopeType, scopeId: r.scopeId });
      if (r.scopeType === 'bu') buIds.push(r.scopeId);
      else if (r.scopeType === 'team') teamIds.push(r.scopeId);
      else userIds.push(r.scopeId);
    }
  }

  const [redisSnap, bqSummary] = await Promise.all([
    services.budgetEngine.getLiveRedisSpendSnapshot({ orgIds: [], buIds, teamIds, userIds }, ctx.now),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getScopeSpendSummary({ monthStartIso: ctx.monthStartIso, dayStartIso: ctx.dayStartIso })
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  await Promise.all(
    Array.from(uniqueTargets.entries()).map(async ([key, target]) => {
      const [policy, spend] = await Promise.all([
        services.repo.getBudgetPolicy(target.scopeType, target.scopeId),
        getScopeLiveMonthlySpendUsd(
          services,
          ctx,
          target.scopeType,
          target.scopeId,
          redisSnap,
          bqSummary,
        ),
      ]);
      const effLimitUsd = policy ? computeEffectiveLimitUsd(policy, ctx.now) : 0;
      const monthlyUncapped = policy ? Boolean(policy.monthlyUncapped) : true;
      const utilPct = policy
        ? computeUtilizationPct(spend.monthlyUsd, effLimitUsd, monthlyUncapped)
        : 0;
      const dailyLimit =
        target.scopeType === 'user' && policy?.dailyUsdLimit && policy.dailyUsdLimit > 0
          ? policy.dailyUsdLimit
          : null;
      const dailyUtilPct =
        dailyLimit !== null ? computeUtilizationPct(spend.dailyUsd, dailyLimit, false) : null;
      const hardStopPct = policy?.hardStopPct ?? 100;
      const dailyBlocked = dailyUtilPct !== null && dailyUtilPct >= hardStopPct;
      const status = policy
        ? computeBudgetStatus(utilPct, policy, dailyUtilPct)
        : 'healthy';

      result.set(key, {
        policy,
        spendUsd: spend.monthlyUsd,
        dailySpendUsd: spend.dailyUsd,
        effLimitUsd,
        utilPct,
        dailyUtilPct,
        status,
        dailyBlocked,
      });
    }),
  );

  return result;
}

function buildRequestItem(
  ctx: InboxSharedContext,
  req: TopUpRequest,
  snap: RequestStatusSnapshot | undefined,
  authUser?: User,
): { item: InboxItem; maxApproveUsd: number | null } {
  const evalRes = evaluateTopUpCanDecide(req, {
    authUser,
    opsSettings: ctx.opsSettings,
    userById: ctx.userById,
    teamBuById: ctx.teamBuById,
  });

  const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
  const amountStr = fmtMoney(ctx.opsSettings, req.requestedUsd);
  const title = `${targetName} asks for ${amountStr}`;

  const utilRounded = Math.round(snap?.utilPct ?? 0);
  const isBlocked = snap?.status === 'blocked' || Boolean(snap?.dailyBlocked);
  const isDowngraded = snap?.status === 'downgraded';

  let detail: string;
  if (snap?.dailyBlocked && snap.status !== 'blocked') {
    detail = 'Stopped at the daily cap';
  } else if (isBlocked) {
    detail = `Stopped at ${Math.max(100, utilRounded)}% of the monthly cap`;
  } else if (isDowngraded) {
    detail = `Moved to a cheaper model at ${utilRounded}% of the monthly cap`;
  } else if (!snap?.policy || snap.policy.monthlyUncapped) {
    detail = `${fmtMoney(ctx.opsSettings, snap?.spendUsd ?? 0)} spent this month`;
  } else if (req.scopeType === 'team') {
    detail = `Team at ${utilRounded}% of cap`;
  } else if (req.scopeType === 'bu') {
    detail = `Unit at ${utilRounded}% of cap`;
  } else {
    detail = `At ${utilRounded}% of the monthly cap`;
  }

  const actions: InboxAction[] = evalRes.allowed
    ? ['approve', 'decline', 'open']
    : ['open'];
  const note = evalRes.allowed ? null : explainCannotDecide(evalRes.reason, req, ctx.opsSettings);

  const targetUser = req.scopeType === 'user' ? ctx.userById.get(req.scopeId) : undefined;
  const openPath =
    req.scopeType === 'user'
      ? `/people?q=${encodeURIComponent(targetUser?.email || targetName)}`
      : '/budgets';
  const openLabel = req.scopeType === 'user' ? 'Open person' : 'Open budgets';

  return {
    item: {
      id: `request:${req.requestId}`,
      kind: 'request',
      title,
      detail,
      urgent: isBlocked,
      scopeType: req.scopeType,
      scopeId: req.scopeId,
      scopeName: targetName,
      amountUsd: req.requestedUsd,
      openedAt: req.createdAt,
      count: 1,
      actions,
      note,
      openPath,
      openLabel,
    },
    maxApproveUsd: evalRes.maxApproveUsd,
  };
}

async function listRequestItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  if (!canSeeRequests(authUser)) return [];
  const raw = await services.repo.listTopUpRequests({ status: 'pending', limit: 500 });
  if (raw.length === 0) return [];
  await hydrateUsersIntoContext(services, ctx, {
    userIds: [
      ...raw.map((r) => r.requesterUserId),
      ...raw.filter((r) => r.scopeType === 'user').map((r) => r.scopeId),
    ],
  });
  const visible = raw.filter((r) => isScopeVisibleToUser(ctx, r.scopeType, r.scopeId, authUser));
  if (visible.length === 0) return [];
  const snapshots = await computeRequestStatusSnapshots(services, ctx, visible);
  return visible.map((r) => buildRequestItem(ctx, r, snapshots.get(`${r.scopeType}:${r.scopeId}`), authUser).item);
}

// ---------------------------------------------------------------------------
// Budget alerts
// ---------------------------------------------------------------------------

interface MergedMonthAlerts {
  all: BudgetAlertEvent[];
  open: BudgetAlertEvent[];
  redisAlertIds: Set<string>;
}

async function fetchMergedMonthAlerts(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<MergedMonthAlerts> {
  const [sqlRes, redisAlertsRaw] = await Promise.all([
    services.repo.listBudgetAlerts({ sinceIso: ctx.monthStartIso, limit: 5_000 }),
    services.budgetEngine.listRecentRedisAlerts(200),
  ]);

  const monthStartMs = Date.parse(ctx.monthStartIso);
  const redisAlerts = redisAlertsRaw.filter((a) => {
    const ts = Date.parse(a.eventTs);
    return !Number.isFinite(monthStartMs) || (Number.isFinite(ts) && ts >= monthStartMs);
  });
  const redisAlertIds = new Set(redisAlerts.map((a) => a.alertId));

  const mergedById = new Map<string, BudgetAlertEvent>();
  for (const a of sqlRes.alerts) {
    mergedById.set(a.alertId, a);
  }
  for (const a of redisAlerts) {
    const existing = mergedById.get(a.alertId);
    if (!existing) {
      mergedById.set(a.alertId, a);
    } else if (a.acknowledged && !existing.acknowledged) {
      mergedById.set(a.alertId, { ...existing, acknowledged: true });
    }
  }

  const rawMerged = Array.from(mergedById.values());
  await hydrateUsersIntoContext(services, ctx, {
    userIds: rawMerged
      .filter((a) => policyScopeFromEnforcement(a.scopeType) === 'user')
      .map((a) => a.scopeId),
    emails: rawMerged.map((a) => a.userEmail ?? '').filter(Boolean),
  });

  const all = rawMerged.filter((a) => {
    const scope = policyScopeFromEnforcement(a.scopeType);
    return isScopeVisibleToUser(ctx, scope, a.scopeId, authUser, a.userEmail);
  });
  all.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
  const open = all.filter((a) => !a.acknowledged);
  return { all, open, redisAlertIds };
}

function pickRepresentativeAlert(alerts: readonly BudgetAlertEvent[]): BudgetAlertEvent {
  return [...alerts].sort((a, b) => {
    const pctDiff = b.thresholdPct - a.thresholdPct;
    if (pctDiff !== 0) return pctDiff;
    const actDiff = alertActionRank(b.actionTaken) - alertActionRank(a.actionTaken);
    if (actDiff !== 0) return actDiff;
    return Date.parse(b.eventTs) - Date.parse(a.eventTs);
  })[0];
}

function newestTimestamp(values: readonly string[]): string {
  let best = values[0] ?? new Date().toISOString();
  let bestMs = Date.parse(best);
  for (const v of values) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      best = v;
      bestMs = ms;
    }
  }
  return best;
}

interface GroupedBudgetAlertBucket {
  id: string;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  representative: BudgetAlertEvent;
  alerts: BudgetAlertEvent[];
  openedAt: string;
}

function buildBudgetGroups(
  ctx: InboxSharedContext,
  openAlerts: readonly BudgetAlertEvent[],
  pendingUserRequestIds: ReadonlySet<string>,
): {
  nonUserGroups: GroupedBudgetAlertBucket[];
  userGroups: GroupedBudgetAlertBucket[];
} {
  const nonUserMap = new Map<string, BudgetAlertEvent[]>();
  const userMap = new Map<string, BudgetAlertEvent[]>();

  for (const alert of openAlerts) {
    const scope = policyScopeFromEnforcement(alert.scopeType);
    if (scope === 'user') {
      const matchedUser = resolveUserForAlert(ctx, alert);
      const userId = matchedUser?.userId ?? alert.scopeId;
      if (pendingUserRequestIds.has(userId) || pendingUserRequestIds.has(alert.scopeId)) {
        continue;
      }
      const list = userMap.get(userId) ?? [];
      list.push(alert);
      userMap.set(userId, list);
    } else {
      const key = `${scope}:${alert.scopeId}`;
      const list = nonUserMap.get(key) ?? [];
      list.push(alert);
      nonUserMap.set(key, list);
    }
  }

  const nonUserGroups: GroupedBudgetAlertBucket[] = [];
  for (const [key, alerts] of nonUserMap.entries()) {
    const [scopeType, ...rest] = key.split(':');
    const scopeId = rest.join(':');
    const typedScope = scopeType as ScopeType;
    const representative = pickRepresentativeAlert(alerts);
    nonUserGroups.push({
      id: `budget:${typedScope}:${scopeId}`,
      scopeType: typedScope,
      scopeId,
      scopeName: resolveScopeDisplayName(ctx, typedScope, scopeId, representative.scopeName),
      representative,
      alerts,
      openedAt: newestTimestamp(alerts.map((a) => a.eventTs)),
    });
  }

  const userGroups: GroupedBudgetAlertBucket[] = [];
  for (const [userId, alerts] of userMap.entries()) {
    const representative = pickRepresentativeAlert(alerts);
    userGroups.push({
      id: `budget:user:${userId}`,
      scopeType: 'user',
      scopeId: userId,
      scopeName: resolveScopeDisplayName(ctx, 'user', userId, representative.scopeName),
      representative,
      alerts,
      openedAt: newestTimestamp(alerts.map((a) => a.eventTs)),
    });
  }

  return { nonUserGroups, userGroups };
}

function buildSingleBudgetInboxItem(
  ctx: InboxSharedContext,
  group: GroupedBudgetAlertBucket,
  authUser?: User,
): InboxItem {
  const rep = group.representative;
  const spentStr = fmtMoney(ctx.opsSettings, rep.spendUsd);
  const limitStr = fmtMoney(ctx.opsSettings, rep.effectiveLimitUsd);
  const isDaily = rep.scopeType === 'user_daily';
  const urgent = rep.actionTaken === 'BLOCK' || rep.thresholdPct >= 100;

  const title = isDaily
    ? `${group.scopeName} passed ${rep.thresholdPct}% of their daily cap`
    : `${group.scopeName} passed ${rep.thresholdPct}%`;

  const baseSpend =
    rep.effectiveLimitUsd > 0 ? `${spentStr} of ${limitStr}` : `${spentStr} spent`;
  const statusSuffix =
    rep.actionTaken === 'BLOCK'
      ? ' · Stopped at the cap'
      : rep.actionTaken === 'DOWNGRADE'
        ? ' · Moved to a cheaper model'
        : '';

  const isAuditor = authUser?.role === 'security_auditor';
  const user = group.scopeType === 'user' ? ctx.userById.get(group.scopeId) : undefined;
  const openPath = isAuditor
    ? '/audit/alerts'
    : group.scopeType === 'user'
      ? `/people?q=${encodeURIComponent(user?.email || group.scopeName)}`
      : '/budgets';
  const openLabel = isAuditor
    ? 'Open alerts'
    : group.scopeType === 'user'
      ? 'Open person'
      : 'Open budgets';

  const actions: InboxAction[] = canAcknowledgeBudgetAlerts(authUser)
    ? ['acknowledge', 'open']
    : ['open'];

  return {
    id: group.id,
    kind: 'budget',
    title,
    detail: `${baseSpend}${statusSuffix}`,
    urgent,
    scopeType: group.scopeType,
    scopeId: group.scopeId,
    scopeName: group.scopeName,
    amountUsd: rep.spendUsd,
    openedAt: group.openedAt,
    count: group.alerts.length,
    actions,
    note: null,
    openPath,
    openLabel,
  };
}

function buildGroupedPeopleBudgetItem(
  ctx: InboxSharedContext,
  userGroups: readonly GroupedBudgetAlertBucket[],
  authUser?: User,
): InboxItem {
  const stoppedCount = userGroups.filter(
    (g) => g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100,
  ).length;
  const downgradedCount = userGroups.filter(
    (g) =>
      !(g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100) &&
      g.representative.actionTaken === 'DOWNGRADE',
  ).length;
  const notifyCount = userGroups.length - stoppedCount - downgradedCount;
  const totalAlerts = userGroups.reduce((sum, g) => sum + g.alerts.length, 0);

  const parts: string[] = [];
  if (stoppedCount > 0) parts.push(`${stoppedCount} stopped at the cap`);
  if (downgradedCount > 0) parts.push(`${downgradedCount} moved to a cheaper model`);
  if (notifyCount > 0 && parts.length < 2) parts.push(`${notifyCount} past an early warning`);
  const detail = parts.join(', ') || `${userGroups.length} people near their personal cap`;

  const isAuditor = authUser?.role === 'security_auditor';
  const actions: InboxAction[] = canAcknowledgeBudgetAlerts(authUser)
    ? ['acknowledge', 'open']
    : ['open'];

  return {
    id: 'budget:people',
    kind: 'budget',
    title: `${userGroups.length} people passed a limit on their own budget`,
    detail,
    urgent: stoppedCount > 0,
    scopeType: null,
    scopeId: null,
    scopeName: null,
    amountUsd: null,
    openedAt: newestTimestamp(userGroups.map((g) => g.openedAt)),
    count: totalAlerts,
    actions,
    note: null,
    openPath: isAuditor ? '/audit/alerts' : '/people?status=near_cap',
    openLabel: isAuditor ? 'Open alerts' : 'Open people',
  };
}

async function listPendingUserRequestIds(services: AppServices): Promise<Set<string>> {
  try {
    const pending = await services.repo.listTopUpRequests({
      status: 'pending',
      scopeType: 'user',
      limit: 500,
    });
    return new Set(pending.map((r) => r.scopeId));
  } catch {
    return new Set();
  }
}

async function listBudgetItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const [merged, pendingUserIds] = await Promise.all([
    fetchMergedMonthAlerts(services, ctx, authUser),
    canSeeRequests(authUser)
      ? listPendingUserRequestIds(services)
      : Promise.resolve(new Set<string>()),
  ]);
  const { nonUserGroups, userGroups } = buildBudgetGroups(ctx, merged.open, pendingUserIds);

  const items: InboxItem[] = nonUserGroups.map((g) => buildSingleBudgetInboxItem(ctx, g, authUser));
  if (userGroups.length > MAX_INDIVIDUAL_PEOPLE_ALERTS) {
    items.push(buildGroupedPeopleBudgetItem(ctx, userGroups, authUser));
  } else {
    for (const g of userGroups) {
      items.push(buildSingleBudgetInboxItem(ctx, g, authUser));
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Spend anomalies
// ---------------------------------------------------------------------------

function buildSpendItem(
  ctx: InboxSharedContext,
  anomaly: FinOpsAnomaly,
  authUser?: User,
): InboxItem {
  const scopeName = resolveScopeDisplayName(
    ctx,
    anomaly.scopeType,
    anomaly.scopeId,
    anomaly.scopeName,
  );
  const obsStr = fmtMoney(ctx.opsSettings, anomaly.observedUsd);
  const baseStr = fmtMoney(ctx.opsSettings, anomaly.baselineUsd);
  const ratio = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : 0;

  const isRunaway = anomaly.anomalyType === 'hourly_runaway';
  const title = isRunaway
    ? `${scopeName} spent ${obsStr} in one hour`
    : `Unusual spend: ${scopeName} spent ${obsStr}`;
  const detail = isRunaway
    ? `Hourly alert level is ${baseStr}`
    : ratio >= 1.2
      ? `Usual day is ${baseStr} (${ratio.toFixed(1)}× normal)`
      : `Usual day is ${baseStr}`;

  const canResolve = canResolveSpendAnomalies(authUser);
  const actions: InboxAction[] = canResolve ? ['resolve', 'open'] : ['open'];
  const note =
    !canResolve && authUser?.role === 'team_manager'
      ? 'An administrator can mark this resolved'
      : null;

  const isAuditor = authUser?.role === 'security_auditor';
  const openPath = isAuditor
    ? '/costs/requests'
    : `/costs?scopeType=${encodeURIComponent(anomaly.scopeType)}&scopeId=${encodeURIComponent(anomaly.scopeId)}`;

  return {
    id: `spend:${anomaly.anomalyId}`,
    kind: 'spend',
    title,
    detail,
    urgent: anomaly.severity === 'critical' || isRunaway,
    scopeType: anomaly.scopeType,
    scopeId: anomaly.scopeId,
    scopeName,
    amountUsd: anomaly.observedUsd,
    openedAt: anomaly.detectedAt,
    count: 1,
    actions,
    note,
    openPath,
    openLabel: isAuditor ? 'Open requests' : 'Open costs',
  };
}

async function listSpendItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const raw = await services.repo.listFinOpsAnomalies({ status: 'open', limit: 500 });
  await hydrateUsersIntoContext(services, ctx, {
    userIds: raw.filter((a) => a.scopeType === 'user').map((a) => a.scopeId),
  });
  return raw
    .filter((a) => isScopeVisibleToUser(ctx, a.scopeType, a.scopeId, authUser))
    .map((a) => buildSpendItem(ctx, a, authUser));
}

// ---------------------------------------------------------------------------
// Security findings (last 7 days, grouped by person + finding type, zero prompt/answer text)
// ---------------------------------------------------------------------------

interface SecurityFindingRecordMeta {
  auditId: string;
  eventTs: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
  triageStatus: string | null;
}

interface SecurityFindingGroup {
  id: string;
  userEmail: string;
  buId: string;
  teamId: string;
  findingCode: string;
  openRecords: SecurityFindingRecordMeta[];
  allAuditIds: string[];
  latestEventTs: string;
  hasBlocked: boolean;
}

function isClosedTriageStatus(status: string | null | undefined): boolean {
  return status === 'resolved' || status === 'false_positive';
}

async function loadSecurityFindingGroups(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
  options?: { userEmail?: string; findingCode?: string; includeClosed?: boolean },
): Promise<SecurityFindingGroup[]> {
  if (!canTriageSecurityFindings(authUser)) return [];
  const buId = authUser?.role === 'bu_admin' ? authUser.buId : undefined;
  const targetEmail = options?.userEmail?.trim().toLowerCase();
  const targetCode = options?.findingCode
    ? normalizeSecurityFindingCode(options.findingCode)
    : undefined;

  if (services.bqTelemetry.isSocEnabled) {
    const bqBuckets = await services.bqTelemetry.getGroupedSocFindingsLast7Days({
      buId,
      now: ctx.now,
    });
    const filteredBuckets = bqBuckets.filter((b) => {
      if (targetEmail && b.userEmail !== targetEmail) return false;
      if (targetCode && normalizeSecurityFindingCode(b.findingCode) !== targetCode) return false;
      return true;
    });
    const allAuditIds = Array.from(
      new Set(filteredBuckets.flatMap((b) => b.auditIds)),
    );
    const triageMap = await services.repo.getSocTriageMap(allAuditIds);

    const groups: SecurityFindingGroup[] = [];
    for (const b of filteredBuckets) {
      const code = normalizeSecurityFindingCode(b.findingCode);
      const recordsById = new Map(b.records.map((r) => [r.auditId, r]));
      const openRecords: SecurityFindingRecordMeta[] = [];
      for (const auditId of b.auditIds) {
        const triage = triageMap.get(auditId)?.triageStatus ?? null;
        if (isClosedTriageStatus(triage)) continue;
        const rec = recordsById.get(auditId);
        openRecords.push({
          auditId,
          eventTs: rec?.eventTs ?? b.latestEventTs,
          servedModel: rec?.servedModel ?? '',
          modelArmorVerdict: rec?.modelArmorVerdict ?? (b.hasBlocked ? 'BLOCKED' : 'MASKED'),
          triageStatus: triage,
        });
      }
      if (!options?.includeClosed && openRecords.length === 0) continue;
      openRecords.sort((a, c) => Date.parse(c.eventTs) - Date.parse(a.eventTs));
      groups.push({
        id: `security:${b.userEmail}:${code}`,
        userEmail: b.userEmail,
        buId: b.buId,
        teamId: b.teamId,
        findingCode: code,
        openRecords,
        allAuditIds: b.auditIds,
        latestEventTs: openRecords[0]?.eventTs ?? b.latestEventTs,
        hasBlocked: openRecords.some((r) => r.modelArmorVerdict === 'BLOCKED'),
      });
    }
    return groups;
  }

  const sinceIso = new Date(ctx.now.getTime() - SECURITY_LOOKBACK_DAYS * DAY_MS).toISOString();
  const rows: SocFindingMetadataRow[] = await services.repo.listRecentSocFindingMetadata({
    sinceIso,
    buId,
    userEmail: targetEmail,
    includeClosed: options?.includeClosed ?? false,
    limit: 5_000,
  });

  const grouped = new Map<
    string,
    {
      userEmail: string;
      buId: string;
      teamId: string;
      findingCode: string;
      openRecords: SecurityFindingRecordMeta[];
      allAuditIds: string[];
    }
  >();

  for (const row of rows) {
    const email = row.userEmail.trim().toLowerCase();
    if (!email) continue;
    const code = pickPrimarySecurityFindingCode(row.detectedFindings, row.modelArmorVerdict);
    if (targetCode && code !== targetCode) continue;
    const key = `${email}:${code}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        userEmail: email,
        buId: row.buId,
        teamId: row.teamId,
        findingCode: code,
        openRecords: [],
        allAuditIds: [],
      };
      grouped.set(key, entry);
    }
    entry.allAuditIds.push(row.auditId);
    if (!isClosedTriageStatus(row.triageStatus)) {
      entry.openRecords.push({
        auditId: row.auditId,
        eventTs: row.eventTs,
        servedModel: row.servedModel,
        modelArmorVerdict: row.modelArmorVerdict,
        triageStatus: row.triageStatus,
      });
    }
  }

  const groups: SecurityFindingGroup[] = [];
  for (const entry of grouped.values()) {
    if (!options?.includeClosed && entry.openRecords.length === 0) continue;
    entry.openRecords.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
    groups.push({
      id: `security:${entry.userEmail}:${entry.findingCode}`,
      userEmail: entry.userEmail,
      buId: entry.buId,
      teamId: entry.teamId,
      findingCode: entry.findingCode,
      openRecords: entry.openRecords,
      allAuditIds: entry.allAuditIds,
      latestEventTs: entry.openRecords[0]?.eventTs ?? ctx.now.toISOString(),
      hasBlocked: entry.openRecords.some((r) => r.modelArmorVerdict === 'BLOCKED'),
    });
  }
  return groups;
}

function buildSecurityItem(ctx: InboxSharedContext, group: SecurityFindingGroup): InboxItem {
  const desc = describeSecurityFinding(group.findingCode);
  const user = ctx.userByEmail.get(group.userEmail);
  const personName = user?.displayName ?? deriveNameFromEmail(group.userEmail);
  const count = group.openRecords.length;

  const modelNames = Array.from(
    new Set(
      group.openRecords
        .map((r) => resolveModelDisplayName(r.servedModel, ctx.modelById))
        .filter((m) => m !== 'Model not recorded'),
    ),
  );
  const primaryModel = modelNames[0] ?? 'Model not recorded';

  const title =
    count === 1
      ? group.hasBlocked
        ? (desc.blockedSingleTitle ?? desc.singleTitle)
        : desc.singleTitle
      : `${personName}: ${count} ${group.hasBlocked ? (desc.blockedPluralPhrase ?? desc.pluralPhrase) : desc.pluralPhrase}`;

  const detail =
    count === 1
      ? `${personName}, ${primaryModel}`
      : modelNames.length > 1
        ? `Latest on ${primaryModel} (${modelNames.length} models)`
        : `On ${primaryModel}`;

  return {
    id: group.id,
    kind: 'security',
    title,
    detail,
    urgent: group.hasBlocked && desc.urgentWhenBlocked,
    scopeType: user ? 'user' : null,
    scopeId: user?.userId ?? null,
    scopeName: personName,
    amountUsd: null,
    openedAt: group.latestEventTs,
    count,
    actions: ['resolve', 'open'],
    note: null,
    openPath: '/audit/security',
    openLabel: 'Open security findings',
  };
}

async function listSecurityItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const groups = await loadSecurityFindingGroups(services, ctx, authUser);
  await hydrateUsersIntoContext(services, ctx, {
    emails: groups.map((g) => g.userEmail),
  });
  return groups.map((g) => buildSecurityItem(ctx, g));
}

// ---------------------------------------------------------------------------
// Access items (role-gated strictly to roles that can act on each sub-type)
// ---------------------------------------------------------------------------

function isIdpSourceSyncFailed(source: IdpSourceConfig): boolean {
  if (!source.enabled) return false;
  if (source.lastOffboardSkippedReason && source.lastOffboardSkippedReason.trim().length > 0) {
    return true;
  }
  const syncMode = (source.lastSyncMode ?? '').toLowerCase();
  if (syncMode.includes('fail') || syncMode.includes('error')) {
    return true;
  }
  if (source.lastLiveTestStatus === 'failed') {
    const syncMs = source.lastSyncAt ? Date.parse(source.lastSyncAt) : NaN;
    const testMs = source.lastLiveTestAt ? Date.parse(source.lastLiveTestAt) : NaN;
    const recoveredByLaterLiveSync =
      source.lastSyncMode === 'directory_api_live' &&
      Number.isFinite(syncMs) &&
      Number.isFinite(testMs) &&
      syncMs > testMs;
    return !recoveredByLaterLiveSync;
  }
  return false;
}

function buildAccessReviewItem(
  ctx: InboxSharedContext,
  review: AccessReviewCampaign,
): InboxItem {
  const pending = Math.max(0, review.pendingItems ?? 0);
  const total = Math.max(pending, review.totalItems ?? pending);
  const decided = Math.max(0, total - pending);
  const leftText = `${pending} ${pending === 1 ? 'person' : 'people'} left`;
  const dueText = review.dueDate ? `, due ${formatDayMonth(review.dueDate, ctx.timeZone)}` : '';
  const dueMs = review.dueDate ? Date.parse(review.dueDate) : NaN;
  const nowMs = ctx.now.getTime();
  const overdue = Number.isFinite(dueMs) && dueMs < nowMs;
  const urgent = Number.isFinite(dueMs) && dueMs - nowMs <= 2 * DAY_MS;

  return {
    id: `access:review:${review.reviewId}`,
    kind: 'access',
    title: `${review.name}: ${leftText}${dueText}`,
    detail: `${decided} of ${total} reviewed${overdue ? ' · Overdue' : ''}`,
    urgent,
    scopeType: review.scopeType,
    scopeId: review.scopeId,
    scopeName: resolveScopeDisplayName(ctx, review.scopeType, review.scopeId, review.name),
    amountUsd: null,
    openedAt: review.updatedAt || review.createdAt,
    count: pending,
    actions: ['open'],
    note: null,
    openPath: '/access/reviews',
    openLabel: 'Open access review',
  };
}

function buildSingleIdentityConflictItem(user: User): InboxItem {
  return {
    id: `access:conflict:${user.userId}`,
    kind: 'access',
    title: `${user.displayName} has a sign-in conflict`,
    detail:
      user.identityConflictDetail?.trim() ||
      'Two sign-in sources disagree about this person’s access.',
    urgent: false,
    scopeType: 'user',
    scopeId: user.userId,
    scopeName: user.displayName,
    amountUsd: null,
    openedAt: user.updatedAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildGroupedIdentityConflictsItem(users: readonly User[]): InboxItem {
  return {
    id: 'access:conflicts',
    kind: 'access',
    title: `${users.length} people have sign-in conflicts`,
    detail: 'Two sign-in sources disagree about their team or role.',
    urgent: false,
    scopeType: null,
    scopeId: null,
    scopeName: null,
    amountUsd: null,
    openedAt: newestTimestamp(users.map((u) => u.updatedAt)),
    count: users.length,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildFailedIdpSourceItem(source: IdpSourceConfig): InboxItem {
  const isHardFail = source.lastLiveTestStatus === 'failed' ||
    /fail|error/i.test(source.lastSyncMode ?? '');
  const title = isHardFail
    ? `${source.name} directory sync failed`
    : `${source.name} sync needs attention`;
  const detail =
    source.lastLiveTestSummary?.trim() ||
    source.lastOffboardSkippedReason?.trim() ||
    'The last directory check did not complete.';
  const openedAt =
    source.lastLiveTestAt || source.lastSyncAt || source.updatedAt || source.createdAt;

  return {
    id: `access:idp:${source.sourceId}`,
    kind: 'access',
    title,
    detail,
    urgent: isHardFail,
    scopeType: null,
    scopeId: null,
    scopeName: source.name,
    amountUsd: null,
    openedAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/access',
    openLabel: 'Open sign-in settings',
  };
}

function buildExpiringCredentialItem(
  ctx: InboxSharedContext,
  cred: ProviderCredential,
): InboxItem {
  const expMs = Date.parse(cred.expiresAt!);
  const diffMs = expMs - ctx.now.getTime();
  const expired = diffMs <= 0;
  const daysLeft = expired ? 0 : Math.max(1, Math.ceil(diffMs / DAY_MS));
  const dueStr = formatDayMonth(cred.expiresAt!, ctx.timeZone);

  const title = expired
    ? `${cred.name} key has expired`
    : daysLeft === 1
      ? `${cred.name} key expires tomorrow`
      : `${cred.name} key expires in ${daysLeft} days`;
  const detail = expired
    ? `Expired on ${dueStr}. Rotate this key to keep models working.`
    : `Expires on ${dueStr}. Rotate before expiry.`;

  return {
    id: `access:credential:${cred.credentialId}`,
    kind: 'access',
    title,
    detail,
    urgent: expired || daysLeft <= 3,
    scopeType: null,
    scopeId: null,
    scopeName: cred.name,
    amountUsd: null,
    openedAt: cred.updatedAt || cred.createdAt,
    count: 1,
    actions: ['open'],
    note: null,
    openPath: '/models/credentials',
    openLabel: 'Open provider keys',
  };
}

function filterExpiringCredentials(
  credentials: readonly ProviderCredential[],
  nowMs: number,
): ProviderCredential[] {
  const windowMs = CREDENTIAL_EXPIRY_WINDOW_DAYS * DAY_MS;
  return credentials.filter((c) => {
    if (c.status === 'disabled' || !c.expiresAt) return false;
    const expMs = Date.parse(c.expiresAt);
    return Number.isFinite(expMs) && expMs - nowMs <= windowMs;
  });
}

async function listAccessItems(
  services: AppServices,
  ctx: InboxSharedContext,
  authUser?: User,
): Promise<InboxItem[]> {
  const canActOnReviews =
    !authUser || authUser.role === 'org_admin' || authUser.role === 'bu_admin';
  const canActOnOrgAccess = isEffectiveAdmin(authUser);

  if (!canActOnReviews && !canActOnOrgAccess) return [];

  const items: InboxItem[] = [];

  const [reviews, conflictUsers, idpSources, credentials] = await Promise.all([
    canActOnReviews
      ? services.repo.listOpenAccessReviewsForInbox(
          authUser?.role === 'bu_admin' ? authUser.buId : undefined,
        )
      : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listIdentityConflictUsers() : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listIdpSources() : Promise.resolve([]),
    canActOnOrgAccess ? services.repo.listProviderCredentials() : Promise.resolve([]),
  ]);

  for (const review of reviews) {
    items.push(buildAccessReviewItem(ctx, review));
  }

  if (canActOnOrgAccess) {
    if (conflictUsers.length > MAX_INDIVIDUAL_IDENTITY_CONFLICTS) {
      items.push(buildGroupedIdentityConflictsItem(conflictUsers));
    } else {
      for (const user of conflictUsers) {
        items.push(buildSingleIdentityConflictItem(user));
      }
    }

    for (const source of idpSources) {
      if (isIdpSourceSyncFailed(source)) {
        items.push(buildFailedIdpSourceItem(source));
      }
    }

    const expiringCreds = filterExpiringCredentials(credentials, ctx.now.getTime());
    for (const cred of expiringCreds) {
      items.push(buildExpiringCredentialItem(ctx, cred));
    }
  }

  return items;
}

// ---------------------------------------------------------------------------
// Public API: List Inbox
// ---------------------------------------------------------------------------

function sortInboxItems(items: InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => {
    const urgentDiff = Number(b.urgent) - Number(a.urgent);
    if (urgentDiff !== 0) return urgentDiff;
    const timeDiff = Date.parse(b.openedAt) - Date.parse(a.openedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export async function listInbox(
  services: AppServices,
  options: InboxListOptions = {},
): Promise<InboxResponse> {
  const now = options.now ?? new Date();
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize ?? 25)));
  const ctx = await loadSharedContext(services, now);

  const unavailable: InboxKind[] = [];
  const runSource = async (kind: InboxKind, fn: () => Promise<InboxItem[]>): Promise<InboxItem[]> => {
    try {
      return await fn();
    } catch (err) {
      unavailable.push(kind);
      options.log?.warn(
        { kind, err: err instanceof Error ? err.message : String(err) },
        'Inbox source failed; continuing with remaining sources',
      );
      return [];
    }
  };

  const [requestItems, budgetItems, spendItems, securityItems, accessItems] = await Promise.all([
    runSource('request', () => listRequestItems(services, ctx, options.authUser)),
    runSource('budget', () => listBudgetItems(services, ctx, options.authUser)),
    runSource('spend', () => listSpendItems(services, ctx, options.authUser)),
    runSource('security', () => listSecurityItems(services, ctx, options.authUser)),
    runSource('access', () => listAccessItems(services, ctx, options.authUser)),
  ]);

  const counts: InboxCounts = {
    request: requestItems.length,
    budget: budgetItems.length,
    spend: spendItems.length,
    security: securityItems.length,
    access: accessItems.length,
    all:
      requestItems.length +
      budgetItems.length +
      spendItems.length +
      securityItems.length +
      accessItems.length,
  };

  const allItems = sortInboxItems([
    ...requestItems,
    ...budgetItems,
    ...spendItems,
    ...securityItems,
    ...accessItems,
  ]);
  const filtered = options.kind
    ? allItems.filter((item) => item.kind === options.kind)
    : allItems;
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const offset = (page - 1) * pageSize;

  return {
    items: filtered.slice(offset, offset + pageSize),
    counts,
    page,
    pageSize,
    total,
    totalPages,
    unavailable,
    generatedAt: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Detail helpers (daily spend, model breakdown, top spenders)
// ---------------------------------------------------------------------------

async function fetchScopeUsageBuckets(
  services: AppServices,
  ctx: InboxSharedContext,
  scopeType: ScopeType,
  scopeId: string,
  sinceIso: string,
): Promise<UsageAnalyticsBucketRow[]> {
  const filter = {
    sinceIso,
    ...(scopeType === 'org' ? { orgId: scopeId } : {}),
    ...(scopeType === 'bu' ? { buId: scopeId } : {}),
    ...(scopeType === 'team' ? { teamId: scopeId } : {}),
    ...(scopeType === 'user' ? { userId: scopeId } : {}),
  };
  return services.bqTelemetry.isFinOpsEnabled
    ? services.bqTelemetry.getUsageAnalyticsBuckets(filter, ctx.timeZone)
    : services.repo.getUsageAnalyticsBuckets(filter, ctx.timeZone);
}

function buildDailySeries(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  days: number,
): Array<{ date: string; usd: number }> {
  const spendByDate = new Map<string, number>();
  for (const b of buckets) {
    const usd = computeUsageCost(b, ctx.modelById).totalUsd;
    spendByDate.set(b.usageDate, (spendByDate.get(b.usageDate) ?? 0) + usd);
  }
  const startDate = addDaysToDateKey(ctx.todayKey, -(days - 1));
  const series: Array<{ date: string; usd: number }> = [];
  for (let i = 0; i < days; i += 1) {
    const date = addDaysToDateKey(startDate, i);
    series.push({
      date,
      usd: Number((spendByDate.get(date) ?? 0).toFixed(2)),
    });
  }
  return series;
}

function buildModelBreakdown(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  minDateKey?: string,
  limit = 6,
): Array<{ label: string; usd: number }> {
  const byModel = new Map<string, number>();
  for (const b of buckets) {
    if (minDateKey && b.usageDate < minDateKey) continue;
    const cost = computeUsageCost(b, ctx.modelById);
    if (cost.totalUsd <= 0) continue;
    const label = resolveModelDisplayName(cost.resolvedModel, ctx.modelById);
    byModel.set(label, (byModel.get(label) ?? 0) + cost.totalUsd);
  }
  const sorted = Array.from(byModel.entries())
    .map(([label, usd]) => ({ label, usd: Number(usd.toFixed(2)) }))
    .filter((entry) => entry.usd > 0)
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  if (sorted.length <= limit) return sorted;
  const top = sorted.slice(0, limit - 1);
  const restUsd = sorted.slice(limit - 1).reduce((s, e) => s + e.usd, 0);
  top.push({ label: 'Other models', usd: Number(restUsd.toFixed(2)) });
  return top;
}

function buildTopSpendersBreakdown(
  buckets: readonly UsageAnalyticsBucketRow[],
  ctx: InboxSharedContext,
  minDateKey?: string,
  limit = 6,
): Array<{ label: string; usd: number }> {
  const byUser = new Map<string, { label: string; usd: number }>();
  for (const b of buckets) {
    if (minDateKey && b.usageDate < minDateKey) continue;
    const usd = computeUsageCost(b, ctx.modelById).totalUsd;
    if (usd <= 0) continue;
    const key = b.userId || b.userEmail.toLowerCase();
    const user = ctx.userById.get(b.userId) ?? ctx.userByEmail.get(b.userEmail.toLowerCase());
    const label = user?.displayName ?? (b.userEmail ? deriveNameFromEmail(b.userEmail) : key);
    const prev = byUser.get(key);
    if (prev) {
      prev.usd += usd;
    } else {
      byUser.set(key, { label, usd });
    }
  }
  return Array.from(byUser.values())
    .map((entry) => ({ label: entry.label, usd: Number(entry.usd.toFixed(2)) }))
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label))
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Public API: Get Inbox Item Detail
// ---------------------------------------------------------------------------

async function getRequestItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  requestId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (!canSeeRequests(authUser)) return null;
  const req = await services.repo.getTopUpRequest(requestId);
  if (!req || req.status !== 'pending') return null;
  await hydrateUsersIntoContext(services, ctx, {
    userIds: [req.requesterUserId, ...(req.scopeType === 'user' ? [req.scopeId] : [])],
  });
  if (!isScopeVisibleToUser(ctx, req.scopeType, req.scopeId, authUser)) return null;

  const snapshots = await computeRequestStatusSnapshots(services, ctx, [req]);
  const snap = snapshots.get(`${req.scopeType}:${req.scopeId}`);
  const { item, maxApproveUsd } = buildRequestItem(ctx, req, snap, authUser);

  const monthBounds = getBillingMonthBounds(ctx.billingMonth, ctx.billingCycleStartDay);
  const fourteenDaysAgoDate = addDaysToDateKey(ctx.todayKey, -13);
  const earliestDate =
    fourteenDaysAgoDate < monthBounds.startDate ? fourteenDaysAgoDate : monthBounds.startDate;
  const earliestIso = getLocalMidnightIsoInTz(earliestDate, ctx.timeZone);
  const buckets = await fetchScopeUsageBuckets(
    services,
    ctx,
    req.scopeType,
    req.scopeId,
    earliestIso,
  );
  const daily = buildDailySeries(buckets, ctx, 14);
  const breakdown = buildModelBreakdown(buckets, ctx, monthBounds.startDate, 6);

  const targetName = resolveScopeDisplayName(ctx, req.scopeType, req.scopeId, req.scopeName);
  const amountStr = fmtMoney(ctx.opsSettings, req.requestedUsd);
  const dayWord = req.durationDays === 1 ? 'day' : 'days';
  const headline = `${targetName} asks for ${amountStr} for ${req.durationDays} ${dayWord}`;

  const facts: InboxFact[] = [];
  const requester = ctx.userById.get(req.requesterUserId);
  if (req.scopeType !== 'user' || req.requesterUserId !== req.scopeId) {
    facts.push({
      label: 'Asked by',
      value: requester
        ? `${requester.displayName} (${requester.email})`
        : req.requesterName || req.requesterEmail,
    });
  }
  const spendUsd = snap?.spendUsd ?? 0;
  const effLimitUsd = snap?.effLimitUsd ?? 0;
  const uncapped = !snap?.policy || Boolean(snap.policy.monthlyUncapped);
  facts.push({
    label: 'Spent this month',
    value: uncapped
      ? `${fmtMoney(ctx.opsSettings, spendUsd)} (no monthly cap)`
      : `${fmtMoney(ctx.opsSettings, spendUsd)} of ${fmtMoney(ctx.opsSettings, effLimitUsd)} (${Math.round(snap?.utilPct ?? 0)}%)`,
  });

  // Compute "If you approve" effects: cap change, parent room, and whether work resumes
  const untilDate = formatDayMonth(
    new Date(ctx.now.getTime() + req.durationDays * DAY_MS).toISOString(),
    ctx.timeZone,
  );
  const capLabel =
    req.scopeType === 'user'
      ? `Personal cap until ${untilDate}`
      : req.scopeType === 'team'
        ? `Team cap until ${untilDate}`
        : `Unit cap until ${untilDate}`;

  const effects: InboxEffect[] = [
    {
      label: capLabel,
      before: uncapped ? 'No cap' : fmtMoney(ctx.opsSettings, effLimitUsd),
      after: uncapped ? 'No cap' : fmtMoney(ctx.opsSettings, effLimitUsd + req.requestedUsd),
    },
  ];

  // Check parent budget room (user -> team & unit, team -> unit, bu -> org)
  const parentChain: Array<{ scopeType: ScopeType; scopeId: string; name: string }> = [];
  if (req.scopeType === 'user') {
    const user = ctx.userById.get(req.scopeId);
    if (user) {
      const team = ctx.teamById.get(user.teamId);
      if (team) parentChain.push({ scopeType: 'team', scopeId: team.teamId, name: team.name });
      const bu = ctx.buById.get(user.buId);
      if (bu) parentChain.push({ scopeType: 'bu', scopeId: bu.buId, name: bu.name });
    }
  } else if (req.scopeType === 'team') {
    const team = ctx.teamById.get(req.scopeId);
    const bu = team ? ctx.buById.get(team.buId) : undefined;
    if (bu) parentChain.push({ scopeType: 'bu', scopeId: bu.buId, name: bu.name });
  } else if (req.scopeType === 'bu') {
    const bu = ctx.buById.get(req.scopeId);
    const org = bu ? ctx.orgById.get(bu.orgId) : undefined;
    if (org) parentChain.push({ scopeType: 'org', scopeId: org.orgId, name: org.name });
  }

  let blockedParentName: string | null = null;
  let downgradedParentName: string | null = null;
  let addedRoomEffect = false;

  for (const parent of parentChain) {
    const [parentPolicy, parentSpend] = await Promise.all([
      services.repo.getBudgetPolicy(parent.scopeType, parent.scopeId),
      getScopeLiveMonthlySpendUsd(services, ctx, parent.scopeType, parent.scopeId),
    ]);
    if (!parentPolicy || parentPolicy.monthlyUncapped) continue;
    const parentLimit = computeEffectiveLimitUsd(parentPolicy, ctx.now);
    const parentUtil = computeUtilizationPct(parentSpend.monthlyUsd, parentLimit, false);
    const parentStatus = computeBudgetStatus(parentUtil, parentPolicy);
    const roomLeft = Math.max(0, parentLimit - parentSpend.monthlyUsd);

    if (parentStatus === 'blocked' && !blockedParentName) {
      blockedParentName = parent.name;
    } else if (parentStatus === 'downgraded' && !downgradedParentName) {
      downgradedParentName = parent.name;
    }

    if (!addedRoomEffect || roomLeft < req.requestedUsd) {
      addedRoomEffect = true;
      let afterText: string;
      if (roomLeft <= 0) {
        afterText = `No room left — ${parent.name} is already at its ${fmtMoney(ctx.opsSettings, parentLimit)} cap`;
      } else if (roomLeft < req.requestedUsd) {
        afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)} (less than the ${amountStr} asked for)`;
      } else {
        afterText = `${fmtMoney(ctx.opsSettings, roomLeft)} of ${fmtMoney(ctx.opsSettings, parentLimit)}`;
      }
      effects.push({
        label: `Room left in the ${parent.name} budget`,
        before: null,
        after: afterText,
      });
    }
  }

  // Work resumes on
  const newCap = effLimitUsd + req.requestedUsd;
  const newUtil = uncapped ? 0 : computeUtilizationPct(spendUsd, newCap, false);
  const hardStopPct = snap?.policy?.hardStopPct ?? 100;
  const downgradePct = snap?.policy?.downgradePct ?? 90;

  let resumesText: string;
  if (blockedParentName) {
    resumesText = `Still stopped until the ${blockedParentName} budget is raised`;
  } else if (!uncapped && newUtil >= hardStopPct) {
    resumesText = 'Still stopped at the cap — this amount does not cover spend so far';
  } else if (!uncapped && newUtil >= downgradePct && ctx.opsSettings.autoDowngradeEnabled) {
    resumesText = 'A cheaper model until spend drops below the switch threshold';
  } else if (downgradedParentName && ctx.opsSettings.autoDowngradeEnabled) {
    resumesText = `A cheaper model while ${downgradedParentName} is near its cap`;
  } else if (req.scopeType === 'user') {
    resumesText = `the model ${firstNameOf(targetName)} asked for`;
  } else if (req.scopeType === 'team') {
    resumesText = 'the models the team asks for';
  } else {
    resumesText = 'the models the unit asks for';
  }

  effects.push({
    label: 'Work resumes on',
    before: null,
    after: resumesText,
  });

  return {
    item,
    headline,
    quote: req.justification,
    facts,
    daily,
    dailyTitle: 'Last 14 days',
    breakdown,
    breakdownTitle: 'Where it went this month',
    effects,
    effectsTitle: 'If you approve',
    records: [],
    maxApproveUsd,
  };
}

async function getBudgetItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  const [merged, pendingUserIds] = await Promise.all([
    fetchMergedMonthAlerts(services, ctx, authUser),
    canSeeRequests(authUser)
      ? listPendingUserRequestIds(services)
      : Promise.resolve(new Set<string>()),
  ]);
  const { nonUserGroups, userGroups } = buildBudgetGroups(ctx, merged.open, pendingUserIds);

  if (subId === 'people') {
    if (userGroups.length === 0) return null;
    const item = buildGroupedPeopleBudgetItem(ctx, userGroups, authUser);
    const stoppedCount = userGroups.filter(
      (g) => g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100,
    ).length;
    const downgradedCount = userGroups.filter(
      (g) =>
        !(g.representative.actionTaken === 'BLOCK' || g.representative.thresholdPct >= 100) &&
        g.representative.actionTaken === 'DOWNGRADE',
    ).length;
    const notifyCount = userGroups.length - stoppedCount - downgradedCount;
    const facts: InboxFact[] = [
      { label: 'People affected', value: String(userGroups.length) },
    ];
    if (stoppedCount > 0) facts.push({ label: 'Stopped at the cap', value: String(stoppedCount) });
    if (downgradedCount > 0) {
      facts.push({ label: 'Moved to a cheaper model', value: String(downgradedCount) });
    }
    if (notifyCount > 0) facts.push({ label: 'Past early warning', value: String(notifyCount) });
    facts.push({ label: 'Open alerts this month', value: String(item.count) });

    const breakdown = [...userGroups]
      .sort((a, b) => b.representative.spendUsd - a.representative.spendUsd)
      .slice(0, 10)
      .map((g) => ({
        label: g.scopeName,
        usd: Number(g.representative.spendUsd.toFixed(2)),
      }));

    const records: InboxRecord[] = userGroups
      .flatMap((g) =>
        g.alerts.map((a) => {
          const user = ctx.userById.get(g.scopeId);
          const teamName = user ? (ctx.teamById.get(user.teamId)?.name ?? 'No team') : 'No team';
          return {
            at: a.eventTs,
            who: g.scopeName,
            what: `Passed ${a.thresholdPct}% (${fmtMoney(ctx.opsSettings, a.spendUsd)} of ${fmtMoney(ctx.opsSettings, a.effectiveLimitUsd)})`,
            where: teamName,
          };
        }),
      )
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, MAX_DETAIL_RECORDS);

    return {
      item,
      headline: item.title,
      quote: null,
      facts,
      daily: [],
      dailyTitle: null,
      breakdown,
      breakdownTitle: 'Highest spenders in this group',
      effects: [],
      effectsTitle: null,
      records,
      maxApproveUsd: null,
    };
  }

  const colonIdx = subId.indexOf(':');
  if (colonIdx <= 0) return null;
  const scopeType = subId.slice(0, colonIdx) as ScopeType;
  const scopeId = subId.slice(colonIdx + 1);
  if (!['org', 'bu', 'team', 'user'].includes(scopeType) || !scopeId) return null;
  if (!isScopeVisibleToUser(ctx, scopeType, scopeId, authUser)) return null;

  let group: GroupedBudgetAlertBucket | undefined;
  if (scopeType === 'user') {
    group = userGroups.find((g) => g.scopeId === scopeId);
    // Also allow opening a direct email link for a person who has an open alert even if they have a pending request
    if (!group) {
      const directAlerts = merged.open.filter((a) => {
        if (policyScopeFromEnforcement(a.scopeType) !== 'user') return false;
        const resolved = resolveUserForAlert(ctx, a);
        return (resolved?.userId ?? a.scopeId) === scopeId || a.scopeId === scopeId;
      });
      if (directAlerts.length > 0) {
        const rep = pickRepresentativeAlert(directAlerts);
        group = {
          id: `budget:user:${scopeId}`,
          scopeType: 'user',
          scopeId,
          scopeName: resolveScopeDisplayName(ctx, 'user', scopeId, rep.scopeName),
          representative: rep,
          alerts: directAlerts,
          openedAt: newestTimestamp(directAlerts.map((a) => a.eventTs)),
        };
      }
    }
  } else {
    group = nonUserGroups.find((g) => g.scopeType === scopeType && g.scopeId === scopeId);
  }
  if (!group) return null;

  const item = buildSingleBudgetInboxItem(ctx, group, authUser);
  const rep = group.representative;
  const monthBounds = getBillingMonthBounds(ctx.billingMonth, ctx.billingCycleStartDay);
  const forecastStartDate = addDaysToDateKey(ctx.todayKey, -FORECAST_HISTORY_DAYS);
  const earliestDate =
    forecastStartDate < monthBounds.startDate ? forecastStartDate : monthBounds.startDate;
  const earliestIso = getLocalMidnightIsoInTz(earliestDate, ctx.timeZone);

  const [policy, liveSpend, buckets] = await Promise.all([
    services.repo.getBudgetPolicy(scopeType, scopeId),
    getScopeLiveMonthlySpendUsd(services, ctx, scopeType, scopeId),
    fetchScopeUsageBuckets(services, ctx, scopeType, scopeId, earliestIso),
  ]);

  const effectiveCapUsd =
    policy && !policy.monthlyUncapped
      ? computeEffectiveLimitUsd(policy, ctx.now)
      : rep.effectiveLimitUsd > 0
        ? rep.effectiveLimitUsd
        : null;
  const spentUsd = Math.max(liveSpend.monthlyUsd, rep.spendUsd);
  const utilPct =
    effectiveCapUsd && effectiveCapUsd > 0
      ? computeUtilizationPct(spentUsd, effectiveCapUsd, false)
      : rep.actualPct;

  const dailyAll = buildDailySeries(buckets, ctx, FORECAST_HISTORY_DAYS + 1);
  const forecast = forecastMonthEnd({
    dailySpend: dailyAll.map((d) => ({ date: d.date, spendUsd: d.usd })),
    todayKey: ctx.todayKey,
    monthStartDate: monthBounds.startDate,
    nextMonthStartDate: monthBounds.nextStartDate,
    monthToDateUsd: spentUsd,
    monthlyCapUsd: effectiveCapUsd,
    downgradePct: policy?.downgradePct ?? 90,
    hardStopPct: policy?.hardStopPct ?? 100,
  });

  let paceText: string;
  if (effectiveCapUsd !== null && spentUsd >= effectiveCapUsd) {
    paceText = 'Already at the cap';
  } else if (forecast.projectedHardStopDate) {
    paceText = `On track to reach the cap on ${formatDayMonth(forecast.projectedHardStopDate, ctx.timeZone)}`;
  } else if (forecast.projectedDowngradeDate) {
    paceText = `On track to move to a cheaper model on ${formatDayMonth(forecast.projectedDowngradeDate, ctx.timeZone)}`;
  } else {
    paceText = 'On track to stay within the cap this month';
  }

  const facts: InboxFact[] = [
    {
      label: rep.scopeType === 'user_daily' ? 'Daily cap' : 'Monthly cap',
      value: effectiveCapUsd !== null ? fmtMoney(ctx.opsSettings, effectiveCapUsd) : 'No cap',
    },
    {
      label: 'Spent this month',
      value:
        effectiveCapUsd !== null
          ? `${fmtMoney(ctx.opsSettings, spentUsd)} (${Math.round(utilPct)}%)`
          : fmtMoney(ctx.opsSettings, spentUsd),
    },
    {
      label: 'Likely at month end',
      value: fmtMoney(ctx.opsSettings, forecast.projectedEomUsd),
    },
    {
      label: 'Runout estimate',
      value: paceText,
    },
    {
      label: 'Current effect',
      value: describeAlertActionShort(rep.actionTaken),
    },
  ];

  const daily = dailyAll.slice(-14);
  if (scopeType !== 'user') {
    await hydrateUsersIntoContext(services, ctx, {
      userIds: buckets.map((b) => b.userId),
      emails: buckets.map((b) => b.userEmail),
    });
  }
  const breakdown =
    scopeType === 'user'
      ? buildModelBreakdown(buckets, ctx, monthBounds.startDate, 6)
      : buildTopSpendersBreakdown(buckets, ctx, monthBounds.startDate, 6);
  const breakdownTitle =
    scopeType === 'user' ? 'Where it went this month' : 'Top spenders this month';

  const records: InboxRecord[] = [...group.alerts]
    .sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs))
    .slice(0, MAX_DETAIL_RECORDS)
    .map((a) => {
      const actor = a.userEmail
        ? ctx.userByEmail.get(a.userEmail.toLowerCase())?.displayName ?? deriveNameFromEmail(a.userEmail)
        : group!.scopeName;
      return {
        at: a.eventTs,
        who: actor,
        what: `Passed ${a.thresholdPct}% (${describeAlertActionShort(a.actionTaken)})`,
        where: resolveModelDisplayName(a.requestedModel, ctx.modelById),
      };
    });

  const periodWord = rep.scopeType === 'user_daily' ? 'daily' : 'monthly';
  const poss = scopeType === 'user' ? 'their' : 'its';
  const headline = `${group.scopeName} passed ${rep.thresholdPct}% of ${poss} ${periodWord} cap`;

  return {
    item,
    headline,
    quote: null,
    facts,
    daily,
    dailyTitle: 'Last 14 days',
    breakdown,
    breakdownTitle,
    effects: [],
    effectsTitle: null,
    records,
    maxApproveUsd: null,
  };
}

async function getSpendItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  anomalyId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  const openList = await services.repo.listFinOpsAnomalies({ status: 'open', limit: 500 });
  const anomaly = openList.find((a) => a.anomalyId === anomalyId);
  if (!anomaly) return null;
  if (anomaly.scopeType === 'user') {
    await hydrateUsersIntoContext(services, ctx, { userIds: [anomaly.scopeId] });
  }
  if (!isScopeVisibleToUser(ctx, anomaly.scopeType, anomaly.scopeId, authUser)) return null;

  const item = buildSpendItem(ctx, anomaly, authUser);

  let detailObj: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(anomaly.detailJson ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      detailObj = parsed as Record<string, unknown>;
    }
  } catch {
    detailObj = {};
  }

  const fourteenDaysAgoDate = addDaysToDateKey(ctx.todayKey, -13);
  const sinceIso = getLocalMidnightIsoInTz(fourteenDaysAgoDate, ctx.timeZone);
  const buckets = await fetchScopeUsageBuckets(
    services,
    ctx,
    anomaly.scopeType,
    anomaly.scopeId,
    sinceIso,
  );
  const daily = buildDailySeries(buckets, ctx, 14);
  const anomalyDateKey =
    typeof detailObj.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(detailObj.date)
      ? detailObj.date
      : formatDateKeyInTz(new Date(anomaly.detectedAt), ctx.timeZone);
  const dayBuckets = buckets.filter((b) => b.usageDate === anomalyDateKey);
  const driverBuckets = dayBuckets.length > 0 ? dayBuckets : buckets;

  const topModels = buildModelBreakdown(driverBuckets, ctx, undefined, 6);
  if (anomaly.scopeType !== 'user') {
    await hydrateUsersIntoContext(services, ctx, {
      userIds: driverBuckets.map((b) => b.userId),
      emails: driverBuckets.map((b) => b.userEmail),
    });
  }
  const topPeople =
    anomaly.scopeType === 'user' ? [] : buildTopSpendersBreakdown(driverBuckets, ctx, undefined, 6);

  let mainDriver = 'No request detail recorded for this window';
  const explicitModel =
    typeof detailObj.requestedModel === 'string' && detailObj.requestedModel.trim()
      ? resolveModelDisplayName(detailObj.requestedModel, ctx.modelById)
      : typeof detailObj.topModel === 'string' && detailObj.topModel.trim()
        ? resolveModelDisplayName(detailObj.topModel, ctx.modelById)
        : null;

  if (anomaly.scopeType !== 'user' && topPeople[0]) {
    const modelPart = topModels[0] ? ` on ${topModels[0].label}` : '';
    mainDriver = `${topPeople[0].label} (${fmtMoney(ctx.opsSettings, topPeople[0].usd)})${modelPart}`;
  } else if (topModels[0]) {
    mainDriver = `${topModels[0].label} (${fmtMoney(ctx.opsSettings, topModels[0].usd)})`;
  } else if (explicitModel && explicitModel !== 'Model not recorded') {
    mainDriver = explicitModel;
  }

  const dayKind = detailObj.dayBucket === 'weekend' ? 'weekend day' : 'weekday';
  const ratio = anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : 0;
  const deltaUsd = Math.max(0, anomaly.observedUsd - anomaly.baselineUsd);
  const isRunaway = anomaly.anomalyType === 'hourly_runaway';

  const headline = isRunaway
    ? `${item.scopeName ?? anomaly.scopeId} spent ${fmtMoney(ctx.opsSettings, anomaly.observedUsd)} in one hour`
    : `${item.scopeName ?? anomaly.scopeId} spent ${fmtMoney(ctx.opsSettings, anomaly.observedUsd)} on ${formatDayMonth(anomalyDateKey, ctx.timeZone)}`;

  const facts: InboxFact[] = [
    {
      label: 'Observed',
      value: fmtMoney(ctx.opsSettings, anomaly.observedUsd),
    },
    {
      label: 'Usual baseline',
      value: isRunaway
        ? `${fmtMoney(ctx.opsSettings, anomaly.baselineUsd)} per hour`
        : `${fmtMoney(ctx.opsSettings, anomaly.baselineUsd)} on a normal ${dayKind}`,
    },
    {
      label: 'Difference',
      value:
        ratio >= 1.1
          ? `${ratio.toFixed(1)}× normal (+${fmtMoney(ctx.opsSettings, deltaUsd)})`
          : `+${fmtMoney(ctx.opsSettings, deltaUsd)}`,
    },
    {
      label: 'Main driver',
      value: mainDriver,
    },
    {
      label: 'Severity',
      value: anomaly.severity === 'critical' ? 'High' : 'Medium',
    },
  ];

  const breakdown = anomaly.scopeType === 'user' ? topModels : topPeople.length > 0 ? topPeople : topModels;
  const breakdownTitle =
    anomaly.scopeType === 'user'
      ? 'Spend by model'
      : topPeople.length > 0
        ? 'Main spenders'
        : 'Spend by model';

  return {
    item,
    headline,
    quote: null,
    facts,
    daily,
    dailyTitle: 'Last 14 days',
    breakdown,
    breakdownTitle,
    effects: [],
    effectsTitle: null,
    records: [],
    maxApproveUsd: null,
  };
}

function parseSecurityItemSubId(subId: string): { userEmail: string; findingCode: string } | null {
  const lastColon = subId.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === subId.length - 1) return null;
  const userEmail = subId.slice(0, lastColon).trim().toLowerCase();
  const findingCode = normalizeSecurityFindingCode(subId.slice(lastColon + 1));
  if (!userEmail || !findingCode) return null;
  return { userEmail, findingCode };
}

async function getSecurityItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (!canTriageSecurityFindings(authUser)) return null;
  const parsed = parseSecurityItemSubId(subId);
  if (!parsed) return null;

  const groups = await loadSecurityFindingGroups(services, ctx, authUser, {
    userEmail: parsed.userEmail,
    findingCode: parsed.findingCode,
    includeClosed: false,
  });
  const group = groups[0];
  if (!group || group.openRecords.length === 0) return null;
  await hydrateUsersIntoContext(services, ctx, { emails: [group.userEmail] });

  const item = buildSecurityItem(ctx, group);
  const desc = describeSecurityFinding(group.findingCode);
  const user = ctx.userByEmail.get(group.userEmail);
  const personName = user?.displayName ?? deriveNameFromEmail(group.userEmail);

  const modelDisplayNames = Array.from(
    new Set(
      group.openRecords
        .map((r) => resolveModelDisplayName(r.servedModel, ctx.modelById))
        .filter((m) => m !== 'Model not recorded'),
    ),
  );

  const facts: InboxFact[] = [
    { label: 'Person', value: `${personName} (${group.userEmail})` },
    { label: 'Occurrences (last 7 days)', value: String(group.openRecords.length) },
    { label: 'Severity', value: group.hasBlocked ? 'High' : desc.severity },
    { label: 'What happened', value: desc.explanation },
    {
      label: 'Models',
      value: modelDisplayNames.length > 0 ? modelDisplayNames.join(', ') : 'Model not recorded',
    },
  ];

  // Strictly metadata-only records: timestamp, person, finding label, model display name.
  // ZERO prompt or answer text.
  const records: InboxRecord[] = group.openRecords
    .slice(0, MAX_DETAIL_RECORDS)
    .map((r) => ({
      at: r.eventTs,
      who: personName,
      what: `${desc.shortLabel} (${r.modelArmorVerdict === 'BLOCKED' ? 'blocked' : 'masked'})`,
      where: resolveModelDisplayName(r.servedModel, ctx.modelById),
    }));

  return {
    item,
    headline: item.title,
    quote: null,
    facts,
    daily: [],
    dailyTitle: null,
    breakdown: [],
    breakdownTitle: null,
    effects: [],
    effectsTitle: null,
    records,
    maxApproveUsd: null,
  };
}

async function getAccessItemDetail(
  services: AppServices,
  ctx: InboxSharedContext,
  subId: string,
  authUser?: User,
): Promise<InboxItemDetail | null> {
  if (subId.startsWith('review:')) {
    const canActOnReviews =
      !authUser || authUser.role === 'org_admin' || authUser.role === 'bu_admin';
    if (!canActOnReviews) return null;
    const reviewId = subId.slice('review:'.length);
    const reviews = await services.repo.listOpenAccessReviewsForInbox(
      authUser?.role === 'bu_admin' ? authUser.buId : undefined,
    );
    const summary = reviews.find((r) => r.reviewId === reviewId);
    if (!summary) return null;

    const item = buildAccessReviewItem(ctx, summary);
    const full = await services.repo.getAccessReviewWithItems(reviewId);
    const pendingItems = (full?.items ?? [])
      .filter((i) => i.decision === 'pending')
      .filter((i) => authUser?.role !== 'bu_admin' || i.buId === authUser.buId);

    const total = summary.totalItems ?? pendingItems.length;
    const pending = summary.pendingItems ?? pendingItems.length;
    const decided = Math.max(0, total - pending);

    const facts: InboxFact[] = [
      { label: 'Review', value: summary.name },
      { label: 'Period', value: summary.quarterLabel },
      {
        label: 'Due date',
        value: summary.dueDate ? formatDayMonth(summary.dueDate, ctx.timeZone) : 'No due date set',
      },
      { label: 'Progress', value: `${decided} of ${total} people reviewed` },
      { label: 'Remaining', value: `${pending} ${pending === 1 ? 'person' : 'people'} left` },
    ];

    const records: InboxRecord[] = pendingItems.slice(0, MAX_DETAIL_RECORDS).map((i) => ({
      at: i.createdAt,
      who: i.displayName,
      what: ROLE_DISPLAY_NAMES[i.currentRole] ?? i.currentRole,
      where: i.userEmail,
    }));

    return {
      item,
      headline: item.title,
      quote: null,
      facts,
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records,
      maxApproveUsd: null,
    };
  }

  if (!isEffectiveAdmin(authUser)) return null;

  if (subId === 'conflicts') {
    const conflicts = await services.repo.listIdentityConflictUsers();
    if (conflicts.length === 0) return null;
    const item = buildGroupedIdentityConflictsItem(conflicts);
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'People affected', value: String(conflicts.length) },
        {
          label: 'What to do',
          value: 'Open sign-in settings to choose which directory source wins for each person.',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: conflicts.slice(0, MAX_DETAIL_RECORDS).map((u) => ({
        at: u.updatedAt,
        who: u.displayName,
        what: u.identityConflictDetail?.trim() || 'Sign-in conflict',
        where: u.email,
      })),
      maxApproveUsd: null,
    };
  }

  if (subId.startsWith('conflict:')) {
    const userId = subId.slice('conflict:'.length);
    const user = await services.repo.getUser(userId);
    if (!user || !user.identityConflict) return null;
    const item = buildSingleIdentityConflictItem(user);
    const teamName = ctx.teamById.get(user.teamId)?.name ?? 'No team assigned';
    const buName = ctx.buById.get(user.buId)?.name ?? 'No unit assigned';
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Person', value: `${user.displayName} (${user.email})` },
        { label: 'Current placement', value: `${teamName} · ${buName}` },
        {
          label: 'Conflict detail',
          value:
            user.identityConflictDetail?.trim() ||
            'Two sign-in sources disagree about this person’s team or role.',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
    };
  }

  if (subId.startsWith('idp:')) {
    const sourceId = subId.slice('idp:'.length);
    const source = await services.repo.getIdpSource(sourceId);
    if (!source || !isIdpSourceSyncFailed(source)) return null;
    const item = buildFailedIdpSourceItem(source);
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Sign-in source', value: source.name },
        {
          label: 'Last check',
          value: source.lastLiveTestAt
            ? formatDateTimeShort(source.lastLiveTestAt, ctx.timeZone)
            : source.lastSyncAt
              ? formatDateTimeShort(source.lastSyncAt, ctx.timeZone)
              : 'Not recorded',
        },
        { label: 'What happened', value: item.detail },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
    };
  }

  if (subId.startsWith('credential:')) {
    const credentialId = subId.slice('credential:'.length);
    const cred = await services.repo.getProviderCredential(credentialId);
    if (!cred || filterExpiringCredentials([cred], ctx.now.getTime()).length === 0) {
      return null;
    }
    const item = buildExpiringCredentialItem(ctx, cred);
    const boundModels = await services.repo.listModelsByCredential(cred.credentialId);
    const expMs = Date.parse(cred.expiresAt!);
    const expired = expMs <= ctx.now.getTime();
    const daysLeft = expired ? 0 : Math.max(1, Math.ceil((expMs - ctx.now.getTime()) / DAY_MS));
    return {
      item,
      headline: item.title,
      quote: null,
      facts: [
        { label: 'Provider key', value: cred.name },
        { label: 'Provider', value: PROVIDER_DISPLAY_NAMES[cred.provider] ?? cred.provider },
        { label: 'Expires', value: formatDayMonth(cred.expiresAt!, ctx.timeZone) },
        {
          label: 'Status',
          value: expired
            ? 'Expired'
            : daysLeft === 1
              ? 'Expires tomorrow'
              : `Expires in ${daysLeft} days`,
        },
        {
          label: 'Models using this key',
          value:
            boundModels.length > 0
              ? boundModels.map((m) => m.displayName).join(', ')
              : 'None assigned yet',
        },
      ],
      daily: [],
      dailyTitle: null,
      breakdown: [],
      breakdownTitle: null,
      effects: [],
      effectsTitle: null,
      records: [],
      maxApproveUsd: null,
    };
  }

  return null;
}

export async function getInboxItemDetail(
  services: AppServices,
  id: string,
  options: { authUser?: User; now?: Date } = {},
): Promise<InboxItemDetail | null> {
  const trimmed = id.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return null;
  const prefix = trimmed.slice(0, colonIdx);
  const subId = trimmed.slice(colonIdx + 1);
  if (!subId) return null;

  const ctx = await loadSharedContext(services, options.now ?? new Date());
  switch (prefix) {
    case 'request':
      return getRequestItemDetail(services, ctx, subId, options.authUser);
    case 'budget':
      return getBudgetItemDetail(services, ctx, subId, options.authUser);
    case 'spend':
      return getSpendItemDetail(services, ctx, subId, options.authUser);
    case 'security':
      return getSecurityItemDetail(services, ctx, subId, options.authUser);
    case 'access':
      return getAccessItemDetail(services, ctx, subId, options.authUser);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Public API: Close Inbox Item (budget, spend, security — idempotent)
// ---------------------------------------------------------------------------

export async function closeInboxItem(
  services: AppServices,
  id: string,
  options: InboxCloseOptions,
): Promise<InboxCloseResult> {
  const trimmed = id.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) {
    throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
  }
  const prefix = trimmed.slice(0, colonIdx);
  const subId = trimmed.slice(colonIdx + 1);
  if (!subId) {
    throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
  }

  if (prefix === 'request') {
    throw new InboxHttpError(
      400,
      'USE_TOPUP_DECIDE',
      'Use the budget request decision endpoint to approve or decline requests.',
    );
  }
  if (prefix === 'access') {
    throw new InboxHttpError(
      400,
      'NOT_CLOSABLE_IN_INBOX',
      'Access items are completed on their own page.',
    );
  }

  const ctx = await loadSharedContext(services, options.now ?? new Date());
  const note = options.note?.trim() || null;

  if (prefix === 'budget') {
    if (!canAcknowledgeBudgetAlerts(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot acknowledge budget alerts.',
      );
    }

    const [merged, pendingUserIds] = await Promise.all([
      fetchMergedMonthAlerts(services, ctx, options.authUser),
      listPendingUserRequestIds(services),
    ]);

    let matchingAll: BudgetAlertEvent[] = [];
    let matchingOpen: BudgetAlertEvent[] = [];
    let auditBuId: string | null =
      options.authUser?.role === 'bu_admin' ? options.authUser.buId : null;
    let summaryTarget = trimmed;

    if (subId === 'people') {
      const isEligibleUserAlert = (a: BudgetAlertEvent): boolean => {
        if (policyScopeFromEnforcement(a.scopeType) !== 'user') return false;
        const resolved = resolveUserForAlert(ctx, a);
        const uid = resolved?.userId ?? a.scopeId;
        return !pendingUserIds.has(uid) && !pendingUserIds.has(a.scopeId);
      };
      matchingAll = merged.all.filter(isEligibleUserAlert);
      matchingOpen = merged.open.filter(isEligibleUserAlert);
      summaryTarget = 'grouped personal budget alerts';
    } else {
      const idx = subId.indexOf(':');
      if (idx <= 0) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }
      const scopeType = subId.slice(0, idx) as ScopeType;
      const scopeId = subId.slice(idx + 1);
      if (!['org', 'bu', 'team', 'user'].includes(scopeType) || !scopeId) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }
      if (!isScopeVisibleToUser(ctx, scopeType, scopeId, options.authUser)) {
        throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
      }

      const matchesTarget = (a: BudgetAlertEvent): boolean => {
        const aScope = policyScopeFromEnforcement(a.scopeType);
        if (aScope !== scopeType) return false;
        if (scopeType === 'user') {
          const resolved = resolveUserForAlert(ctx, a);
          return a.scopeId === scopeId || resolved?.userId === scopeId;
        }
        return a.scopeId === scopeId;
      };
      matchingAll = merged.all.filter(matchesTarget);
      matchingOpen = merged.open.filter(matchesTarget);
      if (scopeType === 'bu') auditBuId = scopeId;
      else if (scopeType === 'team') auditBuId = ctx.teamBuById.get(scopeId) ?? auditBuId;
      else if (scopeType === 'user') auditBuId = ctx.userById.get(scopeId)?.buId ?? auditBuId;
      summaryTarget = resolveScopeDisplayName(ctx, scopeType, scopeId);
    }

    if (matchingAll.length === 0) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Budget alert item not found');
    }

    const openIds = Array.from(new Set(matchingOpen.map((a) => a.alertId)));
    if (openIds.length === 0) {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const redisIdsToAck = openIds.filter((alertId) => merged.redisAlertIds.has(alertId));
    await Promise.all([
      services.repo.acknowledgeBudgetAlertsByIds(openIds),
      Promise.all(redisIdsToAck.map((alertId) => services.budgetEngine.acknowledgeRedisAlert(alertId))),
    ]);

    return {
      response: { ok: true, id: trimmed, closed: openIds.length },
      audit: {
        targetType: 'budget_alert_group',
        targetId: trimmed,
        buId: auditBuId,
        summary: `Acknowledged ${openIds.length} budget alert${openIds.length === 1 ? '' : 's'} for ${summaryTarget}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          note,
          closed: openIds.length,
          alertIds: openIds,
        },
      },
    };
  }

  if (prefix === 'spend') {
    if (!canResolveSpendAnomalies(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot resolve spend anomalies.',
      );
    }

    const allAnomalies = await services.repo.listFinOpsAnomalies({ limit: 5_000 });
    const anomaly = allAnomalies.find((a) => a.anomalyId === subId);
    if (anomaly?.scopeType === 'user') {
      await hydrateUsersIntoContext(services, ctx, { userIds: [anomaly.scopeId] });
    }
    if (!anomaly || !isScopeVisibleToUser(ctx, anomaly.scopeType, anomaly.scopeId, options.authUser)) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Spend item not found');
    }

    if (anomaly.status !== 'open') {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const nextStatus = options.action === 'acknowledge' ? 'acked' : 'resolved';
    await services.repo.updateFinOpsAnomalyStatus(
      anomaly.anomalyId,
      nextStatus,
      options.actorEmail,
    );

    const auditBuId =
      anomaly.scopeType === 'bu'
        ? anomaly.scopeId
        : anomaly.scopeType === 'team'
          ? (ctx.teamBuById.get(anomaly.scopeId) ?? null)
          : anomaly.scopeType === 'user'
            ? (ctx.userById.get(anomaly.scopeId)?.buId ?? null)
            : null;

    return {
      response: { ok: true, id: trimmed, closed: 1 },
      audit: {
        targetType: 'finops_anomaly',
        targetId: anomaly.anomalyId,
        buId: auditBuId,
        summary: `Marked unusual spend for ${anomaly.scopeName || anomaly.scopeId} as ${nextStatus}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          previousStatus: anomaly.status,
          status: nextStatus,
          note,
          closed: 1,
        },
      },
    };
  }

  if (prefix === 'security') {
    if (!canTriageSecurityFindings(options.authUser)) {
      throw new InboxHttpError(
        403,
        'FORBIDDEN_ROLE',
        'Your role cannot resolve security findings.',
      );
    }

    const parsed = parseSecurityItemSubId(subId);
    if (!parsed) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Security finding group not found');
    }

    const groups = await loadSecurityFindingGroups(services, ctx, options.authUser, {
      userEmail: parsed.userEmail,
      findingCode: parsed.findingCode,
      includeClosed: true,
    });
    const group = groups[0];
    if (!group || group.allAuditIds.length === 0) {
      throw new InboxHttpError(404, 'NOT_FOUND', 'Security finding group not found');
    }

    const openAuditIds = Array.from(new Set(group.openRecords.map((r) => r.auditId)));
    if (openAuditIds.length === 0) {
      return { response: { ok: true, id: trimmed, closed: 0 } };
    }

    const resolutionNote =
      note ?? (options.action === 'acknowledge' ? 'Acknowledged from Inbox' : 'Resolved from Inbox');
    const BATCH_SIZE = 15;
    for (let i = 0; i < openAuditIds.length; i += BATCH_SIZE) {
      const batch = openAuditIds.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map((auditId) =>
          services.repo.upsertSocTriage(auditId, {
            triageStatus: 'resolved',
            resolutionNote,
            updatedBy: options.actorEmail,
          }),
        ),
      );
    }

    const desc = describeSecurityFinding(group.findingCode);
    return {
      response: { ok: true, id: trimmed, closed: openAuditIds.length },
      audit: {
        targetType: 'soc_audit_group',
        targetId: trimmed,
        buId: group.buId || null,
        summary: `Resolved ${openAuditIds.length} ${desc.shortLabel.toLowerCase()} finding${openAuditIds.length === 1 ? '' : 's'} for ${group.userEmail}${note ? ` (${note})` : ''}`,
        after: {
          inboxItemId: trimmed,
          action: options.action,
          note,
          closed: openAuditIds.length,
          auditIds: openAuditIds,
        },
      },
    };
  }

  throw new InboxHttpError(404, 'NOT_FOUND', 'Inbox item not found');
}
