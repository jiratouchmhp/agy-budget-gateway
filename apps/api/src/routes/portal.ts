import type { FastifyInstance } from 'fastify';
import {
  IssueKeyInputSchema,
  TokenExchangeInputSchema,
  type IssueKeyResponse,
  type ResolvedUserHierarchy,
  type TokenExchangeResponse,
} from '@agy/shared';
import { buildHierarchyTree, parseOrReply, type AppServices } from './context.js';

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

export function registerPortalRoutes(app: FastifyInstance, services: AppServices): void {
  // Developer Self-Serve Portal Context
  app.get<{ Querystring: { userId?: string; email?: string } }>(
    '/api/v1/portal/me',
    async (req, reply) => {
      const [tree, opsSettings] = await Promise.all([
        buildHierarchyTree(services),
        services.repo.getOpsSettings(),
      ]);

      const allUsers = tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) =>
          b.teams.flatMap((t) =>
            t.users.map((u) => ({ user: u, team: t, bu: b, org: o })),
          ),
        ),
      );

      let match = allUsers.find((entry) => {
        if (req.query.userId) return entry.user.userId === req.query.userId;
        if (req.query.email) {
          return entry.user.email.toLowerCase() === req.query.email.toLowerCase();
        }
        return false;
      });

      if (!match && !req.query.userId && !req.query.email) {
        // Default to Alex Rivera or first active developer for instant portal demo
        match =
          allUsers.find((e) => e.user.email === 'alex.rivera@acme-fin.internal') ??
          allUsers.find((e) => e.user.userStatus === 'active') ??
          allUsers[0];
      }

      if (!match) {
        return reply.code(404).send({ error: 'Developer profile not found', code: 'USER_NOT_FOUND' });
      }

      const [keys, recentTopups] = await Promise.all([
        services.repo.listIssuedKeys({ userId: match.user.userId }),
        services.repo.listTopUpRequests({ requesterUserId: match.user.userId }),
      ]);

      const gwHost = opsSettings.gatewayPublicHost;
      const cpHost = opsSettings.controlPlaneHost;

      return {
        user: match.user,
        team: {
          teamId: match.team.teamId,
          name: match.team.name,
          managerEmail: match.team.managerEmail,
          monthlySpendUsd: match.team.monthlySpendUsd,
          effectiveLimitUsd: match.team.effectiveLimitUsd,
          utilizationPct: match.team.utilizationPct,
          status: match.team.status,
        },
        bu: {
          buId: match.bu.buId,
          name: match.bu.name,
          monthlySpendUsd: match.bu.monthlySpendUsd,
          effectiveLimitUsd: match.bu.effectiveLimitUsd,
          utilizationPct: match.bu.utilizationPct,
          status: match.bu.status,
        },
        org: {
          orgId: match.org.orgId,
          name: match.org.name,
          monthlySpendUsd: match.org.monthlySpendUsd,
          effectiveLimitUsd: match.org.effectiveLimitUsd,
          utilizationPct: match.org.utilizationPct,
          status: match.org.status,
        },
        keys,
        recentTopups,
        setupSnippets: {
          macosLinux: `export AGY_GATEWAY_URL="${gwHost}"\nexport AGY_API_KEY="<PASTE_YOUR_PERSONAL_KEY>"\nantigravity auth configure --gateway-url "$AGY_GATEWAY_URL" --api-key "$AGY_API_KEY"`,
          windowsPowerShell: `$env:AGY_GATEWAY_URL = "${gwHost}"\n$env:AGY_API_KEY = "<PASTE_YOUR_PERSONAL_KEY>"\nantigravity auth configure --gateway-url $env:AGY_GATEWAY_URL --api-key $env:AGY_API_KEY`,
          phase2Helper: `python3 client/loopback_helper/agy_auth_helper.py \\\n  --control-plane "${cpHost}" \\\n  --gateway "${gwHost}" \\\n  --listen 127.0.0.1:8787`,
          curlTest: `curl -N -X POST "${gwHost}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse" \\\n  -H "Authorization: Bearer <PASTE_YOUR_PERSONAL_KEY>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"contents":[{"role":"user","parts":[{"text":"Summarize our gateway budget status"}]}]}'`,
        },
      };
    },
  );

  // Phase 1 Self-Serve Personal Virtual Key Issuance (default 30d)
  app.post('/api/v1/portal/keys/issue', async (req, reply) => {
    const input = parseOrReply(IssueKeyInputSchema, req.body, reply);
    if (!input) return;

    const user = await services.repo.getUser(input.userId);
    if (!user) {
      return reply.code(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
    }
    if (user.status !== 'active') {
      return reply.code(403).send({
        error: `Cannot issue key: user account is '${user.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const alias =
      input.alias ?? `${user.email.split('@')[0]}-portal-${new Date().toISOString().slice(0, 10)}`;
    const generated = await services.litellmClient.generateKey({
      user,
      alias,
      authPhase: 'phase1_portal',
      durationSeconds: input.durationDays * 86_400,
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
    if (services.config.oidcEnforce && !rawOidcToken) {
      return reply.code(401).send({
        error: 'OIDC Bearer token is required when OIDC_ENFORCE=true',
        code: 'MISSING_OIDC_TOKEN',
      });
    }

    let resolvedUser = null;
    if (rawOidcToken) {
      try {
        const claims = await services.idpAdapter.verifyOidcToken(
          rawOidcToken,
          idpConfig,
          input.idpProvider,
        );
        if (claims.email) {
          resolvedUser = await services.repo.getUserByEmail(claims.email);
        }
        if (!resolvedUser) {
          resolvedUser = await services.repo.getUserByIdpSubject(claims.provider, claims.subject);
        }
        if (!resolvedUser) {
          resolvedUser = await services.repo.getUser(claims.subject);
        }
      } catch (err) {
        return reply.code(401).send({
          error: err instanceof Error ? err.message : 'Invalid OIDC token',
          code: 'INVALID_OIDC_TOKEN',
        });
      }
    } else if (input.userId) {
      resolvedUser = await services.repo.getUser(input.userId);
    } else if (input.email) {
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

    const ttlSeconds = 4 * 3600; // 4-hour ephemeral key
    const alias = `${resolvedUser.email.split('@')[0]}-phase2-4h-${Date.now().toString(36)}`;
    const generated = await services.litellmClient.generateKey({
      user: resolvedUser,
      alias,
      authPhase: 'phase2_broker',
      durationSeconds: ttlSeconds,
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
      keyPrefix: record.keyPrefix,
      expiresAt: record.expiresAt,
      ttlSeconds,
      authPhase: 'phase2_broker',
      hierarchy: toResolvedHierarchy(resolvedUser),
    };
    return response;
  });
}
