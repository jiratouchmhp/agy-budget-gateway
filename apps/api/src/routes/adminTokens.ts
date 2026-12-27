import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AdminApiTokenStatusSchema,
  CreateAdminApiTokenInputSchema,
  type AdminApiToken,
  type User,
  type UserRole,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

export const ADMIN_API_TOKEN_PREFIX = 'pat_agy_';

const BU_ADMIN_ALLOWED_TOKEN_ROLES = new Set<UserRole>([
  'bu_admin',
  'team_manager',
  'developer',
]);

const ListAdminApiTokensQuerySchema = z.object({
  status: AdminApiTokenStatusSchema.optional(),
  buId: z.string().trim().min(1).max(128).optional(),
  search: z.string().trim().max(128).optional(),
  q: z.string().trim().max(128).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

export function hashAdminApiToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

function assertAdminTokenManager(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
    reply.code(403).send({
      error: 'Only organization or business unit administrators can manage admin API tokens',
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

export function registerAdminTokenRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/auth/api-tokens', async (req, reply) => {
    const auth = assertAdminTokenManager(req, reply);
    if (!auth.allowed) return;

    const query = parseOrReply(ListAdminApiTokensQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const effectiveBuId =
      auth.authUser?.role === 'bu_admin' ? auth.authUser.buId : query.buId;
    const effectiveSearch = (query.search || query.q || '').trim() || undefined;
    const isPaginated = query.page !== undefined || query.pageSize !== undefined;

    if (isPaginated) {
      const pageSize = query.pageSize ?? 50;
      const requestedPage = query.page ?? 1;
      const total = await services.repo.countAdminApiTokens({
        status: query.status,
        buId: effectiveBuId,
        search: effectiveSearch,
      });
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;
      const tokens = await services.repo.listAdminApiTokens({
        status: query.status,
        buId: effectiveBuId,
        search: effectiveSearch,
        limit: pageSize,
        offset,
      });
      reply.header('Cache-Control', 'no-store');
      return { tokens, total, page, pageSize, totalPages };
    }

    const tokens = await services.repo.listAdminApiTokens({
      status: query.status,
      buId: effectiveBuId,
      search: effectiveSearch,
    });

    reply.header('Cache-Control', 'no-store');
    return {
      tokens,
      total: tokens.length,
      page: 1,
      pageSize: Math.max(tokens.length, 50),
      totalPages: 1,
    };
  });

  app.post('/api/v1/auth/api-tokens', async (req, reply) => {
    const auth = assertAdminTokenManager(req, reply);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateAdminApiTokenInputSchema, req.body, reply);
    if (!input) return;

    let effectiveBuId: string | null = input.buId ?? null;
    const effectiveTeamId: string | null = input.teamId ?? null;

    if (auth.authUser?.role === 'bu_admin') {
      if (!BU_ADMIN_ALLOWED_TOKEN_ROLES.has(input.role)) {
        return reply.code(403).send({
          error: `BU admins cannot mint API tokens with role '${input.role}'`,
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      if (effectiveBuId && effectiveBuId !== auth.authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only mint API tokens scoped to their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      effectiveBuId = auth.authUser.buId;
    }

    if (input.role === 'bu_admin' && !effectiveBuId) {
      return reply.code(400).send({
        error: 'buId is required when minting a bu_admin API token',
        code: 'VALIDATION_ERROR',
      });
    }

    if ((input.role === 'team_manager' || input.role === 'developer') && !effectiveTeamId) {
      return reply.code(400).send({
        error: `teamId is required when minting a ${input.role} API token`,
        code: 'VALIDATION_ERROR',
      });
    }

    if (effectiveTeamId) {
      const team = await services.repo.getTeam(effectiveTeamId);
      if (!team) {
        return reply.code(404).send({
          error: `Team '${effectiveTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
      if (auth.authUser?.role === 'bu_admin' && team.buId !== auth.authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only mint API tokens for teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (effectiveBuId && effectiveBuId !== team.buId) {
        return reply.code(400).send({
          error: `Team '${team.teamId}' belongs to BU '${team.buId}', which does not match buId '${effectiveBuId}'`,
          code: 'HIERARCHY_MISMATCH',
        });
      }
      effectiveBuId = team.buId;
    }

    if (effectiveBuId) {
      const bu = await services.repo.getBusinessUnit(effectiveBuId);
      if (!bu) {
        return reply.code(404).send({
          error: `Business unit '${effectiveBuId}' not found`,
          code: 'BU_NOT_FOUND',
        });
      }
    }

    let expiresAt: string | null = null;
    if (input.expiresAt) {
      const parsedMs = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
        return reply.code(400).send({
          error: 'expiresAt must be a valid future ISO timestamp',
          code: 'INVALID_EXPIRY',
        });
      }
      expiresAt = new Date(parsedMs).toISOString();
    } else if (typeof input.expiresInDays === 'number' && input.expiresInDays > 0) {
      expiresAt = new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString();
    }

    const rawToken = `${ADMIN_API_TOKEN_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
    const tokenHash = hashAdminApiToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 14);

    const created: AdminApiToken = await services.repo.createAdminApiToken({
      name: input.name,
      tokenPrefix,
      tokenHash,
      role: input.role,
      buId: effectiveBuId,
      teamId: effectiveTeamId,
      scopes: input.scopes ?? [],
      ownerUserId:
        auth.authUser && !auth.authUser.userId.startsWith('sa:') && !auth.authUser.userId.startsWith('pat:')
          ? auth.authUser.userId
          : (req.authContext?.ownerUserId ?? null),
      expiresAt,
    });

    await recordAdminAudit(services, req, {
      action: 'auth.api_token_created',
      targetType: 'admin_api_token',
      targetId: created.tokenId,
      buId: created.buId,
      summary: `Minted scoped admin API token '${created.name}' (role=${created.role}${created.buId ? `, bu=${created.buId}` : ''}${created.teamId ? `, team=${created.teamId}` : ''}, prefix=${created.tokenPrefix}...)`,
      after: {
        tokenId: created.tokenId,
        name: created.name,
        tokenPrefix: created.tokenPrefix,
        role: created.role,
        buId: created.buId,
        teamId: created.teamId ?? null,
        scopes: created.scopes,
        expiresAt: created.expiresAt,
      },
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(201).send({
      token: created,
      rawToken,
    });
  });

  app.delete<{ Params: { tokenId: string } }>(
    '/api/v1/auth/api-tokens/:tokenId',
    async (req, reply) => {
      const auth = assertAdminTokenManager(req, reply);
      if (!auth.allowed) return;

      const tokenId = req.params.tokenId?.trim();
      if (!tokenId) {
        return reply.code(400).send({ error: 'tokenId is required', code: 'VALIDATION_ERROR' });
      }

      const existing = await services.repo.getAdminApiTokenById(tokenId);
      if (!existing) {
        return reply.code(404).send({
          error: `Admin API token '${tokenId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      if (auth.authUser?.role === 'bu_admin' && existing.buId !== auth.authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only revoke API tokens within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }

      const revoked = await services.repo.revokeAdminApiToken(tokenId);
      if (!revoked) {
        return reply.code(404).send({
          error: `Admin API token '${tokenId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      await recordAdminAudit(services, req, {
        action: 'auth.api_token_revoked',
        targetType: 'admin_api_token',
        targetId: revoked.tokenId,
        buId: revoked.buId,
        summary: `Revoked scoped admin API token '${revoked.name}' (${revoked.tokenPrefix}...)`,
        before: { status: existing.status, role: existing.role, buId: existing.buId },
        after: { status: revoked.status, role: revoked.role, buId: revoked.buId },
      });

      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send({
        revoked: true,
        token: revoked,
      });
    },
  );
}
