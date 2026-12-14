import type { FastifyInstance } from 'fastify';
import {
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
} from '@agy/shared';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  queryPaginatedUsers,
  syncTeamToLiteLlm,
  syncUserKeyLimitsToLiteLlm,
  type AppServices,
} from './context.js';

export function registerHierarchyRoutes(app: FastifyInstance, services: AppServices): void {
  // Live Org -> BU -> Team (-> optional User) hierarchy.
  // Pass ?includeUsers=false for O(1)-size structure loads on 1,000+ user deployments.
  app.get('/api/v1/hierarchy', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const includeUsers = String(q.includeUsers ?? 'true').toLowerCase() !== 'false';
    return buildHierarchyTree(services, { includeUsers });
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

  // Organization CRUD
  app.post('/api/v1/hierarchy/orgs', async (req, reply) => {
    const input = parseOrReply(CreateOrgInputSchema, req.body, reply);
    if (!input) return;
    if (input.orgId && (await services.repo.getOrganization(input.orgId))) {
      return reply
        .code(409)
        .send({ error: `Organization '${input.orgId}' already exists`, code: 'ORG_EXISTS' });
    }
    const org = await services.repo.createOrganization(input);
    const policy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 25_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'ops-admin',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    return reply.code(201).send({ organization: org, policy });
  });

  app.patch<{ Params: { orgId: string } }>('/api/v1/hierarchy/orgs/:orgId', async (req, reply) => {
    const input = parseOrReply(UpdateOrgInputSchema, req.body, reply);
    if (!input) return;
    const updated = await services.repo.updateOrganization(req.params.orgId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
    }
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
    const businessUnit = await services.repo.createBusinessUnit(input);
    const policy = await services.repo.upsertBudgetPolicy('bu', businessUnit.buId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 5_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'ops-admin',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    return reply.code(201).send({ businessUnit, policy });
  });

  app.patch<{ Params: { buId: string } }>('/api/v1/hierarchy/bus/:buId', async (req, reply) => {
    const input = parseOrReply(UpdateBUInputSchema, req.body, reply);
    if (!input) return;
    const updated = await services.repo.updateBusinessUnit(req.params.buId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
    }
    return updated;
  });

  // Team CRUD
  app.post('/api/v1/hierarchy/teams', async (req, reply) => {
    const input = parseOrReply(CreateTeamInputSchema, req.body, reply);
    if (!input) return;
    const bu = await services.repo.getBusinessUnit(input.buId);
    if (!bu) {
      return reply.code(404).send({ error: `Business unit '${input.buId}' not found`, code: 'BU_NOT_FOUND' });
    }
    if (input.teamId && (await services.repo.getTeam(input.teamId))) {
      return reply
        .code(409)
        .send({ error: `Team '${input.teamId}' already exists`, code: 'TEAM_EXISTS' });
    }
    const team = await services.repo.createTeam({
      ...input,
      orgId: bu.orgId,
    });
    const policy = await services.repo.upsertBudgetPolicy('team', team.teamId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 2_500,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'ops-admin',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await syncTeamToLiteLlm(services, team.teamId, policy);
    const refreshedTeam = (await services.repo.getTeam(team.teamId)) ?? team;
    return reply.code(201).send({ team: refreshedTeam, policy });
  });

  app.patch<{ Params: { teamId: string } }>('/api/v1/hierarchy/teams/:teamId', async (req, reply) => {
    const input = parseOrReply(UpdateTeamInputSchema, req.body, reply);
    if (!input) return;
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
    return (await services.repo.getTeam(updated.teamId)) ?? updated;
  });

  // User CRUD
  app.post('/api/v1/hierarchy/users', async (req, reply) => {
    const input = parseOrReply(CreateUserInputSchema, req.body, reply);
    if (!input) return;
    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({ error: `Team '${input.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    const existingByEmail = await services.repo.getUserByEmail(input.email);
    if (existingByEmail) {
      return reply.code(409).send({ error: `User with email '${input.email}' already exists`, code: 'EMAIL_EXISTS' });
    }

    const user = await services.repo.createUser({
      ...input,
      orgId: team.orgId,
      buId: team.buId,
    });
    const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 500,
      dailyUsdLimit: input.dailyUsdLimit !== undefined ? input.dailyUsdLimit : 75,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'ops-admin',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await services.budgetEngine.syncUserIdentityToRedis(user);
    return reply.code(201).send({ user, policy });
  });

  app.patch<{ Params: { userId: string } }>('/api/v1/hierarchy/users/:userId', async (req, reply) => {
    const input = parseOrReply(UpdateUserInputSchema, req.body, reply);
    if (!input) return;

    const existing = await services.repo.getUser(req.params.userId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
    }

    const patch = { ...input };
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({ error: `Team '${patch.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
      }
      // Keep BU consistent with reassigned team
      patch.buId = targetTeam.buId;
    } else if (patch.buId) {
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

    // Immediately revoke all active virtual keys in DB and LiteLLM on offboarding OR suspension
    if (patch.status === 'offboarded' || patch.status === 'suspended') {
      const reason =
        patch.status === 'offboarded' ? 'user_status_offboarded' : 'user_status_suspended';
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

    return updated;
  });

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
            error: 'Team managers can only modify budgets for their own team and team members',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (scopeParsed === 'team' && scopeId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers cannot modify another team budget policy',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
      }

      if (scopeParsed === 'org' && !(await services.repo.getOrganization(scopeId))) {
        return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
      }
      if (scopeParsed === 'bu' && !(await services.repo.getBusinessUnit(scopeId))) {
        return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
      }
      if (scopeParsed === 'team' && !(await services.repo.getTeam(scopeId))) {
        return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      }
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
      }

      const policy = await services.repo.upsertBudgetPolicy(scopeParsed, scopeId, input);
      await services.budgetEngine.syncPolicyToRedis(policy);
      if (scopeParsed === 'team') {
        await syncTeamToLiteLlm(services, scopeId, policy);
      } else if (scopeParsed === 'user') {
        await syncUserKeyLimitsToLiteLlm(services, scopeId, policy);
      }
      return policy;
    },
  );
}
