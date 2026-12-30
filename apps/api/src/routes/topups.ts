import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import {
  CreateTopUpInputSchema,
  DecideTopUpInputSchema,
  EmergencyTopUpInputSchema,
  TopUpsQuerySchema,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  formatDisplayCurrency,
  microUsdToUsd,
  type BudgetPolicy,
  type OpsSettings,
  type TopUpRequest,
  type User,
  type UserRole,
} from '@agy/shared';
import { dispatchAlert, type AlertSeverity } from '../services/alertDispatcher.js';
import {
  getLocalMidnightIsoInTz,
  getMonthKey,
  getMonthStartIsoInTz,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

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
    const baseHost = (opsSettings.controlPlaneHost || services.config.controlPlaneHost || '')
      .trim()
      .replace(/\/+$/, '');
    const inboxPath = params.requestId
      ? `/inbox?item=${encodeURIComponent(`request:${params.requestId}`).replace(/%3A/g, ':')}`
      : '/inbox?kind=request';
    const approvalLink = baseHost ? `${baseHost}${inboxPath}` : inboxPath;
    const usdStr = `$${amountUsd.toFixed(2)}`;
    const noteText = params.note?.trim() || '';

    let slackText: string;
    let teamsTitle: string;
    let teamsSummary: string;
    let teamsColor: string;
    let teamsBody: string;
    let severity: AlertSeverity = 'info';

    if (event === 'created') {
      slackText =
        `Top-Up Approval Requested: ${actorLabel} requested +${usdStr} (${durationDays}d) for ${scopeLabel}.` +
        (noteText ? ` Justification: "${noteText}".` : '') +
        ` Review: ${approvalLink}`;
      teamsTitle = `Budget Top-Up Approval Needed (+${usdStr})`;
      teamsSummary = `Top-Up Request (+${usdStr}) — ${scopeLabel}`;
      teamsColor = '2E6FFF';
      teamsBody =
        `**Requester:** ${actorLabel}\n\n**Scope:** ${scopeLabel}\n\n**Duration:** ${durationDays} days` +
        (noteText ? `\n\n**Justification:** ${noteText}` : '') +
        `\n\n[Review & Decide](${approvalLink})`;
    } else if (event === 'approved') {
      const askedFor =
        typeof params.requestedUsd === 'number' ? `$${params.requestedUsd.toFixed(2)}` : null;
      slackText =
        `Top-Up Approved: ${actorLabel} approved +${usdStr}${askedFor ? ` instead of the ${askedFor} asked for` : ''} (${durationDays}d) for ${scopeLabel}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (params.expiresAt ? `; expires ${params.expiresAt}` : '') +
        (noteText ? `. Note: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Approved (+${usdStr})`;
      teamsSummary = `Top-Up Approved (+${usdStr}) — ${scopeLabel}`;
      teamsColor = '1E8E3E';
      teamsBody =
        `**Approver:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}\n\n**Amount:** +${usdStr} (${durationDays} days)` +
        (askedFor ? `\n\n**Asked for:** +${askedFor}` : '') +
        (params.expiresAt ? `\n\n**Expires At:** ${params.expiresAt}` : '') +
        (noteText ? `\n\n**Decision Note:** ${noteText}` : '');
    } else if (event === 'auto_approved') {
      slackText =
        `Top-Up Auto-Approved: policy:auto_approve granted +${usdStr} (${durationDays}d) for ${scopeLabel}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (params.expiresAt ? `; expires ${params.expiresAt}` : '') +
        (noteText ? `. Justification: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Auto-Approved (+${usdStr})`;
      teamsSummary = `Top-Up Auto-Approved (+${usdStr}) — ${scopeLabel}`;
      teamsColor = '1E8E3E';
      teamsBody =
        `**Decision:** policy:auto_approve` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}\n\n**Amount:** +${usdStr} (${durationDays} days)` +
        (params.expiresAt ? `\n\n**Expires At:** ${params.expiresAt}` : '') +
        (noteText ? `\n\n**Justification:** ${noteText}` : '');
    } else if (event === 'rejected') {
      severity = 'warning';
      slackText =
        `Top-Up Rejected: ${actorLabel} rejected +${usdStr} (${durationDays}d) request for ${scopeLabel}` +
        (params.requesterLabel ? ` (requested by ${params.requesterLabel})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Rejected (+${usdStr})`;
      teamsSummary = `Top-Up Rejected (+${usdStr}) — ${scopeLabel}`;
      teamsColor = 'D93025';
      teamsBody =
        `**Reviewer:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}\n\n**Requested Amount:** +${usdStr} (${durationDays} days)` +
        (noteText ? `\n\n**Decision Note:** ${noteText}` : '');
    } else if (event === 'revoked') {
      severity = 'warning';
      slackText =
        `Top-Up Canceled/Revoked: ${actorLabel} canceled or revoked +${usdStr} (${durationDays}d) top-up for ${scopeLabel}` +
        (params.requesterLabel ? ` (requester: ${params.requesterLabel})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Budget Top-Up Revoked (+${usdStr})`;
      teamsSummary = `Top-Up Revoked (+${usdStr}) — ${scopeLabel}`;
      teamsColor = 'D93025';
      teamsBody =
        `**Actor:** ${actorLabel}` +
        (params.requesterLabel ? `\n\n**Requester:** ${params.requesterLabel}` : '') +
        `\n\n**Scope:** ${scopeLabel}\n\n**Amount:** +${usdStr} (${durationDays} days)` +
        (noteText ? `\n\n**Reason:** ${noteText}` : '');
    } else {
      severity = 'warning';
      slackText =
        `Emergency Top-Up Applied: ${actorLabel} applied +${usdStr} (${durationDays}d) emergency boost to ${scopeLabel}` +
        (params.expiresAt ? ` (expires ${params.expiresAt})` : '') +
        (noteText ? `. Reason: "${noteText}"` : '') +
        `.`;
      teamsTitle = `Emergency Budget Top-Up Applied (+${usdStr})`;
      teamsSummary = `Emergency Top-Up (+${usdStr}) — ${scopeLabel}`;
      teamsColor = 'F29900';
      teamsBody =
        `**Operator:** ${actorLabel}\n\n**Scope:** ${scopeLabel}\n\n**Amount:** +${usdStr} (${durationDays} days)` +
        (params.expiresAt ? `\n\n**Expires At:** ${params.expiresAt}` : '') +
        (noteText ? `\n\n**Reason:** ${noteText}` : '');
    }

    await dispatchAlert(
      services,
      {
        category: 'topup',
        severity,
        title: teamsTitle,
        summary: teamsSummary,
        text: slackText,
        markdownBody: teamsBody,
        themeColor: teamsColor,
        dedupKey: params.requestId ? `topup:${event}:${params.requestId}` : undefined,
        metadata: {
          event,
          scopeLabel,
          amountUsd,
          ...(typeof params.requestedUsd === 'number'
            ? { requestedUsd: params.requestedUsd }
            : {}),
          durationDays,
          actorLabel,
          requesterLabel: params.requesterLabel ?? null,
          expiresAt: params.expiresAt ?? null,
          requestId: params.requestId ?? null,
        },
      },
      { log, opsSettings },
    );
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
  authUser?: User;
  opsSettings: Pick<
    OpsSettings,
    'topupBuAdminThresholdUsd' | 'topupOrgAdminThresholdUsd' | 'allowOrgAdminSelfApproval'
  >;
  userById?: ReadonlyMap<string, Pick<User, 'userId' | 'buId' | 'teamId'>> | null;
  teamBuById?: ReadonlyMap<string, string> | null;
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
    'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'
  >,
  ctx: TopUpCanDecideContext,
): TopUpCanDecideEvaluation {
  const { authUser, opsSettings, userById, teamBuById } = ctx;
  const buAdminThreshold = opsSettings.topupBuAdminThresholdUsd ?? 0;
  const orgAdminThreshold = opsSettings.topupOrgAdminThresholdUsd ?? 0;

  const maxApproveUsd = authUser ? getTopUpLimitUsd(authUser.role, opsSettings) : null;

  if (request.status !== 'pending') {
    return { allowed: false, reason: 'not_pending', maxApproveUsd, selfAdminOverride: false };
  }
  if (!authUser) {
    return { allowed: true, reason: null, maxApproveUsd: null, selfAdminOverride: false }; // dev_open
  }
  const isSelfRequester = authUser.userId === request.requesterUserId;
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
      request.scopeType === 'team'
        ? teamBuById?.get(request.scopeId) === authUser.buId
        : userById?.get(request.scopeId)?.buId === authUser.buId;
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
  const inTeamScope = userById?.get(request.scopeId)?.teamId === authUser.teamId;
  return inTeamScope
    ? { allowed: true, reason: null, maxApproveUsd }
    : { allowed: false, reason: 'out_of_scope', maxApproveUsd };
}

export function canDecideTopUp(
  request: Pick<
    TopUpRequest,
    'status' | 'requesterUserId' | 'scopeType' | 'scopeId' | 'requestedUsd'
  >,
  ctx: TopUpCanDecideContext,
): boolean {
  return evaluateTopUpCanDecide(request, ctx).allowed;
}

/** Undoes an approval when there is no budget left to add the amount to. */
class MissingBudgetError extends Error {}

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
  const requestedMs = now.getTime() + durationDays * 86_400_000;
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
    const input = parseOrReply(CreateTopUpInputSchema, req.body, reply);
    if (!input) return;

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
        if (input.scopeType === 'team' && input.scopeId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Developers can only request team top-ups for their own team',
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
        if (input.scopeType === 'team' && input.scopeId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only request team top-ups for their own team',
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

    // Derive requesterUserId strictly from authenticated user unless caller is org_admin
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

    // Policy-driven Auto-Approve: when topupAutoApproveMaxUsd > 0, user-scope request <= cap,
    // and the target `(scopeType, scopeId)` has not already auto-approved in the current billing month.
    // Serialized per target inside `withTransaction` so concurrent requests cannot double-approve.
    const opsSettings = await services.repo.getOpsSettings();
    const autoApproveMaxUsd = opsSettings.topupAutoApproveMaxUsd ?? 0;
    if (
      autoApproveMaxUsd > 0 &&
      input.scopeType === 'user' &&
      input.requestedUsd <= autoApproveMaxUsd
    ) {
      const now = new Date();
      const nowIso = now.toISOString();
      const monthStartIso = getMonthStartIsoInTz(
        now,
        normalizeTimeZone(opsSettings.defaultResetTimezone),
        normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay),
      );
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

          const expiresAt = computeAutoApproveExpiresAt(
            now,
            input.durationDays,
            opsSettings.defaultResetTimezone,
            opsSettings.billingCycleStartDay,
          );
          const autoDecisionNote = `Auto-approved by policy:auto_approve (<= $${autoApproveMaxUsd.toFixed(2)} USD monthly self-serve limit)`;
          const autoCreated = await services.repo.createTopUpRequest({
            requesterUserId,
            scopeType: input.scopeType,
            scopeId: input.scopeId,
            requestedUsd: input.requestedUsd,
            durationDays: input.durationDays,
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
          summary: `Auto-approved $${created.requestedUsd} user top-up (${created.requestId}) under $${autoApproveMaxUsd.toFixed(2)} policy ceiling`,
          after: {
            requestId: created.requestId,
            requestedUsd: created.requestedUsd,
            durationDays: created.durationDays,
            decidedBy: 'policy:auto_approve',
            expiresAt: created.expiresAt,
            topupAutoApproveMaxUsd: autoApproveMaxUsd,
          },
        });

        void dispatchTopUpWebhookNotification({
          services,
          log: req.log,
          event: 'auto_approved',
          scopeLabel: `${created.scopeType}:${created.scopeName || created.scopeId}`,
          amountUsd: created.requestedUsd,
          durationDays: created.durationDays,
          actorLabel: 'policy:auto_approve',
          requesterLabel: `${requester.displayName} (${requester.email})`,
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

    const created = await services.repo.createTopUpRequest({
      requesterUserId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      requestedUsd: input.requestedUsd,
      durationDays: input.durationDays,
      targetPeriod,
      justification: input.justification,
      status: 'pending',
    });

    // Non-blocking approver notification via configured alert channels (BUD-05)
    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: 'created',
      scopeLabel: `${created.scopeType}:${created.scopeName || created.scopeId}`,
      amountUsd: created.requestedUsd,
      durationDays: created.durationDays,
      actorLabel: `${requester.displayName} (${requester.email})`,
      note: created.justification,
      requestId: created.requestId,
    });

    return reply.code(201).send(created);
  });

  // Approve or Reject a pending Top-Up request (atomic transition prevents double-credit race)
  app.post<{ Params: { id: string } }>('/api/v1/topups/:id/decide', async (req, reply) => {
    const input = parseOrReply(DecideTopUpInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const opsSettings = await services.repo.getOpsSettings();
    let selfAdminOverride = false;
    if (authUser) {
      const targetReq = await services.repo.getTopUpRequest(req.params.id);
      if (!targetReq) {
        return reply.code(404).send({ error: 'Top-up request not found', code: 'NOT_FOUND' });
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
        const isSelfRequester = authUser.userId === targetReq.requesterUserId;
        const isOrgAdminSelfAllowed =
          authUser.role === 'org_admin' && opsSettings.allowOrgAdminSelfApproval !== false;
        const isManagerOwnEnvelope =
          authUser.role === 'team_manager' &&
          ((targetReq.scopeType === 'team' && targetReq.scopeId === authUser.teamId) ||
            (targetReq.scopeType === 'user' && targetReq.scopeId === authUser.userId));
        const isBuAdminOwnEnvelope =
          authUser.role === 'bu_admin' &&
          ((targetReq.scopeType === 'bu' && targetReq.scopeId === authUser.buId) ||
            (targetReq.scopeType === 'user' && targetReq.scopeId === authUser.userId));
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

        // The amount asked for and the amount granted must both be within the approver's limit.
        const limitError = findTopUpLimitError(
          authUser.role,
          Math.max(targetReq.requestedUsd, input.approvedUsd ?? 0),
          opsSettings,
        );
        if (limitError) {
          return reply.code(403).send(limitError);
        }
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const approverEmail = resolveActorEmail(req, 'org-admin@enterprise.local', input.approverEmail);

    const money = (usd: number) =>
      formatDisplayCurrency(usd, {
        currency: opsSettings.displayCurrency,
        exchangeRateToUsd: opsSettings.exchangeRateToUsd,
      });

    // The decision and the extra budget are saved together or not at all.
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

      const expiresAt =
        input.decision === 'approved'
          ? new Date(now.getTime() + existing.durationDays * 86_400_000).toISOString()
          : null;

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
      if (input.decision === 'approved' && expiresAt) {
        updatedPolicy = await services.repo.applyTopUpToPolicy(
          existing.scopeType,
          existing.scopeId,
          approvedUsd ?? existing.requestedUsd,
          expiresAt,
          approverEmail,
          existing.requestId,
        );
        if (!updatedPolicy) throw new MissingBudgetError();
      }

      return { kind: 'ok' as const, topup: updatedTopup, policy: updatedPolicy };
    };
    let txResult: Awaited<ReturnType<typeof decide>>;
    try {
      txResult = await services.repo.withTransaction(decide);
    } catch (err) {
      if (!(err instanceof MissingBudgetError)) throw err;
      return reply.code(422).send({
        error: 'This request is for a budget that no longer exists. It is still waiting for a decision.',
        code: 'SCOPE_NOT_FOUND',
      });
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
    }

    const { approvedUsd = null, requestedUsd } = txResult.topup;
    const decidedUsd = approvedUsd ?? requestedUsd;
    await recordAdminAudit(services, req, {
      action: selfAdminOverride ? 'topup.self_approve_admin' : `topup.${input.decision}`,
      targetType: txResult.topup.scopeType,
      targetId: txResult.topup.scopeId,
      summary: selfAdminOverride
        ? `Org admin self-approved $${decidedUsd} top-up${approvedUsd !== null ? ` instead of the $${requestedUsd} asked for` : ''} (${txResult.topup.requestId}) for ${txResult.topup.scopeType}:${txResult.topup.scopeId}`
        : `${input.decision === 'approved' ? 'Approved' : 'Rejected'} $${decidedUsd} top-up${approvedUsd !== null ? ` instead of the $${requestedUsd} asked for` : ''} (${txResult.topup.requestId}) for ${txResult.topup.scopeType}:${txResult.topup.scopeId}`,
      after: {
        requestId: txResult.topup.requestId,
        decision: input.decision,
        requestedUsd,
        ...(approvedUsd !== null ? { approvedUsd } : {}),
        ...(selfAdminOverride ? { selfAdminOverride: true } : {}),
        targetPeriod: txResult.topup.targetPeriod,
        expiresAt: txResult.topup.expiresAt,
        decisionNote: txResult.topup.decisionNote,
      },
    });

    // Non-blocking Slack/Teams decision notification
    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: input.decision,
      scopeLabel: `${txResult.topup.scopeType}:${txResult.topup.scopeName || txResult.topup.scopeId}`,
      amountUsd: decidedUsd,
      requestedUsd: approvedUsd !== null ? requestedUsd : null,
      durationDays: txResult.topup.durationDays,
      actorLabel: approverEmail,
      requesterLabel: `${txResult.topup.requesterName} (${txResult.topup.requesterEmail})`,
      note: txResult.topup.decisionNote,
      expiresAt: txResult.topup.expiresAt,
      requestId: txResult.topup.requestId,
    });

    return {
      topup: txResult.topup,
      policy: txResult.policy,
    };
  });

  // 1-Click Ops Emergency Ad-Hoc Top-Up (bypasses approval queue, logs audit record)
  app.post('/api/v1/topups/emergency', async (req, reply) => {
    const input = parseOrReply(EmergencyTopUpInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
      return reply.code(403).send({
        error: 'Only organization or business unit administrators can apply emergency top-ups',
        code: 'FORBIDDEN_ROLE',
      });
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
        if (input.scopeId === authUser.userId) {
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
    if (authUser) {
      const opsSettings = await services.repo.getOpsSettings();
      const limitError = findTopUpLimitError(authUser.role, input.amountUsd, opsSettings);
      if (limitError) {
        return reply.code(403).send(limitError);
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + input.durationDays * 86_400_000).toISOString();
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

    const emergencyTargetPeriod =
      input.targetPeriod ?? (input.scopeType === 'user' ? 'daily' : 'monthly');

    // Create the audit topup_requests row FIRST inside withTransaction so the exact
    // `auditRecord.requestId` is stored as the policy grantId and revoking works reliably.
    const { updatedPolicy, auditRecord } = await services.repo.withTransaction(async () => {
      let createdAudit = null;
      if (input.scopeType !== 'org' && requesterUserId) {
        createdAudit = await services.repo.createTopUpRequest({
          requesterUserId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          requestedUsd: input.amountUsd,
          durationDays: input.durationDays,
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
      summary: `Applied $${input.amountUsd} emergency top-up (${input.durationDays}d) to ${input.scopeType}:${input.scopeId}`,
      after: {
        amountUsd: input.amountUsd,
        durationDays: input.durationDays,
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
      amountUsd: input.amountUsd,
      durationDays: input.durationDays,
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

      const isRequesterCancelingPending =
        targetReq.status === 'pending' && authUser.userId === targetReq.requesterUserId;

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
    const priorStatus = targetReq.status;

    const result = await services.repo.cancelOrRevokeTopUpRequest(
      targetReq.requestId,
      actorEmail,
      reason,
    );
    if (!result) {
      return reply.code(409).send({
        error: 'Top-up request could not be canceled or revoked (state changed concurrently)',
        code: 'ALREADY_DECIDED',
      });
    }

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
