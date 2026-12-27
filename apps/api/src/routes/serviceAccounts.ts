import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateServiceAccountInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  ServiceAccountStatusSchema,
  UpdateServiceAccountInputSchema,
  resolveModelAlias,
  type ServiceAccount,
  type User,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

const SA_REVOCATION_REDIS_TTL_SECONDS = 86_400; // 24 hours (> max workload token lifetime)

const ListServiceAccountsQuerySchema = z.object({
  buId: z.string().trim().max(128).optional(),
  teamId: z.string().trim().max(128).optional(),
  status: ServiceAccountStatusSchema.optional(),
  search: z.string().trim().max(128).optional(),
  q: z.string().trim().max(128).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

interface BudgetEngineRedisBridge {
  revokeServiceAccountInRedis?: (saId: string, ttlSeconds?: number) => Promise<void>;
  clearRevokedServiceAccountInRedis?: (saId: string) => Promise<void>;
  redis?: {
    set?: (key: string, value: string, exFlag: 'EX', ttlSeconds: number) => Promise<unknown>;
    del?: (key: string) => Promise<unknown>;
  } | null;
}

function getRedisBridge(services: AppServices): BudgetEngineRedisBridge {
  return services.budgetEngine as unknown as BudgetEngineRedisBridge;
}

/**
 * Writes `agy:revoked:sa:<saId>` into Redis so the LiteLLM Gateway immediately rejects
 * any still-unexpired ES256 workload tokens (`agy_workload_bt`) for this service account.
 */
async function markServiceAccountRevokedInRedis(
  services: AppServices,
  saId: string,
  ttlSeconds = SA_REVOCATION_REDIS_TTL_SECONDS,
): Promise<void> {
  const trimmed = saId.trim();
  if (!trimmed) return;
  const bridge = getRedisBridge(services);
  if (typeof bridge.revokeServiceAccountInRedis === 'function') {
    await bridge.revokeServiceAccountInRedis(trimmed, ttlSeconds);
    return;
  }
  const redis = bridge.redis;
  if (redis && typeof redis.set === 'function') {
    try {
      await redis.set(
        `agy:revoked:sa:${trimmed}`,
        '1',
        'EX',
        Math.max(60, Math.floor(ttlSeconds)),
      );
    } catch (err) {
      console.error(
        `[ServiceAccounts] Failed to set agy:revoked:sa:${trimmed} in Redis:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

async function clearServiceAccountRevocationInRedis(
  services: AppServices,
  saId: string,
): Promise<void> {
  const trimmed = saId.trim();
  if (!trimmed) return;
  const bridge = getRedisBridge(services);
  if (typeof bridge.clearRevokedServiceAccountInRedis === 'function') {
    await bridge.clearRevokedServiceAccountInRedis(trimmed);
    return;
  }
  const redis = bridge.redis;
  if (redis && typeof redis.del === 'function') {
    try {
      await redis.del(`agy:revoked:sa:${trimmed}`);
    } catch (err) {
      console.error(
        `[ServiceAccounts] Failed to clear agy:revoked:sa:${trimmed} in Redis:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

async function syncServiceAccountBudgetPolicy(
  services: AppServices,
  sa: ServiceAccount,
  updatedBy: string,
): Promise<void> {
  const policy = await services.repo.upsertBudgetPolicy('user', `sa:${sa.saId}`, {
    monthlyUsdLimit: sa.monthlyUsdLimit,
    dailyUsdLimit: null,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    allowedModelIds: sa.allowedModelIds,
    updatedBy,
  });
  await services.budgetEngine.syncPolicyToRedis(policy);
  await services.budgetEngine.syncServiceAccountIdentityToRedis(sa);
}

function didRestrictionListNarrow(
  before: string[] | null | undefined,
  after: string[] | null | undefined,
): boolean {
  const beforeList = Array.isArray(before)
    ? before.map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const afterList = Array.isArray(after)
    ? after.map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  // Empty -> non-empty introduces a brand-new restriction (narrowing)
  if (beforeList.length === 0) {
    return afterList.length > 0;
  }
  // Non-empty -> empty widens access
  if (afterList.length === 0) {
    return false;
  }
  const afterSet = new Set(afterList);
  // Any previously allowed entry removed means restrictions narrowed/changed
  return beforeList.some((entry) => !afterSet.has(entry));
}

async function findDraftModelsInAllowlist(
  services: AppServices,
  allowedModelIds: string[] | null | undefined,
): Promise<string[]> {
  if (!Array.isArray(allowedModelIds) || allowedModelIds.length === 0) return [];
  const catalogModels = await services.repo.listModels();
  const catalogById = new Map<string, (typeof catalogModels)[number]>();
  for (const m of catalogModels) {
    catalogById.set(m.modelId, m);
    catalogById.set(resolveModelAlias(m.modelId), m);
  }
  return Array.from(
    new Set(
      allowedModelIds.filter((rawId) => {
        const matched =
          catalogById.get(rawId.trim()) ?? catalogById.get(resolveModelAlias(rawId.trim()));
        return Boolean(matched && (matched.lifecycleStatus ?? 'active') === 'draft');
      }),
    ),
  );
}

const SERVICE_ACCOUNT_READ_ROLES = new Set([
  'org_admin',
  'bu_admin',
  'team_manager',
  'security_auditor',
]);

function enforceServiceAccountReadRole(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && !SERVICE_ACCOUNT_READ_ROLES.has(authUser.role)) {
    reply.code(403).send({
      error: `Insufficient role '${authUser.role}' to view workload service accounts`,
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

function enforceServiceAccountAdminRole(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
    reply.code(403).send({
      error: `Insufficient role '${authUser.role}' to manage workload service accounts`,
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

export function registerServiceAccountRoutes(
  app: FastifyInstance,
  services: AppServices,
): void {
  // 1. List Workload Service Accounts (org_admin/security_auditor org-wide; bu_admin BU-scoped; team_manager team-scoped)
  app.get('/api/v1/service-accounts', async (req, reply) => {
    const auth = enforceServiceAccountReadRole(req, reply);
    if (!auth.allowed) return;

    const query = parseOrReply(ListServiceAccountsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const effectiveBuId =
      auth.authUser?.role === 'bu_admin' || auth.authUser?.role === 'team_manager'
        ? auth.authUser.buId
        : query.buId;
    const effectiveTeamId =
      auth.authUser?.role === 'team_manager' ? auth.authUser.teamId : query.teamId;
    const effectiveSearch = (query.search || query.q || '').trim() || undefined;
    const isPaginated = query.page !== undefined || query.pageSize !== undefined;

    if (isPaginated) {
      const pageSize = query.pageSize ?? 50;
      const requestedPage = query.page ?? 1;
      const total = await services.repo.countServiceAccounts({
        buId: effectiveBuId,
        teamId: effectiveTeamId,
        status: query.status,
        search: effectiveSearch,
      });
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;
      const items = await services.repo.listServiceAccounts({
        buId: effectiveBuId,
        teamId: effectiveTeamId,
        status: query.status,
        search: effectiveSearch,
        limit: pageSize,
        offset,
      });
      return {
        serviceAccounts: items,
        items,
        total,
        page,
        pageSize,
        totalPages,
      };
    }

    const items = await services.repo.listServiceAccounts({
      buId: effectiveBuId,
      teamId: effectiveTeamId,
      status: query.status,
      search: effectiveSearch,
    });

    return {
      serviceAccounts: items,
      items,
      total: items.length,
      page: 1,
      pageSize: Math.max(items.length, 50),
      totalPages: 1,
    };
  });

  // 1b. Get Single Workload Service Account
  app.get<{ Params: { saId: string } }>('/api/v1/service-accounts/:saId', async (req, reply) => {
    const auth = enforceServiceAccountReadRole(req, reply);
    if (!auth.allowed) return;

    const sa = await services.repo.getServiceAccount(req.params.saId);
    if (!sa) {
      return reply.code(404).send({
        error: `Service account '${req.params.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }
    if (auth.authUser?.role === 'bu_admin' && sa.buId !== auth.authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only inspect service accounts within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    if (auth.authUser?.role === 'team_manager' && sa.teamId !== auth.authUser.teamId) {
      return reply.code(403).send({
        error: 'Team managers can only inspect service accounts within their own team',
        code: 'FORBIDDEN_TEAM_SCOPE',
      });
    }
    return sa;
  });

  // 2. Create CI/CD Workload Service Account (org_admin / BU-scoped bu_admin)
  app.post('/api/v1/service-accounts', async (req, reply) => {
    const auth = enforceServiceAccountAdminRole(req, reply);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateServiceAccountInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({
        error: `Team '${input.teamId}' not found`,
        code: 'TEAM_NOT_FOUND',
      });
    }
    if (team.buId !== input.buId || team.orgId !== input.orgId) {
      return reply.code(400).send({
        error: `Team '${team.teamId}' belongs to org '${team.orgId}' / BU '${team.buId}', which does not match submitted orgId/buId`,
        code: 'HIERARCHY_MISMATCH',
      });
    }
    if (auth.authUser?.role === 'bu_admin' && team.buId !== auth.authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only create service accounts within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    if (input.saId) {
      const existing = await services.repo.getServiceAccount(input.saId);
      if (existing) {
        return reply.code(409).send({
          error: `Service account '${input.saId}' already exists`,
          code: 'SERVICE_ACCOUNT_EXISTS',
        });
      }
    }

    const createDraftIds = await findDraftModelsInAllowlist(services, input.allowedModelIds);
    if (createDraftIds.length > 0) {
      return reply.code(400).send({
        error: `Draft models cannot be added to service account allowedModelIds: ${createDraftIds.join(', ')}. Verify and promote them first.`,
        code: 'DRAFT_MODEL_NOT_ALLOWED',
        draftModelIds: createDraftIds,
      });
    }

    const ownerUserId =
      input.ownerUserId !== undefined
        ? input.ownerUserId
        : auth.authUser && !auth.authUser.userId.startsWith('sa:')
          ? auth.authUser.userId
          : null;

    const created = await services.repo.createServiceAccount({
      ...input,
      ownerUserId,
    });

    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    await syncServiceAccountBudgetPolicy(services, created, actorEmail);

    await recordAdminAudit(services, req, {
      action: 'service_account.create',
      targetType: 'service_account',
      targetId: created.saId,
      buId: created.buId,
      summary: `Created workload service account '${created.name}' (${created.saId}) for team '${team.name}' (issuer=${created.wifIssuer}, monthlyLimit=$${created.monthlyUsdLimit})`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  // 3. Update CI/CD Workload Service Account
  app.patch<{ Params: { saId: string } }>('/api/v1/service-accounts/:saId', async (req, reply) => {
    const auth = enforceServiceAccountAdminRole(req, reply);
    if (!auth.allowed) return;

    const existing = await services.repo.getServiceAccount(req.params.saId);
    if (!existing) {
      return reply.code(404).send({
        error: `Service account '${req.params.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }
    if (auth.authUser?.role === 'bu_admin' && existing.buId !== auth.authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only update service accounts within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const input = parseOrReply(UpdateServiceAccountInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const patchDraftIds = await findDraftModelsInAllowlist(services, input.allowedModelIds);
    if (patchDraftIds.length > 0) {
      return reply.code(400).send({
        error: `Draft models cannot be added to service account allowedModelIds: ${patchDraftIds.join(', ')}. Verify and promote them first.`,
        code: 'DRAFT_MODEL_NOT_ALLOWED',
        draftModelIds: patchDraftIds,
      });
    }

    const patch = { ...input };
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({
          error: `Team '${patch.teamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
      if (auth.authUser?.role === 'bu_admin' && targetTeam.buId !== auth.authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move service accounts outside their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (patch.buId && patch.buId !== targetTeam.buId) {
        return reply.code(400).send({
          error: `Team '${targetTeam.teamId}' belongs to BU '${targetTeam.buId}', not '${patch.buId}'`,
          code: 'HIERARCHY_MISMATCH',
        });
      }
      patch.buId = targetTeam.buId;
    } else if (patch.buId && patch.buId !== existing.buId) {
      return reply.code(400).send({
        error: 'Provide teamId when reassigning a service account to a different business unit',
        code: 'HIERARCHY_MISMATCH',
      });
    }

    const updated = await services.repo.updateServiceAccount(existing.saId, patch);
    if (!updated) {
      return reply.code(404).send({
        error: `Service account '${req.params.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    const cidrsNarrowed =
      patch.allowedCidrs !== undefined &&
      didRestrictionListNarrow(existing.allowedCidrs, updated.allowedCidrs);
    const modelsNarrowed =
      patch.allowedModelIds !== undefined &&
      didRestrictionListNarrow(existing.allowedModelIds, updated.allowedModelIds);
    const teamChanged = existing.teamId !== updated.teamId || existing.buId !== updated.buId;

    if (updated.status === 'revoked') {
      await markServiceAccountRevokedInRedis(services, updated.saId);
    } else if (existing.status === 'revoked' && updated.status === 'active') {
      await clearServiceAccountRevocationInRedis(services, updated.saId);
    } else if (cidrsNarrowed || modelsNarrowed || teamChanged) {
      // Force active workload JWTs carrying stale allowed_cidrs / allowed_models / team_id to re-exchange
      const opsSettings = await services.repo.getOpsSettings().catch(() => null);
      const tokenTtl = Math.max(300, Math.round(opsSettings?.brokerAccessTokenTtlSeconds ?? 900));
      await markServiceAccountRevokedInRedis(services, updated.saId, tokenTtl);
    }

    if (
      patch.monthlyUsdLimit !== undefined ||
      patch.allowedModelIds !== undefined
    ) {
      await syncServiceAccountBudgetPolicy(services, updated, actorEmail);
    } else {
      await services.budgetEngine.syncServiceAccountIdentityToRedis(updated);
    }
    if (cidrsNarrowed || modelsNarrowed || teamChanged || updated.status === 'revoked') {
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
    }

    const wasRevokedNow = existing.status !== 'revoked' && updated.status === 'revoked';
    await recordAdminAudit(services, req, {
      action: wasRevokedNow ? 'service_account.revoke' : 'service_account.update',
      targetType: 'service_account',
      targetId: updated.saId,
      buId: updated.buId,
      summary: wasRevokedNow
        ? `Revoked workload service account '${updated.name}' (${updated.saId})`
        : `Updated workload service account '${updated.name}' (${updated.saId})`,
      before: existing,
      after: updated,
    });

    return updated;
  });

  // 4. Revoke / Delete CI/CD Workload Service Account (writes `agy:revoked:sa:<saId>` to Redis)
  app.delete<{ Params: { saId: string } }>('/api/v1/service-accounts/:saId', async (req, reply) => {
    const auth = enforceServiceAccountAdminRole(req, reply);
    if (!auth.allowed) return;

    const existing = await services.repo.getServiceAccount(req.params.saId);
    if (!existing) {
      return reply.code(404).send({
        error: `Service account '${req.params.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }
    if (auth.authUser?.role === 'bu_admin' && existing.buId !== auth.authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only revoke service accounts within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const revoked = await services.repo.revokeServiceAccount(existing.saId);
    if (!revoked) {
      return reply.code(404).send({
        error: `Service account '${req.params.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }

    await markServiceAccountRevokedInRedis(services, revoked.saId);
    await services.budgetEngine.syncServiceAccountIdentityToRedis(revoked).catch(() => {});
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    await recordAdminAudit(services, req, {
      action: 'service_account.revoke',
      targetType: 'service_account',
      targetId: revoked.saId,
      buId: revoked.buId,
      summary: `Revoked workload service account '${revoked.name}' (${revoked.saId}) and invalidated Redis token cache`,
      before: existing,
      after: revoked,
    });

    return {
      revoked: true,
      saId: revoked.saId,
      serviceAccount: revoked,
    };
  });
}
