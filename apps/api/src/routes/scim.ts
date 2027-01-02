import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DEFAULT_DOWNGRADE_MAP,
  type IdpSourceConfig,
  type Team,
  type User,
  type UserIdentityLink,
} from '@agy/shared';
import { isPlaceholderGatewayHost } from '../config.js';
import { readCallerBearer } from '../services/googleOidc.js';
import { applyInheritedAllowanceForUser } from '../services/memberAllowanceSync.js';
import {
  evaluateCrossSourceOffboarding,
  isEmailDomainAllowedForSource,
  resolveCanonicalUserForSource,
} from '../services/multiIdpUserResolver.js';
import {
  offboardUserLifecycle,
  reactivateUserLifecycle,
} from '../services/offboardingLifecycle.js';
import {
  deriveControlPlaneOrigin,
  isCohortExpired,
  recordAdminAudit,
  resolvePublicEndpoints,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8';
const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCIM_LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SCIM_SP_CONFIG_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig';
const MAX_SCIM_PATCH_OPERATIONS = 100;

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ScimEmailEntry {
  value?: string;
  type?: string;
  primary?: boolean;
}

interface ScimNameObject {
  formatted?: string;
  givenName?: string;
  familyName?: string;
}

interface ScimUserPayload {
  schemas?: string[];
  externalId?: string;
  userName?: string;
  displayName?: string;
  name?: ScimNameObject;
  emails?: ScimEmailEntry[];
  active?: boolean | string;
}

interface ScimPatchOperation {
  op?: string;
  path?: string;
  value?: unknown;
}

interface ScimPatchPayload {
  schemas?: string[];
  Operations?: ScimPatchOperation[];
}

function sendScimJson(reply: FastifyReply, status: number, payload: unknown): FastifyReply {
  reply.header('Cache-Control', 'no-store');
  return reply.code(status).type(SCIM_CONTENT_TYPE).send(payload);
}

function isIdentityLinkConflictError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'IDENTITY_LINK_CONFLICT',
  );
}

function sendScimError(
  reply: FastifyReply,
  status: number,
  detail: string,
  scimType?: string,
): FastifyReply {
  return sendScimJson(reply, status, {
    schemas: [SCIM_ERROR_SCHEMA],
    status: String(status),
    ...(scimType ? { scimType } : {}),
    detail,
  });
}

function hashScimToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

async function authenticateScimRequest(
  req: FastifyRequest,
  reply: FastifyReply,
  services: AppServices,
): Promise<IdpSourceConfig | null> {
  const rawToken = readCallerBearer(req.headers);
  if (!rawToken) {
    sendScimError(reply, 401, 'Missing Authorization Bearer SCIM token');
    return null;
  }

  const tokenHash = hashScimToken(rawToken);
  const source = await services.repo.findIdpSourceByScimTokenHash(tokenHash);
  if (!source || !source.enabled || source.scimEnabled !== true) {
    sendScimError(
      reply,
      401,
      'Invalid SCIM Bearer token or SCIM 2.0 provisioning is disabled for this identity source',
    );
    return null;
  }
  return source;
}

/**
 * The SCIM address to enter at the identity provider. Null when a caller outside Google Cloud cannot
 * get through: Google IAP or a private network stops it before the request reaches this server.
 */
export function resolveScimBaseUrl(
  opsSettings: Parameters<typeof resolvePublicEndpoints>[0],
  config: AppServices['config'],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const isOn = (value: string | undefined) => (value ?? '').trim().toLowerCase() === 'true';
  const { controlPlaneHost, gatewayPublicHost } = resolvePublicEndpoints(opsSettings, config);
  const viaGateway = isOn(env.SCIM_RELAY_ENABLED);
  if (!viaGateway && (config.trustIapHeaders || isOn(env.CONTROL_PLANE_INTERNAL_ONLY))) {
    return null;
  }
  const host = viaGateway ? gatewayPublicHost : controlPlaneHost;
  return host ? `${host}/scim/v2` : null;
}

async function deriveBaseScimUrl(
  req: FastifyRequest,
  services: AppServices,
  preloadedOpsSettings?: Parameters<typeof resolvePublicEndpoints>[0],
): Promise<string> {
  const opsSettings = preloadedOpsSettings ?? (await services.repo.getOpsSettings());
  const viaGateway =
    (process.env.SCIM_RELAY_ENABLED ?? '').trim().toLowerCase() === 'true';
  if (viaGateway) {
    const { gatewayPublicHost } = resolvePublicEndpoints(opsSettings, services.config);
    const origin = deriveControlPlaneOrigin(req, gatewayPublicHost, {
      nodeEnv: services.config.nodeEnv,
      fallbackControlPlaneHost: services.config.gatewayPublicHost,
      isPlaceholderHost: isPlaceholderGatewayHost,
    });
    return `${origin}/scim/v2`;
  }
  const configured = opsSettings.controlPlaneHost || services.config.controlPlaneHost;
  const origin = deriveControlPlaneOrigin(req, configured, {
    nodeEnv: services.config.nodeEnv,
    fallbackControlPlaneHost: services.config.controlPlaneHost,
  });
  return `${origin}/scim/v2`;
}

function deriveDisplayNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

function parseScimBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return undefined;
}

function extractEmailFromScimPayload(body: ScimUserPayload): string {
  const fromUserName = typeof body.userName === 'string' ? body.userName.trim().toLowerCase() : '';
  if (fromUserName && SIMPLE_EMAIL_RE.test(fromUserName)) {
    return fromUserName;
  }
  if (Array.isArray(body.emails)) {
    const primary = body.emails.find((e) => e?.primary && typeof e.value === 'string');
    const first = body.emails.find((e) => typeof e?.value === 'string' && e.value.trim().length > 0);
    const picked = (primary?.value ?? first?.value ?? '').trim().toLowerCase();
    if (picked && SIMPLE_EMAIL_RE.test(picked)) {
      return picked;
    }
  }
  return '';
}

function extractDisplayNameFromScimPayload(body: ScimUserPayload, fallbackEmail: string): string {
  if (typeof body.displayName === 'string' && body.displayName.trim().length > 0) {
    return body.displayName.trim().slice(0, 120);
  }
  if (body.name && typeof body.name === 'object') {
    if (typeof body.name.formatted === 'string' && body.name.formatted.trim().length > 0) {
      return body.name.formatted.trim().slice(0, 120);
    }
    const combined = [body.name.givenName, body.name.familyName]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim())
      .join(' ');
    if (combined.length > 0) {
      return combined.slice(0, 120);
    }
  }
  return deriveDisplayNameFromEmail(fallbackEmail);
}

