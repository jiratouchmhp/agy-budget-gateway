import crypto from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateTopUpInputSchema,
  DecideTopUpInputSchema,
  EmergencyTopUpInputSchema,
  TopUpsQuerySchema,
  addDaysToDateKey,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  formatDisplayCurrency,
  getBillingMonthBounds,
  microUsdToUsd,
  type BudgetPolicy,
  type OpsSettings,
  type ScopeType,
  type TopUpRequest,
  type TopUpTargetPeriod,
  type User,
  type UserRole,
} from '@agy/shared';
import { dispatchAlert, getEmailTransport, type AlertSeverity } from '../services/alertDispatcher.js';
import {
  computeDailyActiveTopup,
  computeDailyTopUpExpiresAt,
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthKey,
  getMonthStartIsoInTz,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  getAuthenticatedUser,
  isCohortExpired,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  syncUserKeyLimitsToLiteLlm,
  type AppServices,
} from './context.js';

const STARTER_PLACEHOLDER_MANAGER_EMAIL = 'admin@example.com';
const MAX_EXPLICIT_TOPUP_EXPIRY_DAYS = 366;
const MAX_MONTHLY_CEILING_USD = 500_000;
const DAY_MS = 86_400_000;

const TopUpExpiresAtExtensionSchema = z.object({
  expiresAt: z
    .union([z.literal(''), z.null(), z.string().trim().min(1).max(64)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

const StrictIsoDatetimeSchema = z.iso.datetime({ offset: true });

const APPROVER_ROLE_ORDER: Readonly<Record<UserRole, number>> = {
  team_manager: 0,
  bu_admin: 1,
  org_admin: 2,
  finops_viewer: 9,
  security_auditor: 9,
  developer: 9,
};

function mergeUniqueEmailRecipients(
  ...groups: ReadonlyArray<readonly (string | null | undefined)[] | null | undefined>
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(trimmed);
    }
  }
  return merged;
}

export function formatJoinedTopUpResponse(
  joinedReq: TopUpRequest,
  viewerUserId: string,
  allowFullDetails = false,
): Record<string, unknown> {
  const requesterCount = Math.max(1, joinedReq.requesterCount ?? 1);
  if (allowFullDetails || joinedReq.requesterUserId === viewerUserId) {
    return {
      ...joinedReq,
      joined: true,
      requesterCount,
      message: 'Added your name to the open request.',
    };
  }
  return {
    requestId: joinedReq.requestId,
    scopeType: joinedReq.scopeType,
    scopeId: joinedReq.scopeId,
    scopeName: joinedReq.scopeName,
    status: joinedReq.status,
    requestedUsd: joinedReq.requestedUsd,
    durationDays: joinedReq.durationDays,
    targetPeriod: joinedReq.targetPeriod ?? (joinedReq.scopeType === 'user' ? 'daily' : 'monthly'),
    createdAt: joinedReq.createdAt,
    expiresAt: joinedReq.expiresAt ?? null,
    escalationStage: joinedReq.escalationStage ?? 0,
    joined: true,
    requesterCount,
    message: 'Added your name to the open request.',
  };
}

function countLocalCalendarDaysSpanned(start: Date, endIso: string, tz: string): number {
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(endMs) || endMs <= start.getTime()) return 1;
  // Treat an exact local midnight boundary as exclusive of the following day.
  const lastActive = new Date(Math.max(start.getTime(), endMs - 1));
  const startKey = getDateKeyInTz(start, tz);
  const endKey = getDateKeyInTz(lastActive, tz);
  if (endKey <= startKey) return 1;
  const startUtc = Date.parse(`${startKey}T00:00:00Z`);
  const endUtc = Date.parse(`${endKey}T00:00:00Z`);
  return Math.max(1, Math.round((endUtc - startUtc) / DAY_MS) + 1);
}

/**
 * Computes the total exposure USD used when comparing a user top-up against `topupAutoApproveMaxUsd`.
 * A monthly top-up or a user with a monthly ceiling adds `amountUsd` once to the monthly cap.
 * A daily top-up for a user without a monthly ceiling grants `amountUsd` on each day.
 */
export function computeAutoApproveTotalUsd(
  amountUsd: number,
  durationDays: number,
  policy: Pick<BudgetPolicy, 'monthlyUncapped'>,
  targetPeriod: TopUpTargetPeriod = 'daily',
): number {
  const hasMonthlyCap = !Boolean(policy.monthlyUncapped);
  if (targetPeriod === 'monthly' || hasMonthlyCap) {
    return Number(amountUsd.toFixed(4));
  }
  return Number((amountUsd * Math.max(1, durationDays)).toFixed(4));
}

/**
 * Returns the UTC ISO timestamp for the end of the active billing month (start of the next cycle)
 * in the organization's reset timezone and billing cycle start day, using `getPeriodKeys`.
 */
export function computeEndOfBillingMonthIso(
  now: Date,
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  const { monthKey } = getPeriodKeys(now, safeTz, startDay);
  const { nextStartDate } = getBillingMonthBounds(monthKey, startDay);
  const nextStartIso = getLocalMidnightIsoInTz(nextStartDate, safeTz);
  const nextStartMs = Date.parse(nextStartIso);
  if (Number.isFinite(nextStartMs) && nextStartMs > now.getTime()) {
    return nextStartIso;
  }
  return new Date(now.getTime() + DAY_MS).toISOString();
}

function clampTopUpDurationDays(nowMs: number, expiresAtMs: number): number {
  return Math.max(1, Math.min(31, Math.ceil((expiresAtMs - nowMs) / DAY_MS)));
}

function resolveExplicitExpiresAtIso(
  raw: string | null | undefined,
  now: Date,
  tz: string,
): { iso: string | null; error?: string } {
  if (!raw) return { iso: null };
  let iso: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() !== m - 1 ||
      probe.getUTCDate() !== d
    ) {
      return { iso: null, error: 'expiresAt must be a valid YYYY-MM-DD date or ISO-8601 datetime' };
    }
    iso = getLocalMidnightIsoInTz(addDaysToDateKey(raw, 1), tz);
  } else {
    if (!StrictIsoDatetimeSchema.safeParse(raw).success) {
      return {
        iso: null,
        error: 'expiresAt must be a valid YYYY-MM-DD date or ISO-8601 datetime with timezone offset',
      };
    }
    iso = new Date(Date.parse(raw)).toISOString();
  }
  const expMs = Date.parse(iso);
  if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
    return { iso: null, error: 'expiresAt must be in the future' };
  }
  if (expMs - now.getTime() > MAX_EXPLICIT_TOPUP_EXPIRY_DAYS * DAY_MS) {
    return {
      iso: null,
      error: `expiresAt cannot be more than ${MAX_EXPLICIT_TOPUP_EXPIRY_DAYS} days in the future`,
    };
  }
  return { iso };
}

