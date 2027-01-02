import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_DOWNGRADE_MAP,
  FORECAST_HISTORY_DAYS,
  IssueKeyInputSchema,
  PROJECT_TEAM_ID_HEADER,
  SelfEnrollInputSchema,
  TokenExchangeInputSchema,
  addDaysToDateKey,
  buildDeveloperCoachingSummary,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  forecastMonthEnd,
  getBillingMonthBounds,
  getDefaultModelPricing,
  isModelVisibleToUser,
  microUsdToUsd,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type DeveloperCoachingSummary,
  type IssueKeyResponse,
  type ModelRouteSyncStatus,
  type PortalCacheHitPoint,
  type PortalMeResponse,
  type PortalRunningTotalSeries,
  type PortalWhoAmIResponse,
  type ResolvedUserHierarchy,
  type SelfEnrollResponse,
  type TokenExchangeResponse,
  type User,
} from '@agy/shared';
import type { AuthMethod } from '@agy/shared';
import {
  CLIENT_LATEST_VERSION,
  resolveEffectiveExtensionPublisherId,
} from '../config.js';
import {
  getLocalMidnightIsoInTz,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  aggregatePersonalUsageBuckets,
  computePersonalAllowanceMeta,
  computePersonalToolStats,
  computeSharedPoolNotice,
  fetchPersonalRecentRequests,
  getBurnDayKeys,
  isSyntheticProbeRecord,
  readRequestedProjectTeamId,
  resolvePersonalUsageTeams,
} from '../services/personalUsageService.js';
import { isEmailDomainAllowedForSource } from '../services/multiIdpUserResolver.js';
import { applyInheritedAllowanceForUser } from '../services/memberAllowanceSync.js';
import { resolveUsageWindow } from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  computeEffectiveUserStatus,
  getAuthenticatedSource,
  getAuthenticatedUser,
  getIapIdentity,
  isCohortExpired,
  isOrgWideRole,
  parseOrReply,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  resolvePublicEndpoints,
  syncTeamToLiteLlm,
  tryAutoProvisionIapUser,
  type AppServices,
} from './context.js';
import { mapMdmProvider } from './models.js';

function toResolvedHierarchy(user: {
  orgId: string;
  buId: string;
  teamId: string;
  userId: string;
  email: string;
  displayName: string;
  role: ResolvedUserHierarchy['role'];
}): ResolvedUserHierarchy {
  return {
    orgId: user.orgId,
    buId: user.buId,
    teamId: user.teamId,
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
  };
}

function isAdminRole(role: string): boolean {
  return role === 'org_admin' || role === 'bu_admin';
}