function toScimUserResource(
  user: User,
  scimBaseUrl: string,
  teamName?: string,
  sourceExternalId?: string | null,
) {
  const nameParts = user.displayName.trim().split(/\s+/).filter(Boolean);
  const givenName = nameParts[0] ?? user.displayName;
  const familyName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.userId,
    externalId: sourceExternalId ?? user.idpSubject,
    userName: user.email,
    displayName: user.displayName,
    name: {
      formatted: user.displayName,
      givenName,
      ...(familyName ? { familyName } : {}),
    },
    emails: [
      {
        value: user.email,
        type: 'work',
        primary: true,
      },
    ],
    active: user.status === 'active',
    groups: [
      {
        value: user.teamId,
        ...(teamName ? { display: teamName } : {}),
        $ref: `${scimBaseUrl}/Groups/${encodeURIComponent(user.teamId)}`,
      },
    ],
    meta: {
      resourceType: 'User',
      created: user.createdAt,
      lastModified: user.updatedAt,
      location: `${scimBaseUrl}/Users/${encodeURIComponent(user.userId)}`,
    },
  };
}

function toScimGroupResource(team: Team, members: User[], scimBaseUrl: string) {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: team.teamId,
    displayName: team.name,
    members: members.map((u) => ({
      value: u.userId,
      display: u.email,
      $ref: `${scimBaseUrl}/Users/${encodeURIComponent(u.userId)}`,
    })),
    meta: {
      resourceType: 'Group',
      created: team.createdAt,
      lastModified: team.updatedAt,
      location: `${scimBaseUrl}/Groups/${encodeURIComponent(team.teamId)}`,
    },
  };
}

function parseScimPagination(query: { startIndex?: string; count?: string }): {
  startIndex: number;
  count: number;
} {
  const parsedStart = Number.parseInt(String(query.startIndex ?? '1'), 10);
  const startIndex = Number.isFinite(parsedStart) && parsedStart >= 1 ? parsedStart : 1;
  const parsedCount = Number.parseInt(String(query.count ?? '100'), 10);
  const count = Number.isFinite(parsedCount)
    ? Math.max(0, Math.min(200, parsedCount))
    : 100;
  return { startIndex, count };
}

function parseEqFilter(
  rawFilter: string | undefined,
): { attribute: string; value: string } | null | 'invalid' {
  const trimmed = (rawFilter ?? '').trim();
  if (!trimmed) return null;
  const match =
    /^([A-Za-z][A-Za-z0-9_.-]*)\s+eq\s+(?:"([^"]*)"|'([^']*)'|(true|false))$/i.exec(trimmed);
  if (!match) return 'invalid';
  const attribute = match[1].toLowerCase();
  const unquotedBool = match[4];
  if (unquotedBool !== undefined && attribute !== 'active') {
    return 'invalid';
  }
  return {
    attribute,
    value: (match[2] ?? match[3] ?? unquotedBool ?? '').trim(),
  };
}

async function resolveDefaultScimTeam(
  services: AppServices,
  source: IdpSourceConfig,
): Promise<Team | null> {
  const [idpConfig, teams] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listTeams(),
  ]);
  const preferredTeamId = source.defaultTeamId ?? idpConfig.defaultTeamId;
  const preferred = preferredTeamId
    ? teams.find((t) => t.teamId === preferredTeamId && t.active && !isCohortExpired(t.expiresAt))
    : undefined;
  if (preferred) return preferred;
  return teams.find((t) => t.active && !isCohortExpired(t.expiresAt)) ?? teams[0] ?? null;
}

async function ensureUserDefaultPolicyAndRedisSync(
  services: AppServices,
  user: User,
  source: IdpSourceConfig,
): Promise<void> {
  const existingPolicy = await services.repo.getBudgetPolicy('user', user.userId);
  if (!existingPolicy) {
    await applyInheritedAllowanceForUser(services, user, `scim:${source.sourceId}`);
  } else {
    await services.budgetEngine.syncPolicyToRedis(existingPolicy);
  }
  await services.budgetEngine.syncUserIdentityToRedis(user);
}