function buildNewLimitLabel(
  scopeType: ScopeType,
  policy: BudgetPolicy | null | undefined,
  targetPeriod: TopUpTargetPeriod | undefined,
  now: Date,
  monthlyCeilingChange?: { previousMonthlyUsdLimit: number; newMonthlyUsdLimit: number } | null,
): string | null {
  if (!policy) return null;
  const parts: string[] = [];
  if (
    scopeType === 'user' &&
    (targetPeriod ?? 'daily') === 'daily' &&
    policy.dailyUsdLimit !== null &&
    policy.dailyUsdLimit !== undefined &&
    Number.isFinite(policy.dailyUsdLimit)
  ) {
    const activeDaily = computeDailyActiveTopup(policy, now.getTime()).sumUsd;
    parts.push(`New daily limit: $${(policy.dailyUsdLimit + activeDaily).toFixed(2)}/day`);
  }
  if (!policy.monthlyUncapped) {
    const effMonthly = computeEffectiveLimitUsd(policy, now);
    if (monthlyCeilingChange) {
      parts.push(
        `New monthly ceiling: $${monthlyCeilingChange.newMonthlyUsdLimit.toFixed(2)} (raised from $${monthlyCeilingChange.previousMonthlyUsdLimit.toFixed(2)}; $${effMonthly.toFixed(2)} effective with active top-up)`,
      );
    } else {
      parts.push(`New monthly limit: $${effMonthly.toFixed(2)}`);
    }
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/**
 * Checks whether `user` belongs to `teamId` via either primary placement (`user.teamId`)
 * or an active secondary/project team membership.
 */
export async function isUserMemberOfTeam(
  services: Pick<AppServices, 'repo'>,
  user: Pick<User, 'userId' | 'teamId'>,
  teamId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!teamId) return false;
  if (typeof services.repo.isUserMemberOfTeam === 'function') {
    return services.repo.isUserMemberOfTeam(user.userId, teamId, new Date(nowMs)).catch(() => false);
  }
  const isTeamEligible = async (): Promise<boolean> => {
    if (typeof services.repo.getTeam !== 'function') return true;
    const team = await services.repo.getTeam(teamId).catch(() => null);
    return Boolean(team && team.active && !isCohortExpired(team.expiresAt, nowMs));
  };
  if (user.teamId === teamId) {
    return isTeamEligible();
  }
  if (typeof services.repo.listUserMemberships !== 'function') return false;
  const memberships = await services.repo.listUserMemberships(user.userId).catch(() => []);
  if (!memberships.some((m) => m.teamId === teamId)) return false;
  return isTeamEligible();
}

type TopUpApproversByStage = {
  stage0: string[];
  stage1: string[];
  stage2: string[];
};

async function collectEligibleTopUpApproversByStage(
  services: Pick<AppServices, 'repo'>,
  request: Pick<TopUpRequest, 'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'>,
  opsSettings: TopUpThresholds,
): Promise<TopUpApproversByStage> {
  const targetUser =
    request.scopeType === 'user'
      ? await services.repo.getUser(request.scopeId).catch(() => null)
      : null;
  const targetTeamId =
    request.scopeType === 'team' ? request.scopeId : (targetUser?.teamId ?? null);
  const [targetTeam, facets] = await Promise.all([
    targetTeamId ? services.repo.getTeam(targetTeamId).catch(() => null) : Promise.resolve(null),
    services.repo.getUserDirectoryFacetSummary(),
  ]);

  const includeTeamManagers =
    request.scopeType === 'user' &&
    findTopUpLimitError('team_manager', request.requestedUsd, opsSettings) === null;
  const includeBuAdmins =
    includeTeamManagers ||
    ((request.scopeType === 'user' || request.scopeType === 'team') &&
      findTopUpLimitError('bu_admin', request.requestedUsd, opsSettings) === null);
  const neededRoles = new Set<UserRole>(['org_admin']);
  if (includeBuAdmins) neededRoles.add('bu_admin');
  if (includeTeamManagers) neededRoles.add('team_manager');

  // `listUsers({ sortBy: 'role_asc' })` places org_admin, bu_admin, and team_manager ahead of
  // viewer/auditor/developer rows, so bounding by the facet totals + 1 sentinel avoids fetching
  // all active developers while falling back only if a concurrent promotion fills the sentinel.
  const approverBound =
    (facets.byRole.org_admin ?? 0) +
    (includeBuAdmins ? (facets.byRole.bu_admin ?? 0) : 0) +
    (includeTeamManagers ? (facets.byRole.team_manager ?? 0) : 0);

  let activeUsers: User[] = [];
  if (approverBound > 0) {
    const probeLimit = approverBound + 1;
    activeUsers = await services.repo.listUsers({
      status: 'active',
      sortBy: 'role_asc',
      limit: probeLimit,
    });
    const last = activeUsers[activeUsers.length - 1];
    if (activeUsers.length === probeLimit && last && neededRoles.has(last.role)) {
      activeUsers = await services.repo.listUsers({
        status: 'active',
        sortBy: 'role_asc',
      });
    }
  }

  const userById = new Map<string, Pick<User, 'userId' | 'buId' | 'teamId'>>();
  if (targetUser) userById.set(targetUser.userId, targetUser);
  const teamBuById = new Map<string, string>();
  if (targetTeam) teamBuById.set(targetTeam.teamId, targetTeam.buId);

  const candidates = activeUsers
    .filter((u) => neededRoles.has(u.role))
    .sort((a, b) => {
      const diff = APPROVER_ROLE_ORDER[a.role] - APPROVER_ROLE_ORDER[b.role];
      return diff !== 0 ? diff : a.email.localeCompare(b.email);
    });

  const stage0: string[] = [];
  const stage1: string[] = [];
  const stage2: string[] = [];
  const pendingReq = { ...request, status: 'pending' as const };
  for (const candidate of candidates) {
    const evalRes = evaluateTopUpCanDecide(pendingReq, {
      authUser: candidate,
      opsSettings,
      userById,
      teamBuById,
    });
    if (evalRes.allowed && !evalRes.selfAdminOverride) {
      if (candidate.role === 'team_manager') stage0.push(candidate.email);
      else if (candidate.role === 'bu_admin') stage1.push(candidate.email);
      else if (candidate.role === 'org_admin') stage2.push(candidate.email);
    }
  }

  if (includeTeamManagers) {
    const hasActiveTeamManager = targetTeam
      ? candidates.some((u) => u.role === 'team_manager' && u.teamId === targetTeam.teamId)
      : false;
    const fallbackEmail = targetTeam?.managerEmail?.trim() || '';
    if (
      targetTeam &&
      !hasActiveTeamManager &&
      fallbackEmail.includes('@') &&
      fallbackEmail.toLowerCase() !== STARTER_PLACEHOLDER_MANAGER_EMAIL
    ) {
      const knownUser = await services.repo.getUserByEmail(fallbackEmail).catch(() => null);
      const blockedByUserState =
        knownUser !== null &&
        (knownUser.status !== 'active' ||
          knownUser.userId === request.requesterUserId ||
          knownUser.userId === request.scopeId);
      if (!blockedByUserState) {
        stage0.unshift(fallbackEmail);
      }
    }
  }

  return {
    stage0: mergeUniqueEmailRecipients(stage0),
    stage1: mergeUniqueEmailRecipients(stage1),
    stage2: mergeUniqueEmailRecipients(stage2),
  };
}

/**
 * Resolves the email addresses of every active user who can decide a pending top-up request,
 * reusing `evaluateTopUpCanDecide`. Prefers active users with `team_manager`, `bu_admin`, or
 * `org_admin` roles, and only falls back to `team.managerEmail` on personal requests when no
 * active `team_manager` exists for that team (skipping the starter placeholder address).
 */
export async function resolveTopUpApproverEmails(
  services: Pick<AppServices, 'repo'>,
  request: Pick<TopUpRequest, 'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'>,
  opsSettings: TopUpThresholds,
): Promise<string[]> {
  const byStage = await collectEligibleTopUpApproversByStage(services, request, opsSettings);
  return mergeUniqueEmailRecipients(byStage.stage0, byStage.stage1, byStage.stage2);
}

/** Resolves eligible approver email addresses for a single escalation tier (0 = manager, 1 = unit, 2 = org). */
export async function resolveTopUpApproverEmailsForStage(
  services: Pick<AppServices, 'repo'>,
  request: Pick<TopUpRequest, 'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'>,
  opsSettings: TopUpThresholds,
  stage: 0 | 1 | 2,
): Promise<string[]> {
  const byStage = await collectEligibleTopUpApproversByStage(services, request, opsSettings);
  if (stage === 0) return byStage.stage0;
  if (stage === 1) return byStage.stage1;
  return byStage.stage2;
}

/**
 * Picks the nearest approver tier that has at least one eligible recipient:
 * - `user`: team manager (0) -> unit admin (1) -> org admin (2)
 * - `team`: unit admin (1) -> org admin (2)
 * - `bu`: org admin (2)
 */
export async function resolveNearestTopUpApproverStage(
  services: Pick<AppServices, 'repo'>,
  request: Pick<TopUpRequest, 'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'>,
  opsSettings: TopUpThresholds,
): Promise<{ stage: 0 | 1 | 2; emails: string[] }> {
  const byStage = await collectEligibleTopUpApproversByStage(services, request, opsSettings);
  if (request.scopeType === 'user') {
    if (byStage.stage0.length > 0) return { stage: 0, emails: byStage.stage0 };
    if (byStage.stage1.length > 0) return { stage: 1, emails: byStage.stage1 };
    return { stage: 2, emails: byStage.stage2 };
  }
  if (request.scopeType === 'team') {
    if (byStage.stage1.length > 0) return { stage: 1, emails: byStage.stage1 };
    return { stage: 2, emails: byStage.stage2 };
  }
  return { stage: 2, emails: byStage.stage2 };
}

async function resolveTopUpScopeOrgContext(
  services: Pick<AppServices, 'repo'>,
  scopeType: ScopeType,
  scopeId: string,
): Promise<{ teamName: string | null; buName: string | null }> {
  if (scopeType === 'user') {
    const user = await services.repo.getUser(scopeId).catch(() => null);
    if (!user) return { teamName: null, buName: null };
    const [team, bu] = await Promise.all([
      services.repo.getTeam(user.teamId).catch(() => null),
      services.repo.getBusinessUnit(user.buId).catch(() => null),
    ]);
    return { teamName: team?.name ?? null, buName: bu?.name ?? null };
  }
  if (scopeType === 'team') {
    const team = await services.repo.getTeam(scopeId).catch(() => null);
    if (!team) return { teamName: null, buName: null };
    const bu = await services.repo.getBusinessUnit(team.buId).catch(() => null);
    return { teamName: team.name, buName: bu?.name ?? null };
  }
  if (scopeType === 'bu') {
    const bu = await services.repo.getBusinessUnit(scopeId).catch(() => null);
    return { teamName: null, buName: bu?.name ?? null };
  }
  return { teamName: null, buName: null };
}

export interface TopUpWebhookNotificationParams {
  services: AppServices;
  log: FastifyBaseLogger;
  event: 'created' | 'approved' | 'rejected' | 'emergency' | 'auto_approved' | 'revoked';
  scopeLabel: string;
  amountUsd: number;
  /** The amount asked for, when another amount was approved. */
  requestedUsd?: number | null;
  durationDays: number;
  actorLabel: string;
  requesterLabel?: string;
  requesterEmail?: string | null;
  scopeType?: ScopeType;
  scopeId?: string;
  teamName?: string | null;
  buName?: string | null;
  targetPeriod?: TopUpTargetPeriod;
  hasMonthlyCap?: boolean;
  newLimitLabel?: string | null;
  extraEmailRecipients?: readonly string[];
  request?: Pick<
    TopUpRequest,
    | 'status'
    | 'requesterUserId'
    | 'requesterEmail'
    | 'scopeType'
    | 'scopeId'
    | 'requestedUsd'
    | 'targetPeriod'
  > & {
    expiresAt?: string | null;
    createdAt?: string;
  };
  note?: string | null;
  expiresAt?: string | null;
  requestId?: string | null;
}

export async function dispatchTopUpWebhookNotification(
  params: TopUpWebhookNotificationParams,
): Promise<void> {
  const { services, log, event, scopeLabel, amountUsd, durationDays, actorLabel } = params;
  try {
    const opsSettings = await services.repo.getOpsSettings();
    const needsLookup =
      !params.request &&
      Boolean(params.requestId) &&
      (params.extraEmailRecipients === undefined ||
        params.teamName === undefined ||
        params.targetPeriod === undefined ||
        params.requesterEmail === undefined);
    const resolvedRequest =
      params.request ??
      (needsLookup && params.requestId
        ? await services.repo.getTopUpRequest(params.requestId).catch(() => null)
        : null);
    const resolvedScopeType = params.scopeType ?? resolvedRequest?.scopeType;
    const resolvedScopeId = params.scopeId ?? resolvedRequest?.scopeId;
    const resolvedTargetPeriod =
      params.targetPeriod ??
      resolvedRequest?.targetPeriod ??
      (resolvedScopeType === 'user' ? 'daily' : 'monthly');
    const resolvedRequesterEmail = params.requesterEmail ?? resolvedRequest?.requesterEmail ?? null;
    const resolvedExpiresAt = params.expiresAt ?? resolvedRequest?.expiresAt ?? null;

    let teamName = params.teamName ?? null;
    let buName = params.buName ?? null;
    if (params.teamName === undefined && resolvedScopeType && resolvedScopeId) {
      const orgCtx = await resolveTopUpScopeOrgContext(services, resolvedScopeType, resolvedScopeId);
      teamName = orgCtx.teamName;
      buName = params.buName ?? orgCtx.buName;
    }

    let resolvedHasMonthlyCap = params.hasMonthlyCap;
    let newLimitLabel = params.newLimitLabel ?? null;
    if (
      (resolvedHasMonthlyCap === undefined ||
        (params.newLimitLabel === undefined &&
          (event === 'approved' || event === 'auto_approved'))) &&
      resolvedScopeType &&
      resolvedScopeId
    ) {
      const policy = await services.repo
        .getBudgetPolicy(resolvedScopeType, resolvedScopeId)
        .catch(() => null);
      if (policy) {
        if (resolvedHasMonthlyCap === undefined) {
          resolvedHasMonthlyCap = !Boolean(policy.monthlyUncapped);
        }
        if (params.newLimitLabel === undefined && (event === 'approved' || event === 'auto_approved')) {
          newLimitLabel = buildNewLimitLabel(
            resolvedScopeType,
            policy,
            resolvedTargetPeriod,
            new Date(),
          );
        }
      }
    }

    let extraEmails: readonly string[] = params.extraEmailRecipients ?? [];
    if (params.extraEmailRecipients === undefined && resolvedRequest) {
      if (event === 'created') {
        const nearest = await resolveNearestTopUpApproverStage(services, resolvedRequest, opsSettings);
        extraEmails = nearest.emails;
      } else if (
        event === 'approved' ||
        event === 'auto_approved' ||
        event === 'rejected' ||
        event === 'revoked'
      ) {
        extraEmails = resolvedRequesterEmail ? [resolvedRequesterEmail] : [];
      }
    }
    const emailRecipients = mergeUniqueEmailRecipients(
      opsSettings.alertEmailRecipients,
      extraEmails,
      event === 'approved' || event === 'auto_approved' || event === 'rejected' || event === 'revoked'
        ? [resolvedRequesterEmail]
        : [],
    );

    const baseHost = (opsSettings.controlPlaneHost || services.config.controlPlaneHost || '')
      .trim()
      .replace(/\/+$/, '');
    const inboxPath = params.requestId
      ? `/inbox?item=${encodeURIComponent(`request:${params.requestId}`).replace(/%3A/g, ':')}`
      : '/inbox?kind=request';
    const approvalLink = baseHost ? `${baseHost}${inboxPath}` : inboxPath;
    const usdStr = `$${amountUsd.toFixed(2)}`;
    const isPerDay = resolvedScopeType === 'user' && resolvedTargetPeriod === 'daily';
    const parsedExpiresMs = resolvedExpiresAt ? Date.parse(resolvedExpiresAt) : Number.NaN;
    const expiresDateUtc = Number.isFinite(parsedExpiresMs)
      ? new Date(parsedExpiresMs).toISOString().slice(0, 10)
      : null;
    const refCreatedMs =
      event === 'created' &&
      resolvedRequest?.createdAt &&
      Number.isFinite(Date.parse(resolvedRequest.createdAt))
        ? Date.parse(resolvedRequest.createdAt)
        : Date.now();
    const displayDurationDays =
      event === 'created' && Number.isFinite(parsedExpiresMs)
        ? Math.max(1, Math.ceil((parsedExpiresMs - refCreatedMs) / DAY_MS))
        : Math.max(1, durationDays);
    const dayWord = displayDurationDays === 1 ? 'day' : 'days';
    const totalUsd =
      isPerDay && resolvedHasMonthlyCap === false
        ? Number((amountUsd * displayDurationDays).toFixed(4))
        : Number(amountUsd.toFixed(4));
    const amountSummary = isPerDay
      ? resolvedHasMonthlyCap === false
        ? `+${usdStr} per day (${displayDurationDays} ${dayWord}, $${totalUsd.toFixed(2)} total)`
        : `+${usdStr} per day (${displayDurationDays} ${dayWord}, ${usdStr} added to monthly ceiling)`
      : `+${usdStr} (${displayDurationDays}d)`;
    const titleAmount = isPerDay ? `+${usdStr}/day` : `+${usdStr}`;
    const noteText = params.note?.trim() || '';
    const teamUnitParts = [
      teamName ? `Team: ${teamName}` : null,
      buName ? `Unit: ${buName}` : null,
    ].filter((part): part is string => Boolean(part));
    const teamUnitInline = teamUnitParts.length > 0 ? ` (${teamUnitParts.join(', ')})` : '';
    const teamUnitMarkdown =
      (teamName ? `\n\n**Team:** ${teamName}` : '') + (buName ? `\n\n**Unit:** ${buName}` : '');
    const limitInline = newLimitLabel ? `. ${newLimitLabel}` : '';
    const limitMarkdown = newLimitLabel ? `\n\n**Updated limit:** ${newLimitLabel}` : '';

    let slackText: string;
    let teamsTitle: string;
    let teamsSummary: string;
    let teamsColor: string;
    let teamsBody: string;
    let severity: AlertSeverity = 'info';

    if (event === 'created') {
      slackText =
        `Top-Up Approval Requested: ${actorLabel} requested ${amountSummary} for ${scopeLabel}${teamUnitInline}` +
        (expiresDateUtc ? ` (expires ${expiresDateUtc})` : '') +
        `.` +
        (noteText ? ` Justification: "${noteText}".` : '') +
        ` Review: ${approvalLink}`;
      teamsTitle = `Budget Top-Up Approval Needed (${titleAmount})`;
      teamsSummary = `Top-Up Request (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = '2E6FFF';
      teamsBody =
        `**Requester:** ${actorLabel}\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Amount:** ${amountSummary}` +
        (expiresDateUtc ? `\n\n**Expires:** ${expiresDateUtc}` : '') +
        (noteText ? `\n\n**Justification:** ${noteText}` : '') +
        `\n\n[Review & Decide](${approvalLink})`;
    } else if (event === 'approved') {
      const askedFor =
        typeof params.requestedUsd === 'number' ? `$${params.requestedUsd.toFixed(2)}` : null;
      slackText =
        `Top-Up Approved: ${actorLabel} approved ${amountSummary}${askedFor ? ` instead of the ${askedFor} asked for` : ''} for ${scopeLabel}${teamUnitInline}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (resolvedExpiresAt ? `; expires ${resolvedExpiresAt}` : '') +
        limitInline +
        (noteText ? `. Note: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Approved (${titleAmount})`;
      teamsSummary = `Top-Up Approved (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = '1E8E3E';
      teamsBody =
        `**Approver:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Amount:** ${amountSummary}` +
        (askedFor ? `\n\n**Asked for:** +${askedFor}${isPerDay ? '/day' : ''}` : '') +
        limitMarkdown +
        (resolvedExpiresAt ? `\n\n**Expires At:** ${resolvedExpiresAt}` : '') +
        (noteText ? `\n\n**Decision Note:** ${noteText}` : '');
    } else if (event === 'auto_approved') {
      slackText =
        `Top-Up Auto-Approved: policy:auto_approve granted ${amountSummary} for ${scopeLabel}${teamUnitInline}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (resolvedExpiresAt ? `; expires ${resolvedExpiresAt}` : '') +
        limitInline +
        (noteText ? `. Justification: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Auto-Approved (${titleAmount})`;
      teamsSummary = `Top-Up Auto-Approved (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = '1E8E3E';
      teamsBody =
        `**Decision:** policy:auto_approve` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Amount:** ${amountSummary}` +
        limitMarkdown +
        (resolvedExpiresAt ? `\n\n**Expires At:** ${resolvedExpiresAt}` : '') +
        (noteText ? `\n\n**Justification:** ${noteText}` : '');
    } else if (event === 'rejected') {
      severity = 'warning';
      slackText =
        `Top-Up Rejected: ${actorLabel} rejected ${amountSummary} request for ${scopeLabel}${teamUnitInline}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Rejected (${titleAmount})`;
      teamsSummary = `Top-Up Rejected (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = 'D93025';
      teamsBody =
        `**Reviewer:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Requested Amount:** ${amountSummary}` +
        (noteText ? `\n\n**Decision Note:** ${noteText}` : '');
    } else if (event === 'revoked') {
      severity = 'warning';
      slackText =
        `Top-Up Canceled/Revoked: ${actorLabel} canceled or revoked ${amountSummary} top-up for ${scopeLabel}${teamUnitInline}` +
        (params.requesterLabel ? ` (requester: ${params.requesterLabel})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Revoked (${titleAmount})`;
      teamsSummary = `Top-Up Revoked (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = 'D93025';
      teamsBody =
        `**Actor:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Amount:** ${amountSummary}` +
        (noteText ? `\n\n**Reason:** ${noteText}` : '');
    } else {
      severity = 'warning';
      slackText =
        `Emergency Top-Up Applied: ${actorLabel} applied ${amountSummary} emergency boost to ${scopeLabel}${teamUnitInline}` +
        (resolvedExpiresAt ? ` (expires ${resolvedExpiresAt})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Emergency Budget Top-Up Applied (${titleAmount})`;
      teamsSummary = `Emergency Top-Up (${titleAmount}) - ${scopeLabel}${teamName ? ` (${teamName})` : ''}`;
      teamsColor = 'F29900';
      teamsBody =
        `**Operator:** ${actorLabel}\n\n**Scope:** ${scopeLabel}` +
        teamUnitMarkdown +
        `\n\n**Amount:** ${amountSummary}` +
        (resolvedExpiresAt ? `\n\n**Expires At:** ${resolvedExpiresAt}` : '') +
        (noteText ? `\n\n**Reason:** ${noteText}` : '');
    }

    const baseDedupKey = params.requestId ? `topup:${event}:${params.requestId}` : undefined;
    const basePayload = {
      category: 'topup' as const,
      severity,
      title: teamsTitle,
      summary: teamsSummary,
      text: slackText,
      markdownBody: teamsBody,
      themeColor: teamsColor,
      dedupKey: baseDedupKey,
      metadata: {
        event,
        scopeLabel,
        teamName,
        buName,
        amountUsd,
        isPerDay,
        totalUsd,
        ...(typeof params.requestedUsd === 'number'
          ? { requestedUsd: params.requestedUsd }
          : {}),
        durationDays: displayDurationDays,
        actorLabel,
        requesterLabel: params.requesterLabel ?? null,
        newLimitLabel,
        expiresAt: resolvedExpiresAt,
        requestId: params.requestId ?? null,
      },
    };

    const isDecisionEvent =
      event === 'approved' ||
      event === 'auto_approved' ||
      event === 'rejected' ||
      event === 'revoked';
    const trimmedRequesterEmail = resolvedRequesterEmail?.trim() || null;
    const requesterEmailKey = trimmedRequesterEmail?.toLowerCase() ?? null;
    let emailGroups: string[][];
    if (event === 'created') {
      emailGroups = emailRecipients.map((addr) => [addr]);
    } else if (isDecisionEvent && trimmedRequesterEmail) {
      const centralAndExtra = emailRecipients.filter(
        (addr) => addr.toLowerCase() !== requesterEmailKey,
      );
      emailGroups = [
        ...(centralAndExtra.length > 0 ? [centralAndExtra] : []),
        [trimmedRequesterEmail],
      ];
    } else {
      emailGroups = emailRecipients.length > 0 ? [emailRecipients] : [];
    }

    if (emailGroups.length <= 1 || getEmailTransport() === 'none') {
      await dispatchAlert(
        services,
        { ...basePayload, emailRecipients },
        { log, opsSettings },
      );
    } else {
      const [firstGroup, ...restGroups] = emailGroups;
      await Promise.all([
        dispatchAlert(
          services,
          { ...basePayload, emailRecipients: firstGroup },
          { log, opsSettings },
        ),
        ...restGroups.map((group) =>
          dispatchAlert(
            services,
            {
              ...basePayload,
              dedupKey: baseDedupKey
                ? `${baseDedupKey}:email:${crypto
                    .createHash('sha256')
                    .update(group.map((addr) => addr.toLowerCase()).join(','))
                    .digest('hex')
                    .slice(0, 12)}`
                : undefined,
              emailRecipients: group,
            },
            {
              log,
              opsSettings,
              skipChannels: ['slack', 'teams', 'pagerduty'],
            },
          ),
        ),
      ]);
    }
  } catch (err) {
    log.warn(
      {
        event,
        scopeLabel,
        requestId: params.requestId ?? null,
        err: err instanceof Error ? err.message : String(err),
      },
      'Top-up notification failed unexpectedly',
    );
  }
}

export type TopUpCanDecideReason =
  | 'not_pending'
  | 'self_requester'
  | 'own_envelope'
  | 'exceeds_org_admin_threshold'
  | 'exceeds_bu_admin_threshold'
  | 'out_of_scope'
  | 'role_cannot_decide';

export interface TopUpCanDecideContext {
  authUser?: User & { ownerUserId?: string | null };
  /** Optional underlying human owner userId when the caller authenticates via a PAT. */
  ownerUserId?: string | null;
  opsSettings: Pick<
    OpsSettings,
    'topupBuAdminThresholdUsd' | 'topupOrgAdminThresholdUsd' | 'allowOrgAdminSelfApproval'
  >;
  userById?: ReadonlyMap<string, Pick<User, 'userId' | 'buId' | 'teamId'>> | null;
  teamBuById?: ReadonlyMap<string, string> | null;
}

function getActorIdentityIds(
  authUser?: Pick<User, 'userId'> & { ownerUserId?: string | null },
  ownerUserId?: string | null,
): Set<string> {
  const ids = new Set<string>();
  const uid = authUser?.userId?.trim();
  if (uid) ids.add(uid);
  const directOwner = authUser?.ownerUserId?.trim();
  if (directOwner) ids.add(directOwner);
  const ctxOwner = ownerUserId?.trim();
  if (ctxOwner) ids.add(ctxOwner);
  return ids;
}

function resolveActorOwnerUserId(
  authUser: (User & { ownerUserId?: string | null }) | undefined,
  req: { authContext?: { ownerUserId?: string | null } },
): string | null {
  const owner = req.authContext?.ownerUserId?.trim() || authUser?.ownerUserId?.trim() || '';
  return owner || null;
}

function resolveDecisionExpiresAtIso(
  targetReq: Pick<TopUpRequest, 'scopeType' | 'targetPeriod' | 'expiresAt' | 'durationDays'>,
  explicitExpiresAtIso: string | null,
  now: Date,
  resetTz: string,
  billingCycleStartDay: number,
): string {
  const isUserDaily =
    targetReq.scopeType === 'user' && (targetReq.targetPeriod ?? 'daily') === 'daily';
  if (explicitExpiresAtIso) {
    return explicitExpiresAtIso;
  }
  if (targetReq.expiresAt) {
    const existingExpMs = Date.parse(targetReq.expiresAt);
    if (Number.isFinite(existingExpMs) && existingExpMs > now.getTime()) {
      return new Date(existingExpMs).toISOString();
    }
    if (targetReq.scopeType !== 'user') {
      return computeEndOfBillingMonthIso(now, resetTz, billingCycleStartDay);
    }
    if (isUserDaily) {
      return computeDailyTopUpExpiresAt(now, targetReq.durationDays, resetTz);
    }
    return new Date(now.getTime() + targetReq.durationDays * DAY_MS).toISOString();
  }
  if (targetReq.scopeType !== 'user' && targetReq.durationDays <= 0) {
    return computeEndOfBillingMonthIso(now, resetTz, billingCycleStartDay);
  }
  if (isUserDaily) {
    return computeDailyTopUpExpiresAt(now, targetReq.durationDays, resetTz);
  }
  return new Date(now.getTime() + targetReq.durationDays * DAY_MS).toISOString();
}

type TopUpThresholds = TopUpCanDecideContext['opsSettings'];

/**
 * The largest amount this role may grant, or null when there is no limit. The same limit applies
 * to approving a request, to approving another amount, and to emergency budget.
 */
export function getTopUpLimitUsd(role: UserRole, opsSettings: TopUpThresholds): number | null {
  const unitAdminFrom = opsSettings.topupBuAdminThresholdUsd ?? 0;
  const orgAdminFrom = opsSettings.topupOrgAdminThresholdUsd ?? 0;
  const limits =
    role === 'bu_admin'
      ? [orgAdminFrom]
      : role === 'team_manager'
        ? [unitAdminFrom, orgAdminFrom]
        : [];
  const set = limits.filter((usd) => usd > 0);
  return set.length > 0 ? Math.min(...set) : null;
}

/** Why this role may not grant this amount, or null when it may. */
function findTopUpLimitError(
  role: UserRole,
  amountUsd: number,
  opsSettings: TopUpThresholds,
): { error: string; code: string } | null {
  if (role === 'org_admin') return null;
  const unitAdminFrom = opsSettings.topupBuAdminThresholdUsd ?? 0;
  const orgAdminFrom = opsSettings.topupOrgAdminThresholdUsd ?? 0;
  if (orgAdminFrom > 0 && amountUsd > orgAdminFrom) {
    return {
      error: `Top-up amount ($${amountUsd.toFixed(2)}) exceeds the $${orgAdminFrom.toFixed(2)} Org Admin escalation ceiling and requires an organization administrator to approve.`,
      code: 'TOPUP_THRESHOLD_REQUIRES_ORG_ADMIN',
    };
  }
  if (role === 'team_manager' && unitAdminFrom > 0 && amountUsd > unitAdminFrom) {
    return {
      error: `Top-up amount ($${amountUsd.toFixed(2)}) exceeds the $${unitAdminFrom.toFixed(2)} BU Admin escalation ceiling and requires a business unit or organization administrator to approve.`,
      code: 'TOPUP_THRESHOLD_REQUIRES_BU_ADMIN',
    };
  }
  return null;
}

export interface TopUpCanDecideEvaluation {
  allowed: boolean;
  reason: TopUpCanDecideReason | null;
  /** Largest amount this person may approve, or null when there is no limit. */
  maxApproveUsd: number | null;
  /** True when an org_admin is permitted to approve their own request via audited admin override. */
  selfAdminOverride?: boolean;
}

/**
 * Single shared approval eligibility helper used by both `/api/v1/topups` and `/api/v1/inbox`.
 * Enforces Segregation of Duties (strictly for `bu_admin` and `team_manager`; audited self-approval
 * allowed for `org_admin` unless `allowOrgAdminSelfApproval === false`), scope boundaries,
 * and tiered dollar approval ceilings.
 */
export function evaluateTopUpCanDecide(
  request: Pick<
    TopUpRequest,
    'status' | 'requesterUserId' | 'submittedByUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'
  >,
  ctx: TopUpCanDecideContext,
): TopUpCanDecideEvaluation {
  const { authUser, ownerUserId, opsSettings, userById, teamBuById } = ctx;
  const buAdminThreshold = opsSettings.topupBuAdminThresholdUsd ?? 0;
  const orgAdminThreshold = opsSettings.topupOrgAdminThresholdUsd ?? 0;

  const maxApproveUsd = authUser ? getTopUpLimitUsd(authUser.role, opsSettings) : null;

  if (request.status !== 'pending') {
    return { allowed: false, reason: 'not_pending', maxApproveUsd, selfAdminOverride: false };
  }
  if (!authUser) {
    return { allowed: true, reason: null, maxApproveUsd: null, selfAdminOverride: false }; // dev_open
  }
  const actorIds = getActorIdentityIds(authUser, ownerUserId);
  const isSelfRequester =
    Boolean(request.requesterUserId && actorIds.has(request.requesterUserId)) ||
    Boolean(request.submittedByUserId && actorIds.has(request.submittedByUserId)) ||
    (request.scopeType === 'user' && actorIds.has(request.scopeId));
  if (authUser.role === 'org_admin') {
    if (isSelfRequester) {
      if (opsSettings.allowOrgAdminSelfApproval !== false) {
        return {
          allowed: true,
          reason: null,
          maxApproveUsd: null,
          selfAdminOverride: true,
        };
      }
      return {
        allowed: false,
        reason: 'self_requester',
        maxApproveUsd: null,
        selfAdminOverride: false,
      };
    }
    return { allowed: true, reason: null, maxApproveUsd: null, selfAdminOverride: false };
  }
  if (isSelfRequester) {
    return { allowed: false, reason: 'self_requester', maxApproveUsd, selfAdminOverride: false };
  }
  if (authUser.role !== 'bu_admin' && authUser.role !== 'team_manager') {
    return { allowed: false, reason: 'role_cannot_decide', maxApproveUsd: null, selfAdminOverride: false };
  }
  if (orgAdminThreshold > 0 && request.requestedUsd > orgAdminThreshold) {
    return { allowed: false, reason: 'exceeds_org_admin_threshold', maxApproveUsd };
  }
  if (authUser.role === 'bu_admin') {
    if (request.scopeType === 'bu') {
      return {
        allowed: false,
        reason: request.scopeId === authUser.buId ? 'own_envelope' : 'out_of_scope',
        maxApproveUsd,
      };
    }
    if (request.scopeType === 'user' && request.scopeId === authUser.userId) {
      return { allowed: false, reason: 'own_envelope', maxApproveUsd };
    }
    const inBuScope =
      Boolean(authUser.buId) &&
      (request.scopeType === 'team'
        ? teamBuById?.get(request.scopeId) === authUser.buId
        : userById?.get(request.scopeId)?.buId === authUser.buId);
    return inBuScope
      ? { allowed: true, reason: null, maxApproveUsd }
      : { allowed: false, reason: 'out_of_scope', maxApproveUsd };
  }
  // team_manager
  if (buAdminThreshold > 0 && request.requestedUsd > buAdminThreshold) {
    return { allowed: false, reason: 'exceeds_bu_admin_threshold', maxApproveUsd };
  }
  if (request.scopeType === 'bu') {
    return { allowed: false, reason: 'out_of_scope', maxApproveUsd };
  }
  if (request.scopeType === 'team') {
    return {
      allowed: false,
      reason: request.scopeId === authUser.teamId ? 'own_envelope' : 'out_of_scope',
      maxApproveUsd,
    };
  }
  if (request.scopeType === 'user' && request.scopeId === authUser.userId) {
    return { allowed: false, reason: 'own_envelope', maxApproveUsd };
  }
  const inTeamScope =
    Boolean(authUser.teamId) && userById?.get(request.scopeId)?.teamId === authUser.teamId;
  return inTeamScope
    ? { allowed: true, reason: null, maxApproveUsd }
    : { allowed: false, reason: 'out_of_scope', maxApproveUsd };
}

export function canDecideTopUp(
  request: Pick<
    TopUpRequest,
    'status' | 'requesterUserId' | 'submittedByUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'
  >,
  ctx: TopUpCanDecideContext,
): boolean {
  return evaluateTopUpCanDecide(request, ctx).allowed;
}

/** Undoes an approval when there is no budget left to add the amount to. */
class MissingBudgetError extends Error {}

/** Undoes an approval when an inline monthly ceiling raise is invalid against the locked policy. */
class InvalidCeilingUpdateError extends Error {}

/** Undoes an approval when an inline monthly ceiling delta exceeds the approver's dollar limit. */
class ForbiddenCeilingUpdateError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
  }
}

const autoApproveTargetLocks = new Map<string, Promise<unknown>>();

export async function withAutoApproveTargetLock<T>(
  targetKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = autoApproveTargetLocks.get(targetKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  autoApproveTargetLocks.set(targetKey, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (autoApproveTargetLocks.get(targetKey) === chained) {
      autoApproveTargetLocks.delete(targetKey);
    }
  }
}

/**
 * Caps an auto-approved self-serve top-up expiry at the end of the current billing month
 * so a grant approved late in month N can never spill over and stack with month N+1's grant.
 */
export function computeAutoApproveExpiresAt(
  now: Date,
  durationDays: number,
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const requestedMs = Date.parse(computeDailyTopUpExpiresAt(now, durationDays, tz));
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  const currentMonthKey = getMonthKey(now, safeTz, startDay);
  const [yStr, mStr] = currentMonthKey.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (Number.isFinite(y) && Number.isFinite(m) && m >= 1 && m <= 12) {
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    const nextCycleStartDate = `${String(nextY).padStart(4, '0')}-${String(nextM).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;
    const nextCycleStartMs = Date.parse(getLocalMidnightIsoInTz(nextCycleStartDate, safeTz));
    if (Number.isFinite(nextCycleStartMs) && nextCycleStartMs > now.getTime()) {
      return new Date(Math.min(requestedMs, nextCycleStartMs)).toISOString();
    }
  }
  return new Date(requestedMs).toISOString();
}

function escapeTopUpCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

type TopUpListQueryFilter = {
  status?: TopUpRequest['status'];
  scopeType?: TopUpRequest['scopeType'];
  requesterUserId?: string;
  search?: string;
  q?: string;
  from?: string;
  to?: string;
  day?: string;
};

function buildEffectiveTopUpQuery(authUser: User | undefined, query: TopUpListQueryFilter) {
  return authUser && authUser.role === 'developer'
    ? { status: query.status, scopeType: query.scopeType, requesterUserId: authUser.userId }
    : { status: query.status, scopeType: query.scopeType, requesterUserId: query.requesterUserId };
}

function hasTopUpInMemoryFilter(query: TopUpListQueryFilter): boolean {
  const fromMs = query.from ? Date.parse(query.from) : NaN;
  const toMs = query.to ? Date.parse(query.to) : NaN;
  const dayPrefix = query.day?.trim() || '';
  const searchNeedle = (query.search || query.q || '').trim();
  return (
    Number.isFinite(fromMs) || Number.isFinite(toMs) || Boolean(dayPrefix) || Boolean(searchNeedle)
  );
}

async function listScopedFilteredTopUps(
  services: AppServices,
  authUser: User | undefined,
  query: TopUpListQueryFilter,
): Promise<{
  scoped: TopUpRequest[];
  userById: Map<string, User> | null;
  teamBuById: Map<string, string> | null;
}> {
  const effectiveQuery = buildEffectiveTopUpQuery(authUser, query);

  const allRaw = await services.repo.listTopUpRequests(effectiveQuery);

  let scoped: TopUpRequest[] = allRaw;
  let userById: Map<string, User> | null = null;
  let teamBuById: Map<string, string> | null = null;

  if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
    const [allUsers, allTeams] = await Promise.all([
      services.repo.listUsers(),
      services.repo.listTeams(),
    ]);
    userById = new Map(allUsers.map((u) => [u.userId, u]));
    teamBuById = new Map(allTeams.map((t) => [t.teamId, t.buId]));

    if (authUser.role === 'team_manager') {
      scoped = allRaw.filter((t) => {
        if (t.scopeType === 'bu') return false;
        if (t.scopeType === 'team') return t.scopeId === authUser.teamId;
        const targetUser = userById!.get(t.scopeId);
        return targetUser?.teamId === authUser.teamId;
      });
    } else if (authUser.role === 'bu_admin') {
      scoped = allRaw.filter((t) => {
        if (t.scopeType === 'bu') return t.scopeId === authUser.buId;
        if (t.scopeType === 'team') return teamBuById!.get(t.scopeId) === authUser.buId;
        const targetUser = userById!.get(t.scopeId);
        return targetUser?.buId === authUser.buId;
      });
    }
  }

  const fromMs = query.from ? Date.parse(query.from) : NaN;
  const toMs = query.to ? Date.parse(query.to) : NaN;
  const dayPrefix = query.day?.trim() || '';
  const searchNeedle = (query.search || query.q || '').trim().toLowerCase();

  if (Number.isFinite(fromMs) || Number.isFinite(toMs) || dayPrefix || searchNeedle) {
    scoped = scoped.filter((t) => {
      const createdMs = Date.parse(t.createdAt);
      if (Number.isFinite(fromMs) && (!Number.isFinite(createdMs) || createdMs < fromMs)) {
        return false;
      }
      if (Number.isFinite(toMs) && (!Number.isFinite(createdMs) || createdMs > toMs)) {
        return false;
      }
      if (
        dayPrefix &&
        !Number.isFinite(fromMs) &&
        !Number.isFinite(toMs) &&
        !t.createdAt.startsWith(dayPrefix)
      ) {
        return false;
      }
      if (searchNeedle) {
        const haystack = [
          t.requestId,
          t.requesterEmail ?? '',
          t.requesterName ?? '',
          t.scopeName,
          t.scopeId,
          t.scopeType,
          t.justification,
          t.decisionNote ?? '',
          t.approverEmail ?? '',
          t.status,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(searchNeedle)) {
          return false;
        }
      }
      return true;
    });
  }

  return { scoped, userById, teamBuById };
}

export function registerTopUpRoutes(app: FastifyInstance, services: AppServices): void {
  // List Top-Up requests with role-scoped visibility, search/date filters, server-computed `canDecide`, and pagination
  app.get('/api/v1/topups', async (req, reply) => {
    const query = parseOrReply(TopUpsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const pageSize = query.pageSize ?? 200;
    const requestedPage = query.page ?? 1;
    const needsRolePostFilter = Boolean(
      authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin'),
    );
    const hasMemoryFilter = hasTopUpInMemoryFilter(query);

    let total: number;
    let totalPages: number;
    let page: number;
    let rawSlice: TopUpRequest[];
    let userById: Map<string, User> | null = null;
    let teamBuById: Map<string, string> | null = null;
    let opsSettings: OpsSettings;

    if (!needsRolePostFilter && !hasMemoryFilter) {
      // Push limit/offset pagination and counting directly to SQL using the joined repo query.
      const effectiveQuery = buildEffectiveTopUpQuery(authUser, query);
      const initialOffset = (requestedPage - 1) * pageSize;
      const [countedTotal, initialSlice, loadedOpsSettings] = await Promise.all([
        services.repo.countTopUpRequests(effectiveQuery),
        services.repo.listTopUpRequests({
          ...effectiveQuery,
          limit: pageSize,
          offset: initialOffset,
        }),
        services.repo.getOpsSettings(),
      ]);
      total = countedTotal;
      totalPages = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(requestedPage, totalPages);
      opsSettings = loadedOpsSettings;
      rawSlice =
        page !== requestedPage && total > 0
          ? await services.repo.listTopUpRequests({
              ...effectiveQuery,
              limit: pageSize,
              offset: (page - 1) * pageSize,
            })
          : initialSlice;
    } else {
      const [filtered, loadedOpsSettings] = await Promise.all([
        listScopedFilteredTopUps(services, authUser, query),
        services.repo.getOpsSettings(),
      ]);
      userById = filtered.userById;
      teamBuById = filtered.teamBuById;
      opsSettings = loadedOpsSettings;
      total = filtered.scoped.length;
      totalPages = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;
      rawSlice = filtered.scoped.slice(offset, offset + pageSize);
    }

    const canDecideCtx: TopUpCanDecideContext = {
      authUser,
      ownerUserId: resolveActorOwnerUserId(authUser, req),
      opsSettings,
      userById,
      teamBuById,
    };

    // Enrich each visible top-up request with live spend & utilization of its target scope
    const now = new Date();
    const pendingTargets = rawSlice.filter((t) => t.status === 'pending');
    const contextByKey = new Map<
      string,
      { spendUsd: number; limitUsd: number; utilizationPct: number }
    >();
    if (pendingTargets.length > 0) {
      const buIds = Array.from(
        new Set(pendingTargets.filter((t) => t.scopeType === 'bu').map((t) => t.scopeId)),
      );
      const teamIds = Array.from(
        new Set(pendingTargets.filter((t) => t.scopeType === 'team').map((t) => t.scopeId)),
      );
      const userIds = Array.from(
        new Set(pendingTargets.filter((t) => t.scopeType === 'user').map((t) => t.scopeId)),
      );
      const redisSnap = await services.budgetEngine.getLiveRedisSpendSnapshot(
        { orgIds: [], buIds, teamIds, userIds },
        now,
      );
      const monthStartIso = getMonthStartIsoInTz(
        now,
        normalizeTimeZone(opsSettings.defaultResetTimezone),
        normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay),
      );
      const uniqueTargets = new Map<string, { scopeType: TopUpRequest['scopeType']; scopeId: string }>();
      for (const t of pendingTargets) {
        uniqueTargets.set(`${t.scopeType}:${t.scopeId}`, {
          scopeType: t.scopeType,
          scopeId: t.scopeId,
        });
      }
      await Promise.all(
        Array.from(uniqueTargets.entries()).map(async ([k, target]) => {
          try {
            const policy = await services.repo.getBudgetPolicy(target.scopeType, target.scopeId);
            if (!policy) return;
            const effLimit = computeEffectiveLimitUsd(policy, now);
            const snapScope =
              target.scopeType === 'user'
                ? 'user_monthly'
                : target.scopeType === 'team'
                  ? 'team_monthly'
                  : 'bu_monthly';
            const sqlMicro = await services.repo.getSingleScopeSpendMicroUsd(
              snapScope,
              target.scopeId,
              monthStartIso,
            );
            const redisMicro =
              target.scopeType === 'user'
                ? (redisSnap.monthlyByUser.get(target.scopeId) ?? 0)
                : target.scopeType === 'team'
                  ? (redisSnap.monthlyByTeam.get(target.scopeId) ?? 0)
                  : (redisSnap.monthlyByBu.get(target.scopeId) ?? 0);
            const spendUsd = Number(microUsdToUsd(Math.max(sqlMicro, redisMicro)).toFixed(2));
            const utilPct = computeUtilizationPct(
              spendUsd,
              effLimit,
              Boolean(policy.monthlyUncapped),
            );
            contextByKey.set(k, {
              spendUsd,
              limitUsd: Number(effLimit.toFixed(2)),
              utilizationPct: utilPct,
            });
          } catch {
            // Best-effort enrichment
          }
        }),
      );
    }

    const pageSlice = rawSlice.map((t) => {
      const ctx = contextByKey.get(`${t.scopeType}:${t.scopeId}`);
      const evalRes = evaluateTopUpCanDecide(t, canDecideCtx);
      const canWithdraw = Boolean(
        t.status === 'pending' && authUser && t.requesterUserId === authUser.userId,
      );
      return {
        ...t,
        canDecide: evalRes.allowed,
        canWithdraw,
        ...(evalRes.selfAdminOverride ? { selfAdminOverride: true } : {}),
        ...(ctx
          ? {
              scopeMonthlySpendUsd: ctx.spendUsd,
              scopeEffectiveLimitUsd: ctx.limitUsd,
              scopeUtilizationPct: ctx.utilizationPct,
            }
          : {}),
      };
    });

    return {
      topups: pageSlice,
      total,
      page,
      pageSize,
      totalPages,
    };
  });

  // Server-side role-scoped Budget Top-Up Requests CSV Export (formula-safe, up to 25,000 rows)
  app.get('/api/v1/topups/export.csv', async (req, reply) => {
    const query = parseOrReply(TopUpsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const { scoped } = await listScopedFilteredTopUps(services, authUser, query);
    const rows = scoped.slice(0, 25_000);

    const header = [
      'request_id',
      'created_at',
      'status',
      'scope_type',
      'scope_id',
      'scope_name',
      'requester_email',
      'requested_usd',
      'approved_usd',
      'duration_days',
      'justification',
      'approver_email',
      'decided_at',
      'expires_at',
      'decision_note',
    ];
    const lines = [header.join(',')];
    for (const t of rows) {
      lines.push(
        [
          t.requestId,
          t.createdAt,
          t.status,
          t.scopeType,
          t.scopeId,
          t.scopeName,
          t.requesterEmail ?? '',
          t.requestedUsd.toFixed(2),
          typeof t.approvedUsd === 'number' ? t.approvedUsd.toFixed(2) : '',
          t.durationDays,
          t.justification,
          t.approverEmail ?? '',
          t.decidedAt ?? '',
          t.expiresAt ?? '',
          t.decisionNote ?? '',
        ]
          .map(escapeTopUpCsvCell)
          .join(','),
      );
    }

    await recordAdminAudit(services, req, {
      action: 'topups.export',
      targetType: 'topup_requests_csv',
      targetId:
        authUser?.role === 'developer'
          ? authUser.userId
          : authUser?.role === 'team_manager'
            ? authUser.teamId
            : authUser?.role === 'bu_admin'
              ? authUser.buId
              : 'org',
      buId: authUser?.role === 'bu_admin' ? authUser.buId : null,
      summary: `Exported budget top-up requests CSV (${rows.length} rows)`,
      after: {
        rows: rows.length,
        status: query.status ?? null,
        scopeType: query.scopeType ?? null,
        search: (query.search || query.q || '').trim() || null,
        from: query.from ?? null,
        to: query.to ?? null,
        day: query.day ?? null,
      },
    });

    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-budget-requests.csv"')
      .send(`${lines.join('\n')}\n`);
  });

  // Submit a new Top-Up request
  app.post('/api/v1/topups', async (req, reply) => {
    const rawBody =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    const hasExplicitDurationDays =
      rawBody !== null && rawBody.durationDays !== undefined && rawBody.durationDays !== null;
    const normalizedBody =
      rawBody && rawBody.durationDays === null ? { ...rawBody, durationDays: undefined } : req.body;
    const input = parseOrReply(CreateTopUpInputSchema, normalizedBody, reply);
    if (!input) return;
    const extraInput = parseOrReply(TopUpExpiresAtExtensionSchema, req.body ?? {}, reply);
    if (!extraInput) return;
    const hasExplicitExpiresAt = Boolean(extraInput.expiresAt);
    if (hasExplicitDurationDays && hasExplicitExpiresAt) {
      return reply.code(400).send({
        error: 'Provide either a number of days or an expiry date, not both.',
        code: 'VALIDATION_ERROR',
      });
    }
    if (input.scopeType === 'user' && hasExplicitExpiresAt) {
      return reply.code(400).send({
        error: 'Personal requests use a number of days (1 to 31) instead of an expiry date.',
        code: 'VALIDATION_ERROR',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser) {
      if (authUser.role === 'finops_viewer' || authUser.role === 'security_auditor') {
        return reply.code(403).send({
          error: 'Read-only roles cannot submit budget top-up requests',
          code: 'FORBIDDEN_ROLE',
        });
      }
      if (authUser.role === 'developer') {
        if (input.scopeType === 'user' && input.scopeId !== authUser.userId) {
          return reply.code(403).send({
            error: 'Developers can only request personal top-ups for their own account',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
        if (input.scopeType === 'team' && !(await isUserMemberOfTeam(services, authUser, input.scopeId))) {
          return reply.code(403).send({
            error: 'Developers can only request team top-ups for teams they belong to',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
        if (input.scopeType === 'bu' && input.scopeId !== authUser.buId) {
          return reply.code(403).send({
            error: 'Developers can only request BU top-ups for their own business unit',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
      } else if (authUser.role === 'team_manager') {
        if (input.scopeType === 'bu') {
          return reply.code(403).send({
            error: 'Team managers can only request top-ups for their own team or team members',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (input.scopeType === 'team' && !(await isUserMemberOfTeam(services, authUser, input.scopeId))) {
          return reply.code(403).send({
            error: 'Team managers can only request team top-ups for teams they belong to',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (input.scopeType === 'user') {
          const targetUser = await services.repo.getUser(input.scopeId);
          if (!targetUser || targetUser.teamId !== authUser.teamId) {
            return reply.code(403).send({
              error: 'Team managers can only request personal top-ups for members of their own team',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
        }
      } else if (authUser.role === 'bu_admin') {
        if (input.scopeType === 'bu' && input.scopeId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only request business unit top-ups for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (input.scopeType === 'team') {
          const targetTeam = await services.repo.getTeam(input.scopeId);
          if (!targetTeam || targetTeam.buId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only request team top-ups for teams within their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
        if (input.scopeType === 'user') {
          const targetUser = await services.repo.getUser(input.scopeId);
          if (!targetUser || targetUser.buId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only request personal top-ups for users within their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
      }
    }

    // Derive requesterUserId strictly from authenticated user unless caller is org_admin.
    // `submittedByUserId` is always immutable from the authenticated caller (or PAT owner) so
    // caller-supplied `requesterUserId` cannot spoof Segregation of Duties checks.
    const actorOwnerUserId = resolveActorOwnerUserId(authUser, req);
    const submittedByUserId = authUser ? (actorOwnerUserId || authUser.userId) : null;
    let requesterUserId: string | undefined;
    if (authUser && authUser.role !== 'org_admin') {
      requesterUserId = authUser.userId;
    } else {
      requesterUserId = input.requesterUserId;
    }
    if (!requesterUserId) {
      if (authUser) {
        requesterUserId = authUser.userId;
      } else if (input.scopeType === 'user') {
        requesterUserId = input.scopeId;
      } else {
        const allUsers = await services.repo.listUsers();
        const fallback = allUsers[0];
        if (!fallback) {
          return reply.code(400).send({ error: 'requesterUserId is required', code: 'MISSING_REQUESTER' });
        }
        requesterUserId = fallback.userId;
      }
    }

    const requester = await services.repo.getUser(requesterUserId);
    if (!requester) {
      return reply.code(404).send({ error: 'Requester user not found', code: 'USER_NOT_FOUND' });
    }

    const policy = await services.repo.getBudgetPolicy(input.scopeType, input.scopeId);
    if (!policy) {
      return reply.code(404).send({
        error: `Budget policy for ${input.scopeType}:${input.scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }

    const targetPeriod = input.targetPeriod ?? (input.scopeType === 'user' ? 'daily' : 'monthly');
    const opsSettings = await services.repo.getOpsSettings();
    const resetTz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const now = new Date();
    const explicitExp = resolveExplicitExpiresAtIso(extraInput.expiresAt, now, resetTz);
    if (explicitExp.error) {
      return reply.code(400).send({ error: explicitExp.error, code: 'VALIDATION_ERROR' });
    }

    let pendingExpiresAt: string | null = null;
    let effectiveDurationDays = input.durationDays;
    let notificationDurationDays = input.durationDays;
    if (explicitExp.iso) {
      pendingExpiresAt = explicitExp.iso;
      const expMs = Date.parse(explicitExp.iso);
      effectiveDurationDays = clampTopUpDurationDays(now.getTime(), expMs);
      notificationDurationDays = Math.max(1, Math.ceil((expMs - now.getTime()) / DAY_MS));
    } else if (!hasExplicitDurationDays && input.scopeType !== 'user') {
      pendingExpiresAt = computeEndOfBillingMonthIso(now, resetTz, billingCycleStartDay);
      const expMs = Date.parse(pendingExpiresAt);
      effectiveDurationDays = clampTopUpDurationDays(now.getTime(), expMs);
      notificationDurationDays = Math.max(1, Math.ceil((expMs - now.getTime()) / DAY_MS));
    }

    const hasMonthlyCap = !Boolean(policy.monthlyUncapped);
    const candidateAutoExpiresAt =
      input.scopeType === 'user' && targetPeriod === 'daily'
        ? (() => {
            const cappedByCycleIso = computeAutoApproveExpiresAt(
              now,
              effectiveDurationDays,
              resetTz,
              billingCycleStartDay,
            );
            return explicitExp.iso && Date.parse(explicitExp.iso) < Date.parse(cappedByCycleIso)
              ? explicitExp.iso
              : cappedByCycleIso;
          })()
        : null;
    const autoApproveSpannedDays = candidateAutoExpiresAt
      ? countLocalCalendarDaysSpanned(now, candidateAutoExpiresAt, resetTz)
      : effectiveDurationDays;
    const totalRequestedUsd = computeAutoApproveTotalUsd(
      input.requestedUsd,
      autoApproveSpannedDays,
      policy,
      targetPeriod,
    );

    // Policy-driven Auto-Approve: when topupAutoApproveMaxUsd > 0, user-scope whole exposure <= cap,
    // and the target `(scopeType, scopeId)` has not already auto-approved in the current billing month.
    // Serialized per target inside `withTransaction` so concurrent requests cannot double-approve.
    const autoApproveMaxUsd = opsSettings.topupAutoApproveMaxUsd ?? 0;
    if (
      autoApproveMaxUsd > 0 &&
      input.scopeType === 'user' &&
      totalRequestedUsd <= autoApproveMaxUsd
    ) {
      const nowIso = now.toISOString();
      const monthStartIso = getMonthStartIsoInTz(now, resetTz, billingCycleStartDay);
      const targetLockKey = `${input.scopeType}:${input.scopeId}`;
      const autoResult = await withAutoApproveTargetLock(targetLockKey, async () =>
        services.repo.withTransaction(async () => {
          await services.repo.lockBudgetPolicyScope(input.scopeType, input.scopeId);
          const alreadyAutoApprovedThisMonth = await services.repo.hasAutoApprovedTopUpInPeriod({
            userId: input.scopeId,
            sinceIso: monthStartIso,
            scopeType: input.scopeType,
          });
          if (alreadyAutoApprovedThisMonth) {
            return null;
          }

          const expiresAt =
            candidateAutoExpiresAt ??
            (() => {
              const cappedByCycleIso = computeAutoApproveExpiresAt(
                now,
                effectiveDurationDays,
                resetTz,
                billingCycleStartDay,
              );
              return explicitExp.iso && Date.parse(explicitExp.iso) < Date.parse(cappedByCycleIso)
                ? explicitExp.iso
                : cappedByCycleIso;
            })();
          const autoDecisionNote =
            targetPeriod === 'daily' && !hasMonthlyCap
              ? `Auto-approved by policy:auto_approve ($${input.requestedUsd.toFixed(2)}/day x ${autoApproveSpannedDays} ${autoApproveSpannedDays === 1 ? 'day' : 'days'} = $${totalRequestedUsd.toFixed(2)} total <= $${autoApproveMaxUsd.toFixed(2)} USD monthly self-serve limit)`
              : `Auto-approved by policy:auto_approve ($${totalRequestedUsd.toFixed(2)} total <= $${autoApproveMaxUsd.toFixed(2)} USD monthly self-serve limit)`;
          const autoCreated = await services.repo.createTopUpRequest({
            requesterUserId,
            submittedByUserId,
            scopeType: input.scopeType,
            scopeId: input.scopeId,
            requestedUsd: input.requestedUsd,
            durationDays: effectiveDurationDays,
            targetPeriod,
            justification: input.justification,
            status: 'approved',
            approverEmail: 'policy:auto_approve',
            decisionNote: autoDecisionNote,
            decidedAt: nowIso,
            expiresAt,
            createdAt: nowIso,
          });
          const creditedPolicy = await services.repo.applyTopUpToPolicy(
            input.scopeType,
            input.scopeId,
            input.requestedUsd,
            expiresAt,
            'policy:auto_approve',
            autoCreated.requestId,
            targetPeriod,
          );
          return { created: autoCreated, updatedPolicy: creditedPolicy };
        }),
      );

      if (autoResult) {
        const { created, updatedPolicy } = autoResult;
        if (updatedPolicy) {
          await services.budgetEngine.syncPolicyToRedis(updatedPolicy);
        }

        await recordAdminAudit(services, req, {
          action: 'topup.auto_approved',
          targetType: created.scopeType,
          targetId: created.scopeId,
          summary: `Auto-approved $${created.requestedUsd} user top-up ($${totalRequestedUsd.toFixed(2)} total, ${created.requestId}) under $${autoApproveMaxUsd.toFixed(2)} policy ceiling`,
          after: {
            requestId: created.requestId,
            requestedUsd: created.requestedUsd,
            totalRequestedUsd,
            durationDays: created.durationDays,
            decidedBy: 'policy:auto_approve',
            expiresAt: created.expiresAt,
            topupAutoApproveMaxUsd: autoApproveMaxUsd,
          },
        });

        const newLimitLabel = buildNewLimitLabel(
          created.scopeType,
          updatedPolicy,
          created.targetPeriod,
          now,
        );
        void dispatchTopUpWebhookNotification({
          services,
          log: req.log,
          event: 'auto_approved',
          scopeLabel: `${created.scopeType}:${created.scopeName || created.scopeId}`,
          scopeType: created.scopeType,
          scopeId: created.scopeId,
          targetPeriod: created.targetPeriod,
          hasMonthlyCap,
          newLimitLabel,
          amountUsd: created.requestedUsd,
          durationDays: created.durationDays,
          actorLabel: 'policy:auto_approve',
          requesterLabel: `${requester.displayName} (${requester.email})`,
          requesterEmail: requester.email,
          request: created,
          note: created.justification,
          expiresAt: created.expiresAt,
          requestId: created.requestId,
        });

        return reply.code(201).send({
          ...created,
          decidedBy: 'policy:auto_approve',
          autoApproved: true,
          policy: updatedPolicy,
        });
      }
    }

    // Serialize check-and-join/create per scope so concurrent submissions cannot create duplicate pending rows.
    const nowIso = now.toISOString();
    const pendingLockKey = `${input.scopeType}:${input.scopeId}`;
    const submitOutcome = await withAutoApproveTargetLock(pendingLockKey, async () =>
      services.repo.withTransaction(async () => {
        await services.repo.lockBudgetPolicyScope(input.scopeType, input.scopeId);
        const existingPending = await services.repo.findPendingTopUpRequest(
          input.scopeType,
          input.scopeId,
        );
        if (
          existingPending &&
          (input.scopeType !== 'user' || existingPending.requesterUserId === requesterUserId)
        ) {
          const joinedReq = await services.repo.addTopUpRequestSupporter(
            existingPending.requestId,
            requesterUserId,
          );
          if (joinedReq) {
            return { joined: true as const, request: joinedReq };
          }
        }

        const initialRouting = await resolveNearestTopUpApproverStage(
          services,
          {
            status: 'pending',
            requesterUserId,
            scopeType: input.scopeType,
            scopeId: input.scopeId,
            requestedUsd: input.requestedUsd,
          },
          opsSettings,
        );

        const createdReq = await services.repo.createTopUpRequest({
          requesterUserId,
          submittedByUserId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          requestedUsd: input.requestedUsd,
          durationDays: effectiveDurationDays,
          targetPeriod,
          justification: input.justification,
          expiresAt: pendingExpiresAt,
          escalationStage: initialRouting.stage,
          lastEscalatedAt: nowIso,
          createdAt: nowIso,
          status: 'pending',
        });
        return { joined: false as const, request: createdReq, initialRouting };
      }),
    );

    if (submitOutcome.joined) {
      return reply
        .code(200)
        .send(
          formatJoinedTopUpResponse(
            submitOutcome.request,
            requesterUserId,
            authUser?.role === 'org_admin',
          ),
        );
    }

    const { request: created, initialRouting } = submitOutcome;

    // Non-blocking approver notification via configured alert channels (nearest approver first)
    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: 'created',
      scopeLabel: `${created.scopeType}:${created.scopeName || created.scopeId}`,
      scopeType: created.scopeType,
      scopeId: created.scopeId,
      targetPeriod: created.targetPeriod,
      hasMonthlyCap,
      amountUsd: created.requestedUsd,
      durationDays: notificationDurationDays,
      actorLabel: `${requester.displayName} (${requester.email})`,
      requesterEmail: requester.email,
      extraEmailRecipients: initialRouting.emails,
      request: created,
      note: created.justification,
      expiresAt: created.expiresAt,
      requestId: created.requestId,
    });

    return reply.code(201).send(created);
  });

  // Approve or Reject a pending Top-Up request (atomic transition prevents double-credit race)
  app.post<{ Params: { id: string } }>('/api/v1/topups/:id/decide', async (req, reply) => {
    const input = parseOrReply(DecideTopUpInputSchema, req.body, reply);
    if (!input) return;
    const extraInput = parseOrReply(TopUpExpiresAtExtensionSchema, req.body ?? {}, reply);
    if (!extraInput) return;
    if (input.decision === 'rejected' && extraInput.expiresAt) {
      return reply.code(400).send({
        error: 'An expiry date can only be set when approving',
        code: 'VALIDATION_ERROR',
      });
    }

    const hasNewMonthlyCeiling =
      input.newMonthlyCeilingUsd !== undefined && input.newMonthlyCeilingUsd !== null;
    const hasAnyMonthlyCeilingIncrease =
      input.monthlyCeilingIncreaseUsd !== undefined && input.monthlyCeilingIncreaseUsd !== null;
    if (hasNewMonthlyCeiling && hasAnyMonthlyCeilingIncrease) {
      return reply.code(400).send({
        error: 'Provide either newMonthlyCeilingUsd or monthlyCeilingIncreaseUsd, not both.',
        code: 'VALIDATION_ERROR',
      });
    }
    const hasMonthlyCeilingIncrease =
      typeof input.monthlyCeilingIncreaseUsd === 'number' && input.monthlyCeilingIncreaseUsd > 0;
    const wantsCeilingRaise =
      input.decision === 'approved' && (hasNewMonthlyCeiling || hasMonthlyCeilingIncrease);

    const authUser = getAuthenticatedUser(req);
    const decideOwnerUserId = resolveActorOwnerUserId(authUser, req);
    const decideActorIds = getActorIdentityIds(authUser, decideOwnerUserId);
    const opsSettings = await services.repo.getOpsSettings();
    const now = new Date();
    const nowIso = now.toISOString();
    const resetTz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const explicitExp = resolveExplicitExpiresAtIso(extraInput.expiresAt, now, resetTz);
    if (explicitExp.error) {
      return reply.code(400).send({ error: explicitExp.error, code: 'VALIDATION_ERROR' });
    }
    let selfAdminOverride = false;
    let preloadedTargetReq: TopUpRequest | null = null;
    let preloadedTargetUser: User | null = null;
    if (authUser) {
      const targetReq = await services.repo.getTopUpRequest(req.params.id);
      if (!targetReq) {
        return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
      }
      preloadedTargetReq = targetReq;
      if (targetReq.scopeType === 'user') {
        preloadedTargetUser = await services.repo.getUser(targetReq.scopeId);
      }
      if (authUser.role === 'team_manager') {
        if (targetReq.scopeType === 'bu') {
          return reply.code(403).send({
            error: 'Team managers cannot decide business unit top-up requests',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (targetReq.scopeType === 'team' && targetReq.scopeId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only decide top-up requests for their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (targetReq.scopeType === 'user') {
          const targetUser = await services.repo.getUser(targetReq.scopeId);
          if (!targetUser || targetUser.teamId !== authUser.teamId) {
            return reply.code(403).send({
              error: 'Team managers can only decide personal top-up requests for their own team members',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
        }
      } else if (authUser.role === 'bu_admin') {
        if (targetReq.scopeType === 'bu' && targetReq.scopeId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only decide top-up requests for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (targetReq.scopeType === 'team') {
          const targetTeam = await services.repo.getTeam(targetReq.scopeId);
          if (!targetTeam || targetTeam.buId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only decide top-up requests for teams in their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
        if (targetReq.scopeType === 'user') {
          const targetUser = await services.repo.getUser(targetReq.scopeId);
          if (!targetUser || targetUser.buId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins can only decide top-up requests for users in their own business unit',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
        }
      }

      // Segregation of Duties (BUD-01 / SEC-05):
      // - bu_admin & team_manager: always prohibited from self-approval & own-envelope approval.
      // - org_admin: allowed to approve own request (audited) unless allowOrgAdminSelfApproval === false.
      if (input.decision === 'approved') {
        const isSelfRequester =
          Boolean(targetReq.requesterUserId && decideActorIds.has(targetReq.requesterUserId)) ||
          Boolean(targetReq.submittedByUserId && decideActorIds.has(targetReq.submittedByUserId)) ||
          (targetReq.scopeType === 'user' && decideActorIds.has(targetReq.scopeId));
        const isOrgAdminSelfAllowed =
          authUser.role === 'org_admin' && opsSettings.allowOrgAdminSelfApproval !== false;
        const isManagerOwnEnvelope =
          authUser.role === 'team_manager' &&
          ((targetReq.scopeType === 'team' && targetReq.scopeId === authUser.teamId) ||
            (targetReq.scopeType === 'user' && decideActorIds.has(targetReq.scopeId)));
        const isBuAdminOwnEnvelope =
          authUser.role === 'bu_admin' &&
          ((targetReq.scopeType === 'bu' && targetReq.scopeId === authUser.buId) ||
            (targetReq.scopeType === 'user' && decideActorIds.has(targetReq.scopeId)));
        if (isSelfRequester && isOrgAdminSelfAllowed) {
          selfAdminOverride = true;
        } else if (isSelfRequester || isManagerOwnEnvelope || isBuAdminOwnEnvelope) {
          return reply.code(403).send({
            error:
              authUser.role === 'org_admin'
                ? 'Segregation of duties policy requires a second organization administrator to approve your own top-up request.'
                : 'Segregation of duties violation: you cannot approve your own top-up request or your own managed budget envelope.',
            code: 'SELF_APPROVAL_FORBIDDEN',
          });
        }

        // The total exposure asked for and granted (including spanned local calendar days for
        // daily user boosts) must both be within the approver's limit.
        const isUserDaily =
          targetReq.scopeType === 'user' && (targetReq.targetPeriod ?? 'daily') === 'daily';
        const precheckExpiresAt = resolveDecisionExpiresAtIso(
          targetReq,
          explicitExp.iso,
          now,
          resetTz,
          billingCycleStartDay,
        );
        const spannedDays = isUserDaily
          ? countLocalCalendarDaysSpanned(now, precheckExpiresAt, resetTz)
          : 1;
        const maxPerDayOrTotal = Math.max(targetReq.requestedUsd, input.approvedUsd ?? 0);
        const totalExposureUsd = isUserDaily
          ? Number((maxPerDayOrTotal * spannedDays).toFixed(4))
          : maxPerDayOrTotal;
        const limitError = findTopUpLimitError(authUser.role, totalExposureUsd, opsSettings);
        if (limitError) {
          return reply.code(403).send(limitError);
        }

        if (wantsCeilingRaise && targetReq.scopeType === 'user') {
          if (targetReq.status === 'pending') {
            const evalRes = evaluateTopUpCanDecide(targetReq, {
              authUser,
              ownerUserId: decideOwnerUserId,
              opsSettings,
              userById: preloadedTargetUser
                ? new Map([[preloadedTargetUser.userId, preloadedTargetUser]])
                : null,
            });
            if (!evalRes.allowed) {
              return reply.code(403).send({
                error: 'You are not authorized to approve this request and raise its monthly ceiling.',
                code: 'FORBIDDEN_ROLE',
              });
            }
          }
          if (
            preloadedTargetUser &&
            authUser.role === 'team_manager' &&
            (preloadedTargetUser.role === 'org_admin' || preloadedTargetUser.role === 'bu_admin')
          ) {
            return reply.code(403).send({
              error:
                'Team managers cannot edit personal budgets of organization or BU administrators',
              code: 'FORBIDDEN_ROLE_ESCALATION',
            });
          }
          if (
            preloadedTargetUser &&
            authUser.role === 'bu_admin' &&
            preloadedTargetUser.role === 'org_admin'
          ) {
            return reply.code(403).send({
              error: 'BU admins cannot edit personal budgets of organization administrators',
              code: 'FORBIDDEN_ROLE_ESCALATION',
            });
          }
        }
      }
    }

    if (wantsCeilingRaise) {
      const targetForCeiling = preloadedTargetReq ?? (await services.repo.getTopUpRequest(req.params.id));
      if (targetForCeiling && targetForCeiling.scopeType !== 'user') {
        return reply.code(400).send({
          error: 'Monthly ceiling can only be raised on personal user top-up requests.',
          code: 'VALIDATION_ERROR',
        });
      }
    }

    const approverEmail = resolveActorEmail(req, 'org-admin@enterprise.local', input.approverEmail);

    const money = (usd: number) =>
      formatDisplayCurrency(usd, {
        currency: opsSettings.displayCurrency,
        exchangeRateToUsd: opsSettings.exchangeRateToUsd,
      });

    // The decision, extra budget, and optional monthly ceiling raise are saved together or not at all.
    const decide = async () => {
      const existing = await services.repo.getTopUpRequest(req.params.id);
      if (!existing) {
        return { kind: 'not_found' as const };
      }
      if (existing.status !== 'pending') {
        return { kind: 'already_decided' as const, status: existing.status };
      }

      if (input.decision === 'approved' && existing.scopeType === 'user') {
        const targetUser = await services.repo.getUser(existing.scopeId);
        if (!targetUser || targetUser.status !== 'active') {
          return {
            kind: 'target_user_inactive' as const,
            userStatus: targetUser?.status ?? 'deleted',
          };
        }
      }

      let expiresAt: string | null = null;
      if (input.decision === 'approved') {
        expiresAt = resolveDecisionExpiresAtIso(
          existing,
          explicitExp.iso,
          now,
          resetTz,
          billingCycleStartDay,
        );
      }

      const approvedUsd =
        input.approvedUsd !== undefined &&
        Math.abs(input.approvedUsd - existing.requestedUsd) >= 0.005
          ? Number(input.approvedUsd.toFixed(4))
          : null;
      const note = input.decisionNote || null;

      // Atomically claim the pending request FIRST (`WHERE request_id = $6 AND status = 'pending'`)
      const updatedTopup = await services.repo.updateTopUpDecision(existing.requestId, {
        status: input.decision,
        approverEmail,
        decisionNote:
          approvedUsd !== null
            ? `Approved ${money(approvedUsd)} instead of ${money(existing.requestedUsd)}.${note ? ` ${note}` : ''}`
            : note,
        decidedAt: nowIso,
        expiresAt,
        approvedUsd,
      });
      if (!updatedTopup) {
        return { kind: 'already_decided' as const, status: 'decided' };
      }

      let updatedPolicy: BudgetPolicy | null = null;
      let monthlyCeilingChange: {
        previousMonthlyUsdLimit: number;
        newMonthlyUsdLimit: number;
      } | null = null;
      if (input.decision === 'approved' && expiresAt) {
        const grantTargetPeriod: TopUpTargetPeriod =
          existing.targetPeriod ?? (existing.scopeType === 'user' ? 'daily' : 'monthly');
        updatedPolicy = await services.repo.applyTopUpToPolicy(
          existing.scopeType,
          existing.scopeId,
          approvedUsd ?? existing.requestedUsd,
          expiresAt,
          approverEmail,
          existing.requestId,
          grantTargetPeriod,
        );
        if (!updatedPolicy) throw new MissingBudgetError();

        if (wantsCeilingRaise && existing.scopeType === 'user') {
          if (updatedPolicy.monthlyUncapped) {
            throw new InvalidCeilingUpdateError(
              'Cannot raise monthly ceiling because this user has no monthly ceiling configured.',
            );
          }
          const previousMonthlyUsdLimit = updatedPolicy.monthlyUsdLimit;
          const nextMonthlyUsdLimit = hasNewMonthlyCeiling
            ? Number(input.newMonthlyCeilingUsd!.toFixed(4))
            : Number((previousMonthlyUsdLimit + input.monthlyCeilingIncreaseUsd!).toFixed(4));
          if (nextMonthlyUsdLimit > MAX_MONTHLY_CEILING_USD) {
            throw new InvalidCeilingUpdateError(
              'New monthly ceiling exceeds the maximum allowed limit ($500,000).',
            );
          }
          if (nextMonthlyUsdLimit < previousMonthlyUsdLimit) {
            throw new InvalidCeilingUpdateError(
              'New monthly ceiling cannot be lower than the current monthly ceiling. Use User caps to lower a limit.',
            );
          }
          if (nextMonthlyUsdLimit > previousMonthlyUsdLimit) {
            const ceilingDeltaUsd = Number(
              (nextMonthlyUsdLimit - previousMonthlyUsdLimit).toFixed(4),
            );
            if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
              const maxApproveUsd = getTopUpLimitUsd(authUser.role, opsSettings);
              const ceilingLimitErr = findTopUpLimitError(
                authUser.role,
                ceilingDeltaUsd,
                opsSettings,
              );
              if (ceilingLimitErr || (maxApproveUsd !== null && ceilingDeltaUsd > maxApproveUsd + 1e-9)) {
                throw new ForbiddenCeilingUpdateError(
                  ceilingLimitErr?.error ??
                    `Monthly ceiling increase (+$${ceilingDeltaUsd.toFixed(2)}) exceeds your $${maxApproveUsd?.toFixed(2)} approval limit.`,
                  ceilingLimitErr?.code ?? 'APPROVAL_LIMIT_EXCEEDED',
                );
              }
            }
            updatedPolicy = await services.repo.upsertBudgetPolicy('user', existing.scopeId, {
              monthlyUsdLimit: nextMonthlyUsdLimit,
              monthlyUncapped: false,
              dailyUsdLimit: updatedPolicy.dailyUsdLimit,
              alertPct1: updatedPolicy.alertPct1,
              alertPct2: updatedPolicy.alertPct2,
              downgradePct: updatedPolicy.downgradePct,
              hardStopPct: updatedPolicy.hardStopPct,
              downgradeMap: updatedPolicy.downgradeMap,
              tempTopupUsd: updatedPolicy.tempTopupUsd,
              tempTopupExpiresAt: updatedPolicy.tempTopupExpiresAt,
              activeTopupGrants: updatedPolicy.activeTopupGrants,
              resetTimezone: updatedPolicy.resetTimezone,
              allowanceSource: 'custom',
              updatedBy: approverEmail,
            });
            monthlyCeilingChange = { previousMonthlyUsdLimit, newMonthlyUsdLimit: nextMonthlyUsdLimit };
          }
        }
      }

      return { kind: 'ok' as const, topup: updatedTopup, policy: updatedPolicy, monthlyCeilingChange };
    };
    let txResult: Awaited<ReturnType<typeof decide>>;
    try {
      txResult = await services.repo.withTransaction(decide);
    } catch (err) {
      if (err instanceof MissingBudgetError) {
        return reply.code(422).send({
          error: 'This request is for a budget that no longer exists. It is still waiting for a decision.',
          code: 'SCOPE_NOT_FOUND',
        });
      }
      if (err instanceof InvalidCeilingUpdateError) {
        return reply.code(400).send({
          error: err.message,
          code: 'VALIDATION_ERROR',
        });
      }
      if (err instanceof ForbiddenCeilingUpdateError) {
        return reply.code(403).send({
          error: err.message,
          code: err.code,
        });
      }
      throw err;
    }

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
    }
    if (txResult.kind === 'already_decided') {
      return reply.code(409).send({
        error: `Top-up request is already '${txResult.status}'`,
        code: 'ALREADY_DECIDED',
      });
    }
    if (txResult.kind === 'target_user_inactive') {
      return reply.code(409).send({
        error: `Cannot approve top-up: target user is inactive ('${txResult.userStatus}').`,
        code: 'TARGET_USER_INACTIVE',
      });
    }

    if (txResult.policy) {
      await services.budgetEngine.syncPolicyToRedis(txResult.policy);
      if (txResult.monthlyCeilingChange && txResult.topup.scopeType === 'user') {
        await syncUserKeyLimitsToLiteLlm(services, txResult.topup.scopeId, txResult.policy);
        await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
      }
    }

    const { approvedUsd = null, requestedUsd } = txResult.topup;
    const decidedUsd = approvedUsd ?? requestedUsd;
    await recordAdminAudit(services, req, {
      action: selfAdminOverride ? 'topup.self_approve_admin' : `topup.${input.decision}`,
      targetType: txResult.topup.scopeType,
      targetId: txResult.topup.scopeId,
      summary:
        (selfAdminOverride
          ? `Org admin self-approved $${decidedUsd} top-up${approvedUsd !== null ? ` instead of the $${requestedUsd} asked for` : ''} (${txResult.topup.requestId}) for ${txResult.topup.scopeType}:${txResult.topup.scopeId}`
          : `${input.decision === 'approved' ? 'Approved' : 'Rejected'} $${decidedUsd} top-up${approvedUsd !== null ? ` instead of the $${requestedUsd} asked for` : ''} (${txResult.topup.requestId}) for ${txResult.topup.scopeType}:${txResult.topup.scopeId}`) +
        (txResult.monthlyCeilingChange
          ? ` (monthly ceiling raised from $${txResult.monthlyCeilingChange.previousMonthlyUsdLimit.toFixed(2)} to $${txResult.monthlyCeilingChange.newMonthlyUsdLimit.toFixed(2)})`
          : ''),
      after: {
        requestId: txResult.topup.requestId,
        decision: input.decision,
        requestedUsd,
        ...(approvedUsd !== null ? { approvedUsd } : {}),
        ...(selfAdminOverride ? { selfAdminOverride: true } : {}),
        ...(txResult.monthlyCeilingChange
          ? { monthlyCeilingChange: txResult.monthlyCeilingChange }
          : {}),
        targetPeriod: txResult.topup.targetPeriod,
        expiresAt: txResult.topup.expiresAt,
        decisionNote: txResult.topup.decisionNote,
      },
    });

    if (txResult.monthlyCeilingChange && txResult.policy) {
      await recordAdminAudit(services, req, {
        action: 'budget.update',
        targetType: 'user',
        targetId: txResult.topup.scopeId,
        summary: `Raised user:${txResult.topup.scopeId} monthly ceiling from $${txResult.monthlyCeilingChange.previousMonthlyUsdLimit.toFixed(2)} to $${txResult.monthlyCeilingChange.newMonthlyUsdLimit.toFixed(2)} while approving top-up (${txResult.topup.requestId})`,
        before: { monthlyUsdLimit: txResult.monthlyCeilingChange.previousMonthlyUsdLimit },
        after: {
          monthlyUsdLimit: txResult.monthlyCeilingChange.newMonthlyUsdLimit,
          allowanceSource: txResult.policy.allowanceSource,
          requestId: txResult.topup.requestId,
          source: 'topup.approve',
        },
      });
    }

    const decisionPolicy =
      txResult.policy ??
      (await services.repo
        .getBudgetPolicy(txResult.topup.scopeType, txResult.topup.scopeId)
        .catch(() => null));
    const decisionLimitLabel =
      input.decision === 'approved'
        ? buildNewLimitLabel(
            txResult.topup.scopeType,
            decisionPolicy,
            txResult.topup.targetPeriod,
            now,
            txResult.monthlyCeilingChange,
          )
        : null;

    // Non-blocking Slack/Teams/email decision notification (includes requester)
    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: input.decision,
      scopeLabel: `${txResult.topup.scopeType}:${txResult.topup.scopeName || txResult.topup.scopeId}`,
      scopeType: txResult.topup.scopeType,
      scopeId: txResult.topup.scopeId,
      targetPeriod: txResult.topup.targetPeriod,
      hasMonthlyCap: decisionPolicy ? !Boolean(decisionPolicy.monthlyUncapped) : undefined,
      newLimitLabel: decisionLimitLabel,
      amountUsd: decidedUsd,
      requestedUsd: approvedUsd !== null ? requestedUsd : null,
      durationDays: txResult.topup.durationDays,
      actorLabel: approverEmail,
      requesterLabel: `${txResult.topup.requesterName} (${txResult.topup.requesterEmail})`,
      requesterEmail: txResult.topup.requesterEmail,
      request: txResult.topup,
      note: txResult.topup.decisionNote,
      expiresAt: txResult.topup.expiresAt,
      requestId: txResult.topup.requestId,
    });

    return {
      topup: txResult.topup,
      policy: txResult.policy,
      ...(txResult.monthlyCeilingChange
        ? { monthlyCeilingChange: txResult.monthlyCeilingChange }
        : {}),
    };
  });

  // 1-Click Ops Emergency Ad-Hoc Top-Up (bypasses approval queue, logs audit record)
  app.post('/api/v1/topups/emergency', async (req, reply) => {
    const rawBody =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    const hasExplicitDurationDays =
      rawBody !== null && rawBody.durationDays !== undefined && rawBody.durationDays !== null;
    const normalizedBody =
      rawBody && rawBody.durationDays === null ? { ...rawBody, durationDays: undefined } : req.body;
    const input = parseOrReply(EmergencyTopUpInputSchema, normalizedBody, reply);
    if (!input) return;
    const extraInput = parseOrReply(TopUpExpiresAtExtensionSchema, req.body ?? {}, reply);
    if (!extraInput) return;
    if (hasExplicitDurationDays && Boolean(extraInput.expiresAt)) {
      return reply.code(400).send({
        error: 'Provide either a number of days or an expiry date, not both.',
        code: 'VALIDATION_ERROR',
      });
    }

    const authUser = getAuthenticatedUser(req);
    const emergencyOwnerUserId = resolveActorOwnerUserId(authUser, req);
    const emergencyActorIds = getActorIdentityIds(authUser, emergencyOwnerUserId);
    if (
      authUser &&
      authUser.role !== 'org_admin' &&
      authUser.role !== 'bu_admin' &&
      authUser.role !== 'team_manager'
    ) {
      return reply.code(403).send({
        error: 'Only organization admins, business unit admins, or team managers can apply emergency top-ups',
        code: 'FORBIDDEN_ROLE',
      });
    }
    if (authUser && authUser.role === 'team_manager') {
      if (input.scopeType !== 'user') {
        return reply.code(403).send({
          error: 'Team managers can only boost individual members of their own team.',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (emergencyActorIds.has(input.scopeId)) {
        return reply.code(403).send({
          error: 'You cannot grant an emergency boost to your own account.',
          code: 'SELF_CAP_EDIT_FORBIDDEN',
        });
      }
      const targetUser = await services.repo.getUser(input.scopeId);
      if (!targetUser || !(await isUserMemberOfTeam(services, targetUser, authUser.teamId))) {
        return reply.code(403).send({
          error: 'Team managers can only boost active members of their own team.',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (targetUser.status !== 'active') {
        return reply.code(409).send({
          error: 'You can only boost active team members.',
          code: 'TARGET_USER_INACTIVE',
        });
      }
      if (targetUser.role === 'org_admin' || targetUser.role === 'bu_admin') {
        return reply.code(403).send({
          error: 'Team managers cannot apply emergency boosts to organization or business unit admins.',
          code: 'FORBIDDEN_ROLE',
        });
      }
    }
    if (authUser && authUser.role === 'bu_admin') {
      if (input.scopeType === 'org') {
        return reply.code(403).send({
          error: 'BU admins cannot apply emergency top-ups at the organization level',
          code: 'BU_SCOPE_FORBIDDEN',
        });
      }
      if (input.scopeType === 'bu') {
        if (input.scopeId === authUser.buId) {
          return reply.code(403).send({
            error:
              'Segregation of duties violation: BU admins cannot apply emergency top-ups to their own business unit envelope. Escalate to an organization administrator.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        return reply.code(403).send({
          error: 'BU admins cannot apply emergency top-ups to another business unit',
          code: 'BU_SCOPE_FORBIDDEN',
        });
      }
      if (input.scopeType === 'team') {
        const targetTeam = await services.repo.getTeam(input.scopeId);
        if (!targetTeam || targetTeam.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only apply emergency top-ups to teams in their own business unit',
            code: 'BU_SCOPE_FORBIDDEN',
          });
        }
      }
      if (input.scopeType === 'user') {
        if (emergencyActorIds.has(input.scopeId)) {
          return reply.code(403).send({
            error:
              'Segregation of duties violation: BU admins cannot apply emergency top-ups to their own personal account.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        const targetUser = await services.repo.getUser(input.scopeId);
        if (!targetUser || targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only apply emergency top-ups to users in their own business unit',
            code: 'BU_SCOPE_FORBIDDEN',
          });
        }
        if (targetUser.role === 'org_admin') {
          return reply.code(403).send({
            error: 'BU admins cannot apply emergency top-ups to organization administrators',
            code: 'FORBIDDEN_ROLE',
          });
        }
      }
    }
    const opsSettings = await services.repo.getOpsSettings();
    if (
      authUser &&
      authUser.role === 'org_admin' &&
      opsSettings.allowOrgAdminSelfApproval === false &&
      input.scopeType === 'user' &&
      emergencyActorIds.has(input.scopeId)
    ) {
      return reply.code(403).send({
        error:
          'Segregation of duties policy requires a second organization administrator to apply an emergency top-up to your own account.',
        code: 'SELF_APPROVAL_FORBIDDEN',
      });
    }
    const now = new Date();
    const nowIso = now.toISOString();
    const resetTz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const explicitExp = resolveExplicitExpiresAtIso(extraInput.expiresAt, now, resetTz);
    if (explicitExp.error) {
      return reply.code(400).send({ error: explicitExp.error, code: 'VALIDATION_ERROR' });
    }
    const emergencyTargetPeriod =
      input.targetPeriod ?? (input.scopeType === 'user' ? 'daily' : 'monthly');
    let expiresAt: string;
    let effectiveDurationDays = input.durationDays;
    let notificationDurationDays = input.durationDays;
    if (explicitExp.iso) {
      expiresAt = explicitExp.iso;
      const expMs = Date.parse(explicitExp.iso);
      effectiveDurationDays = clampTopUpDurationDays(now.getTime(), expMs);
      notificationDurationDays = Math.max(1, Math.ceil((expMs - now.getTime()) / DAY_MS));
    } else if (!hasExplicitDurationDays && input.scopeType !== 'user') {
      expiresAt = computeEndOfBillingMonthIso(now, resetTz, billingCycleStartDay);
      const expMs = Date.parse(expiresAt);
      effectiveDurationDays = clampTopUpDurationDays(now.getTime(), expMs);
      notificationDurationDays = Math.max(1, Math.ceil((expMs - now.getTime()) / DAY_MS));
    } else if (input.scopeType === 'user' && emergencyTargetPeriod === 'daily') {
      expiresAt = computeDailyTopUpExpiresAt(now, input.durationDays, resetTz);
    } else {
      expiresAt = new Date(now.getTime() + input.durationDays * DAY_MS).toISOString();
    }
    if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
      const maxApproveUsd = getTopUpLimitUsd(authUser.role, opsSettings);
      const ceilingDays = explicitExp.iso
        ? Math.max(notificationDurationDays, countLocalCalendarDaysSpanned(now, expiresAt, resetTz))
        : countLocalCalendarDaysSpanned(now, expiresAt, resetTz);
      const totalUsd =
        input.scopeType === 'user' && emergencyTargetPeriod === 'daily'
          ? Number((input.amountUsd * ceilingDays).toFixed(4))
          : Number(input.amountUsd.toFixed(4));
      if (maxApproveUsd !== null && totalUsd > maxApproveUsd + 1e-9) {
        const escalationRole =
          authUser.role === 'team_manager'
            ? 'business unit or organization admin'
            : 'organization admin';
        return reply.code(403).send({
          error: `This boost totals $${totalUsd.toFixed(2)}, which is above your $${maxApproveUsd.toFixed(2)} limit. Ask a ${escalationRole} to grant it.`,
          code: 'APPROVAL_LIMIT_EXCEEDED',
        });
      }
    }
    const operatorEmail = resolveActorEmail(req, 'ops-oncall@enterprise.local', input.operatorEmail);

    const existingPolicy = await services.repo.getBudgetPolicy(input.scopeType, input.scopeId);
    if (!existingPolicy) {
      return reply.code(404).send({
        error: `Budget policy for ${input.scopeType}:${input.scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }

    let requesterUserId: string | undefined;
    if (input.scopeType !== 'org') {
      if (input.scopeType === 'user') {
        requesterUserId = input.scopeId;
      } else {
        const opUser = await services.repo.getUserByEmail(operatorEmail);
        const users = opUser ? [opUser] : await services.repo.listUsers();
        requesterUserId = users[0]?.userId;
      }
    }

    // Create the audit topup_requests row FIRST inside withTransaction so the exact
    // `auditRecord.requestId` is stored as the policy grantId and revoking works reliably.
    const { updatedPolicy, auditRecord } = await services.repo.withTransaction(async () => {
      let createdAudit = null;
      if (input.scopeType !== 'org' && requesterUserId) {
        createdAudit = await services.repo.createTopUpRequest({
          requesterUserId,
          submittedByUserId: authUser ? (emergencyOwnerUserId || authUser.userId) : null,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          requestedUsd: input.amountUsd,
          durationDays: effectiveDurationDays,
          targetPeriod: emergencyTargetPeriod,
          justification: `[OPS EMERGENCY TOP-UP] ${input.reason}`,
          status: 'approved',
          approverEmail: operatorEmail,
          decisionNote: 'Granted immediately via Ops emergency top-up.',
          decidedAt: nowIso,
          expiresAt,
          createdAt: nowIso,
        });
      }
      const grantId = createdAudit?.requestId ?? `emg-${now.getTime().toString(36)}`;
      const credited = await services.repo.applyTopUpToPolicy(
        input.scopeType,
        input.scopeId,
        input.amountUsd,
        expiresAt,
        operatorEmail,
        grantId,
        emergencyTargetPeriod,
      );
      return { updatedPolicy: credited, auditRecord: createdAudit };
    });
    if (!updatedPolicy) {
      return reply.code(404).send({
        error: `Budget policy for ${input.scopeType}:${input.scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    await services.budgetEngine.syncPolicyToRedis(updatedPolicy);

    await recordAdminAudit(services, req, {
      action: 'topup.emergency',
      targetType: input.scopeType,
      targetId: input.scopeId,
      summary: `Applied $${input.amountUsd} emergency top-up (${effectiveDurationDays}d) to ${input.scopeType}:${input.scopeId}`,
      after: {
        amountUsd: input.amountUsd,
        durationDays: effectiveDurationDays,
        expiresAt,
        reason: input.reason,
      },
    });

    // Non-blocking Slack/Teams emergency top-up notification
    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: 'emergency',
      scopeLabel: `${input.scopeType}:${auditRecord?.scopeName || input.scopeId}`,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      targetPeriod: emergencyTargetPeriod,
      hasMonthlyCap: !Boolean(updatedPolicy.monthlyUncapped),
      amountUsd: input.amountUsd,
      durationDays: notificationDurationDays,
      actorLabel: operatorEmail,
      note: input.reason,
      expiresAt,
      requestId: auditRecord?.requestId ?? null,
    });

    return reply.code(201).send({
      policy: updatedPolicy,
      topup: auditRecord,
    });
  });

  // Cancel a pending top-up request (requester or authorized admin) or revoke an active approved grant early
  app.delete<{
    Params: { requestId: string };
    Querystring: { reason?: string };
    Body?: { reason?: string };
  }>('/api/v1/topups/:requestId', async (req, reply) => {
    const targetReq = await services.repo.getTopUpRequest(req.params.requestId);
    if (!targetReq) {
      return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
    }
    if (targetReq.status !== 'pending' && targetReq.status !== 'approved') {
      return reply.code(409).send({
        error: `Top-up request is already '${targetReq.status}' and cannot be canceled or revoked`,
        code: 'ALREADY_DECIDED',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser) {
      if (authUser.role === 'finops_viewer' || authUser.role === 'security_auditor') {
        return reply.code(403).send({
          error: 'Read-only roles cannot cancel or revoke top-up requests',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const cancelActorIds = getActorIdentityIds(authUser, resolveActorOwnerUserId(authUser, req));
      const isRequesterCancelingPending =
        targetReq.status === 'pending' &&
        (Boolean(targetReq.requesterUserId && cancelActorIds.has(targetReq.requesterUserId)) ||
          Boolean(targetReq.submittedByUserId && cancelActorIds.has(targetReq.submittedByUserId)));

      if (!isRequesterCancelingPending) {
        if (authUser.role === 'developer') {
          return reply.code(403).send({
            error:
              targetReq.status === 'approved'
                ? 'Developers cannot revoke approved top-up grants; contact an administrator'
                : 'Developers can only cancel their own pending top-up requests',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
        if (authUser.role === 'team_manager') {
          if (targetReq.scopeType === 'bu') {
            return reply.code(403).send({
              error: 'Team managers cannot cancel or revoke business unit top-up requests',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
          if (targetReq.scopeType === 'team') {
            return reply.code(403).send({
              error:
                targetReq.scopeId === authUser.teamId
                  ? 'Team managers cannot revoke team-level top-up grants; contact a BU or organization administrator'
                  : 'Team managers cannot cancel or revoke top-ups for another team',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
          if (targetReq.scopeType === 'user') {
            const targetUser = await services.repo.getUser(targetReq.scopeId);
            if (!targetUser || targetUser.teamId !== authUser.teamId) {
              return reply.code(403).send({
                error: 'Team managers can only cancel or revoke top-ups for members of their own team',
                code: 'FORBIDDEN_TEAM_SCOPE',
              });
            }
            if (targetUser.role === 'org_admin' || targetUser.role === 'bu_admin') {
              return reply.code(403).send({
                error:
                  'Team managers cannot cancel or revoke top-up grants belonging to organization or BU administrators',
                code: 'FORBIDDEN_ROLE_ESCALATION',
              });
            }
          }
        } else if (authUser.role === 'bu_admin') {
          if (targetReq.scopeType === 'bu') {
            return reply.code(403).send({
              error:
                targetReq.scopeId === authUser.buId
                  ? 'BU admins cannot revoke business unit-level top-up grants on their own business unit; contact an organization administrator'
                  : 'BU admins cannot cancel or revoke top-ups for another business unit',
              code:
                targetReq.scopeId === authUser.buId
                  ? 'SELF_CAP_EDIT_FORBIDDEN'
                  : 'FORBIDDEN_BU_SCOPE',
            });
          }
          if (targetReq.scopeType === 'team') {
            const targetTeam = await services.repo.getTeam(targetReq.scopeId);
            if (!targetTeam || targetTeam.buId !== authUser.buId) {
              return reply.code(403).send({
                error: 'BU admins can only cancel or revoke top-ups for teams in their own business unit',
                code: 'FORBIDDEN_BU_SCOPE',
              });
            }
          }
          if (targetReq.scopeType === 'user') {
            const targetUser = await services.repo.getUser(targetReq.scopeId);
            if (!targetUser || targetUser.buId !== authUser.buId) {
              return reply.code(403).send({
                error: 'BU admins can only cancel or revoke top-ups for users in their own business unit',
                code: 'FORBIDDEN_BU_SCOPE',
              });
            }
            if (targetUser.role === 'org_admin') {
              return reply.code(403).send({
                error:
                  'BU admins cannot cancel or revoke personal top-up grants belonging to organization administrators',
                code: 'FORBIDDEN_ROLE_ESCALATION',
              });
            }
          }
        }
      }
    }

    const bodyReason =
      req.body && typeof req.body === 'object' && typeof (req.body as { reason?: unknown }).reason === 'string'
        ? (req.body as { reason: string }).reason.trim()
        : '';
    const queryReason = typeof req.query?.reason === 'string' ? req.query.reason.trim() : '';
    const reason = bodyReason || queryReason || null;
    const actorEmail = resolveActorEmail(req, 'org-admin@enterprise.local');
    const deleteActorIds = getActorIdentityIds(authUser, resolveActorOwnerUserId(authUser, req));
    const requesterOwnPendingOnly = Boolean(
      authUser &&
        authUser.role !== 'org_admin' &&
        targetReq.status === 'pending' &&
        (Boolean(targetReq.requesterUserId && deleteActorIds.has(targetReq.requesterUserId)) ||
          Boolean(targetReq.submittedByUserId && deleteActorIds.has(targetReq.submittedByUserId))),
    );
    const allowedStatuses: ReadonlyArray<'pending' | 'approved'> = requesterOwnPendingOnly
      ? ['pending']
      : ['pending', 'approved'];

    const result = await services.repo.cancelOrRevokeTopUpRequest(
      targetReq.requestId,
      actorEmail,
      reason,
      { allowedStatuses },
    );
    if (!result) {
      return reply.code(409).send({
        error: 'Top-up request could not be canceled or revoked (state changed concurrently)',
        code: 'ALREADY_DECIDED',
      });
    }
    const priorStatus = result.priorStatus ?? targetReq.status;

    if (result.policy) {
      await services.budgetEngine.syncPolicyToRedis(result.policy);
    }

    await recordAdminAudit(services, req, {
      action: 'topup.revoked',
      targetType: targetReq.scopeType,
      targetId: targetReq.scopeId,
      summary:
        priorStatus === 'approved'
          ? `Revoked active $${result.revokedGrantUsd.toFixed(2)} top-up grant (${targetReq.requestId}) for ${targetReq.scopeType}:${targetReq.scopeId}`
          : `Canceled pending $${targetReq.requestedUsd.toFixed(2)} top-up request (${targetReq.requestId}) for ${targetReq.scopeType}:${targetReq.scopeId}`,
      before: {
        requestId: targetReq.requestId,
        status: priorStatus,
        requestedUsd: targetReq.requestedUsd,
        expiresAt: targetReq.expiresAt,
      },
      after: {
        requestId: result.topup.requestId,
        status: result.topup.status,
        revokedGrantUsd: result.revokedGrantUsd,
        decisionNote: result.topup.decisionNote,
        activeTopupGrants: result.policy?.activeTopupGrants ?? [],
      },
    });

    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: 'revoked',
      scopeLabel: `${targetReq.scopeType}:${targetReq.scopeName || targetReq.scopeId}`,
      amountUsd:
        priorStatus === 'approved'
          ? result.revokedGrantUsd || (targetReq.approvedUsd ?? targetReq.requestedUsd)
          : targetReq.requestedUsd,
      durationDays: targetReq.durationDays,
      actorLabel: actorEmail,
      requesterLabel: `${targetReq.requesterName} (${targetReq.requesterEmail})`,
      note: result.topup.decisionNote,
      requestId: targetReq.requestId,
    });

    return {
      canceled: true,
      revoked: priorStatus === 'approved',
      topup: result.topup,
      policy: result.policy,
      revokedGrantUsd: result.revokedGrantUsd,
    };
  });
}
