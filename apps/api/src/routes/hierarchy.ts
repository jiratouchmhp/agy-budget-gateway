import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  BulkApplyBudgetInputSchema,
  CreateBUInputSchema,
  CreateOrgInputSchema,
  CreateTeamInputSchema,
  CreateUserInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  PaginatedUsersQuerySchema,
  ScopeTypeSchema,
  UpdateBUInputSchema,
  UpdateOrgInputSchema,
  UpdateTeamInputSchema,
  UpdateUserInputSchema,
  UpsertBudgetPolicyInputSchema,
  type BulkApplyBudgetResponse,
} from '@agy/shared';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  queryPaginatedUsers,
  recordAdminAudit,
  resolveActorEmail,
  syncTeamToLiteLlm,
  syncUserKeyLimitsToLiteLlm,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

export function registerHierarchyRoutes(app: FastifyInstance, services: AppServices): void {
  // Live Org -> BU -> Team (-> optional User) hierarchy.
  // Pass ?includeUsers=false for O(1)-size structure loads on 1,000+ user deployments.
  app.get('/api/v1/hierarchy', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const includeUsers = String(q.includeUsers ?? 'true').toLowerCase() !== 'false';
    return buildHierarchyTree(services, {
      includeUsers,
      authUser: getAuthenticatedUser(req),
    });
  });

  // High-scale server-paginated, searchable user directory (designed for 1,000–50,000+ users)
  app.get('/api/v1/users', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers cannot list the organization user directory',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const parsed = parseOrReply(PaginatedUsersQuerySchema, req.query ?? {}, reply);
    if (!parsed) return;
    return queryPaginatedUsers(services, parsed, authUser);
  });

  // Full unpaginated People & Budgets CSV export (respects caller RBAC + active filters)
  app.get('/api/v1/users/export.csv', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers cannot export the organization user directory',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const parsed = parseOrReply(PaginatedUsersQuerySchema, req.query ?? {}, reply);
    if (!parsed) return;

    const escapeCsv = (raw: string | number | null | undefined): string => {
      const s = raw === null || raw === undefined ? '' : String(raw);
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };

    const header = [
      'user_id',
      'display_name',
      'email',
      'role',
      'account_status',
      'business_unit',
      'team',
      'budget_status',
      'limiting_scope',
      'monthly_spend_usd',
      'effective_monthly_limit_usd',
      'utilization_pct',
      'daily_spend_usd',
      'daily_limit_usd',
      'requests_mtd',
      'active_keys',
    ].join(',');
    const lines: string[] = [header];

    let currentPage = 1;
    let totalPages = 1;
    const maxPages = 250; // up to 25,000 users safely
    while (currentPage <= totalPages && currentPage <= maxPages) {
      const batch = await queryPaginatedUsers(
        services,
        { ...parsed, page: currentPage, pageSize: 100 },
        authUser,
      );
      totalPages = batch.totalPages;
      for (const u of batch.items) {
        lines.push(
          [
            u.userId,
            u.displayName,
            u.email,
            u.role,
            u.userStatus,
            u.buName,
            u.teamName,
            u.status,
            u.limitingScope ?? '',
            u.monthlySpendUsd.toFixed(4),
            u.policy.monthlyUncapped ? 'UNCAPPED' : u.effectiveLimitUsd.toFixed(2),
            u.utilizationPct.toFixed(1),
            u.dailySpendUsd.toFixed(4),
            u.dailyLimitUsd !== null ? u.dailyLimitUsd.toFixed(2) : '',
            u.requestCount,
            u.activeKeyCount,
          ]
            .map(escapeCsv)
            .join(','),
        );
      }
      currentPage += 1;
    }

    const today = new Date().toISOString().slice(0, 10);
    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'users_csv',
      targetId: authUser?.role === 'team_manager'
        ? authUser.teamId
        : authUser?.role === 'bu_admin'
          ? authUser.buId
          : 'org',
      summary: `Exported People & Budgets CSV (${lines.length - 1} rows)`,
      after: {
        rows: lines.length - 1,
        buId: authUser?.role === 'bu_admin' ? authUser.buId : (parsed.buId ?? null),
        teamId: authUser?.role === 'team_manager' ? authUser.teamId : (parsed.teamId ?? null),
      },
    });
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="agy-people-budgets-${today}.csv"`);
    return reply.send(lines.join('\n') + '\n');
  });

  // Organization CRUD
  app.post('/api/v1/hierarchy/orgs', async (req, reply) => {
    const input = parseOrReply(CreateOrgInputSchema, req.body, reply);
    if (!input) return;
    if (input.orgId && (await services.repo.getOrganization(input.orgId))) {
      return reply
        .code(409)
        .send({ error: `Organization '${input.orgId}' already exists`, code: 'ORG_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const org = await services.repo.createOrganization(input);
    const policy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 25_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await recordAdminAudit(services, req, {
      action: 'org.create',
      targetType: 'org',
      targetId: org.orgId,
      summary: `Created organization '${org.name}' with $${policy.monthlyUsdLimit}/mo cap`,
      after: { org, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ organization: org, policy });
  });

  app.patch<{ Params: { orgId: string } }>('/api/v1/hierarchy/orgs/:orgId', async (req, reply) => {
    const input = parseOrReply(UpdateOrgInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getOrganization(req.params.orgId);
    const updated = await services.repo.updateOrganization(req.params.orgId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'org.update',
      targetType: 'org',
      targetId: updated.orgId,
      summary: `Updated organization '${updated.name}'`,
      before,
      after: updated,
    });
    return updated;
  });

  // Business Unit CRUD
  app.post('/api/v1/hierarchy/bus', async (req, reply) => {
    const input = parseOrReply(CreateBUInputSchema, req.body, reply);
    if (!input) return;
    const org = await services.repo.getOrganization(input.orgId);
    if (!org) {
      return reply.code(404).send({ error: `Organization '${input.orgId}' not found`, code: 'ORG_NOT_FOUND' });
    }
    if (input.buId && (await services.repo.getBusinessUnit(input.buId))) {
      return reply
        .code(409)
        .send({ error: `Business unit '${input.buId}' already exists`, code: 'BU_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const businessUnit = await services.repo.createBusinessUnit(input);
    const policy = await services.repo.upsertBudgetPolicy('bu', businessUnit.buId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 5_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await recordAdminAudit(services, req, {
      action: 'bu.create',
      targetType: 'bu',
      targetId: businessUnit.buId,
      summary: `Created business unit '${businessUnit.name}' with $${policy.monthlyUsdLimit}/mo cap`,
      after: { businessUnit, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ businessUnit, policy });
  });

  app.patch<{ Params: { buId: string } }>('/api/v1/hierarchy/bus/:buId', async (req, reply) => {
    const input = parseOrReply(UpdateBUInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getBusinessUnit(req.params.buId);
    const updated = await services.repo.updateBusinessUnit(req.params.buId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'bu.update',
      targetType: 'bu',
      targetId: updated.buId,
      summary: `Updated business unit '${updated.name}'`,
      before,
      after: updated,
    });
    return updated;
  });

  // Team CRUD
  app.post('/api/v1/hierarchy/teams', async (req, reply) => {
    const input = parseOrReply(CreateTeamInputSchema, req.body, reply);
    if (!input) return;
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin' && input.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only create teams within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    const bu = await services.repo.getBusinessUnit(input.buId);
    if (!bu) {
      return reply.code(404).send({ error: `Business unit '${input.buId}' not found`, code: 'BU_NOT_FOUND' });
    }
    if (input.teamId && (await services.repo.getTeam(input.teamId))) {
      return reply
        .code(409)
        .send({ error: `Team '${input.teamId}' already exists`, code: 'TEAM_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const team = await services.repo.createTeam({
      ...input,
      orgId: bu.orgId,
    });
    const policy = await services.repo.upsertBudgetPolicy('team', team.teamId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 2_500,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await syncTeamToLiteLlm(services, team.teamId, policy);
    const refreshedTeam = (await services.repo.getTeam(team.teamId)) ?? team;
    await recordAdminAudit(services, req, {
      action: 'team.create',
      targetType: 'team',
      targetId: team.teamId,
      summary: `Created team '${team.name}' in BU '${bu.name}' ($${policy.monthlyUsdLimit}/mo)`,
      after: { team: refreshedTeam, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ team: refreshedTeam, policy });
  });

  app.patch<{ Params: { teamId: string } }>('/api/v1/hierarchy/teams/:teamId', async (req, reply) => {
    const input = parseOrReply(UpdateTeamInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getTeam(req.params.teamId);
    if (!before) {
      return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
    }
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin') {
      if (before.buId !== authUser.buId || (input.buId && input.buId !== authUser.buId)) {
        return reply.code(403).send({
          error: 'BU admins can only modify teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
    }
    if (input.buId) {
      const targetBu = await services.repo.getBusinessUnit(input.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${input.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
    }
    const updated = await services.repo.updateTeam(req.params.teamId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
    }
    await syncTeamToLiteLlm(services, updated.teamId);
    const refreshed = (await services.repo.getTeam(updated.teamId)) ?? updated;
    if (
      before.buId !== refreshed.buId ||
      (before.expiresAt ?? null) !== (refreshed.expiresAt ?? null) ||
      before.active !== refreshed.active
    ) {
      const activeTeamUsers = await services.repo.listUsers({
        teamId: refreshed.teamId,
        status: 'active',
      });
      await Promise.all(
        activeTeamUsers.map((u) => services.budgetEngine.syncUserIdentityToRedis(u)),
      );
    }
    await recordAdminAudit(services, req, {
      action: 'team.update',
      targetType: 'team',
      targetId: updated.teamId,
      summary: `Updated team '${refreshed.name}'`,
      before,
      after: refreshed,
    });
    return refreshed;
  });

  // User CRUD
  app.post('/api/v1/hierarchy/users', async (req, reply) => {
    const input = parseOrReply(CreateUserInputSchema, req.body, reply);
    if (!input) return;
    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({ error: `Team '${input.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin') {
      if (team.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only create users within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (input.role === 'org_admin') {
        return reply.code(403).send({
          error: 'BU admins cannot assign the org_admin role',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }
    const existingByEmail = await services.repo.getUserByEmail(input.email);
    if (existingByEmail) {
      return reply.code(409).send({ error: `User with email '${input.email}' already exists`, code: 'EMAIL_EXISTS' });
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const opsSettings = await services.repo.getOpsSettings();
    const user = await services.repo.createUser({
      ...input,
      orgId: team.orgId,
      buId: team.buId,
    });
    const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
      monthlyUsdLimit:
        input.monthlyUsdLimit ?? opsSettings.defaultUserMonthlyUsdLimit ?? 500,
      dailyUsdLimit:
        input.dailyUsdLimit !== undefined
          ? input.dailyUsdLimit
          : opsSettings.defaultUserDailyUsdLimit !== undefined
            ? opsSettings.defaultUserDailyUsdLimit
            : 75,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await services.budgetEngine.syncUserIdentityToRedis(user);
    await recordAdminAudit(services, req, {
      action: 'user.create',
      targetType: 'user',
      targetId: user.userId,
      summary: `Created user '${user.email}' (${user.role}) in team '${team.name}'`,
      after: { email: user.email, role: user.role, teamId: user.teamId, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ user, policy });
  });

  app.patch<{ Params: { userId: string } }>('/api/v1/hierarchy/users/:userId', async (req, reply) => {
    const input = parseOrReply(UpdateUserInputSchema, req.body, reply);
    if (!input) return;

    const existing = await services.repo.getUser(req.params.userId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin') {
      if (existing.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only modify users within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (existing.role === 'org_admin' || input.role === 'org_admin') {
        return reply.code(403).send({
          error: 'BU admins cannot assign or modify the org_admin role',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }

    if (
      authUser &&
      authUser.userId === existing.userId &&
      (input.status === 'offboarded' || input.status === 'suspended')
    ) {
      return reply.code(409).send({
        error: 'Administrators cannot suspend or offboard their own account.',
        code: 'SELF_OFFBOARD_FORBIDDEN',
      });
    }

    const nextRole = input.role ?? existing.role;
    const nextStatus = input.status ?? existing.status;
    if (
      await wouldLeaveZeroActiveOrgAdmins(services, existing.userId, nextRole, nextStatus)
    ) {
      return reply.code(409).send({
        error:
          'Cannot demote, suspend, or offboard the last active organization administrator.',
        code: 'LAST_ORG_ADMIN_PROTECTED',
      });
    }

    const patch = { ...input };
    if (patch.status === 'suspended' || patch.status === 'offboarded') {
      patch.statusSource = input.statusSource ?? 'admin';
    } else if (patch.status === 'active' && existing.status !== 'active') {
      patch.statusSource = input.statusSource ?? 'idp';
    }
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({ error: `Team '${patch.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
      }
      if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move users to teams in another business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      // Keep BU consistent with reassigned team
      patch.buId = targetTeam.buId;
    } else if (patch.buId) {
      if (authUser?.role === 'bu_admin' && patch.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move users to another business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      const targetBu = await services.repo.getBusinessUnit(patch.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${patch.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
      const currentTeam = await services.repo.getTeam(existing.teamId);
      if (currentTeam && currentTeam.buId !== targetBu.buId) {
        return reply.code(400).send({
          error: `Cannot assign buId '${targetBu.buId}' while user remains in team '${currentTeam.teamId}' (belongs to '${currentTeam.buId}'). Reassign teamId as well.`,
          code: 'BU_TEAM_MISMATCH',
        });
      }
    }

    const updated = await services.repo.updateUser(req.params.userId, patch);
    if (!updated) {
      return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
    }
    await services.budgetEngine.syncUserIdentityToRedis(updated);

    // Immediately revoke all active virtual keys and DPoP enrolled devices on offboarding OR suspension
    if (patch.status === 'offboarded' || patch.status === 'suspended') {
      const reason =
        patch.status === 'offboarded' ? 'user_status_offboarded' : 'user_status_suspended';
      const revokedDevices = await services.repo.revokeAllDevicesForUser(updated.userId, reason);
      await services.budgetEngine.revokeUserInRedis(
        updated.userId,
        revokedDevices.map((d) => d.deviceId),
      );
      const revoked = await services.repo.revokeAllUserKeys(updated.userId, reason);
      let firstDeleteError: unknown = null;
      for (const k of revoked) {
        try {
          await services.litellmClient.deleteKey(k.litellmKeyHash);
        } catch (err) {
          if (!firstDeleteError) firstDeleteError = err;
        }
      }
      if (firstDeleteError) {
        throw firstDeleteError;
      }
    }

    await recordAdminAudit(services, req, {
      action: 'user.update',
      targetType: 'user',
      targetId: updated.userId,
      summary: `Updated user '${updated.email}' (role=${updated.role}, status=${updated.status})`,
      before: { role: existing.role, status: existing.status, teamId: existing.teamId, buId: existing.buId },
      after: { role: updated.role, status: updated.status, teamId: updated.teamId, buId: updated.buId },
    });

    return updated;
  });

  // Bulk apply user monthly/daily budget caps to a team, BU, or explicit user list (3-state dailyCapMode + dryRun)
  const handleBulkApplyBudget = async (req: FastifyRequest, reply: FastifyReply) => {
    const input = parseOrReply(BulkApplyBudgetInputSchema, req.body, reply);
    if (!input) return;

    const dailyCapMode = input.dailyCapMode ?? 'keep';
    if (dailyCapMode === 'set' && (input.dailyUsdLimit === undefined || input.dailyUsdLimit === null)) {
      return reply.code(400).send({
        error: 'dailyUsdLimit is required when dailyCapMode is "set"',
        code: 'VALIDATION_ERROR',
      });
    }

    const authUser = getAuthenticatedUser(req);
    let targetUsers = await services.repo.listUsers({ status: 'active' });

    if (authUser?.role === 'team_manager') {
      if (input.buId && input.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Team managers can only bulk-update users in their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (input.teamId && input.teamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only bulk-update users in their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      targetUsers = targetUsers.filter((u) => u.teamId === authUser.teamId);
    } else if (authUser?.role === 'bu_admin') {
      if (input.buId && input.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only bulk-update users in their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      targetUsers = targetUsers.filter((u) => u.buId === authUser.buId);
    }

    if (input.buId) {
      targetUsers = targetUsers.filter((u) => u.buId === input.buId);
    }
    if (input.teamId) {
      targetUsers = targetUsers.filter((u) => u.teamId === input.teamId);
    }
    if (input.userIds && input.userIds.length > 0) {
      const idSet = new Set(input.userIds);
      targetUsers = targetUsers.filter((u) => idSet.has(u.userId));
    }

    // Segregation of Duties: team_manager and bu_admin cannot alter their own personal cap via bulk-apply
    if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
      if (
        input.userIds &&
        input.userIds.length > 0 &&
        input.userIds.every((id) => id === authUser.userId)
      ) {
        return reply.code(403).send({
          error: 'Managers and BU admins cannot edit their own personal budget cap (segregation of duties).',
          code: 'SELF_CAP_EDIT_FORBIDDEN',
        });
      }
      targetUsers = targetUsers.filter((u) => u.userId !== authUser.userId);
    }

    const resolveNextDaily = (existingDaily: number | null | undefined): number | null => {
      if (dailyCapMode === 'remove') return null;
      if (dailyCapMode === 'set') return input.dailyUsdLimit ?? null;
      return existingDaily ?? null;
    };

    const nextMonthlyLimit = input.monthlyUncapped ? 0 : input.monthlyUsdLimit;
    const nextMonthlyUncapped = Boolean(input.monthlyUncapped);

    if (input.dryRun === true) {
      const [opsSettings, existingPolicies] = await Promise.all([
        services.repo.getOpsSettings(),
        Promise.all(targetUsers.map((u) => services.repo.getBudgetPolicy('user', u.userId))),
      ]);
      const defaultMonthly = opsSettings.defaultUserMonthlyUsdLimit ?? 100;
      const defaultDaily = opsSettings.defaultUserDailyUsdLimit ?? null;
      let customCapsOverriddenCount = 0;
      const sampleUsers: Array<{
        userId: string;
        email: string;
        displayName: string;
        currentMonthlyUsdLimit: number;
        currentMonthlyUncapped: boolean;
        currentDailyUsdLimit: number | null;
        nextMonthlyUsdLimit: number;
        nextDailyUsdLimit: number | null;
      }> = [];

      for (let i = 0; i < targetUsers.length; i += 1) {
        const u = targetUsers[i];
        const existing = existingPolicies[i];
        const curMonthly = existing?.monthlyUsdLimit ?? defaultMonthly;
        const curUncapped = Boolean(existing?.monthlyUncapped);
        const curDaily = existing?.dailyUsdLimit ?? null;
        const nextDaily = resolveNextDaily(curDaily);

        const isCustom =
          existing !== null &&
          (curMonthly !== defaultMonthly || curUncapped || curDaily !== defaultDaily);
        const wouldChange =
          curUncapped !== nextMonthlyUncapped ||
          (!nextMonthlyUncapped && curMonthly !== nextMonthlyLimit) ||
          curDaily !== nextDaily;
        if (isCustom && wouldChange) {
          customCapsOverriddenCount += 1;
        }
        if (sampleUsers.length < 10) {
          sampleUsers.push({
            userId: u.userId,
            email: u.email,
            displayName: u.displayName,
            currentMonthlyUsdLimit: curMonthly,
            currentMonthlyUncapped: curUncapped,
            currentDailyUsdLimit: curDaily,
            nextMonthlyUsdLimit: nextMonthlyLimit,
            nextDailyUsdLimit: nextDaily,
          });
        }
      }

      const dryRunResponse: BulkApplyBudgetResponse & {
        affectedCount: number;
        customCapsOverriddenCount: number;
        sampleUsers: typeof sampleUsers;
      } = {
        dryRun: true,
        updatedCount: 0,
        syncedRedisCount: 0,
        affectedCount: targetUsers.length,
        affectedUserCount: targetUsers.length,
        customCapsOverriddenCount,
        sampleUsers,
        sampleUserEmails: sampleUsers.map((s) => s.email),
      };
      return dryRunResponse;
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    let updatedCount = 0;
    let syncedRedisCount = 0;

    for (const u of targetUsers) {
      const existing = await services.repo.getBudgetPolicy('user', u.userId);
      const nextDaily = resolveNextDaily(existing?.dailyUsdLimit);
      const saved = await services.repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: nextMonthlyLimit,
        monthlyUncapped: nextMonthlyUncapped,
        dailyUsdLimit: nextDaily,
        alertPct1: input.alertPct1 ?? existing?.alertPct1,
        alertPct2: input.alertPct2 ?? existing?.alertPct2,
        downgradePct: input.downgradePct ?? existing?.downgradePct,
        hardStopPct: input.hardStopPct ?? existing?.hardStopPct,
        downgradeMap: existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
        tpmLimit: existing?.tpmLimit ?? null,
        rpmLimit: existing?.rpmLimit ?? null,
        maxParallelRequests: existing?.maxParallelRequests ?? null,
        allowedModelIds: existing?.allowedModelIds ?? null,
        updatedBy: actorEmail,
      });
      updatedCount += 1;
      await services.budgetEngine.syncPolicyToRedis(saved);
      syncedRedisCount += 1;
    }

    await recordAdminAudit(services, req, {
      action: 'budget.bulk_apply',
      targetType: input.teamId ? 'team' : input.buId ? 'bu' : 'user_batch',
      targetId: input.teamId ?? input.buId ?? `batch:${updatedCount}`,
      summary: `Bulk-applied ${nextMonthlyUncapped ? 'uncapped' : `$${input.monthlyUsdLimit}/mo`} cap (dailyCapMode=${dailyCapMode}) to ${updatedCount} user(s)`,
      after: {
        updatedCount,
        monthlyUsdLimit: input.monthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
        dailyCapMode,
        dailyUsdLimit: dailyCapMode === 'set' ? (input.dailyUsdLimit ?? null) : null,
      },
    });

    const response: BulkApplyBudgetResponse & { affectedCount: number } = {
      dryRun: false,
      updatedCount,
      syncedRedisCount,
      affectedCount: updatedCount,
      affectedUserCount: updatedCount,
    };
    return response;
  };

  app.post('/api/v1/budgets/bulk-apply', handleBulkApplyBudget);
  app.post('/api/v1/hierarchy/bulk-apply-cap', handleBulkApplyBudget);

  // Hierarchical Budget Policy Update (Org / BU / Team / User) + Immediate Redis Sync
  app.put<{ Params: { scopeType: string; scopeId: string } }>(
    '/api/v1/budgets/:scopeType/:scopeId',
    async (req, reply) => {
      const scopeParsed = parseOrReply(ScopeTypeSchema, req.params.scopeType, reply);
      if (!scopeParsed) return;
      const input = parseOrReply(UpsertBudgetPolicyInputSchema, req.body, reply);
      if (!input) return;

      const { scopeId } = req.params;
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role === 'team_manager') {
        if (scopeParsed === 'org' || scopeParsed === 'bu') {
          return reply.code(403).send({
            error: 'Team managers can only modify budgets for their own team members',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (scopeParsed === 'team') {
          if (scopeId !== authUser.teamId) {
            return reply.code(403).send({
              error: 'Team managers cannot modify another team budget policy',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
          return reply.code(403).send({
            error:
              'Team managers cannot edit their own team budget envelope (segregation of duties). Request a top-up or contact your BU/Org admin.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        if (scopeParsed === 'user' && scopeId === authUser.userId) {
          return reply.code(403).send({
            error:
              'Team managers cannot edit their own personal budget cap (segregation of duties). Request a top-up instead.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
      }
      if (authUser && authUser.role === 'bu_admin') {
        if (scopeParsed === 'org') {
          return reply.code(403).send({
            error: 'BU admins cannot modify the organization budget policy',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (scopeParsed === 'bu') {
          if (scopeId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins cannot modify another business unit budget policy',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
          return reply.code(403).send({
            error:
              'BU admins cannot edit their own business unit budget envelope (segregation of duties). Escalate to an organization administrator.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        if (scopeParsed === 'user' && scopeId === authUser.userId) {
          return reply.code(403).send({
            error:
              'BU admins cannot edit their own personal budget cap (segregation of duties). Request a top-up instead.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
      }

      if (scopeParsed === 'org' && !(await services.repo.getOrganization(scopeId))) {
        return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
      }
      if (scopeParsed === 'bu' && !(await services.repo.getBusinessUnit(scopeId))) {
        return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
      }
      if (scopeParsed === 'team') {
        const targetTeam = await services.repo.getTeam(scopeId);
        if (!targetTeam) {
          return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
        }
        if (authUser && authUser.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only modify budgets for teams in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      let targetUserObj = null;
      if (scopeParsed === 'user') {
        const targetUser = await services.repo.getUser(scopeId);
        if (!targetUser) {
          return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
        }
        if (authUser && authUser.role === 'team_manager' && targetUser.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only modify budgets for users in their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (authUser && authUser.role === 'bu_admin' && targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only modify budgets for users in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        targetUserObj = targetUser;
      }

      // Segregation of Duties: strip temporary top-up fields from direct PUT /budgets
      // (top-ups MUST go through POST /api/v1/topups + approval workflow or emergency top-up)
      const {
        tempTopupUsd: _strippedTempTopupUsd,
        tempTopupExpiresAt: _strippedTempTopupExpiresAt,
        ...sanitizedPolicyInput
      } = input;
      delete (sanitizedPolicyInput as Record<string, unknown>).activeTopupGrants;

      const beforePolicy = await services.repo.getBudgetPolicy(scopeParsed, scopeId);
      const actorEmail = resolveActorEmail(req, 'ops-admin', sanitizedPolicyInput.updatedBy);
      const policy = await services.repo.upsertBudgetPolicy(scopeParsed, scopeId, {
        ...sanitizedPolicyInput,
        updatedBy: actorEmail,
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      if (scopeParsed === 'team') {
        await syncTeamToLiteLlm(services, scopeId, policy);
      } else if (scopeParsed === 'user') {
        await syncUserKeyLimitsToLiteLlm(services, scopeId, policy);
        if (targetUserObj) {
          await services.budgetEngine.syncUserIdentityToRedis(targetUserObj);
        }
      }
      await recordAdminAudit(services, req, {
        action: 'budget.update',
        targetType: scopeParsed,
        targetId: scopeId,
        summary: `Updated ${scopeParsed}:${scopeId} policy to ${policy.monthlyUncapped ? 'uncapped' : `$${policy.monthlyUsdLimit}/mo`}`,
        before: beforePolicy
          ? {
              monthlyUsdLimit: beforePolicy.monthlyUsdLimit,
              monthlyUncapped: beforePolicy.monthlyUncapped ?? false,
              dailyUsdLimit: beforePolicy.dailyUsdLimit,
              downgradePct: beforePolicy.downgradePct,
              hardStopPct: beforePolicy.hardStopPct,
              allowedModelIds: beforePolicy.allowedModelIds ?? null,
            }
          : null,
        after: {
          monthlyUsdLimit: policy.monthlyUsdLimit,
          monthlyUncapped: policy.monthlyUncapped ?? false,
          dailyUsdLimit: policy.dailyUsdLimit,
          downgradePct: policy.downgradePct,
          hardStopPct: policy.hardStopPct,
          tpmLimit: policy.tpmLimit ?? null,
          rpmLimit: policy.rpmLimit ?? null,
          maxParallelRequests: policy.maxParallelRequests ?? null,
          allowedModelIds: policy.allowedModelIds ?? null,
        },
      });
      return policy;
    },
  );
}
