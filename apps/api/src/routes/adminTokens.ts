import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AdminApiTokenStatusSchema,
  CreateAdminApiTokenInputSchema,
  MAX_PAT_TTL_DAYS,
  type AdminApiToken,
  type User,
  type UserRole,
} from '@agy/shared';
import type { ControlPlaneRepository } from '../db/repository.js';
import { ROLE_PRIVILEGE_RANK } from '../services/multiIdpUserResolver.js';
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

export interface AdminTokenOwnerLike {
  status: User['status'];
  role: UserRole;
  buId: string;
  teamId: string;
}

export interface AdminTokenGrantLike {
  role: UserRole;
  buId: string | null;
  teamId?: string | null;
}

/**
 * Returns true only while `owner` could still mint an admin API token with `token`'s role,
 * business unit, and team scope. Demoting an admin or moving a BU admin to another unit
 * immediately invalidates tokens that exceed their current authority.
 */
export async function canOwnerHoldAdminToken(
  owner: AdminTokenOwnerLike,
  token: AdminTokenGrantLike,
  repo?: Pick<ControlPlaneRepository, 'getTeam'>,
): Promise<boolean> {
  if (owner.status !== 'active') {
    return false;
  }
  if (owner.role === 'org_admin') {
    return true;
  }
  if (owner.role === 'bu_admin') {
    if (!BU_ADMIN_ALLOWED_TOKEN_ROLES.has(token.role)) {
      return false;
    }
    if (!owner.buId || !token.buId || token.buId !== owner.buId) {
      return false;
    }
    if (token.teamId) {
      if (!repo) {
        return false;
      }
      const team = await repo.getTeam(token.teamId);
      if (!team || team.buId !== owner.buId) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export type ParsedPatScope =
  | { kind: 'all' }
  | { kind: 'all_read' }
  | { kind: 'domain'; domain: string; access: 'read' | 'write' | '*' };

const PAT_SCOPE_ACCESS_RANK: Readonly<Record<'read' | 'write' | '*', number>> = {
  read: 1,
  write: 2,
  '*': 3,
};

/**
 * Parses a single Personal Access Token scope string into a normalized domain/access descriptor.
 * Shared between request authorization (`server.ts`) and token-minting attenuation (`adminTokens.ts`).
 */
export function parsePatScope(rawScope: string): ParsedPatScope | null {
  const scope = rawScope.trim().toLowerCase();
  if (!scope) return null;

  if (
    scope === '*' ||
    scope === '*:*' ||
    scope === 'admin:*' ||
    scope === 'admin:write' ||
    scope === 'admin'
  ) {
    return { kind: 'all' };
  }
  if (scope === 'admin:read' || scope === 'read:*' || scope === 'read:all' || scope === 'read') {
    return { kind: 'all_read' };
  }
  if (scope === 'write:*' || scope === 'write:all' || scope === 'write') {
    return { kind: 'all' };
  }

  let domain = '';
  let access: 'read' | 'write' | '*' = 'read';
  const sepIdx = scope.search(/[:_-]/);
  if (sepIdx <= 0 || sepIdx === scope.length - 1) {
    // Fail closed: require an explicit action prefix/suffix (no bare domain widening).
    return null;
  }
  const left = scope.slice(0, sepIdx);
  const right = scope.slice(sepIdx + 1);
  const VALID_DOMAIN_RE = /^[a-z0-9_]+$/;
  if (left === 'read' || left === 'write') {
    if (!VALID_DOMAIN_RE.test(right)) return null;
    access = left;
    domain = right;
  } else if (right === 'read' || right === 'write' || right === '*') {
    if (!VALID_DOMAIN_RE.test(left)) return null;
    domain = left;
    access = right;
  } else {
    // Fail closed: reject unknown scope suffixes instead of widening to '*'.
    return null;
  }

  if (domain === 'admin' || domain === '*') {
    return access === 'read' ? { kind: 'all_read' } : { kind: 'all' };
  }
  return { kind: 'domain', domain, access };
}

function isParsedScopeCovered(requested: ParsedPatScope, caller: ParsedPatScope): boolean {
  if (caller.kind === 'all') {
    return true;
  }
  if (caller.kind === 'all_read') {
    return (
      requested.kind === 'all_read' ||
      (requested.kind === 'domain' && requested.access === 'read')
    );
  }
  if (requested.kind !== 'domain') {
    return false;
  }
  return (
    requested.domain === caller.domain &&
    PAT_SCOPE_ACCESS_RANK[requested.access] <= PAT_SCOPE_ACCESS_RANK[caller.access]
  );
}

/**
 * Returns true when `requestedScopes` does not widen past `callerScopes`.
 * Fails closed on empty caller or requested scopes so un-scoped PATs never inherit wildcards.
 */
export function arePatScopesWithinCaller(
  requestedScopes: readonly string[],
  callerScopes: readonly string[],
): boolean {
  if (callerScopes.length === 0 || requestedScopes.length === 0) {
    return false;
  }
  const parsedCaller = callerScopes
    .map(parsePatScope)
    .filter((entry): entry is ParsedPatScope => entry !== null);
  if (parsedCaller.length === 0) {
    return false;
  }
  for (const rawRequested of requestedScopes) {
    const parsedRequested = parsePatScope(rawRequested);
    if (!parsedRequested) {
      return false;
    }
    if (!parsedCaller.some((entry) => isParsedScopeCovered(parsedRequested, entry))) {
      return false;
    }
  }
  return true;
}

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

    if (auth.authUser?.userId.startsWith('sa:') && services.config.authMode !== 'dev_open') {
      return reply.code(403).send({
        error: 'Service accounts cannot mint personal admin API tokens',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const requestedScopes = input.scopes ?? [];
    if (req.authContext?.authType === 'api_token') {
      const callerRole = req.authContext.role ?? auth.authUser?.role;
      if (callerRole && ROLE_PRIVILEGE_RANK[input.role] > ROLE_PRIVILEGE_RANK[callerRole]) {
        return reply.code(403).send({
          error: `API tokens cannot mint a token with higher role '${input.role}'`,
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      if (req.authContext.buId && effectiveBuId !== req.authContext.buId) {
        return reply.code(403).send({
          error: 'A BU-scoped API token can only mint tokens within the same business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (req.authContext.teamId && effectiveTeamId !== req.authContext.teamId) {
        return reply.code(403).send({
          error: 'A team-scoped API token can only mint tokens within the same team',
          code: 'FORBIDDEN_SCOPE_ESCALATION',
        });
      }
      const callerScopes = req.authContext.scopes ?? [];
      if (!arePatScopesWithinCaller(requestedScopes, callerScopes)) {
        return reply.code(403).send({
          error: 'An API token cannot mint a new token with wider scopes than its own',
          code: 'FORBIDDEN_SCOPE_ESCALATION',
        });
      }
    }

    if (requestedScopes.length === 0) {
      return reply.code(400).send({
        error:
          "At least one explicit scope is required for an API token (e.g. 'budgets:read', 'admin:*')",
        code: 'INVALID_SCOPE',
      });
    }
    for (const rawScope of requestedScopes) {
      if (!parsePatScope(rawScope)) {
        return reply.code(400).send({
          error: `Invalid or unsupported API token scope '${rawScope}'`,
          code: 'INVALID_SCOPE',
        });
      }
    }

    const nowMs = Date.now();
    const maxExpiresAtMs = nowMs + MAX_PAT_TTL_DAYS * 86_400_000;
    let expiresAt: string | null = null;
    if (input.expiresAt) {
      const parsedMs = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsedMs) || parsedMs <= nowMs) {
        return reply.code(400).send({
          error: 'expiresAt must be a valid future ISO timestamp',
          code: 'INVALID_EXPIRY',
        });
      }
      if (parsedMs > maxExpiresAtMs) {
        return reply.code(400).send({
          error: `expiresAt cannot exceed ${MAX_PAT_TTL_DAYS} days from now`,
          code: 'INVALID_EXPIRY',
        });
      }
      expiresAt = new Date(parsedMs).toISOString();
    } else if (typeof input.expiresInDays === 'number' && input.expiresInDays > 0) {
      if (input.expiresInDays > MAX_PAT_TTL_DAYS) {
        return reply.code(400).send({
          error: `expiresInDays cannot exceed ${MAX_PAT_TTL_DAYS} days`,
          code: 'INVALID_EXPIRY',
        });
      }
      expiresAt = new Date(nowMs + input.expiresInDays * 86_400_000).toISOString();
    } else {
      return reply.code(400).send({
        error: `An explicit expiration (expiresInDays or expiresAt, max ${MAX_PAT_TTL_DAYS} days) is required; non-expiring API tokens are not allowed`,
        code: 'INVALID_EXPIRY',
      });
    }

    if (req.authContext?.authType === 'api_token') {
      let callerExpiresAt = req.authContext.tokenExpiresAt ?? null;
      if (!callerExpiresAt && req.authContext.tokenId) {
        const callerToken = await services.repo.getAdminApiTokenById(req.authContext.tokenId);
        callerExpiresAt = callerToken?.expiresAt ?? null;
      }
      if (callerExpiresAt) {
        const callerExpMs = Date.parse(callerExpiresAt);
        if (Number.isFinite(callerExpMs) && Date.parse(expiresAt) > callerExpMs) {
          return reply.code(403).send({
            error: 'An API token cannot mint a new token with an expiration later than its own',
            code: 'FORBIDDEN_EXPIRY_EXTENSION',
          });
        }
      }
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
      scopes: requestedScopes,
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

      if (auth.authUser?.role === 'bu_admin') {
        if (existing.role === 'org_admin' || !BU_ADMIN_ALLOWED_TOKEN_ROLES.has(existing.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot revoke org_admin or organization-wide API tokens',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (existing.buId !== auth.authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only revoke API tokens within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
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
