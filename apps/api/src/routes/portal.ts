import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_DOWNGRADE_MAP,
  IssueKeyInputSchema,
  SelfEnrollInputSchema,
  TokenExchangeInputSchema,
  buildDeveloperCoachingSummary,
  coalesceToolUsageEvents,
  computeCostBreakdown,
  getDefaultModelPricing,
  resolveModelAlias,
  type DeveloperCoachingSummary,
  type IssueKeyResponse,
  type PortalMeResponse,
  type PortalWhoAmIResponse,
  type ResolvedUserHierarchy,
  type SelfEnrollResponse,
  type TokenExchangeResponse,
  type ToolCategory,
  type User,
} from '@agy/shared';
import {
  getDateKeyInTz,
  getMonthStartIsoInTz,
  getUtcDateKey,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  buildHierarchyTree,
  getAuthenticatedSource,
  getAuthenticatedUser,
  getIapIdentity,
  parseOrReply,
  resolveAllowlistedServiceAccountUser,
  resolvePublicEndpoints,
  syncTeamToLiteLlm,
  tryAutoProvisionIapUser,
  type AppServices,
} from './context.js';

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
    const configuredDefaultTeam = idpConfig.defaultTeamId
      ? teams.find((t) => t.teamId === idpConfig.defaultTeamId && t.active)
      : undefined;
    const defaultTeam = configuredDefaultTeam ?? teams.find((t) => t.active) ?? teams[0] ?? null;
    const defaultTeamId = defaultTeam?.teamId ?? null;
    const onboardingCompleted = onboardingState.completed;

    if (authUser) {
      const response: PortalWhoAmIResponse = {
        authenticated: true,
        authSource: authSource ?? 'oidc',
        email: authUser.email,
        user: authUser,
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
      const canSelfEnroll =
        matchedUser === null && idpConfig.unmappedUserPolicy === 'jit_default_team';
      const response: PortalWhoAmIResponse = {
        authenticated: true,
        authSource: 'iap',
        email: iapIdentity.email,
        user: matchedUser,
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

    const existing = await services.repo.getUserByEmail(effectiveEmail);
    if (existing) {
      const existingPolicy = await services.repo.getBudgetPolicy('user', existing.userId);
      const response: SelfEnrollResponse = {
        user: existing,
        policy: existingPolicy,
        created: false,
      };
      return reply.code(200).send(response);
    }

    const idpConfig = await services.repo.getIdpConfig();

    // In gcp_identity IAP mode, attempt live Google Cloud Identity group match first,
    // and strictly enforce unmappedUserPolicy ('deny' vs 'jit_default_team').
    if (iapIdentity && services.config.authMode === 'gcp_identity') {
      const autoProvisioned = await tryAutoProvisionIapUser(services, iapIdentity);
      if (autoProvisioned) {
        const policy = await services.repo.getBudgetPolicy('user', autoProvisioned.userId);
        const response: SelfEnrollResponse = {
          user: autoProvisioned,
          policy,
          created: true,
        };
        return reply.code(201).send(response);
      }
      if (idpConfig.unmappedUserPolicy === 'deny') {
        return reply.code(403).send({
          error:
            'Your account is not in an authorized IdP group mapped to a team. Contact your organization administrator for access.',
          code: 'UNMAPPED_IDP_GROUP',
        });
      }
    }

    let targetTeam = input.teamId ? await services.repo.getTeam(input.teamId) : null;
    if (input.teamId) {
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
    } else {
      const teams = await services.repo.listTeams();
      const configuredDefault = idpConfig.defaultTeamId
        ? teams.find((t) => t.teamId === idpConfig.defaultTeamId && t.active)
        : undefined;
      targetTeam = configuredDefault ?? teams.find((t) => t.active) ?? teams[0] ?? null;
      if (!targetTeam) {
        return reply.code(400).send({
          error: 'No active team available for developer self-enrollment',
          code: 'NO_ACTIVE_TEAM',
        });
      }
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

    const opsSettings = await services.repo.getOpsSettings();
    const policy = await services.repo.upsertBudgetPolicy('user', createdUser.userId, {
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : 25,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: iapIdentity ? `iap-self-enroll:${effectiveEmail}` : 'portal-self-enroll',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await services.budgetEngine.syncUserIdentityToRedis(createdUser);

    const response: SelfEnrollResponse = {
      user: createdUser,
      policy,
      created: true,
    };
    return reply.code(201).send(response);
  });

  // Developer Self-Serve Portal Context
  app.get<{ Querystring: { userId?: string; email?: string } }>(
    '/api/v1/portal/me',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      let requestedUserId = req.query.userId;
      let requestedEmail = req.query.email;

      if (authUser && !isAdminRole(authUser.role)) {
        if (
          (requestedUserId && requestedUserId !== authUser.userId) ||
          (requestedEmail && requestedEmail.toLowerCase() !== authUser.email.toLowerCase())
        ) {
          return reply.code(403).send({
            error: 'Cannot inspect another user portal profile without admin role',
            code: 'FORBIDDEN_USER_SCOPE',
          });
        }
        requestedUserId = authUser.userId;
        requestedEmail = undefined;
      }

      // O(1) targeted single-user + 4-scope resolution (avoids full-org 1,000+ user Redis MGET fan-out)
      const [opsSettings, tree] = await Promise.all([
        services.repo.getOpsSettings(),
        buildHierarchyTree(services, { includeUsers: false }),
      ]);

      let targetUser: User | null = null;
      if (requestedUserId) {
        targetUser = await services.repo.getUser(requestedUserId);
      } else if (requestedEmail) {
        targetUser = await services.repo.getUserByEmail(requestedEmail);
      } else {
        const iap = getIapIdentity(req);
        if (authUser) {
          targetUser = (await services.repo.getUser(authUser.userId)) ?? authUser;
        } else if (iap) {
          targetUser = await services.repo.getUserByEmail(iap.email);
        }
        if (!targetUser) {
          const activeUsers = await services.repo.listUsers({ status: 'active' });
          targetUser = activeUsers[0] ?? (await services.repo.listUsers())[0] ?? null;
        }
      }

      if (!targetUser) {
        return reply.code(404).send({ error: 'Developer profile not found', code: 'USER_NOT_FOUND' });
      }

      // SEC-07: Enforce strict bu_admin BU isolation (never allow cross-BU or org_admin impersonation)
      if (authUser?.role === 'bu_admin' && targetUser.userId !== authUser.userId) {
        if (targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only inspect developer portal profiles within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (targetUser.role === 'org_admin') {
          return reply.code(403).send({
            error: 'BU admins cannot inspect an organization administrator portal profile',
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

      const [userScopeSnaps, userPolicy, keys, recentTopups, models, enrolledDevicesPage] =
        await Promise.all([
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
        ]);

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
        .filter(
          (m) =>
            m.enabled &&
            (effectiveAllowedSet === null ||
              effectiveAllowedSet.has(resolveModelAlias(m.modelId))),
        )
        .map((m) => ({
          modelId: m.modelId,
          displayName: m.displayName,
          provider: m.provider,
          tier: m.tier,
        }));

      const now = new Date();
      const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
      const todayKey = getDateKeyInTz(now, tz);
      const [ty, tm, td] = todayKey.split('-').map(Number);
      const daysInMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
      const monthStartIso = getMonthStartIsoInTz(now, tz);
      const fourteenDaysAgoDate = getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td - 13)));
      const fourteenDaysAgoIso = `${fourteenDaysAgoDate}T00:00:00.000Z`;
      const coachingSinceIso = [monthStartIso, fourteenDaysAgoIso].sort()[0];
      const useBq = services.bqTelemetry.isFinOpsEnabled;

      const [userBuckets, teamBuckets, userSignals, userRawTools] = await Promise.all([
        (useBq
          ? services.bqTelemetry
              .getUsageAnalyticsBuckets({ userId: targetUser.userId, sinceIso: coachingSinceIso }, tz)
              .catch(() => [])
          : services.repo.getUsageAnalyticsBuckets({
              userId: targetUser.userId,
              sinceIso: coachingSinceIso,
            })),
        (useBq
          ? services.bqTelemetry
              .getUsageAnalyticsBuckets({ teamId: targetUser.teamId, sinceIso: monthStartIso }, tz)
              .catch(() => [])
          : services.repo.getUsageAnalyticsBuckets({
              teamId: targetUser.teamId,
              sinceIso: monthStartIso,
            })),
        (useBq
          ? services.bqTelemetry
              .getEfficiencyAndFrictionSignals({ userId: targetUser.userId, sinceIso: monthStartIso })
              .catch(() => [])
          : services.repo.getEfficiencyAndFrictionSignals({
              userId: targetUser.userId,
              sinceIso: monthStartIso,
            })),
        (services.bqTelemetry.isToolUsageEnabled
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
              .catch(() => [])),
      ]);

      const personalToolMap = new Map<
        string,
        { category: ToolCategory; mcpServer: string | null; count: number; errors: number; durSum: number; durCnt: number }
      >();
      for (const tev of coalesceToolUsageEvents(userRawTools).events) {
        if (tev.eventKind !== 'tool_execution') continue;
        const cur = personalToolMap.get(tev.toolName) ?? {
          category: tev.toolCategory,
          mcpServer: tev.mcpServer,
          count: 0,
          errors: 0,
          durSum: 0,
          durCnt: 0,
        };
        cur.count += 1;
        if (tev.status === 'ERROR' || tev.status === 'DENIED') cur.errors += 1;
        if (typeof tev.durationMs === 'number' && tev.durationMs >= 0) {
          cur.durSum += tev.durationMs;
          cur.durCnt += 1;
        }
        personalToolMap.set(tev.toolName, cur);
      }
      const topTools = Array.from(personalToolMap.entries())
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 6)
        .map(([toolName, v]) => ({
          toolName,
          category: v.category,
          mcpServer: v.mcpServer,
          invocations: v.count,
          errorRatePct: v.count > 0 ? Number(((v.errors / v.count) * 100).toFixed(1)) : 0,
          avgDurationMs: v.durCnt > 0 ? Math.round(v.durSum / v.durCnt) : null,
        }));

      const catalogById = new Map(models.map((m) => [resolveModelAlias(m.modelId), m]));
      const monthStartDate = monthStartIso.slice(0, 10);
      const burnDayKeys: string[] = [];
      for (let i = 13; i >= 0; i -= 1) {
        burnDayKeys.push(getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td - i))));
      }
      const dailyBurnMap = new Map(burnDayKeys.map((dk) => [dk, { spendUsd: 0, requests: 0 }]));

      let personalInputTok = 0;
      let personalCachedTok = 0;
      let personalOutputCostUsd = 0;
      let personalThinkingCostUsd = 0;
      let personalReqsMtd = 0;
      let personalSpendMtd = 0;
      const personalModelMap = new Map<string, { spendUsd: number; requests: number }>();

      for (const b of userBuckets) {
        const resolved = resolveModelAlias(b.servedModel);
        const bd = computeCostBreakdown({
          modelId: resolved,
          inputTokens: b.inputTokens,
          cachedTokens: b.cachedInputTokens,
          outputTokens: b.outputTokens,
          thinkingTokens: b.thinkingTokens,
          pricingEntry: catalogById.get(resolved),
        });
        const usd = b.estimatedUsd > 0 ? b.estimatedUsd : bd.costUsd;

        const dayCell = dailyBurnMap.get(b.usageDate);
        if (dayCell) {
          dayCell.spendUsd += usd;
          dayCell.requests += b.requestCount;
        }
        if (b.usageDate >= monthStartDate) {
          personalInputTok += bd.billableInputTokens + bd.cachedInputTokens;
          personalCachedTok += bd.cachedInputTokens;
          const scale = usd > 0 && bd.costUsd > 0 ? usd / bd.costUsd : 1;
          personalOutputCostUsd += bd.outputCostUsd * scale;
          personalThinkingCostUsd += bd.thinkingCostUsd * scale;
          personalReqsMtd += b.requestCount;
          personalSpendMtd += usd;
          const mp = personalModelMap.get(resolved) ?? { spendUsd: 0, requests: 0 };
          mp.spendUsd += usd;
          mp.requests += b.requestCount;
          personalModelMap.set(resolved, mp);
        }
      }

      let teamIn = 0;
      let teamCached = 0;
      for (const tb of teamBuckets) {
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

      const topModels = Array.from(personalModelMap.entries())
        .sort((a, b) => b[1].spendUsd - a[1].spendUsd)
        .slice(0, 3)
        .map(([mId, v]) => {
          const entry = catalogById.get(mId) ?? getDefaultModelPricing(mId);
          return {
            modelId: mId,
            displayName: entry?.displayName ?? mId,
            provider: entry?.provider ?? 'google',
            spendUsd: Number(v.spendUsd.toFixed(4)),
            spendSharePct:
              personalSpendMtd > 0 ? Number(((v.spendUsd / personalSpendMtd) * 100).toFixed(1)) : 0,
            requestSharePct:
              personalReqsMtd > 0 ? Number(((v.requests / personalReqsMtd) * 100).toFixed(1)) : 0,
            requests: v.requests,
          };
        });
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
      const monthlySpendUsd = userMonthlySnap?.spendAfterUsd ?? 0;
      const dailySpendUsd = userDailySnap?.spendAfterUsd ?? 0;
      const effectiveLimitUsd = userMonthlySnap?.effectiveLimitUsd ?? effectivePol.monthlyUsdLimit;
      const activeTopupUsd = Math.max(0, Number((effectiveLimitUsd - effectivePol.monthlyUsdLimit).toFixed(4)));
      const utilizationPct = userMonthlySnap?.pctAfter ?? 0;
      const dailyLimitUsd = userDailySnap?.effectiveLimitUsd ?? effectivePol.dailyUsdLimit;
      const dailyUtilizationPct =
        dailyLimitUsd !== null && dailyLimitUsd > 0 ? (userDailySnap?.pctAfter ?? 0) : null;
      const activeKeyCount = keys.filter(
        (k) => !k.revokedAt && Date.parse(k.expiresAt) > now.getTime(),
      ).length;
      const { status: userStatus, ...userRest } = targetUser;

      const userNode = {
        ...userRest,
        userStatus,
        policy: effectivePol,
        monthlySpendUsd,
        monthlySpendMicroUsd: Math.round(monthlySpendUsd * 1_000_000),
        inflightUsd: 0,
        baseLimitUsd: effectivePol.monthlyUsdLimit,
        activeTopupUsd,
        effectiveLimitUsd,
        topupExpiresAt: activeTopupUsd > 0 ? effectivePol.tempTopupExpiresAt : null,
        dailySpendUsd,
        dailyLimitUsd,
        utilizationPct,
        dailyUtilizationPct,
        status: userMonthlySnap?.status ?? 'healthy',
        requestCount: 0,
        downgradedCount: 0,
        blockedCount: 0,
        activeKeyCount,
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
        daysElapsed: Math.max(0.5, (now.getTime() - Date.parse(monthStartIso)) / 86_400_000),
        daysInMonth,
        todayKey,
        personalCacheHitRatePct,
        teamAvgCacheHitPct,
        thinkingCostSharePct,
        longContextRequests,
        totalRequests: personalReqsMtd,
        dailyBurn14d: burnDayKeys.map((dk) => {
          const c = dailyBurnMap.get(dk)!;
          return { date: dk, spendUsd: Number(c.spendUsd.toFixed(4)), requests: c.requests };
        }),
        topModels,
      });
      coaching.topTools = topTools;

      const response: PortalMeResponse = {
        user: userNode,
        team: {
          teamId: teamNode.teamId,
          name: teamNode.name,
          managerEmail: teamNode.managerEmail,
          expiresAt: teamNode.expiresAt ?? null,
          monthlySpendUsd: teamNode.monthlySpendUsd,
          effectiveLimitUsd: teamNode.effectiveLimitUsd,
          utilizationPct: teamNode.utilizationPct,
          status: teamNode.status,
        },
        bu: {
          buId: buNode.buId,
          name: buNode.name,
          monthlySpendUsd: buNode.monthlySpendUsd,
          effectiveLimitUsd: buNode.effectiveLimitUsd,
          utilizationPct: buNode.utilizationPct,
          status: buNode.status,
        },
        org: {
          orgId: orgNode.orgId,
          name: orgNode.name,
          monthlySpendUsd: orgNode.monthlySpendUsd,
          effectiveLimitUsd: orgNode.effectiveLimitUsd,
          utilizationPct: orgNode.utilizationPct,
          status: orgNode.status,
        },
        gatewayPublicHost: gwHost,
        controlPlaneHost: cpHost,
        brokerPublicUrl: publicEndpoints.brokerPublicUrl,
        setupBaseUrl: publicEndpoints.setupBaseUrl,
        deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
        zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
        maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
        enrolledDevices: enrolledDevicesPage.items,
        distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
        distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? true,
        distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
        distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
        allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
        primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
        extensionPublisherId: opsSettings.extensionPublisherId ?? 'gov-agy.agy-connect',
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
        coaching,
        keys,
        recentTopups,
        setupSnippets: {
          mtlsMacosLinux: [
            `# Production Enterprise mTLS (zero API key, zero login — managed by IT / MDM):`,
            `sudo bash client/setup/setup_laptop_unix.sh --mode mtls --gateway-url "${gwHost}" --cert ./client.pem --key ./client.key`,
            `agy models`,
          ].join('\n'),
          mtlsWindowsPowerShell: [
            `# Production Enterprise mTLS (run PowerShell as Administrator):`,
            `.\\client\\setup\\setup_laptop_windows.ps1 -Mode mtls -GatewayUrl "${gwHost}" -ClientCertPath .\\client.pem -ClientKeyPath .\\client.key`,
            `agy models`,
          ].join('\n'),
          macosLinux: [
            `# 1-command unified setup (App + CLI + VS Code via ~/.gemini/config/config.json — zero sudo):`,
            `bash client/setup/setup_laptop_unix.sh --gateway-url "${gwHost}" --api-key "<PASTE_YOUR_PERSONAL_KEY>" --profile ~/.zshrc`,
            ``,
            `# Or manual shell env vars (CLI / terminal-launched IDEs):`,
            `export AGY_LLM_GATEWAY_URL="${gwHost}"`,
            `export AGY_LLM_GATEWAY_API_KEY="<PASTE_YOUR_PERSONAL_KEY>"`,
            `export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"`,
            `export AGY_LLM_GATEWAY_MODELS="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"`,
            `export AGY_LLM_GATEWAY_TIER_FLASH_LITE="gemini-4-hydrogen"`,
            `export AGY_LLM_GATEWAY_TIER_FLASH="gemini-4-hydrogen"`,
            `export AGY_LLM_GATEWAY_TIER_PRO="gemini-4-neon"`,
            `agy models && agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."`,
          ].join('\n'),
          windowsPowerShell: [
            `# 1-command unified setup (App + CLI + VS Code via %USERPROFILE%\\.gemini\\config\\config.json):`,
            `.\\client\\setup\\setup_laptop_windows.ps1 -GatewayUrl "${gwHost}" -ApiKey "<PASTE_YOUR_PERSONAL_KEY>"`,
            ``,
            `# Or manual PowerShell session env vars:`,
            `$env:AGY_LLM_GATEWAY_URL = "${gwHost}"`,
            `$env:AGY_LLM_GATEWAY_API_KEY = "<PASTE_YOUR_PERSONAL_KEY>"`,
            `$env:AGY_LLM_GATEWAY_WIRE_PROTOCOL = "genai"`,
            `$env:AGY_LLM_GATEWAY_MODELS = "gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"`,
            `$env:AGY_LLM_GATEWAY_TIER_FLASH_LITE = "gemini-4-hydrogen"`,
            `$env:AGY_LLM_GATEWAY_TIER_FLASH = "gemini-4-hydrogen"`,
            `$env:AGY_LLM_GATEWAY_TIER_PRO = "gemini-4-neon"`,
            `agy models`,
            `agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."`,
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
                defaultModelId: 'gemini-4-hydrogen',
                list: [
                  { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google', supportsThinking: true },
                  { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', provider: 'google', supportsThinking: true },
                  { modelId: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', provider: 'google', supportsThinking: true },
                  { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon', provider: 'google', supportsThinking: true },
                ],
                tiers: {
                  flashLite: ['gemini-4-hydrogen'],
                  flash: ['gemini-4-hydrogen'],
                  pro: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'],
                },
              },
            },
            null,
            2,
          ),
          phase2Helper: [
            `export AGY_CONTROL_PLANE_URL="${cpHost}"`,
            `export AGY_REMOTE_GATEWAY_URL="${gwHost}"`,
            `python3 client/loopback_helper/agy_auth_helper.py`,
          ].join('\n'),
          curlTest: `curl -N -X POST "${gwHost}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse" \\\n  -H "Authorization: Bearer <PASTE_YOUR_PERSONAL_KEY>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"contents":[{"role":"user","parts":[{"text":"Summarize our gateway budget status"}]}]}'`,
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
          'Phase 1 static API keys are permanently disabled in Government / Citizen deployment profile. Use the Zero-Key-Exposure ES256 + DPoP broker.',
        code: 'CITIZEN_PROFILE_STATIC_KEYS_DISABLED',
      });
    }
    if (!opsSettings.allowPhase1StaticKeys) {
      return reply.code(403).send({
        error:
          'Phase 1 static API keys (Testing / POC Only) are closed by organization policy. Use corporate mTLS workstation certificates managed by IT.',
        code: 'PHASE1_STATIC_KEYS_DISABLED',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser && !isAdminRole(authUser.role) && input.userId !== authUser.userId) {
      return reply.code(403).send({
        error: 'Cannot issue virtual keys for another user without admin role',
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
          error: 'BU admins can only issue virtual keys for users within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (user.role === 'org_admin') {
        return reply.code(403).send({
          error: 'BU admins cannot issue virtual keys for an organization administrator',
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
    if (authUser && !isAdminRole(authUser.role) && existing.userId !== authUser.userId) {
      return reply.code(403).send({
        error: 'Cannot revoke another user virtual key without admin role',
        code: 'FORBIDDEN_USER_SCOPE',
      });
    }
    if (authUser?.role === 'bu_admin' && existing.userId !== authUser.userId) {
      const owner = await services.repo.getUser(existing.userId);
      if (owner && owner.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only revoke virtual keys for users within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (owner && owner.role === 'org_admin') {
        return reply.code(403).send({
          error: 'BU admins cannot revoke virtual keys belonging to an organization administrator',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }

    const revokedAt = new Date().toISOString();
    await services.repo.revokeIssuedKey(existing.keyId, 'developer_portal_revoked', revokedAt);
    await services.litellmClient.deleteKey(existing.litellmKeyHash);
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
    const rawOidcToken = input.oidcToken ?? bearerToken;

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
      try {
        const claims = await services.idpAdapter.verifyOidcToken(
          rawOidcToken,
          idpConfig,
          requireVerifiedIdentity ? undefined : input.idpProvider,
        );
        // Always match immutable (idp_provider, idp_subject) before mutable email
        resolvedUser = await services.repo.getUserByIdpSubject(claims.provider, claims.subject);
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
    } else if (sessionUser) {
      // Allow authenticated session user to exchange a short-lived 4h Phase 2 key for self (or target if org_admin)
      if (
        (input.userId && input.userId !== sessionUser.userId && sessionUser.role !== 'org_admin') ||
        (input.email &&
          input.email.toLowerCase() !== sessionUser.email.toLowerCase() &&
          sessionUser.role !== 'org_admin')
      ) {
        return reply.code(403).send({
          error: 'Cannot exchange an ephemeral token for another user without org_admin role',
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