async function offboardUserViaScim(params: {
  services: AppServices;
  req: FastifyRequest;
  source: IdpSourceConfig;
  user: User;
  reason: string;
}): Promise<{
  user: User;
  revokedKeysCount: number;
  revokedDevicesCount: number;
  revokedAdminTokensCount: number;
  canceledTopupRequestsCount: number;
}> {
  const { services, req, source, user, reason } = params;
  const nowIso = new Date().toISOString();

  const [idpConfig, allSources, identities] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.repo.listUserIdentities(user.userId),
  ]);
  const sameProviderCount = allSources.filter((s) => s.provider === source.provider).length;
  const isSoleOrPrimaryForProvider = source.isPrimary || sameProviderCount <= 1;

  const markSourceIdentitiesDisabled = async () => {
    for (const ui of identities) {
      if (
        ui.status === 'active' &&
        (ui.sourceId === source.sourceId ||
          (!ui.sourceId && ui.idpProvider === source.provider && isSoleOrPrimaryForProvider))
      ) {
        await services.repo.updateUserIdentityStatus(ui.identityId, {
          status: 'disabled_in_idp',
          isAuthoritative: false,
          lastSeenAt: nowIso,
        });
      }
    }
  };

  const offboardEval = evaluateCrossSourceOffboarding({
    user,
    absentSource: source,
    allUserIdentities: identities,
    allSources,
    crossSourceOffboardPolicy: idpConfig.crossSourceOffboardPolicy ?? 'primary_authoritative',
    explicitlyDisabledInIdp: true,
  });

  if (offboardEval.decision === 'preserve_admin_status') {
    await markSourceIdentitiesDisabled();
    const preserved =
      (await services.repo.updateUser(user.userId, {
        lastIdpSyncAt: nowIso,
      })) ?? user;
    return {
      user: preserved,
      revokedKeysCount: 0,
      revokedDevicesCount: 0,
      revokedAdminTokensCount: 0,
      canceledTopupRequestsCount: 0,
    };
  }

  if (offboardEval.decision === 'unlink_secondary_only') {
    await markSourceIdentitiesDisabled();
    const promotePatch =
      offboardEval.promotedAuthoritativeSourceId &&
      offboardEval.promotedAuthoritativeSourceId !== user.authoritativeSourceId
        ? { authoritativeSourceId: offboardEval.promotedAuthoritativeSourceId }
        : {};
    if (offboardEval.promotedAuthoritativeIdentityId) {
      await services.repo.updateUserIdentityStatus(offboardEval.promotedAuthoritativeIdentityId, {
        isAuthoritative: true,
      });
    }
    const kept =
      (await services.repo.updateUser(user.userId, {
        ...promotePatch,
        lastIdpSyncAt: nowIso,
      })) ?? user;
    await recordAdminAudit(services, req, {
      action: 'user.scim_secondary_unlinked',
      targetType: 'user',
      targetId: user.userId,
      buId: user.buId,
      actorEmail: `scim:${source.sourceId}`,
      actorRole: 'org_admin',
      authSource: 'scim_bearer',
      summary: `SCIM 2.0 unlinked secondary identity for '${user.email}' from '${source.name}' (user remains active under crossSourceOffboardPolicy)`,
      before: { status: user.status, authoritativeSourceId: user.authoritativeSourceId ?? null },
      after: {
        status: kept.status,
        authoritativeSourceId: kept.authoritativeSourceId ?? null,
        sourceId: source.sourceId,
        reason: offboardEval.reason,
      },
    });
    return {
      user: kept,
      revokedKeysCount: 0,
      revokedDevicesCount: 0,
      revokedAdminTokensCount: 0,
      canceledTopupRequestsCount: 0,
    };
  }

  const lifecycle = await offboardUserLifecycle({
    repo: services.repo,
    budgetEngine: services.budgetEngine,
    litellmClient: services.litellmClient,
    user,
    targetStatus: 'offboarded',
    statusSource: 'idp',
    reason,
    nowIso,
    extraUserPatch: { lastIdpSyncAt: nowIso },
    logger: req.log,
  });

  await markSourceIdentitiesDisabled();

  await recordAdminAudit(services, req, {
    action: 'user.scim_offboarded',
    targetType: 'user',
    targetId: user.userId,
    buId: user.buId,
    actorEmail: `scim:${source.sourceId}`,
    actorRole: 'org_admin',
    authSource: 'scim_bearer',
    summary: `SCIM 2.0 instant offboarding of '${user.email}' from '${source.name}' (revoked ${lifecycle.revokedKeysCount} key(s), ${lifecycle.revokedDevicesCount} device(s), ${lifecycle.revokedAdminTokensCount} PAT(s), canceled ${lifecycle.canceledTopupRequestsCount} pending top-up(s))`,
    before: {
      status: user.status,
      statusSource: user.statusSource ?? 'idp',
      email: user.email,
      buId: user.buId,
    },
    after: {
      status: 'offboarded',
      statusSource: 'idp',
      offboardedAt: lifecycle.offboardedAt,
      sourceId: source.sourceId,
      sourceName: source.name,
      revokedKeysCount: lifecycle.revokedKeysCount,
      revokedDevicesCount: lifecycle.revokedDevicesCount,
      revokedAdminTokensCount: lifecycle.revokedAdminTokensCount,
      canceledTopupRequestsCount: lifecycle.canceledTopupRequestsCount,
      reason,
    },
  });

  return {
    user: lifecycle.user,
    revokedKeysCount: lifecycle.revokedKeysCount,
    revokedDevicesCount: lifecycle.revokedDevicesCount,
    revokedAdminTokensCount: lifecycle.revokedAdminTokensCount,
    canceledTopupRequestsCount: lifecycle.canceledTopupRequestsCount,
  };
}