function deriveDisplayNameFromEmail(email: string): string {
  const localPart = email.split('@')[0] ?? '';
  const formatted = localPart
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

async function resolveIapSelfEnrollPolicy(
  services: AppServices,
  idpConfig: Awaited<ReturnType<AppServices['repo']['getIdpConfig']>>,
) {
  const allSources = await services.repo.listIdpSources();
  const gcpSources = allSources.filter((s) => s.provider === 'gcp_cloud_identity');
  const primaryGcpSource =
    gcpSources.find((s) => s.isPrimary) ??
    gcpSources.find((s) => s.enabled) ??
    null;
  const gcpSourceDisabled = gcpSources.length > 0 && (!primaryGcpSource || !primaryGcpSource.enabled);
  const effectiveUnmappedPolicy = gcpSourceDisabled
    ? 'deny'
    : (primaryGcpSource?.unmappedUserPolicy ?? idpConfig.unmappedUserPolicy);
  const preferredDefaultTeamId = primaryGcpSource?.defaultTeamId ?? idpConfig.defaultTeamId ?? null;
  const domainCheckSource = {
    allowedDomains: primaryGcpSource?.allowedDomains ?? [],
    gcpDomain: primaryGcpSource?.gcpDomain || idpConfig.gcpDomain || '',
    provider: 'gcp_cloud_identity' as const,
  };
  return {
    effectiveUnmappedPolicy,
    preferredDefaultTeamId,
    domainCheckSource,
  };
}

export function registerPortalRoutes(app: FastifyInstance, services: AppServices): void {
  // Identify signed-in user via session cookie, OIDC Bearer, or Google Cloud Run IAP headers
  app.get('/api/v1/portal/whoami', async (req) => {
    const authUser = getAuthenticatedUser(req);
    const authSource = getAuthenticatedSource(req);
    const iapIdentity = getIapIdentity(req);
    const [teams, onboardingState, idpConfig] = await Promise.all([
      services.repo.listTeams(),
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
    ]);
    const iapPolicy = await resolveIapSelfEnrollPolicy(services, idpConfig);
    const configuredDefaultTeam = iapPolicy.preferredDefaultTeamId
      ? teams.find(
          (t) =>
            t.teamId === iapPolicy.preferredDefaultTeamId &&
            t.active &&
            !isCohortExpired(t.expiresAt),
        )
      : undefined;
    const defaultTeamId = configuredDefaultTeam?.teamId ?? null;
    const onboardingCompleted = onboardingState.completed;

    if (authUser) {
      const derivedAuthMethod: AuthMethod =
        req.authContext?.authMethod ??
        (authSource === 'iap'
          ? 'iap'
          : authSource === 'oidc'
            ? 'oidc'
            : authUser.userId.startsWith('pat:')
              ? 'pat'
              : 'password');
      const response: PortalWhoAmIResponse = {
        authenticated: true,
        authSource: authSource ?? 'oidc',
        authMethod: derivedAuthMethod,
        email: authUser.email,
        user: {
          ...authUser,
          mustChangePassword: Boolean(authUser.mustChangePassword),
        },
        defaultTeamId,
        onboardingCompleted,
        canSelfEnroll: false,
      };
      return response;
    }

    if (iapIdentity) {
      let matchedUser = await services.repo.getUserByEmail(iapIdentity.email);
      if (!matchedUser) {
        matchedUser = resolveAllowlistedServiceAccountUser(services, {
          email: iapIdentity.email,
          subject: iapIdentity.subject,
          provider: 'gcp_cloud_identity',
        });
      }
      if (!matchedUser) {
        matchedUser = await tryAutoProvisionIapUser(services, iapIdentity);
      }
      const domainAllowed = isEmailDomainAllowedForSource(
        iapIdentity.email.toLowerCase(),
        iapPolicy.domainCheckSource,
      );
      const canSelfEnroll =
        matchedUser === null &&
        iapPolicy.effectiveUnmappedPolicy === 'jit_default_team' &&
        domainAllowed &&
        defaultTeamId !== null;
      const response: PortalWhoAmIResponse = {
        authenticated: true,
        authSource: 'iap',
        authMethod: 'iap',
        email: iapIdentity.email,
        user: matchedUser
          ? {
              ...matchedUser,
              mustChangePassword: Boolean(matchedUser.mustChangePassword),
            }
          : null,
        defaultTeamId,
        onboardingCompleted,
        canSelfEnroll,
      };
      return response;
    }

    const response: PortalWhoAmIResponse = {
      authenticated: false,
      authSource: 'none',
      email: null,
      user: null,
      defaultTeamId,
      onboardingCompleted,
      canSelfEnroll: services.config.authMode === 'dev_open',
    };
    return response;
  });

  // Self-enroll an IAP-authenticated (or pilot) developer with default personal quota
  app.post('/api/v1/portal/self-enroll', async (req, reply) => {
    const input = parseOrReply(SelfEnrollInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const iapIdentity = getIapIdentity(req);

    // When IAP identity is present, ALWAYS bind email to the IAP header to prevent spoofing
    let effectiveEmail: string | undefined;
    if (iapIdentity) {
      effectiveEmail = iapIdentity.email.toLowerCase();
    } else if (authUser && !isAdminRole(authUser.role)) {
      effectiveEmail = authUser.email.toLowerCase();
    } else {
      effectiveEmail = input.email?.toLowerCase() ?? authUser?.email.toLowerCase();
    }

    if (!effectiveEmail) {
      return reply.code(400).send({
        error: 'Email is required for self-enrollment when no IAP identity is present',
        code: 'EMAIL_REQUIRED',
      });
    }

    const isAdminCaller = Boolean(authUser && isAdminRole(authUser.role));
    const existing = await services.repo.getUserByEmail(effectiveEmail);
    if (existing) {
      if (authUser && authUser.role === 'bu_admin') {
        if (existing.buId !== authUser.buId) {
          return reply.code(403).send({
            error: `Business unit administrators can only enroll users within their own business unit ('${authUser.buId}').`,
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(existing.role)) {
          return reply.code(403).send({
            error: 'Business unit administrators cannot inspect or enroll org-wide accounts.',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!isAdminCaller && existing.status !== 'active') {
        return reply.code(403).send({
          error: `Account is '${existing.status}' and cannot self-enroll.`,
          code: 'USER_INACTIVE',
        });
      }
      const existingPolicy = await services.repo.getBudgetPolicy('user', existing.userId);
      const response: SelfEnrollResponse = {
        user: existing,
        policy: existingPolicy,
        created: false,
      };
      return reply.code(200).send(response);
    }

    const idpConfig = await services.repo.getIdpConfig();
    const iapPolicy = await resolveIapSelfEnrollPolicy(services, idpConfig);

    // For all IAP-authenticated modes (not only authMode === 'gcp_identity'), enforce per-source
    // allowedDomains and unmappedUserPolicy ('deny' vs 'jit_default_team') after group auto-provision.
    if (iapIdentity) {
      if (!isEmailDomainAllowedForSource(effectiveEmail, iapPolicy.domainCheckSource)) {
        return reply.code(403).send({
          error: 'Your email domain is not authorized for self-enrollment.',
          code: 'EMAIL_DOMAIN_NOT_ALLOWED',
        });
      }
      const autoProvisioned = await tryAutoProvisionIapUser(services, iapIdentity);
      if (autoProvisioned) {
        const policy = await services.repo.getBudgetPolicy('user', autoProvisioned.userId);
        await recordAdminAudit(services, req, {
          action: 'user.self_enrolled',
          targetType: 'user',
          targetId: autoProvisioned.userId,
          buId: autoProvisioned.buId,
          actorEmail: iapIdentity.email.toLowerCase(),
          actorRole: autoProvisioned.role,
          authSource: 'iap',
          summary: `Auto-provisioned user '${autoProvisioned.email}' via IAP self-enroll`,
          after: {
            userId: autoProvisioned.userId,
            email: autoProvisioned.email,
            displayName: autoProvisioned.displayName,
            buId: autoProvisioned.buId,
            teamId: autoProvisioned.teamId,
            role: autoProvisioned.role,
            status: autoProvisioned.status,
            idpProvider: autoProvisioned.idpProvider,
          },
        });
        const response: SelfEnrollResponse = {
          user: autoProvisioned,
          policy,
          created: true,
        };
        return reply.code(201).send(response);
      }
      if (iapPolicy.effectiveUnmappedPolicy === 'deny') {
        return reply.code(403).send({
          error:
            'Your account is not in an authorized group linked to a team. Contact your organization administrator for access.',
          code: 'UNMAPPED_IDP_GROUP',
        });
      }
    }

    const configuredDefaultTeamId = iapPolicy.preferredDefaultTeamId ?? idpConfig.defaultTeamId ?? null;
    if (!isAdminCaller && input.teamId && input.teamId !== configuredDefaultTeamId) {
      return reply.code(403).send({
        error: 'Self-enrollment is restricted to the organization default team.',
        code: 'FORBIDDEN_TEAM_SCOPE',
      });
    }

    let targetTeam: Awaited<ReturnType<AppServices['repo']['getTeam']>> = null;
    if (isAdminCaller && input.teamId) {
      targetTeam = await services.repo.getTeam(input.teamId);
      if (!targetTeam) {
        return reply.code(404).send({
          error: `Team '${input.teamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
      if (!targetTeam.active) {
        return reply.code(400).send({
          error: `Team '${input.teamId}' is not active`,
          code: 'TEAM_INACTIVE',
        });
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return reply.code(400).send({
          error: `Team '${input.teamId}' cohort has expired`,
          code: 'COHORT_EXPIRED',
        });
      }
    } else {
      if (!configuredDefaultTeamId) {
        return reply.code(400).send({
          error: 'No default team is configured for developer self-enrollment',
          code: 'NO_ACTIVE_TEAM',
        });
      }
      targetTeam = await services.repo.getTeam(configuredDefaultTeamId);
      if (!targetTeam || !targetTeam.active) {
        return reply.code(400).send({
          error: 'No active default team available for developer self-enrollment',
          code: 'NO_ACTIVE_TEAM',
        });
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return reply.code(400).send({
          error: 'The configured default team cohort has expired',
          code: 'COHORT_EXPIRED',
        });
      }
    }

    if (authUser && authUser.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
      return reply.code(403).send({
        error: `Business unit administrators can only enroll users into teams within their own business unit ('${authUser.buId}').`,
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const displayName = input.displayName ?? deriveDisplayNameFromEmail(effectiveEmail);
    const idpProvider = iapIdentity ? 'gcp_cloud_identity' : idpConfig.activeProvider;
    const idpSubject = iapIdentity
      ? `iap:${iapIdentity.subject || effectiveEmail}`
      : `self-enroll:${effectiveEmail}`;

    let createdUser: User;
    try {
      createdUser = await services.repo.createUser({
        email: effectiveEmail,
        displayName,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        role: 'developer',
        status: 'active',
        idpProvider,
        idpSubject,
      });
    } catch (err) {
      const raced = await services.repo.getUserByEmail(effectiveEmail);
      if (raced) {
        if (authUser && authUser.role === 'bu_admin') {
          if (raced.buId !== authUser.buId) {
            return reply.code(403).send({
              error: `Business unit administrators can only enroll users within their own business unit ('${authUser.buId}').`,
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
          if (isOrgWideRole(raced.role)) {
            return reply.code(403).send({
              error: 'Business unit administrators cannot inspect or enroll org-wide accounts.',
              code: 'FORBIDDEN_ROLE_ESCALATION',
            });
          }
        }
        if (!isAdminCaller && raced.status !== 'active') {
          return reply.code(403).send({
            error: `Account is '${raced.status}' and cannot self-enroll.`,
            code: 'USER_INACTIVE',
          });
        }
        const racedPolicy = await services.repo.getBudgetPolicy('user', raced.userId);
        const response: SelfEnrollResponse = {
          user: raced,
          policy: racedPolicy,
          created: false,
        };
        return reply.code(200).send(response);
      }
      throw err;
    }

    const policy = await applyInheritedAllowanceForUser(
      services,
      createdUser,
      iapIdentity ? `iap-self-enroll:${effectiveEmail}` : 'portal-self-enroll',
    );
    await services.budgetEngine.syncUserIdentityToRedis(createdUser);

    await recordAdminAudit(services, req, {
      action: 'user.self_enrolled',
      targetType: 'user',
      targetId: createdUser.userId,
      buId: createdUser.buId,
      ...(authUser
        ? {}
        : {
            actorEmail: iapIdentity ? iapIdentity.email.toLowerCase() : createdUser.email,
            actorRole: 'developer',
          }),
      summary: authUser
        ? `Enrolled user '${createdUser.email}' into team '${targetTeam.name}' via portal self-enroll`
        : `Self-enrolled user '${createdUser.email}' into team '${targetTeam.name}'`,
      after: {
        userId: createdUser.userId,
        email: createdUser.email,
        displayName: createdUser.displayName,
        buId: createdUser.buId,
        teamId: createdUser.teamId,
        role: createdUser.role,
        status: createdUser.status,
        idpProvider: createdUser.idpProvider,
      },
    });

    const response: SelfEnrollResponse = {
      user: createdUser,
      policy,
      created: true,
    };
    return reply.code(201).send(response);
  });

  // Developer Self-Serve Portal Context
  app.get<{ Querystring: { userId?: string; email?: string; range?: string; teamId?: string | string[] } }>(
    '/api/v1/portal/me',
    async (req, reply) => {
      const rawRange = typeof req.query.range === 'string' ? req.query.range.trim() : '';
      const validFixedRanges = new Set(['mtd', '7d', '14d', '30d']);
      const isMonthRange = /^\d{4}-(0[1-9]|1[0-2])$/.test(rawRange);
      if (rawRange && !validFixedRanges.has(rawRange) && !isMonthRange) {
        return reply.code(400).send({
          error: "Invalid range parameter. Expected 'mtd', '7d', '14d', '30d', or 'YYYY-MM'.",
          code: 'VALIDATION_ERROR',
        });
      }
      const periodRange = rawRange || 'mtd';

      const authUser = getAuthenticatedUser(req);
      let requestedUserId = req.query.userId;
      let requestedEmail = req.query.email;

      if (authUser && !isAdminRole(authUser.role)) {
        if (
          (requestedUserId && requestedUserId !== authUser.userId) ||
          (requestedEmail && requestedEmail.toLowerCase() !== authUser.email.toLowerCase())
        ) {
          return reply.code(403).send({
            error: 'Administrator permissions are required to view another user’s usage profile.',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
        requestedUserId = authUser.userId;
        requestedEmail = undefined;
      }

      // O(1) targeted single-user + 4-scope resolution (avoids full-org 1,000+ user Redis MGET fan-out)
      const [opsSettings, tree] = await Promise.all([
        services.repo.getOpsSettings(),
        buildHierarchyTree(services, { includeUsers: false, authUser }),
      ]);

      let targetUser: User | null = null;
      if (requestedUserId) {
        targetUser = await services.repo.getUser(requestedUserId);
      } else if (requestedEmail) {
        targetUser = await services.repo.getUserByEmail(requestedEmail);
      } else {
        const iap = getIapIdentity(req);
        if (authUser) {
          targetUser = await services.repo.getUser(authUser.userId);
          // Synthetic allowlisted admin service accounts (`sa:*`) have virtual `orgId/buId/teamId = 'system'`
          // and no row in `users`; fall through to the first active user below rather than 404ing.
          if (!targetUser && !authUser.userId.startsWith('sa:')) {
            targetUser = authUser;
          }
        } else if (iap) {
          targetUser = await services.repo.getUserByEmail(iap.email);
        }
        if (!targetUser) {
          const activeUsers = await services.repo.listUsers({ status: 'active', limit: 1 });
          targetUser =
            activeUsers[0] ?? (await services.repo.listUsers({ limit: 1 }))[0] ?? null;
        }
      }

      if (!targetUser) {
        return reply.code(404).send({ error: 'Developer profile not found', code: 'USER_NOT_FOUND' });
      }

      // SEC-07: Enforce strict bu_admin BU isolation (never allow cross-BU or org_admin impersonation)
      if (authUser?.role === 'bu_admin' && targetUser.userId !== authUser.userId) {
        if (targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'Business unit admins can only view usage profiles within their own business unit.',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (targetUser.role === 'org_admin') {
          return reply.code(403).send({
            error: 'Business unit admins cannot view an organization administrator’s usage profile.',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }

      const orgNode =
        tree.organizations.find((o) => o.orgId === targetUser!.orgId) ?? tree.organizations[0];
      const buNode = orgNode?.businessUnits.find((b) => b.buId === targetUser!.buId);
      const teamNode = buNode?.teams.find((t) => t.teamId === targetUser!.teamId);
      if (!orgNode || !buNode || !teamNode) {
        return reply.code(404).send({ error: 'Developer hierarchy scope not found', code: 'USER_NOT_FOUND' });
      }

      const [
        userScopeSnaps,
        userPolicy,
        keys,
        recentTopups,
        models,
        enrolledDevicesPage,
        servedSet,
        userMemberships,
      ] = await Promise.all([
        services.budgetEngine.getUserScopeSnapshots(targetUser),
        services.repo.getBudgetPolicy('user', targetUser.userId),
        services.repo.listIssuedKeys({ userId: targetUser.userId }),
        services.repo.listTopUpRequests({ requesterUserId: targetUser.userId }),
        services.repo.listModels(),
        services.repo.listEnrolledDevices({
          userId: targetUser.userId,
          page: 1,
          pageSize: 50,
        }),
        services.litellmClient.isRemote
          ? services.litellmClient.listServedModels().catch(() => null)
          : Promise.resolve(null),
        services.repo.listUserMemberships(targetUser.userId).catch(() => []),
      ]);
      const allUserTeamIds = Array.from(
        new Set([targetUser.teamId, ...userMemberships.map((m) => m.teamId)].filter(Boolean)),
      );

      // Compute effective allowed models via strict intersection: Org ∩ BU ∩ Team ∩ User
      const allowLists = [
        orgNode.policy.allowedModelIds,
        buNode.policy.allowedModelIds,
        teamNode.policy.allowedModelIds,
        userPolicy?.allowedModelIds,
      ];
      let effectiveAllowedSet: Set<string> | null = null;
      for (const rawList of allowLists) {
        if (!Array.isArray(rawList) || rawList.length === 0) continue;
        const norm = new Set(rawList.map((id) => resolveModelAlias(id.trim())).filter(Boolean));
        if (norm.size === 0) continue;
        if (effectiveAllowedSet === null) {
          effectiveAllowedSet = norm;
        } else {
          const prevSet: Set<string> = effectiveAllowedSet;
          const next = new Set<string>();
          for (const id of prevSet) {
            if (norm.has(id)) next.add(id);
          }
          effectiveAllowedSet = next;
        }
      }
      const effectiveAllowedModels = models
        .filter((m) => {
          const lifecycle = m.lifecycleStatus ?? 'active';
          let routeSyncStatus: ModelRouteSyncStatus;
          if (servedSet !== null) {
            const isServed =
              servedSet.has(m.modelId) || servedSet.has(resolveModelAlias(m.modelId));
            routeSyncStatus =
              lifecycle === 'draft' && !isServed
                ? 'draft_not_routed'
                : isServed
                  ? m.litellmModelId
                    ? 'synced'
                    : 'config_yaml'
                  : 'drift_missing_in_gateway';
          } else {
            routeSyncStatus = lifecycle === 'draft' ? 'draft_not_routed' : 'offline';
          }
          return isModelVisibleToUser(
            { ...m, routeSyncStatus },
            {
              teamId: targetUser.teamId,
              teamIds: allUserTeamIds,
              allowedModelIds: effectiveAllowedSet,
            },
          );
        })
        .map((m) => ({
          modelId: m.modelId,
          displayName: m.displayName,
          provider: m.provider,
          tier: m.tier,
        }));

      const now = new Date();
      const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
      const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
      const { dayKey: todayKey, monthKey, monthStartIso } = getPeriodKeys(
        now,
        tz,
        billingCycleStartDay,
      );
      const { startDate: monthStartDate, nextStartDate: nextMonthStartDate, days: daysInMonth } =
        getBillingMonthBounds(monthKey, billingCycleStartDay);
      const personalWin = resolveUsageWindow(
        isMonthRange
          ? { range: 'mtd', month: periodRange }
          : { range: periodRange as 'mtd' | '7d' | '14d' | '30d' },
        now,
        tz,
        billingCycleStartDay,
      );
      const personalDays = personalWin.dayKeys.filter((d) => d <= personalWin.todayKey);
      const burnDayKeys = getBurnDayKeys(todayKey);
      const coachingSinceIso = [monthStartIso, getLocalMidnightIsoInTz(burnDayKeys[0], tz)].sort()[0];
      const historySinceIso = [
        monthStartIso,
        getLocalMidnightIsoInTz(addDaysToDateKey(todayKey, -FORECAST_HISTORY_DAYS), tz),
      ].sort()[0];
      const useBq = services.bqTelemetry.isFinOpsEnabled;
      const daysElapsed =
        Math.round((Date.parse(todayKey) - Date.parse(monthStartDate)) / 86_400_000) + 1;

      const [userBuckets, teamBuckets, userSignals, userRawTools, recentRequests, personalDeepDive] =
        await Promise.all([
          useBq
            ? services.bqTelemetry
                .getUsageAnalyticsBuckets({ userId: targetUser.userId, sinceIso: historySinceIso }, tz)
                .catch(() => [])
            : services.repo.getUsageAnalyticsBuckets(
                { userId: targetUser.userId, sinceIso: historySinceIso },
                tz,
              ),
          useBq
            ? services.bqTelemetry
                .getUsageAnalyticsBuckets({ teamId: targetUser.teamId, sinceIso: monthStartIso }, tz)
                .catch(() => [])
            : services.repo.getUsageAnalyticsBuckets(
                { teamId: targetUser.teamId, sinceIso: monthStartIso },
                tz,
              ),
          useBq
            ? services.bqTelemetry
                .getEfficiencyAndFrictionSignals({ userId: targetUser.userId, sinceIso: monthStartIso })
                .catch(() => [])
            : services.repo.getEfficiencyAndFrictionSignals({
                userId: targetUser.userId,
                sinceIso: monthStartIso,
              }),
          services.bqTelemetry.isToolUsageEnabled
            ? services.bqTelemetry
                .listToolUsageEventsForRange({
                  userId: targetUser.userId,
                  sinceIso: coachingSinceIso,
                  eventKind: 'tool_execution',
                  limit: 2000,
                })
                .catch(() => [])
            : services.repo
                .listToolUsageEvents({
                  userId: targetUser.userId,
                  sinceIso: coachingSinceIso,
                  eventKind: 'tool_execution',
                  limit: 2000,
                })
                .then((r) => r.events)
                .catch(() => []),
          fetchPersonalRecentRequests(services, targetUser.userId).catch(() => []),
          (useBq
            ? services.bqTelemetry.getPersonalDeepDive(
                targetUser.userId,
                personalWin.sinceIso,
                personalWin.untilIso,
                {
                  timeZone: tz,
                  daysInMonth,
                  daysElapsed,
                  days: personalDays,
                },
              )
            : services.repo.getPersonalDeepDive(
                targetUser.userId,
                personalWin.sinceIso,
                personalWin.untilIso,
                tz,
              )
          ).catch(() => null),
        ]);

      const topTools = computePersonalToolStats(userRawTools)
        .slice(0, 6)
        .map(({ toolName, category, mcpServer, invocations, errorRatePct, avgDurationMs }) => ({
          toolName,
          category,
          mcpServer,
          invocations,
          errorRatePct,
          avgDurationMs,
        }));

      const catalogById = new Map(models.map((m) => [resolveModelAlias(m.modelId), m]));
      const personalAgg = aggregatePersonalUsageBuckets({
        buckets: userBuckets,
        catalogById,
        todayKey,
        monthStartDate,
        burnDayKeys,
      });

      const {
        personalInputTok,
        personalCachedTok,
        personalOutputCostUsd,
        personalThinkingCostUsd,
        personalReqsMtd,
        personalSpendMtd,
        coachingTopModels: topModels,
      } = personalAgg;

      let teamIn = 0;
      let teamCached = 0;
      for (const tb of teamBuckets) {
        if (isSyntheticProbeRecord(tb)) continue;
        teamIn += tb.inputTokens;
        teamCached += tb.cachedInputTokens;
      }
      const teamAvgCacheHitPct = teamIn > 0 ? (teamCached / teamIn) * 100 : null;
      const personalCacheHitRatePct =
        personalInputTok > 0 ? (personalCachedTok / personalInputTok) * 100 : 0;
      const personalOutThinkUsd = personalOutputCostUsd + personalThinkingCostUsd;
      const thinkingCostSharePct =
        personalOutThinkUsd > 0 ? (personalThinkingCostUsd / personalOutThinkUsd) * 100 : 0;

      let longContextRequests = 0;
      for (const sig of userSignals) {
        const resolved = resolveModelAlias(sig.servedModel);
        const pricing = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
        if (pricing && pricing.longContextMultiplier > 1.0 && pricing.longContextThreshold > 0) {
          longContextRequests +=
            pricing.longContextThreshold <= 100_000
              ? sig.over100kRequests
              : pricing.longContextThreshold <= 200_000
                ? sig.over200kRequests
                : sig.over272kRequests;
        }
      }
      const userMonthlySnap = userScopeSnaps.find((s) => s.scope === 'user_monthly');
      const userDailySnap = userScopeSnaps.find((s) => s.scope === 'user_daily');
      const fallbackPolicy = {
        policyId: `fallback-user-${targetUser.userId}`,
        scopeType: 'user' as const,
        scopeId: targetUser.userId,
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: null,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        tempTopupUsd: 0,
        tempTopupExpiresAt: null,
        resetTimezone: opsSettings.defaultResetTimezone || 'UTC',
        updatedBy: null,
        updatedAt: now.toISOString(),
      };
      const effectivePol = userPolicy ?? fallbackPolicy;
      // With BigQuery, the gateway writes usage there and not to SQL, so take whichever has more.
      const monthlySpendUsd = Math.max(
        userMonthlySnap?.spendAfterUsd ?? 0,
        useBq ? personalSpendMtd : 0,
      );
      const dailySpendUsd = Math.max(
        userDailySnap?.spendAfterUsd ?? 0,
        useBq ? personalAgg.windows.today.spendUsd : 0,
      );
      const effectiveLimitUsd = userMonthlySnap?.effectiveLimitUsd ?? effectivePol.monthlyUsdLimit;
      const activeTopupUsd = Math.max(0, Number((effectiveLimitUsd - effectivePol.monthlyUsdLimit).toFixed(4)));
      const isAheadOfSnapshot = monthlySpendUsd > (userMonthlySnap?.spendAfterUsd ?? 0);
      const utilizationPct = isAheadOfSnapshot
        ? computeUtilizationPct(
            monthlySpendUsd,
            effectiveLimitUsd,
            Boolean(effectivePol.monthlyUncapped),
          )
        : (userMonthlySnap?.pctAfter ?? 0);
      const monthlyStatus = isAheadOfSnapshot
        ? computeBudgetStatus(utilizationPct, effectivePol)
        : (userMonthlySnap?.status ?? 'healthy');
      // Without a daily cap the snapshot says 0, which would read as "nothing allowed".
      const dailyLimitUsd =
        effectivePol.dailyUsdLimit === null || effectivePol.dailyUsdLimit === undefined
          ? null
          : (userDailySnap?.effectiveLimitUsd ?? effectivePol.dailyUsdLimit);
      const dailyUtilizationPct =
        dailyLimitUsd !== null && dailyLimitUsd > 0
          ? computeUtilizationPct(dailySpendUsd, dailyLimitUsd)
          : null;
      const activeKeyCount = keys.filter(
        (k) => !k.revokedAt && Date.parse(k.expiresAt) > now.getTime(),
      ).length;
      const { status: userStatus, ...userRest } = targetUser;

      const baseUserMetrics = {
        policy: effectivePol,
        monthlySpendUsd,
        monthlySpendMicroUsd: Math.round(monthlySpendUsd * 1_000_000),
        inflightUsd: 0,
        baseLimitUsd: effectivePol.monthlyUsdLimit,
        activeTopupUsd,
        effectiveLimitUsd,
        monthlyUncapped: Boolean(effectivePol.monthlyUncapped),
        topupExpiresAt: activeTopupUsd > 0 ? effectivePol.tempTopupExpiresAt : null,
        dailySpendUsd,
        dailyLimitUsd,
        utilizationPct,
        dailyUtilizationPct,
        status: monthlyStatus,
        requestCount: personalReqsMtd,
        downgradedCount: 0,
        blockedCount: 0,
      };
      const { effectiveStatus, limitingScope } = computeEffectiveUserStatus({
        userMetrics: baseUserMetrics,
        teamMetrics: teamNode,
        buMetrics: buNode,
        orgMetrics: orgNode,
      });

      const userNode = {
        ...userRest,
        ...baseUserMetrics,
        userStatus,
        activeKeyCount,
        limitingScope,
        effectiveStatus,
      };

      const gwHost = opsSettings.gatewayPublicHost;
      const cpHost = opsSettings.controlPlaneHost;
      const publicEndpoints = resolvePublicEndpoints(opsSettings, services.config);

      const coaching: DeveloperCoachingSummary = buildDeveloperCoachingSummary({
        mtdSpendUsd: Math.max(monthlySpendUsd, personalSpendMtd),
        effectiveLimitUsd,
        monthlyUncapped: Boolean(effectivePol.monthlyUncapped),
        downgradePct: effectivePol.downgradePct,
        hardStopPct: effectivePol.hardStopPct,
        daysElapsed:
          Math.round((Date.parse(todayKey) - Date.parse(monthStartDate)) / 86_400_000) + 1,
        daysInMonth,
        todayKey,
        personalCacheHitRatePct,
        teamAvgCacheHitPct,
        thinkingCostSharePct,
        longContextRequests,
        totalRequests: personalReqsMtd,
        dailyHistory: personalAgg.dailySpend,
        dailyBurn14d: personalAgg.dailyBurn14d.map(({ date, spendUsd, requests }) => ({
          date,
          spendUsd,
          requests,
        })),
        topModels,
      });
      coaching.topTools = topTools;

      const extensionPublisherId = resolveEffectiveExtensionPublisherId(
        opsSettings.extensionPublisherId,
        services.config,
      );
      const clientVersionTag = `v${(services.config.clientLatestVersion || CLIENT_LATEST_VERSION).replace(/^v/i, '')}`;
      const enabledCatalogEntries = models.filter(
        (m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft',
      );
      const allowedCatalogEntries = effectiveAllowedModels
        .map((m) => catalogById.get(resolveModelAlias(m.modelId)))
        .filter((m): m is (typeof models)[number] => Boolean(m));
      const fallbackActiveModel =
        pickCheapestEconomyModel(enabledCatalogEntries) ?? enabledCatalogEntries[0] ?? models[0];
      const snippetModels =
        effectiveAllowedModels.length > 0
          ? effectiveAllowedModels
          : fallbackActiveModel
            ? [
                {
                  modelId: fallbackActiveModel.modelId,
                  displayName: fallbackActiveModel.displayName,
                  provider: fallbackActiveModel.provider,
                  tier: fallbackActiveModel.tier,
                },
              ]
            : [];
      const cheapestAllowed = pickCheapestEconomyModel(allowedCatalogEntries);
      const defaultSnippetModel =
        snippetModels.find((m) => m.tier === 'flash' && m.provider === 'google') ??
        snippetModels.find((m) => m.tier === 'flash') ??
        (cheapestAllowed
          ? snippetModels.find((m) => m.modelId === cheapestAllowed.modelId)
          : undefined) ??
        snippetModels.find((m) => m.tier === 'flash_lite') ??
        snippetModels[0];
      const defaultModelId =
        defaultSnippetModel?.modelId ?? opsSettings.defaultDowngradeModelId ?? '';
      const snippetModelIdsCsv = snippetModels.map((m) => m.modelId).join(',');
      const flashTierIds = snippetModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
      const explicitFlashLiteIds = snippetModels
        .filter((m) => m.tier === 'flash_lite')
        .map((m) => m.modelId);
      const flashLiteTierIds =
        explicitFlashLiteIds.length > 0
          ? explicitFlashLiteIds
          : flashTierIds.length > 0
            ? [flashTierIds[0]]
            : defaultModelId
              ? [defaultModelId]
              : [];
      const proTierIds = snippetModels
        .filter((m) => m.tier === 'pro' || m.tier === 'frontier')
        .map((m) => m.modelId);
      const defaultFlashId = flashTierIds[0] ?? defaultModelId;
      const defaultFlashLiteId = flashLiteTierIds[0] ?? defaultModelId;
      const defaultProId =
        snippetModels.find((m) => m.tier === 'pro' && m.provider === 'google')?.modelId ??
        proTierIds[0] ??
        defaultModelId;
      const snippetModelList = snippetModels.map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: mapMdmProvider(m.provider),
        ...(m.tier !== 'flash_lite' ? { supportsThinking: true } : {}),
        ...(m.provider === 'anthropic' ? { supportsThoughtCirculation: true } : {}),
      }));

      const personalByDay = new Map(
        (personalDeepDive?.dailySeries ?? []).map((pt) => [pt.day, pt]),
      );
      const alignedDays =
        personalDays.length > 0 ? personalDays : (personalDeepDive?.runningTotal.days ?? []);
      const alignedDailyUsd: number[] = [];
      const alignedCumulativeUsd: number[] = [];
      const alignedCacheHitSeries: PortalCacheHitPoint[] = [];
      let runningUsd = 0;
      for (const day of alignedDays) {
        const pt = personalByDay.get(day);
        const dailyUsd = Number((pt?.dailyUsd ?? 0).toFixed(6));
        runningUsd = Number((runningUsd + dailyUsd).toFixed(6));
        alignedDailyUsd.push(dailyUsd);
        alignedCumulativeUsd.push(runningUsd);
        alignedCacheHitSeries.push({
          day,
          cacheHitPct: pt?.cacheHitPct ?? 0,
          requests: pt?.requests ?? 0,
        });
      }
      const personalMonthlyCapUsd = effectivePol.monthlyUncapped ? 0 : effectiveLimitUsd;
      const personalDowngradeUsd =
        !effectivePol.monthlyUncapped && effectiveLimitUsd > 0
          ? Number((effectiveLimitUsd * (effectivePol.downgradePct / 100)).toFixed(4))
          : null;
      const personalForecast = forecastMonthEnd({
        dailySpend: alignedDays.map((date, idx) => ({ date, spendUsd: alignedDailyUsd[idx] })),
        todayKey,
        monthStartDate,
        nextMonthStartDate,
        monthlyCapUsd: effectivePol.monthlyUncapped ? null : effectiveLimitUsd,
        downgradePct: effectivePol.downgradePct,
        hardStopPct: effectivePol.hardStopPct,
      });
      const runningTotal: PortalRunningTotalSeries = {
        days: alignedDays,
        cumulativeUsd: alignedCumulativeUsd,
        dailyUsd: alignedDailyUsd,
        projectedEomUsd: Number(
          (personalForecast.projectedEomUsd ?? runningUsd).toFixed(4),
        ),
        monthlyCapUsd: personalMonthlyCapUsd,
        downgradeUsd: personalDowngradeUsd,
      };
      const byRepo = personalDeepDive?.byRepo ?? [];
      const byWorkflow = personalDeepDive?.byWorkflow ?? [];
      const telemetryHealth = personalDeepDive?.telemetryHealth ?? {
        otlpActive: false,
        lastOtlpAt: null,
        lastClientVersion: null,
        lastClientSurface: null,
        lastRepoSlug: null,
      };

      const allowanceMeta = computePersonalAllowanceMeta({
        userPolicy,
        teamPolicy: teamNode.policy,
        buPolicy: buNode.policy,
        orgPolicy: orgNode.policy,
        opsSettings,
        scopeNames: {
          orgId: orgNode.orgId,
          orgName: orgNode.name,
          buId: buNode.buId,
          buName: buNode.name,
          teamId: teamNode.teamId,
          teamName: teamNode.name,
        },
        monthlySpendUsd,
        effectiveMonthlyLimitUsd: effectiveLimitUsd,
        monthlyUncapped: Boolean(effectivePol.monthlyUncapped),
        now,
        timeZone: tz,
        billingCycleStartDay,
      });

      const viewer = authUser ?? targetUser;
      const redactSharedPoolDollars = authUser?.role === 'developer';
      const requestedProjectTeamId = readRequestedProjectTeamId({
        headerValue: req.headers[PROJECT_TEAM_ID_HEADER.toLowerCase()],
        queryValue: req.query.teamId,
      });
      // Keep `response.team` and `response.bu` pinned to the user's primary org placement while
      // `availableTeams` carries viewer-scoped per-team snapshots and reuses preloaded primary data.
      // When a secondary project team is selected, compute `sharedPoolNotice` against it so
      // project-team stops and downgrades are visible.
      const personalTeams = await resolvePersonalUsageTeams(services, targetUser, {
        viewer,
        now,
        monthStartIso,
        primaryTeam: teamNode,
        primaryBu: buNode,
        primaryTeamPolicy: teamNode.policy,
        primaryTeamMonthlySpendUsd: teamNode.monthlySpendUsd,
        redactSharedPoolDollars,
        requestedTeamId: requestedProjectTeamId,
      });
      const extraSecondaryIds = personalTeams.availableTeams
        .filter(
          (t) =>
            t.teamId !== teamNode.teamId &&
            !(personalTeams.isSecondarySelected && t.teamId === personalTeams.selectedTeamId) &&
            t.redacted,
        )
        .map((t) => t.teamId);
      const extraSecondaryRedisSnap =
        extraSecondaryIds.length > 0 &&
        typeof services.budgetEngine.getLiveRedisSpendSnapshot === 'function'
          ? await services.budgetEngine
              .getLiveRedisSpendSnapshot(
                { orgIds: [], buIds: [], teamIds: extraSecondaryIds, userIds: [] },
                now,
              )
              .catch(() => null)
          : null;
      const teams: NonNullable<PortalMeResponse['teams']> = await Promise.all(
        personalTeams.availableTeams.map(async (t) => {
          if (t.teamId === teamNode.teamId) {
            return { teamId: t.teamId, name: t.teamName, status: teamNode.status, isPrimary: t.isPrimary };
          }
          if (personalTeams.isSecondarySelected && t.teamId === personalTeams.selectedTeamId) {
            const pol = personalTeams.selectedTeamPolicy;
            if (!pol || pol.monthlyUncapped) {
              return { teamId: t.teamId, name: t.teamName, status: 'healthy', isPrimary: t.isPrimary };
            }
            const lim = computeEffectiveLimitUsd(pol, now);
            const pct = computeUtilizationPct(
              personalTeams.selectedTeamMonthlySpendUsd,
              lim,
              false,
            );
            return {
              teamId: t.teamId,
              name: t.teamName,
              status: computeBudgetStatus(pct, pol, null),
              isPrimary: t.isPrimary,
            };
          }
          const pol = await services.repo.getBudgetPolicy('team', t.teamId).catch(() => null);
          if (!pol || pol.monthlyUncapped) {
            return { teamId: t.teamId, name: t.teamName, status: 'healthy', isPrimary: t.isPrimary };
          }
          const lim = computeEffectiveLimitUsd(pol, now);
          let spendUsd = t.monthlySpentUsd ?? 0;
          if (t.redacted) {
            const sqlMicro = await services.repo
              .getSingleScopeSpendMicroUsd('team_monthly', t.teamId, monthStartIso)
              .catch(() => 0);
            const redisMicro = extraSecondaryRedisSnap?.monthlyByTeam.get(t.teamId) ?? 0;
            spendUsd = Math.max(microUsdToUsd(sqlMicro), microUsdToUsd(redisMicro));
          }
          const pct = computeUtilizationPct(spendUsd, lim, false);
          return {
            teamId: t.teamId,
            name: t.teamName,
            status: computeBudgetStatus(pct, pol, null),
            isPrimary: t.isPrimary,
          };
        }),
      );
      const selectedTeamEntry =
        personalTeams.isSecondarySelected && personalTeams.selectedTeam
          ? teams.find((t) => t.teamId === personalTeams.selectedTeam!.teamId)
          : undefined;
      const noticeTeamId = selectedTeamEntry?.teamId ?? teamNode.teamId;
      const noticeTeamName = selectedTeamEntry?.name ?? teamNode.name;
      const noticeTeamStatus = selectedTeamEntry?.status ?? teamNode.status;
      const effectiveSharedPoolNotice = computeSharedPoolNotice({
        teamStatus: noticeTeamStatus,
        teamName: noticeTeamName,
        buStatus: buNode.status,
        buName: buNode.name,
        orgStatus: orgNode.status,
        orgName: orgNode.name,
        defaultDowngradeModelId: opsSettings.defaultDowngradeModelId,
        catalogById,
        models,
      });
      const resolvedSharedPoolNotice =
        effectiveSharedPoolNotice?.scope === 'team'
          ? {
              ...effectiveSharedPoolNotice,
              teamId: noticeTeamId,
              teamName: noticeTeamName,
            }
          : effectiveSharedPoolNotice;
      const redactBuDollars =
        redactSharedPoolDollars || authUser?.role === 'team_manager';
      const redactOrgDollars =
        redactSharedPoolDollars ||
        authUser?.role === 'team_manager' ||
        authUser?.role === 'bu_admin';
      const response: PortalMeResponse = {
        user: userNode,
        selectedTeamId: personalTeams.selectedTeamId,
        selectedTeamName: personalTeams.selectedTeamName,
        availableTeams: personalTeams.availableTeams,
        teams,
        team: {
          teamId: teamNode.teamId,
          name: teamNode.name,
          managerEmail: teamNode.managerEmail,
          expiresAt: teamNode.expiresAt ?? null,
          monthlySpendUsd: redactSharedPoolDollars ? 0 : teamNode.monthlySpendUsd,
          effectiveLimitUsd: redactSharedPoolDollars ? 0 : teamNode.effectiveLimitUsd,
          monthlyUncapped: Boolean(teamNode.monthlyUncapped ?? teamNode.policy.monthlyUncapped),
          utilizationPct: redactSharedPoolDollars ? 0 : teamNode.utilizationPct,
          downgradePct: teamNode.policy.downgradePct,
          status: teamNode.status,
          ...(redactSharedPoolDollars ? { redacted: true } : {}),
        },
        bu: {
          buId: buNode.buId,
          name: buNode.name,
          monthlySpendUsd: redactBuDollars ? 0 : buNode.monthlySpendUsd,
          effectiveLimitUsd: redactBuDollars ? 0 : buNode.effectiveLimitUsd,
          monthlyUncapped: Boolean(buNode.monthlyUncapped ?? buNode.policy.monthlyUncapped),
          utilizationPct: redactBuDollars ? 0 : buNode.utilizationPct,
          downgradePct: buNode.policy.downgradePct,
          status: buNode.status,
          ...(redactBuDollars ? { redacted: true } : {}),
        },
        org: {
          orgId: orgNode.orgId,
          name: orgNode.name,
          monthlySpendUsd: redactOrgDollars ? 0 : orgNode.monthlySpendUsd,
          effectiveLimitUsd: redactOrgDollars ? 0 : orgNode.effectiveLimitUsd,
          monthlyUncapped: Boolean(orgNode.monthlyUncapped ?? orgNode.policy.monthlyUncapped),
          utilizationPct: redactOrgDollars ? 0 : orgNode.utilizationPct,
          downgradePct: orgNode.policy.downgradePct,
          status: orgNode.status,
          ...(redactOrgDollars ? { redacted: true } : {}),
        },
        periodRange,
        runningTotal,
        cacheHitSeries: alignedCacheHitSeries,
        byRepo,
        byWorkflow,
        telemetryHealth,
        sharedPoolNotice: resolvedSharedPoolNotice,
        allowanceMeta,
        gatewayPublicHost: gwHost,
        controlPlaneHost: cpHost,
        brokerPublicUrl: publicEndpoints.brokerPublicUrl,
        setupBaseUrl: publicEndpoints.setupBaseUrl,
        deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
        zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
        maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
        enrolledDevices: enrolledDevicesPage.items,
        distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
        distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? false,
        distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
        distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
        distTerminalAgentEnabled: opsSettings.distTerminalAgentEnabled ?? false,
        allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
        claudeCodeEnabled: opsSettings.claudeCodeEnabled ?? false,
        codexEnabled: opsSettings.codexEnabled ?? false,
        primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
        extensionPublisherId,
        extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
        officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
        hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
        allowPhase1StaticKeys:
          opsSettings.deploymentProfile === 'government_citizen'
            ? false
            : opsSettings.allowPhase1StaticKeys,
        mtlsEnabled: services.config.mtlsEnabled,
        effectiveAllowedModels,
        personalReqsMtd,
        coaching,
        recentRequests,
        keys,
        recentTopups,
        setupSnippets: {
          mtlsMacosLinux: [
            `# Production Enterprise mTLS (zero API key, zero login — managed by IT / MDM):`,
            `# Install the IT MDM bundle from ${publicEndpoints.setupBaseUrl} or verify active workstation mTLS:`,
            `agy-connect doctor`,
            `agy models`,
          ].join('\n'),
          mtlsWindowsPowerShell: [
            `# Production Enterprise mTLS (managed by IT / Intune MDM):`,
            `# Verify corporate workstation mTLS configuration & allowed models:`,
            `agy-connect doctor`,
            `agy models`,
          ].join('\n'),
          macosLinux: [
            `# Recommended ${clientVersionTag} zero-key setup (VS Code / Antigravity IDE VSIX or agy-connect CLI — zero static key on disk):`,
            `# Option A (IDE Extension): Install '${extensionPublisherId}' from ${publicEndpoints.setupBaseUrl}/extension.vsix and click "Sign In"`,
            `# Option B (CLI ${clientVersionTag}): Enroll with hardware-bound device sign-in:`,
            `agy-connect login --broker "${publicEndpoints.brokerPublicUrl}"`,
            `agy-connect usage`,
            ``,
            `# Or manual legacy static key shell env vars (Testing / POC Only — dynamically scoped to your allowed models):`,
            `export AGY_LLM_GATEWAY_URL="${gwHost}"`,
            `export AGY_LLM_GATEWAY_API_KEY="<PASTE_YOUR_PERSONAL_KEY>"`,
            `export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"`,
            `export AGY_LLM_GATEWAY_MODELS="${snippetModelIdsCsv}"`,
            `export AGY_LLM_GATEWAY_TIER_FLASH_LITE="${defaultFlashLiteId}"`,
            `export AGY_LLM_GATEWAY_TIER_FLASH="${defaultFlashId}"`,
            `export AGY_LLM_GATEWAY_TIER_PRO="${defaultProId}"`,
            `agy models && agy --model ${defaultModelId} -p "What is 2 + 2? Answer with only the digit 4."`,
          ].join('\n'),
          windowsPowerShell: [
            `# Recommended ${clientVersionTag} zero-key setup (VS Code / Antigravity IDE VSIX or agy-connect CLI — zero static key on disk):`,
            `# Option A (IDE Extension): Install '${extensionPublisherId}' from ${publicEndpoints.setupBaseUrl}/extension.vsix and click "Sign In"`,
            `# Option B (CLI ${clientVersionTag}): Enroll with hardware-bound device sign-in:`,
            `agy-connect login --broker "${publicEndpoints.brokerPublicUrl}"`,
            `agy-connect usage`,
            ``,
            `# Or manual PowerShell session env vars (Testing / POC Only — dynamically scoped to your allowed models):`,
            `$env:AGY_LLM_GATEWAY_URL = "${gwHost}"`,
            `$env:AGY_LLM_GATEWAY_API_KEY = "<PASTE_YOUR_PERSONAL_KEY>"`,
            `$env:AGY_LLM_GATEWAY_WIRE_PROTOCOL = "genai"`,
            `$env:AGY_LLM_GATEWAY_MODELS = "${snippetModelIdsCsv}"`,
            `$env:AGY_LLM_GATEWAY_TIER_FLASH_LITE = "${defaultFlashLiteId}"`,
            `$env:AGY_LLM_GATEWAY_TIER_FLASH = "${defaultFlashId}"`,
            `$env:AGY_LLM_GATEWAY_TIER_PRO = "${defaultProId}"`,
            `agy models`,
            `agy --model ${defaultModelId} -p "What is 2 + 2? Answer with only the digit 4."`,
          ].join('\n'),
          userConfigJson: JSON.stringify(
            {
              gateway: {
                enabled: true,
                url: gwHost,
                apiKey: '<PASTE_YOUR_PERSONAL_KEY>',
                wireProtocol: 'genai',
                routeWebFetch: false,
              },
              models: {
                defaultModelId,
                list: snippetModelList,
                tiers: {
                  flashLite: flashLiteTierIds,
                  flash: flashTierIds.length > 0 ? flashTierIds : defaultModelId ? [defaultModelId] : [],
                  pro: proTierIds.length > 0 ? proTierIds : defaultModelId ? [defaultModelId] : [],
                },
              },
            },
            null,
            2,
          ),
          phase2Helper: [
            `# ${clientVersionTag} hardware-bound device sign-in (recommended):`,
            `# Option A (Zero-Terminal): Install VS Code / Antigravity IDE VSIX (${extensionPublisherId}) from ${publicEndpoints.setupBaseUrl}/extension.vsix`,
            `# Option B (CLI Daemon): Run agy-connect ${clientVersionTag} local loopback proxy:`,
            `agy-connect login --broker "${publicEndpoints.brokerPublicUrl}"`,
            `agy-connect proxy --daemon`,
            `agy-connect usage`,
          ].join('\n'),
          curlTest: `curl -N -X POST "${gwHost}/v1beta/models/${defaultModelId}:streamGenerateContent?alt=sse" \\\n  -H "Authorization: Bearer <PASTE_YOUR_PERSONAL_KEY>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"contents":[{"role":"user","parts":[{"text":"Summarize our gateway budget status"}]}]}'`,
        },
      };
      return response;
    },
  );

  // Phase 1 Self-Serve Personal Virtual Key Issuance (Testing / POC Only — gated by allowPhase1StaticKeys)
  app.post('/api/v1/portal/keys/issue', async (req, reply) => {
    const input = parseOrReply(IssueKeyInputSchema, req.body, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.deploymentProfile === 'government_citizen') {
      return reply.code(403).send({
        error:
          'Static personal API keys are disabled for this deployment profile. Connect your device using device sign-in instead.',
        code: 'CITIZEN_PROFILE_STATIC_KEYS_DISABLED',
      });
    }
    if (!opsSettings.allowPhase1StaticKeys) {
      return reply.code(403).send({
        error:
          'Static personal API keys are disabled by organization policy. Use device sign-in or IT-managed workstation certificates instead.',
        code: 'PHASE1_STATIC_KEYS_DISABLED',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser && !isAdminRole(authUser.role) && input.userId !== authUser.userId) {
      return reply.code(403).send({
        error: 'Administrator permissions are required to issue API keys for another user.',
        code: 'FORBIDDEN_USER_SCOPE',
      });
    }

    const user = await services.repo.getUser(input.userId);
    if (!user) {
      return reply.code(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
    }
    if (authUser?.role === 'bu_admin' && user.userId !== authUser.userId) {
      if (user.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Business unit admins can only issue API keys for users within their own business unit.',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (user.role === 'org_admin') {
        return reply.code(403).send({
          error: 'Business unit admins cannot issue API keys for an organization administrator.',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }
    if (user.status !== 'active') {
      return reply.code(403).send({
        error: `Cannot issue key: user account is '${user.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const userTeam = await services.repo.getTeam(user.teamId);
    if (!userTeam || !userTeam.active) {
      return reply.code(403).send({
        error: 'Cannot issue key: user team is inactive.',
        code: 'TEAM_INACTIVE',
      });
    }
    if (isCohortExpired(userTeam.expiresAt)) {
      return reply.code(403).send({
        error: 'Cannot issue key: team cohort access period has expired.',
        code: 'COHORT_EXPIRED',
      });
    }

    const [userPolicy, syncedTeamId] = await Promise.all([
      services.repo.getBudgetPolicy('user', user.userId),
      syncTeamToLiteLlm(services, user.teamId),
    ]);
    const uniqueSuffix = crypto.randomBytes(3).toString('hex');
    const alias =
      input.alias ??
      `${user.email.split('@')[0]}-portal-${new Date().toISOString().slice(0, 10)}-${uniqueSuffix}`;
    const generated = await services.litellmClient.generateKey({
      user,
      alias,
      authPhase: 'phase1_portal',
      durationSeconds: input.durationDays * 86_400,
      litellmTeamId: syncedTeamId,
      tpmLimit: userPolicy?.tpmLimit ?? null,
      rpmLimit: userPolicy?.rpmLimit ?? null,
      maxParallelRequests: userPolicy?.maxParallelRequests ?? null,
    });

    const record = await services.repo.createIssuedKey({
      userId: user.userId,
      keyPrefix: generated.keyPrefix,
      litellmKeyHash: generated.keyHash,
      keyAlias: alias,
      authPhase: 'phase1_portal',
      expiresAt: generated.expiresAt,
    });

    await recordAdminAudit(services, req, {
      action: 'portal.key_issue',
      targetType: 'issued_key',
      targetId: record.keyId,
      buId: user.buId,
      summary: `Issued phase1_portal virtual key '${record.keyAlias}' (${record.keyPrefix}) for '${user.email}'`,
      after: {
        keyId: record.keyId,
        userId: user.userId,
        userEmail: user.email,
        keyPrefix: record.keyPrefix,
        keyAlias: record.keyAlias,
        authPhase: record.authPhase,
        expiresAt: record.expiresAt,
      },
    });

    const response: IssueKeyResponse = {
      keyId: record.keyId,
      apiKey: generated.apiKey,
      keyPrefix: record.keyPrefix,
      keyAlias: record.keyAlias,
      authPhase: 'phase1_portal',
      expiresAt: record.expiresAt,
      hierarchy: toResolvedHierarchy(user),
    };
    return reply.code(201).send(response);
  });

  // Revoke a single personal virtual key
  app.delete<{ Params: { keyId: string } }>('/api/v1/portal/keys/:keyId', async (req, reply) => {
    const existing = await services.repo.getIssuedKeyById(req.params.keyId);
    if (!existing) {
      return reply.code(404).send({ error: 'Issued key not found', code: 'KEY_NOT_FOUND' });
    }

    const authUser = getAuthenticatedUser(req);
    const owner = await services.repo.getUser(existing.userId);
    if (authUser && !isAdminRole(authUser.role) && existing.userId !== authUser.userId) {
      return reply.code(403).send({
        error: 'Administrator permissions are required to revoke another user’s API key.',
        code: 'FORBIDDEN_USER_SCOPE',
      });
    }
    if (authUser?.role === 'bu_admin' && existing.userId !== authUser.userId) {
      if (!owner) {
        return reply.code(403).send({
          error: 'Cannot verify key ownership; only organization administrators may revoke orphaned keys.',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (owner.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Business unit admins can only revoke API keys for users within their own business unit.',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (owner.role === 'org_admin') {
        return reply.code(403).send({
          error: 'Business unit admins cannot revoke API keys belonging to an organization administrator.',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }

    const revokedAt = new Date().toISOString();
    await services.repo.revokeIssuedKey(existing.keyId, 'developer_portal_revoked', revokedAt);
    await services.litellmClient.deleteKey(existing.litellmKeyHash);

    await recordAdminAudit(services, req, {
      action: 'portal.key_revoke',
      targetType: 'issued_key',
      targetId: existing.keyId,
      buId: owner?.buId ?? authUser?.buId ?? null,
      summary: `Revoked ${existing.authPhase} virtual key '${existing.keyAlias}' (${existing.keyPrefix}) for '${owner?.email ?? existing.userId}'`,
      before: {
        keyPrefix: existing.keyPrefix,
        keyAlias: existing.keyAlias,
        authPhase: existing.authPhase,
        expiresAt: existing.expiresAt,
      },
      after: {
        revokedAt,
        reason: 'developer_portal_revoked',
      },
    });

    return {
      revoked: true,
      keyId: existing.keyId,
      revokedAt,
    };
  });

  // Phase 2 Ephemeral Token Broker (4h memory-only key exchange for loopback helper)
  app.post('/api/v1/auth/exchange', async (req, reply) => {
    const input = parseOrReply(TokenExchangeInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    const rawOidcToken = input.oidcToken?.trim() || bearerToken;

    const idpConfig = await services.repo.getIdpConfig();
    const isDevOpen = services.config.authMode === 'dev_open';
    const sessionUser = getAuthenticatedUser(req);
    const iapIdentity = getIapIdentity(req);
    const requireVerifiedIdentity = services.config.oidcEnforce || !isDevOpen;

    if (requireVerifiedIdentity && !rawOidcToken && !sessionUser && !iapIdentity) {
      return reply.code(401).send({
        error:
          'Authentication required for token exchange. Present a verified OIDC Bearer token, IAP session, or active signed session cookie.',
        code: 'MISSING_OIDC_TOKEN',
      });
    }

    let resolvedUser: User | null = null;
    if (rawOidcToken) {
      if (
        sessionUser &&
        getAuthenticatedSource(req) === 'oidc' &&
        req.authContext?.authType === 'oidc'
      ) {
        // Reuse the canonically verified user resolved by the server.ts preHandler guard
        // (avoids double verifyOidcToken calls and unscoped email fallback).
        resolvedUser = sessionUser;
      } else {
        try {
          const idpSources = await services.repo.listIdpSources();
          const claims = await services.idpAdapter.verifyOidcToken(
            rawOidcToken,
            idpConfig,
            requireVerifiedIdentity ? undefined : input.idpProvider,
            idpSources,
          );
          // Always match immutable multi-IdP user_identities -> (idp_provider, idp_subject) before mutable email
          const identityLink = await services.repo.getUserIdentityByProviderSubject(
            claims.provider,
            claims.subject,
          );
          if (identityLink && identityLink.status === 'active') {
            resolvedUser = await services.repo.getUser(identityLink.userId);
          }
          if (!resolvedUser) {
            resolvedUser = await services.repo.getUserByIdpSubject(claims.provider, claims.subject);
          }
          if (!resolvedUser && claims.email) {
            resolvedUser = await services.repo.getUserByEmail(claims.email);
          }
          if (!resolvedUser && !requireVerifiedIdentity) {
            resolvedUser = await services.repo.getUser(claims.subject);
          }
        } catch (err) {
          return reply.code(401).send({
            error: err instanceof Error ? err.message : 'Invalid OIDC token',
            code: 'INVALID_OIDC_TOKEN',
          });
        }
      }
    } else if (sessionUser) {
      // Allow authenticated session user to exchange a short-lived 4h Phase 2 key for self (or target if org_admin)
      if (
        (input.userId && input.userId !== sessionUser.userId && sessionUser.role !== 'org_admin') ||
        (input.email &&
          input.email.toLowerCase() !== sessionUser.email.toLowerCase() &&
          sessionUser.role !== 'org_admin')
      ) {
        return reply.code(403).send({
          error: 'Organization administrator permissions are required to exchange tokens for another user.',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      resolvedUser = input.userId
        ? await services.repo.getUser(input.userId)
        : input.email
          ? await services.repo.getUserByEmail(input.email)
          : (await services.repo.getUser(sessionUser.userId)) ?? sessionUser;
    } else if (iapIdentity) {
      resolvedUser = await services.repo.getUserByEmail(iapIdentity.email);
    } else if (isDevOpen && input.userId) {
      resolvedUser = await services.repo.getUser(input.userId);
    } else if (isDevOpen && input.email) {
      resolvedUser = await services.repo.getUserByEmail(input.email);
    } else {
      return reply.code(400).send({
        error: 'Provide an OIDC token (Authorization Bearer or oidcToken), userId, or email',
        code: 'MISSING_IDENTITY',
      });
    }

    if (!resolvedUser) {
      return reply.code(404).send({
        error: 'No enterprise user matched the presented identity',
        code: 'USER_NOT_FOUND',
      });
    }
    if (resolvedUser.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: user account is '${resolvedUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const resolvedTeam = await services.repo.getTeam(resolvedUser.teamId);
    if (!resolvedTeam || !resolvedTeam.active) {
      return reply.code(403).send({
        error: 'Access denied: user team is inactive.',
        code: 'TEAM_INACTIVE',
      });
    }
    if (isCohortExpired(resolvedTeam.expiresAt)) {
      return reply.code(403).send({
        error: 'Access denied: team cohort access period has expired.',
        code: 'COHORT_EXPIRED',
      });
    }

    const [userPolicy, syncedTeamId] = await Promise.all([
      services.repo.getBudgetPolicy('user', resolvedUser.userId),
      syncTeamToLiteLlm(services, resolvedUser.teamId),
    ]);
    const ttlSeconds = 4 * 3600; // 4-hour ephemeral key
    const alias = `${resolvedUser.email.split('@')[0]}-phase2-4h-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const generated = await services.litellmClient.generateKey({
      user: resolvedUser,
      alias,
      authPhase: 'phase2_broker',
      durationSeconds: ttlSeconds,
      litellmTeamId: syncedTeamId,
      tpmLimit: userPolicy?.tpmLimit ?? null,
      rpmLimit: userPolicy?.rpmLimit ?? null,
      maxParallelRequests: userPolicy?.maxParallelRequests ?? null,
    });

    const record = await services.repo.createIssuedKey({
      userId: resolvedUser.userId,
      keyPrefix: generated.keyPrefix,
      litellmKeyHash: generated.keyHash,
      keyAlias: alias,
      authPhase: 'phase2_broker',
      expiresAt: generated.expiresAt,
    });

    const response: TokenExchangeResponse = {
      keyId: record.keyId,
      ephemeralKey: generated.apiKey,
      ephemeral_key: generated.apiKey,
      keyPrefix: record.keyPrefix,
      expiresAt: record.expiresAt,
      ttlSeconds,
      ttl_seconds: ttlSeconds,
      authPhase: 'phase2_broker',
      hierarchy: toResolvedHierarchy(resolvedUser),
    };
    return response;
  });
}
