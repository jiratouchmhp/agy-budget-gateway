import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_DOWNGRADE_MAP,
  IssueKeyInputSchema,
  SelfEnrollInputSchema,
  TokenExchangeInputSchema,
  type IssueKeyResponse,
  type PortalWhoAmIResponse,
  type ResolvedUserHierarchy,
  type SelfEnrollResponse,
  type TokenExchangeResponse,
  type User,
} from '@agy/shared';
import {
  buildHierarchyTree,
  getAuthenticatedSource,
  getAuthenticatedUser,
  getIapIdentity,
  parseOrReply,
  resolveAllowlistedServiceAccountUser,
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

    const policy = await services.repo.upsertBudgetPolicy('user', createdUser.userId, {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 25,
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
        if (requestedUserId) return entry.user.userId === requestedUserId;
        if (requestedEmail) {
          return entry.user.email.toLowerCase() === requestedEmail.toLowerCase();
        }
        return false;
      });

      if (!match && !requestedUserId && !requestedEmail) {
        const iap = getIapIdentity(req);
        // Prefer authenticated session/OIDC user, then IAP user, else first active user
        match =
          (authUser
            ? allUsers.find((e) => e.user.userId === authUser.userId)
            : undefined) ??
          (iap
            ? allUsers.find((e) => e.user.email.toLowerCase() === iap.email.toLowerCase())
            : undefined) ??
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
        gatewayPublicHost: gwHost,
        controlPlaneHost: cpHost,
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
        mtlsEnabled: services.config.mtlsEnabled,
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
    },
  );

  // Phase 1 Self-Serve Personal Virtual Key Issuance (Testing / POC Only — gated by allowPhase1StaticKeys)
  app.post('/api/v1/portal/keys/issue', async (req, reply) => {
    const input = parseOrReply(IssueKeyInputSchema, req.body, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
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

    let resolvedUser: User | null = null;
    if (rawOidcToken) {
      try {
        const claims = await services.idpAdapter.verifyOidcToken(
          rawOidcToken,
          idpConfig,
          services.config.oidcEnforce ? undefined : input.idpProvider,
        );
        // Always match immutable (idp_provider, idp_subject) before mutable email
        resolvedUser = await services.repo.getUserByIdpSubject(claims.provider, claims.subject);
        if (!resolvedUser && claims.email) {
          resolvedUser = await services.repo.getUserByEmail(claims.email);
        }
        if (!resolvedUser && !services.config.oidcEnforce) {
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