async function applyScimUserStateUpdate(params: {
  services: AppServices;
  req: FastifyRequest;
  reply: FastifyReply;
  source: IdpSourceConfig;
  user: User;
  active?: boolean;
  displayName?: string;
  email?: string;
  externalId?: string;
  reason: string;
}): Promise<User | null> {
  const { services, req, reply, source, user, active, displayName, email, externalId, reason } =
    params;
  const nowIso = new Date().toISOString();

  // Check last-org_admin protection before deactivating
  if (active === false) {
    if (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, user.role, 'offboarded')) {
      sendScimError(
        reply,
        409,
        'Cannot offboard the last active organization administrator.',
        'mutability',
      );
      return null;
    }
  }

  let currentUser = user;
  const previousEmail = currentUser.email.trim().toLowerCase();
  const [userIdentities, allSources] = await Promise.all([
    services.repo.listUserIdentities(currentUser.userId),
    services.repo.listIdpSources(),
  ]);
  const sourceIsAuthoritative = isScimSourceAuthoritativeForUser(
    source,
    currentUser,
    userIdentities,
    allSources,
  );

  // Apply profile edits (displayName, email) if provided
  const profilePatch: {
    displayName?: string;
    email?: string;
    lastIdpSyncAt: string;
  } = { lastIdpSyncAt: nowIso };
  let hasProfileChange = false;
  let emailChanged = false;
  if (displayName && displayName.trim().length > 0 && displayName.trim() !== currentUser.displayName) {
    profilePatch.displayName = displayName.trim().slice(0, 120);
    hasProfileChange = true;
  }
  if (email && SIMPLE_EMAIL_RE.test(email) && email.toLowerCase() !== previousEmail) {
    if (!sourceIsAuthoritative) {
      sendScimError(
        reply,
        403,
        `Only the authoritative identity source may modify the email address for user '${currentUser.userId}'.`,
        'mutability',
      );
      return null;
    }
    const normalizedEmail = email.toLowerCase();
    if (!isEmailDomainAllowedForSource(normalizedEmail, source)) {
      sendScimError(
        reply,
        400,
        `Email domain for '${normalizedEmail}' is not allowed for identity source '${source.name}'`,
        'invalidValue',
      );
      return null;
    }
    const conflict = await services.repo.getUserByEmail(normalizedEmail);
    if (conflict && conflict.userId !== currentUser.userId) {
      sendScimError(reply, 409, `Email '${normalizedEmail}' is already assigned to another user`, 'uniqueness');
      return null;
    }
    profilePatch.email = normalizedEmail;
    hasProfileChange = true;
    emailChanged = true;
  }

  const trimmedExternalId = externalId?.trim() || '';
  if (hasProfileChange || trimmedExternalId.length > 0) {
    try {
      currentUser = await services.repo.withTransaction(async () => {
        if (trimmedExternalId.length > 0) {
          const existingIdentity = await services.repo.getUserIdentityByProviderSubject(
            source.provider,
            trimmedExternalId,
          );
          if (
            existingIdentity &&
            (existingIdentity.userId !== currentUser.userId ||
              (existingIdentity.sourceId && existingIdentity.sourceId !== source.sourceId))
          ) {
            const conflictErr = new Error('externalId is already linked to another user.');
            (conflictErr as { code?: string }).code = 'IDENTITY_LINK_CONFLICT';
            throw conflictErr;
          }
        }
        const nextUser = hasProfileChange
          ? ((await services.repo.updateUser(currentUser.userId, profilePatch)) ?? currentUser)
          : currentUser;
        if (trimmedExternalId.length > 0) {
          await services.repo.upsertUserIdentity({
            userId: nextUser.userId,
            sourceId: source.sourceId,
            idpProvider: source.provider,
            idpSubject: trimmedExternalId,
            externalEmail: nextUser.email,
            emailVerified: true,
            isAuthoritative:
              !nextUser.authoritativeSourceId ||
              nextUser.authoritativeSourceId === source.sourceId,
            status: active === false ? 'disabled_in_idp' : 'active',
            lastGroups: [],
            lastSeenAt: nowIso,
          });
        }
        return nextUser;
      });
    } catch (err) {
      if (isIdentityLinkConflictError(err)) {
        sendScimError(reply, 409, 'externalId is already linked to another user.', 'uniqueness');
        return null;
      }
      throw err;
    }

    if (hasProfileChange && emailChanged) {
      const redis = (
        services.budgetEngine as unknown as {
          redis?: { del?: (key: string) => Promise<unknown> } | null;
        }
      ).redis;
      if (redis && typeof redis.del === 'function') {
        try {
          await redis.del(`agy:user_email:${previousEmail}`);
        } catch {
          // Best-effort cleanup of stale email lookup key
        }
      }
    }
  }

  if (active === false) {
    const res = await offboardUserViaScim({
      services,
      req,
      source,
      user: currentUser,
      reason,
    });
    return res.user;
  }

  if (active === true && currentUser.status !== 'active') {
    if (!sourceIsAuthoritative) {
      sendScimError(
        reply,
        403,
        `Only the authoritative identity source may reactivate user '${currentUser.userId}'.`,
        'mutability',
      );
      return null;
    }
    const currentStatusSource = currentUser.statusSource ?? 'idp';
    if (currentStatusSource === 'idp') {
      // Preserve non-source identities and manually unlinked identities across reactivation
      const preReactivationIdentities = await services.repo.listUserIdentities(currentUser.userId);
      const preservedStatuses = new Map<string, UserIdentityLink['status']>();
      const sameProviderCount = allSources.filter((s) => s.provider === source.provider).length;
      const isSoleOrPrimaryForProvider = source.isPrimary || sameProviderCount <= 1;
      for (const ui of preReactivationIdentities) {
        const belongsToReactivatingSource =
          ui.sourceId === source.sourceId ||
          (!ui.sourceId && ui.idpProvider === source.provider && isSoleOrPrimaryForProvider);
        if (ui.status === 'unlinked' || (!belongsToReactivatingSource && ui.status === 'disabled_in_idp')) {
          preservedStatuses.set(ui.identityId, ui.status);
        }
      }

      const reactivated = await reactivateUserLifecycle({
        repo: services.repo,
        budgetEngine: services.budgetEngine,
        user: currentUser,
        statusSource: 'idp',
        nowIso,
        extraUserPatch: { lastIdpSyncAt: nowIso },
      });
      for (const [identityId, priorStatus] of preservedStatuses.entries()) {
        await services.repo.updateUserIdentityStatus(identityId, { status: priorStatus });
      }
      currentUser = reactivated.user;

      await ensureUserDefaultPolicyAndRedisSync(services, currentUser, source);
      await recordAdminAudit(services, req, {
        action: 'user.scim_reactivated',
        targetType: 'user',
        targetId: currentUser.userId,
        buId: currentUser.buId,
        actorEmail: `scim:${source.sourceId}`,
        actorRole: 'org_admin',
        authSource: 'scim_bearer',
        summary: `SCIM 2.0 reactivated '${currentUser.email}' from '${user.status}' via '${source.name}'`,
        before: { status: user.status, statusSource: currentStatusSource },
        after: {
          status: 'active',
          statusSource: 'idp',
          sourceId: source.sourceId,
          sourceName: source.name,
        },
      });
      return currentUser;
    }
    // ACC-01: Preserve statusSource='admin' — SCIM MUST NEVER reactivate an admin-suspended/offboarded account
  }

  if (hasProfileChange) {
    await services.budgetEngine.syncUserIdentityToRedis(currentUser);
  }
  return currentUser;
}

function isScimSourceAuthoritativeForUser(
  source: IdpSourceConfig,
  user: User,
  identities: readonly UserIdentityLink[],
  allSources: readonly IdpSourceConfig[],
): boolean {
  if (user.authoritativeSourceId) {
    return user.authoritativeSourceId === source.sourceId;
  }
  const activeAuthIdentity = identities.find(
    (ui) => ui.isAuthoritative && ui.status === 'active' && Boolean(ui.sourceId),
  );
  if (activeAuthIdentity?.sourceId) {
    return activeAuthIdentity.sourceId === source.sourceId;
  }
  const sameProviderCount = allSources.filter((s) => s.provider === source.provider).length;
  const isSoleOrPrimaryForProvider = source.isPrimary || sameProviderCount <= 1;
  return user.idpProvider === source.provider && isSoleOrPrimaryForProvider;
}

function buildSourceScopedExternalIds(
  source: IdpSourceConfig,
  users: readonly User[],
  allIdentities: readonly UserIdentityLink[],
  allSources: readonly IdpSourceConfig[],
): { ownedUserIds: Set<string>; externalIdByUserId: Map<string, string> } {
  const sameProviderCount = allSources.filter((s) => s.provider === source.provider).length;
  const isSoleOrPrimaryForProvider = source.isPrimary || sameProviderCount <= 1;
  const identitiesByUserId = new Map<string, UserIdentityLink[]>();
  for (const ui of allIdentities) {
    const list = identitiesByUserId.get(ui.userId) ?? [];
    list.push(ui);
    identitiesByUserId.set(ui.userId, list);
  }
  const ownedUserIds = new Set<string>();
  const externalIdByUserId = new Map<string, string>();
  for (const user of users) {
    const identities = identitiesByUserId.get(user.userId) ?? [];
    const matchedIdentity =
      identities.find((ui) => ui.sourceId === source.sourceId) ??
      identities.find(
        (ui) => !ui.sourceId && ui.idpProvider === source.provider && isSoleOrPrimaryForProvider,
      ) ??
      null;
    const isOwned =
      user.authoritativeSourceId === source.sourceId ||
      matchedIdentity !== null ||
      (!user.authoritativeSourceId &&
        identities.length === 0 &&
        user.idpProvider === source.provider &&
        isSoleOrPrimaryForProvider);
    if (isOwned) {
      ownedUserIds.add(user.userId);
      // Prefer this source's own linked idpSubject so secondary SCIM callers never see
      // another IdP source's canonical idpSubject.
      if (matchedIdentity) {
        externalIdByUserId.set(user.userId, matchedIdentity.idpSubject);
      } else if (user.authoritativeSourceId === source.sourceId || !user.authoritativeSourceId) {
        externalIdByUserId.set(user.userId, user.idpSubject);
      }
    }
  }
  return { ownedUserIds, externalIdByUserId };
}

async function doesScimSourceOwnOrLinkUser(
  services: AppServices,
  source: IdpSourceConfig,
  user: User,
  preloadedSources?: readonly IdpSourceConfig[],
): Promise<boolean> {
  const [identities, allSources] = await Promise.all([
    services.repo.listUserIdentities(user.userId),
    preloadedSources ? Promise.resolve(preloadedSources) : services.repo.listIdpSources(),
  ]);
  const sameProviderCount = allSources.filter((s) => s.provider === source.provider).length;
  const isSoleOrPrimaryForProvider = source.isPrimary || sameProviderCount <= 1;
  return (
    user.authoritativeSourceId === source.sourceId ||
    identities.some(
      (ui) =>
        ui.sourceId === source.sourceId ||
        (!ui.sourceId && ui.idpProvider === source.provider && isSoleOrPrimaryForProvider),
    ) ||
    (!user.authoritativeSourceId &&
      identities.length === 0 &&
      user.idpProvider === source.provider &&
      isSoleOrPrimaryForProvider)
  );
}

export function registerScimRoutes(app: FastifyInstance, services: AppServices): void {
  // Support RFC 7644 `application/scim+json` media type sent by Okta, Entra ID & OneLogin
  if (!app.hasContentTypeParser('application/scim+json')) {
    const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
    app.addContentTypeParser(
      'application/scim+json',
      { parseAs: 'string' },
      (req, body, done) => {
        const raw = typeof body === 'string' ? body : body.toString('utf8');
        if (raw.trim().length === 0) {
          done(null, {});
          return;
        }
        defaultJsonParser(req, raw, done);
      },
    );
  }

  // 1. RFC 7643 ServiceProviderConfig
  app.get('/scim/v2/ServiceProviderConfig', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const baseUrl = await deriveBaseScimUrl(req, services);
    return sendScimJson(reply, 200, {
      schemas: [SCIM_SP_CONFIG_SCHEMA],
      documentationUri: 'https://datatracker.ietf.org/doc/html/rfc7644',
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'OAuth Bearer Token',
          description:
            'Authentication scheme using the per-source SCIM 2.0 Bearer Token',
          primary: true,
        },
      ],
      meta: {
        resourceType: 'ServiceProviderConfig',
        location: `${baseUrl}/ServiceProviderConfig`,
      },
    });
  });

  // 2. List / Filter SCIM Users
  app.get<{ Querystring: { filter?: string; startIndex?: string; count?: string } }>(
    '/scim/v2/Users',
    async (req, reply) => {
      const source = await authenticateScimRequest(req, reply, services);
      if (!source) return;

      const parsedFilter = parseEqFilter(req.query?.filter);
      if (parsedFilter === 'invalid') {
        return sendScimError(
          reply,
          400,
          'Unsupported SCIM filter expression. Expected format: userName eq "user@example.com"',
          'invalidFilter',
        );
      }

      const { startIndex, count } = parseScimPagination(req.query ?? {});
      const [allUsers, allIdentities, allSources, teams, opsSettings] = await Promise.all([
        services.repo.listUsers(),
        services.repo.listUserIdentities(),
        services.repo.listIdpSources(),
        services.repo.listTeams(),
        services.repo.getOpsSettings(),
      ]);
      const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));
      const { ownedUserIds, externalIdByUserId } = buildSourceScopedExternalIds(
        source,
        allUsers,
        allIdentities,
        allSources,
      );

      let filtered = allUsers.filter((u) => ownedUserIds.has(u.userId));
      if (parsedFilter) {
        const needle = parsedFilter.value.toLowerCase();
        if (
          parsedFilter.attribute === 'username' ||
          parsedFilter.attribute === 'emails.value' ||
          parsedFilter.attribute === 'email'
        ) {
          filtered = filtered.filter((u) => u.email.toLowerCase() === needle);
        } else if (parsedFilter.attribute === 'externalid') {
          filtered = filtered.filter(
            (u) => (externalIdByUserId.get(u.userId) ?? '').toLowerCase() === needle,
          );
        } else if (parsedFilter.attribute === 'id') {
          filtered = filtered.filter((u) => u.userId.toLowerCase() === needle);
        } else if (parsedFilter.attribute === 'active') {
          if (needle !== 'true' && needle !== 'false') {
            return sendScimError(
              reply,
              400,
              'SCIM active filter value must be true or false',
              'invalidFilter',
            );
          }
          const wantActive = needle === 'true';
          filtered = filtered.filter((u) => (u.status === 'active') === wantActive);
        } else {
          return sendScimError(
            reply,
            400,
            `Unsupported SCIM filter attribute '${parsedFilter.attribute}'`,
            'invalidFilter',
          );
        }
      }

      const offset = Math.max(0, startIndex - 1);
      const slice = count === 0 ? [] : filtered.slice(offset, offset + count);
      const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);

      return sendScimJson(reply, 200, {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults: filtered.length,
        startIndex,
        itemsPerPage: slice.length,
        Resources: slice.map((u) =>
          toScimUserResource(u, baseUrl, teamNameById.get(u.teamId), externalIdByUserId.get(u.userId)),
        ),
      });
    },
  );

  // 3. Get Single SCIM User
  app.get<{ Params: { id: string } }>('/scim/v2/Users/:id', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const user = await services.repo.getUser(req.params.id);
    if (!user) {
      return sendScimError(reply, 404, `User '${req.params.id}' not found`);
    }
    const [identities, allSources, team, opsSettings] = await Promise.all([
      services.repo.listUserIdentities(user.userId),
      services.repo.listIdpSources(),
      services.repo.getTeam(user.teamId),
      services.repo.getOpsSettings(),
    ]);
    const { ownedUserIds, externalIdByUserId } = buildSourceScopedExternalIds(
      source,
      [user],
      identities,
      allSources,
    );
    if (!ownedUserIds.has(user.userId)) {
      return sendScimError(reply, 404, `User '${req.params.id}' not found`);
    }
    const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);
    return sendScimJson(
      reply,
      200,
      toScimUserResource(user, baseUrl, team?.name, externalIdByUserId.get(user.userId)),
    );
  });

  // 4. Create / Link SCIM User
  app.post('/scim/v2/Users', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as ScimUserPayload)
        : {};

    const email = extractEmailFromScimPayload(body);
    if (!email) {
      return sendScimError(
        reply,
        400,
        'SCIM User payload must include a valid email in userName or emails[].value',
        'invalidValue',
      );
    }

    if (!isEmailDomainAllowedForSource(email, source)) {
      return sendScimError(
        reply,
        403,
        `Email domain for '${email}' is not permitted by identity source '${source.name}'`,
      );
    }

    const displayName = extractDisplayNameFromScimPayload(body, email);
    const externalId =
      (typeof body.externalId === 'string' && body.externalId.trim()) ||
      `scim:${source.sourceId}:${email}`;
    const activeFlag = parseScimBoolean(body.active);
    const desiredActive = activeFlag !== false;
    const nowIso = new Date().toISOString();

    const [idpConfig, allSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    const resolution = await resolveCanonicalUserForSource({
      repo: services.repo,
      source,
      idpSubject: externalId,
      email,
      emailVerified: true,
      accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
      sources: allSources,
    });

    if (resolution.outcome === 'conflict') {
      if (resolution.reason === 'privileged_account_link_denied') {
        return sendScimError(
          reply,
          403,
          `Identity source '${source.name}' cannot link privileged user '${email}'.`,
          'mutability',
        );
      }
      if (resolution.reason === 'email_domain_not_allowed') {
        return sendScimError(
          reply,
          403,
          `Email domain for '${email}' is not permitted by identity source '${source.name}'.`,
        );
      }
      if (resolution.reason === 'email_not_verified') {
        return sendScimError(
          reply,
          403,
          `A verified email is required to link '${email}' from identity source '${source.name}'.`,
        );
      }
      return sendScimError(
        reply,
        409,
        `Cannot link '${email}' from identity source '${source.name}' due to an identity conflict (${resolution.reason}).`,
        'uniqueness',
      );
    }

    const existingUser = resolution.user;
    const baseUrl = await deriveBaseScimUrl(req, services);

    if (existingUser) {
      if (
        resolution.outcome === 'found_by_identity' &&
        !(await doesScimSourceOwnOrLinkUser(services, source, existingUser, allSources))
      ) {
        return sendScimError(
          reply,
          403,
          `SCIM identity source '${source.name}' does not own or link user '${existingUser.userId}'.`,
          'mutability',
        );
      }

      const isAuthoritative =
        !existingUser.authoritativeSourceId ||
        existingUser.authoritativeSourceId === source.sourceId;
      try {
        await services.repo.upsertUserIdentity({
          userId: existingUser.userId,
          sourceId: source.sourceId,
          idpProvider: source.provider,
          idpSubject: externalId,
          externalEmail: email,
          emailVerified: true,
          isAuthoritative,
          status: desiredActive ? 'active' : 'disabled_in_idp',
          lastGroups: [],
          lastSeenAt: nowIso,
        });
      } catch (err) {
        if (isIdentityLinkConflictError(err)) {
          return sendScimError(
            reply,
            409,
            'externalId is already linked to another user.',
            'uniqueness',
          );
        }
        throw err;
      }

      if (resolution.outcome === 'linked_by_email') {
        await recordAdminAudit(services, req, {
          action: 'scim.user_linked',
          targetType: 'user',
          targetId: existingUser.userId,
          buId: existingUser.buId,
          actorEmail: `scim:${source.sourceId}`,
          actorRole: 'org_admin',
          authSource: 'scim_bearer',
          summary: `SCIM 2.0 linked existing user '${existingUser.email}' to identity source '${source.name}' (${resolution.reason})`,
          before: {
            userId: existingUser.userId,
            email: existingUser.email,
            role: existingUser.role,
            authoritativeSourceId: existingUser.authoritativeSourceId ?? null,
          },
          after: {
            userId: existingUser.userId,
            email: existingUser.email,
            role: existingUser.role,
            sourceId: source.sourceId,
            sourceName: source.name,
            idpProvider: source.provider,
            idpSubject: externalId,
            isAuthoritative,
            linkReason: resolution.reason,
          },
        });
      }

      const updated = await applyScimUserStateUpdate({
        services,
        req,
        reply,
        source,
        user: existingUser,
        active: activeFlag,
        displayName,
        reason: 'scim_post_deactivated',
      });
      if (!updated) return;

      await ensureUserDefaultPolicyAndRedisSync(services, updated, source);
      const team = await services.repo.getTeam(updated.teamId);
      reply.header('Location', `${baseUrl}/Users/${encodeURIComponent(updated.userId)}`);
      return sendScimJson(reply, 201, toScimUserResource(updated, baseUrl, team?.name, externalId));
    }

    const defaultTeam = await resolveDefaultScimTeam(services, source);
    if (!defaultTeam) {
      return sendScimError(
        reply,
        400,
        'No active default team is available to provision SCIM users',
      );
    }

    let created: User;
    try {
      created = await services.repo.withTransaction(async () => {
        const newUser = await services.repo.createUser({
          email,
          displayName,
          orgId: defaultTeam.orgId,
          buId: defaultTeam.buId,
          teamId: defaultTeam.teamId,
          role: 'developer',
          status: desiredActive ? 'active' : 'offboarded',
          statusSource: 'idp',
          idpProvider: source.provider,
          idpSubject: externalId,
          authoritativeSourceId: source.sourceId,
          identityConflict: false,
          identityConflictDetail: null,
          lastIdpSyncAt: nowIso,
        });

        await services.repo.upsertUserIdentity({
          userId: newUser.userId,
          sourceId: source.sourceId,
          idpProvider: source.provider,
          idpSubject: externalId,
          externalEmail: email,
          emailVerified: true,
          isAuthoritative: true,
          status: desiredActive ? 'active' : 'disabled_in_idp',
          lastGroups: [],
          lastSeenAt: nowIso,
        });
        return newUser;
      });
    } catch (err) {
      if (isIdentityLinkConflictError(err)) {
        return sendScimError(
          reply,
          409,
          'externalId is already linked to another user.',
          'uniqueness',
        );
      }
      throw err;
    }

    await ensureUserDefaultPolicyAndRedisSync(services, created, source);
    if (!desiredActive) {
      await services.budgetEngine.revokeUserInRedis(created.userId, []);
    }

    await recordAdminAudit(services, req, {
      action: 'user.scim_provisioned',
      targetType: 'user',
      targetId: created.userId,
      buId: created.buId,
      actorEmail: `scim:${source.sourceId}`,
      actorRole: 'org_admin',
      authSource: 'scim_bearer',
      summary: `SCIM 2.0 provisioned '${created.email}' into team '${defaultTeam.name}' via '${source.name}'`,
      after: {
        userId: created.userId,
        email: created.email,
        displayName: created.displayName,
        buId: created.buId,
        teamId: created.teamId,
        role: created.role,
        status: created.status,
        sourceId: source.sourceId,
      },
    });

    reply.header('Location', `${baseUrl}/Users/${encodeURIComponent(created.userId)}`);
    return sendScimJson(reply, 201, toScimUserResource(created, baseUrl, defaultTeam.name));
  });

  // 5. Replace SCIM User (PUT)
  app.put<{ Params: { id: string } }>('/scim/v2/Users/:id', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const existing = await services.repo.getUser(req.params.id);
    if (!existing) {
      return sendScimError(reply, 404, `User '${req.params.id}' not found`);
    }

    if (!(await doesScimSourceOwnOrLinkUser(services, source, existing))) {
      return sendScimError(
        reply,
        403,
        `SCIM identity source '${source.name}' does not own or link user '${existing.userId}'.`,
        'mutability',
      );
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as ScimUserPayload)
        : {};

    const activeFlag = parseScimBoolean(body.active);
    const nextEmail = extractEmailFromScimPayload(body) || undefined;
    const hasExplicitName =
      (typeof body.displayName === 'string' && body.displayName.trim().length > 0) ||
      Boolean(body.name && typeof body.name === 'object');
    const nextDisplayName = hasExplicitName
      ? extractDisplayNameFromScimPayload(body, nextEmail ?? existing.email)
      : undefined;
    const nextExternalId =
      typeof body.externalId === 'string' && body.externalId.trim().length > 0
        ? body.externalId.trim()
        : undefined;

    const updated = await applyScimUserStateUpdate({
      services,
      req,
      reply,
      source,
      user: existing,
      active: activeFlag,
      displayName: nextDisplayName,
      email: nextEmail,
      externalId: nextExternalId,
      reason: 'scim_put_deactivated',
    });
    if (!updated) return;

    const [team, updatedIdentities, updatedAllSources, opsSettings] = await Promise.all([
      services.repo.getTeam(updated.teamId),
      services.repo.listUserIdentities(updated.userId),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);
    const { externalIdByUserId } = buildSourceScopedExternalIds(
      source,
      [updated],
      updatedIdentities,
      updatedAllSources,
    );
    const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);
    return sendScimJson(
      reply,
      200,
      toScimUserResource(updated, baseUrl, team?.name, externalIdByUserId.get(updated.userId)),
    );
  });

  // 6. Patch SCIM User (RFC 7644 PatchOp — handles Okta & Entra ID patch variants)
  app.patch<{ Params: { id: string } }>('/scim/v2/Users/:id', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const existing = await services.repo.getUser(req.params.id);
    if (!existing) {
      return sendScimError(reply, 404, `User '${req.params.id}' not found`);
    }

    if (!(await doesScimSourceOwnOrLinkUser(services, source, existing))) {
      return sendScimError(
        reply,
        403,
        `SCIM identity source '${source.name}' does not own or link user '${existing.userId}'.`,
        'mutability',
      );
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as ScimPatchPayload)
        : {};
    const ops = Array.isArray(body.Operations) ? body.Operations : [];
    if (ops.length === 0) {
      return sendScimError(
        reply,
        400,
        'SCIM PATCH payload must include a non-empty Operations array',
        'invalidSyntax',
      );
    }
    if (ops.length > MAX_SCIM_PATCH_OPERATIONS) {
      return sendScimError(
        reply,
        400,
        `SCIM PATCH Operations exceeds maximum allowed count (${MAX_SCIM_PATCH_OPERATIONS})`,
        'tooMany',
      );
    }

    let nextActive: boolean | undefined;
    let nextDisplayName: string | undefined;
    let nextGivenName: string | undefined;
    let nextFamilyName: string | undefined;
    let nextEmail: string | undefined;
    let nextExternalId: string | undefined;

    for (const opEntry of ops) {
      const op = String(opEntry.op ?? 'replace').trim().toLowerCase();
      if (op !== 'replace' && op !== 'add' && op !== 'remove') {
        return sendScimError(
          reply,
          400,
          `Unsupported SCIM PATCH operation '${opEntry.op}'`,
          'invalidSyntax',
        );
      }
      const path = String(opEntry.path ?? '').trim().toLowerCase();
      const val = opEntry.value;

      if (!path && val && typeof val === 'object' && !Array.isArray(val)) {
        const obj = val as ScimUserPayload;
        const parsedBool = parseScimBoolean(obj.active);
        if (parsedBool !== undefined) nextActive = parsedBool;
        if (typeof obj.displayName === 'string' && obj.displayName.trim()) {
          nextDisplayName = obj.displayName.trim();
        }
        if (obj.name && typeof obj.name === 'object') {
          if (typeof obj.name.formatted === 'string' && obj.name.formatted.trim()) {
            nextDisplayName = obj.name.formatted.trim();
          }
          if (typeof obj.name.givenName === 'string') nextGivenName = obj.name.givenName.trim();
          if (typeof obj.name.familyName === 'string') nextFamilyName = obj.name.familyName.trim();
        }
        const extractedEmail = extractEmailFromScimPayload(obj);
        if (extractedEmail) nextEmail = extractedEmail;
        if (typeof obj.externalId === 'string' && obj.externalId.trim()) {
          nextExternalId = obj.externalId.trim();
        }
        continue;
      }

      if (path === 'active') {
        const parsedBool = op === 'remove' ? false : parseScimBoolean(val);
        if (parsedBool === undefined) {
          return sendScimError(reply, 400, 'SCIM active attribute must be a boolean', 'invalidValue');
        }
        nextActive = parsedBool;
      } else if (path === 'displayname' || path === 'name.formatted') {
        if (typeof val === 'string' && val.trim()) {
          nextDisplayName = val.trim();
        }
      } else if (path === 'name.givenname') {
        if (typeof val === 'string') nextGivenName = val.trim();
      } else if (path === 'name.familyname') {
        if (typeof val === 'string') nextFamilyName = val.trim();
      } else if (path === 'username' || path.startsWith('emails')) {
        if (typeof val === 'string' && SIMPLE_EMAIL_RE.test(val.trim())) {
          nextEmail = val.trim().toLowerCase();
        } else if (Array.isArray(val)) {
          const extracted = extractEmailFromScimPayload({ emails: val as ScimEmailEntry[] });
          if (extracted) nextEmail = extracted;
        }
      } else if (path === 'externalid') {
        if (typeof val === 'string' && val.trim()) {
          nextExternalId = val.trim();
        }
      }
    }

    if (!nextDisplayName && (nextGivenName || nextFamilyName)) {
      const existingParts = existing.displayName.trim().split(/\s+/);
      const given = nextGivenName ?? existingParts[0] ?? '';
      const family = nextFamilyName ?? existingParts.slice(1).join(' ');
      const merged = [given, family].filter(Boolean).join(' ').trim();
      if (merged) nextDisplayName = merged;
    }

    const updated = await applyScimUserStateUpdate({
      services,
      req,
      reply,
      source,
      user: existing,
      active: nextActive,
      displayName: nextDisplayName,
      email: nextEmail,
      externalId: nextExternalId,
      reason: 'scim_patch_deactivated',
    });
    if (!updated) return;

    const [team, updatedIdentities, updatedAllSources, opsSettings] = await Promise.all([
      services.repo.getTeam(updated.teamId),
      services.repo.listUserIdentities(updated.userId),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);
    const { externalIdByUserId } = buildSourceScopedExternalIds(
      source,
      [updated],
      updatedIdentities,
      updatedAllSources,
    );
    const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);
    return sendScimJson(
      reply,
      200,
      toScimUserResource(updated, baseUrl, team?.name, externalIdByUserId.get(updated.userId)),
    );
  });

  // 7. Delete SCIM User (instant offboarding honoring last-org_admin protection)
  app.delete<{ Params: { id: string } }>('/scim/v2/Users/:id', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const existing = await services.repo.getUser(req.params.id);
    if (!existing) {
      return sendScimError(reply, 404, `User '${req.params.id}' not found`);
    }

    if (!(await doesScimSourceOwnOrLinkUser(services, source, existing))) {
      return sendScimError(
        reply,
        403,
        `SCIM identity source '${source.name}' does not own or link user '${existing.userId}'.`,
        'mutability',
      );
    }

    if (await wouldLeaveZeroActiveOrgAdmins(services, existing.userId, existing.role, 'offboarded')) {
      return sendScimError(
        reply,
        409,
        'Cannot offboard the last active organization administrator.',
        'mutability',
      );
    }

    await offboardUserViaScim({
      services,
      req,
      source,
      user: existing,
      reason: 'scim_deleted',
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(204).send();
  });

  // 8. List SCIM Groups (Teams mapped as SCIM 2.0 Groups)
  app.get<{ Querystring: { filter?: string; startIndex?: string; count?: string } }>(
    '/scim/v2/Groups',
    async (req, reply) => {
      const source = await authenticateScimRequest(req, reply, services);
      if (!source) return;

      const parsedFilter = parseEqFilter(req.query?.filter);
      if (parsedFilter === 'invalid') {
        return sendScimError(
          reply,
          400,
          'Unsupported SCIM filter expression. Expected format: displayName eq "Platform"',
          'invalidFilter',
        );
      }

      const { startIndex, count } = parseScimPagination(req.query ?? {});
      const [teams, activeUsers, allIdentities, allSources, opsSettings] = await Promise.all([
        services.repo.listTeams(),
        services.repo.listUsers({ status: 'active' }),
        services.repo.listUserIdentities(),
        services.repo.listIdpSources(),
        services.repo.getOpsSettings(),
      ]);
      const { ownedUserIds } = buildSourceScopedExternalIds(
        source,
        activeUsers,
        allIdentities,
        allSources,
      );

      let filtered = teams;
      if (parsedFilter) {
        const needle = parsedFilter.value.toLowerCase();
        if (parsedFilter.attribute === 'displayname') {
          filtered = teams.filter((t) => t.name.toLowerCase() === needle);
        } else if (parsedFilter.attribute === 'id') {
          filtered = teams.filter((t) => t.teamId.toLowerCase() === needle);
        } else {
          return sendScimError(
            reply,
            400,
            `Unsupported SCIM Group filter attribute '${parsedFilter.attribute}'`,
            'invalidFilter',
          );
        }
      }

      const usersByTeam = new Map<string, User[]>();
      for (const u of activeUsers) {
        if (!ownedUserIds.has(u.userId)) continue;
        const list = usersByTeam.get(u.teamId) ?? [];
        list.push(u);
        usersByTeam.set(u.teamId, list);
      }

      const offset = Math.max(0, startIndex - 1);
      const slice = count === 0 ? [] : filtered.slice(offset, offset + count);
      const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);

      return sendScimJson(reply, 200, {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults: filtered.length,
        startIndex,
        itemsPerPage: slice.length,
        Resources: slice.map((team) =>
          toScimGroupResource(team, usersByTeam.get(team.teamId) ?? [], baseUrl),
        ),
      });
    },
  );

  // 8b. Get Single SCIM Group
  app.get<{ Params: { id: string } }>('/scim/v2/Groups/:id', async (req, reply) => {
    const source = await authenticateScimRequest(req, reply, services);
    if (!source) return;

    const team = await services.repo.getTeam(req.params.id);
    if (!team) {
      return sendScimError(reply, 404, `Group '${req.params.id}' not found`);
    }
    const [rawMembers, allIdentities, allSources, opsSettings] = await Promise.all([
      services.repo.listUsers({ teamId: team.teamId, status: 'active' }),
      services.repo.listUserIdentities(),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);
    const { ownedUserIds } = buildSourceScopedExternalIds(
      source,
      rawMembers,
      allIdentities,
      allSources,
    );
    const members = rawMembers.filter((u) => ownedUserIds.has(u.userId));
    const baseUrl = await deriveBaseScimUrl(req, services, opsSettings);
    return sendScimJson(reply, 200, toScimGroupResource(team, members, baseUrl));
  });
}
