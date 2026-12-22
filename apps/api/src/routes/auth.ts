import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  ChangeOwnPasswordInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  type AuthSessionResponse,
  type PublicTeamOption,
} from '@agy/shared';
import {
  isLocalAuthMode,
  isStandaloneIdpProvider,
} from '../config.js';
import {
  extractClientIp,
  getAppRateLimiter,
  sendRateLimitedReply,
} from '../services/rateLimiter.js';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  hashPassword,
  verifyPassword,
} from '../services/sessionAuth.js';
import {
  buildOtpauthUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  validateLocalPasswordStrength,
  verifyTotpCode,
} from '../services/totp.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

const AuthLoginWithMfaInputSchema = AuthLoginInputSchema.extend({
  totpCode: z.string().trim().max(16).optional(),
});

const MfaVerifyInputSchema = z
  .object({
    totpCode: z.string().trim().min(6).max(16).optional(),
    code: z.string().trim().min(6).max(16).optional(),
  })
  .refine((d) => Boolean(d.totpCode || d.code), {
    message: 'totpCode is required',
  });

const MfaDisableInputSchema = z
  .object({
    currentPassword: z.string().min(1).max(128).optional(),
    password: z.string().min(1).max(128).optional(),
    totpCode: z.string().trim().min(6).max(16).optional(),
    code: z.string().trim().min(6).max(16).optional(),
  })
  .refine((d) => Boolean((d.currentPassword || d.password) && (d.totpCode || d.code)), {
    message: 'currentPassword and totpCode are required',
  });

function isSecureCookieRequest(req: FastifyRequest, nodeEnv: string): boolean {
  if (nodeEnv === 'production') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function timingSafeInviteCodeMatch(provided: string, expected: string): boolean {
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function registerAuthRoutes(app: FastifyInstance, services: AppServices): void {
  // Public minimal list of active teams for the Self-Serve registration dropdown
  // (exposes zero spend, budgets, or emails)
  app.get('/api/v1/auth/teams', async () => {
    const [bus, teams] = await Promise.all([
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
    ]);
    const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
    const activeTeams: PublicTeamOption[] = teams
      .filter((t) => t.active)
      .map((t) => ({
        teamId: t.teamId,
        name: t.name,
        buId: t.buId,
        buName: buNameById.get(t.buId) ?? t.buId,
      }))
      .sort((a, b) => a.buName.localeCompare(b.buName) || a.name.localeCompare(b.name));

    return { teams: activeTeams };
  });

  // Standalone Local Developer Registration
  // Only permitted when onboardingCompleted === true, activeProvider is standalone_local/self_serve,
  // allowLocalSelfRegistration === true, and authMode is local_pilot/self_serve.
  app.post('/api/v1/auth/register', async (req, reply) => {
    if (!isLocalAuthMode(services.config.authMode)) {
      return reply.code(403).send({
        error: 'Local self-registration is only available in standalone local mode',
        code: 'SELF_SERVE_DISABLED',
      });
    }

    const [onboardingState, idpConfig] = await Promise.all([
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
    ]);

    if (!onboardingState.completed) {
      return reply.code(403).send({
        error:
          'Initial platform onboarding must be completed by an administrator before developer registration is enabled.',
        code: 'ONBOARDING_REQUIRED',
      });
    }

    if (!isStandaloneIdpProvider(idpConfig.activeProvider)) {
      return reply.code(403).send({
        error:
          'Local self-registration is disabled because an enterprise identity provider is configured. Sign in with SSO.',
        code: 'SELF_SERVE_DISABLED',
      });
    }

    if (!idpConfig.allowLocalSelfRegistration) {
      return reply.code(403).send({
        error:
          'Local self-registration is disabled by your organization administrator. Ask your admin to provision your account.',
        code: 'SELF_REGISTRATION_DISABLED',
      });
    }

    const input = parseOrReply(AuthRegisterInputSchema, req.body, reply);
    if (!input) return;

    const passwordError = validateLocalPasswordStrength(input.password);
    if (passwordError) {
      return reply.code(400).send({
        error: passwordError,
        code: 'WEAK_PASSWORD',
      });
    }

    // 1. Optional email domain allowlist check
    if (services.config.selfServeAllowedDomains.length > 0) {
      const domain = input.email.split('@')[1]?.toLowerCase() ?? '';
      if (!services.config.selfServeAllowedDomains.includes(domain)) {
        return reply.code(403).send({
          error: `Email domain '@${domain}' is not permitted for self-serve registration`,
          code: 'DOMAIN_NOT_ALLOWED',
        });
      }
    }

    // 2. Optional registration invite code check
    if (services.config.selfServeInviteCode.length > 0) {
      const providedCode = input.inviteCode?.trim() ?? '';
      if (
        !providedCode ||
        !timingSafeInviteCodeMatch(providedCode, services.config.selfServeInviteCode)
      ) {
        return reply.code(403).send({
          error: 'Invalid or missing registration invite code',
          code: 'INVALID_INVITE_CODE',
        });
      }
    }

    // 3. Validate active target team & email uniqueness
    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({
        error: `Team '${input.teamId}' not found`,
        code: 'TEAM_NOT_FOUND',
      });
    }
    if (!team.active) {
      return reply.code(400).send({
        error: `Team '${input.teamId}' is not active`,
        code: 'TEAM_INACTIVE',
      });
    }

    const existing = await services.repo.getUserByEmail(input.email);
    if (existing) {
      return reply.code(409).send({
        error: `An account with email '${input.email}' already exists`,
        code: 'EMAIL_EXISTS',
      });
    }

    // 4. Create active developer account + scrypt password hash + default budget policy
    const passwordHash = hashPassword(input.password);
    const localProvider =
      idpConfig.activeProvider === 'standalone_local' ? 'standalone_local' : 'self_serve';
    const createdUser = await services.repo.createUser({
      email: input.email,
      displayName: input.displayName,
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: localProvider,
      idpSubject: `${localProvider}:${input.email}`,
    });
    await services.repo.setUserPasswordHash(createdUser.userId, passwordHash);

    const policy = await services.repo.upsertBudgetPolicy('user', createdUser.userId, {
      monthlyUsdLimit: (await services.repo.getOpsSettings()).defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit: (await services.repo.getOpsSettings()).defaultUserDailyUsdLimit ?? 25,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'self-serve-register',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await services.budgetEngine.syncUserIdentityToRedis(createdUser);

    const token = await createSessionToken(createdUser, services.sessionSecret);
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(token, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

    const response: AuthSessionResponse = {
      authenticated: true,
      user: createdUser,
      onboardingCompleted: onboardingState.completed,
    };
    return reply.code(201).send(response);
  });

  // Email + Password Login:
  // - Standalone Local (no IdP): active users with a password_hash sign in via email + password
  // - Hybrid Transition (!bootstrapAdminRetired even with an OIDC IdP connected): local login works alongside SSO
  // - IdP-Enforced (bootstrapAdminRetired === true or authMode === 'gcp_identity'): rejected with 403 unless ALLOW_BOOTSTRAP_RECOVERY=true
  app.post('/api/v1/auth/login', async (req, reply) => {
    const allowBootstrapRecovery = services.config.allowBootstrapRecovery === true;

    if (services.config.authMode === 'gcp_identity' && !allowBootstrapRecovery) {
      return reply.code(403).send({
        error: 'Password login is disabled when AUTH_MODE=gcp_identity. Sign in via Google Cloud Identity SSO.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }

    const [onboardingState, idpConfig] = await Promise.all([
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
    ]);

    const bootstrapRetiredActive = idpConfig.bootstrapAdminRetired === true;
    const isRecoveryBypass =
      allowBootstrapRecovery &&
      (bootstrapRetiredActive || services.config.authMode === 'gcp_identity');

    if (bootstrapRetiredActive && !allowBootstrapRecovery) {
      return reply.code(403).send({
        error: 'Local bootstrap password has been retired. Sign in with your enterprise IdP.',
        code: 'BOOTSTRAP_ADMIN_RETIRED',
      });
    }

    const input = parseOrReply(AuthLoginWithMfaInputSchema, req.body, reply);
    if (!input) return;

    // SEC-08: Per-email brute-force lockout (5 failed attempts per 15 minutes)
    const rateLimiter = getAppRateLimiter(app);
    const emailFailBucket = `login-fail-email:${input.email}`;
    if (rateLimiter) {
      const emailCheck = await rateLimiter.peek(emailFailBucket, 5, 900);
      if (!emailCheck.allowed) {
        return sendRateLimitedReply(
          reply,
          emailCheck,
          'Too many failed login attempts for this email. Please retry later.',
        );
      }
    }

    const [user, storedHash] = await Promise.all([
      services.repo.getUserByEmail(input.email),
      services.repo.getUserPasswordHashByEmail(input.email),
    ]);

    if (!user || !storedHash || !verifyPassword(input.password, storedHash)) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(emailFailBucket, 5, 900);
      }
      return reply.code(401).send({
        error: 'Invalid email or password',
        code: 'INVALID_CREDENTIALS',
      });
    }

    if (isRecoveryBypass && user.role !== 'org_admin') {
      return reply.code(403).send({
        error:
          'Bootstrap recovery login is restricted strictly to organization administrators. Sign in with your enterprise IdP.',
        code: 'BOOTSTRAP_ADMIN_RETIRED',
      });
    }

    if (user.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${user.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    // Wave 3: Enforce RFC 6238 TOTP MFA before issuing session cookie when enabled
    if (user.mfaEnabled) {
      const providedTotp = input.totpCode?.trim() ?? '';
      if (!providedTotp) {
        return reply.code(401).send({
          authenticated: false,
          mfaRequired: true,
          code: 'MFA_REQUIRED',
          error: 'Multi-factor authentication (TOTP) code is required',
        });
      }
      const encSecret = await services.repo.getUserMfaSecret(user.userId);
      const secretBase32 = encSecret
        ? decryptTotpSecret(encSecret, services.sessionSecret)
        : null;
      if (!secretBase32 || !verifyTotpCode(secretBase32, providedTotp)) {
        if (rateLimiter) {
          await rateLimiter.recordFailure(emailFailBucket, 5, 900);
        }
        return reply.code(401).send({
          authenticated: false,
          mfaRequired: true,
          code: 'INVALID_TOTP_CODE',
          error: 'Invalid or expired TOTP verification code',
        });
      }
    }

    if (rateLimiter) {
      await rateLimiter.reset(emailFailBucket, 900);
    }

    // ONB-01: Emit high-visibility admin audit log whenever ALLOW_BOOTSTRAP_RECOVERY=true bypasses retirement
    if (isRecoveryBypass) {
      req.log.warn(
        { email: user.email, userId: user.userId, clientIp: extractClientIp(req) },
        'SECURITY ALERT: Emergency bootstrap recovery password login used while ALLOW_BOOTSTRAP_RECOVERY=true',
      );
      try {
        await services.repo.recordAdminAuditEvent({
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.bootstrap_recovery_login',
          targetType: 'user',
          targetId: user.userId,
          summary: `Emergency bootstrap recovery login used for org_admin '${user.email}' while bootstrapAdminRetired=${idpConfig.bootstrapAdminRetired} (ALLOW_BOOTSTRAP_RECOVERY=true)`,
          afterJson: JSON.stringify({
            allowBootstrapRecovery: true,
            bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
            authMode: services.config.authMode,
            clientIp: extractClientIp(req),
          }),
        });
      } catch (err) {
        req.log.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to write auth.bootstrap_recovery_login audit record',
        );
      }
    }

    const token = await createSessionToken(user, services.sessionSecret);
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(token, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

    const response: AuthSessionResponse = {
      authenticated: true,
      user,
      onboardingCompleted: onboardingState.completed,
    };
    return reply.code(200).send(response);
  });

  // Authenticated user self-service local password change
  app.post('/api/v1/auth/change-password', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return reply.code(401).send({
        error: 'Authentication required to change password',
        code: 'UNAUTHENTICATED',
      });
    }
    if (authUser.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${authUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const input = parseOrReply(ChangeOwnPasswordInputSchema, req.body, reply);
    if (!input) return;

    const passwordError = validateLocalPasswordStrength(input.newPassword);
    if (passwordError) {
      return reply.code(400).send({
        error: passwordError,
        code: 'WEAK_PASSWORD',
      });
    }

    const idpConfig = await services.repo.getIdpConfig();
    if (services.config.authMode === 'gcp_identity') {
      return reply.code(403).send({
        error: 'Local password changes are disabled when AUTH_MODE=gcp_identity.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }
    if (idpConfig.bootstrapAdminRetired && !isLocalAuthMode(services.config.authMode)) {
      return reply.code(403).send({
        error: 'Local passwords have been retired. Manage your password in your enterprise IdP.',
        code: 'BOOTSTRAP_ADMIN_RETIRED',
      });
    }

    const existingHash = await services.repo.getUserPasswordHashByEmail(authUser.email);
    if (!existingHash) {
      return reply.code(400).send({
        error:
          'Your account does not have a local password. Manage credentials through your identity provider.',
        code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
      });
    }

    if (!verifyPassword(input.currentPassword, existingHash)) {
      return reply.code(401).send({
        error: 'Current password is incorrect',
        code: 'INVALID_CURRENT_PASSWORD',
      });
    }

    const newHash = hashPassword(input.newPassword);
    await services.repo.setUserPasswordHash(authUser.userId, newHash);
    await services.repo.setUserMustChangePassword(authUser.userId, false);
    const nextSessionVersion = await services.repo.bumpUserSessionVersion(authUser.userId);
    const rotatedToken = await createSessionToken(
      { ...authUser, sessionVersion: nextSessionVersion },
      services.sessionSecret,
    );
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(rotatedToken, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

    await recordAdminAudit(services, req, {
      action: 'user.password_changed',
      targetType: 'user',
      targetId: authUser.userId,
      summary: `User '${authUser.email}' changed their own local password`,
      after: {
        userId: authUser.userId,
        email: authUser.email,
        hasLocalPassword: true,
      },
    });

    return reply.code(200).send({ updated: true });
  });

  // Wave 3: Local TOTP MFA Enrollment (RFC 6238)
  app.post('/api/v1/auth/mfa/enroll', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return reply.code(401).send({
        error: 'Authentication required to enroll MFA',
        code: 'UNAUTHENTICATED',
      });
    }
    if (authUser.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${authUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }
    if (authUser.userId.startsWith('sa:') || authUser.userId.startsWith('pat:')) {
      return reply.code(400).send({
        error: 'Programmatic tokens and service accounts cannot enroll interactive TOTP MFA',
        code: 'MFA_LOCAL_ONLY',
      });
    }

    const existingHash = await services.repo.getUserPasswordHashByEmail(authUser.email);
    if (!isStandaloneIdpProvider(authUser.idpProvider) && !existingHash) {
      return reply.code(400).send({
        error:
          'Local TOTP MFA is only supported for local password accounts. Manage MFA in your enterprise IdP.',
        code: 'MFA_LOCAL_ONLY',
      });
    }

    const latestUser = await services.repo.getUser(authUser.userId);
    if (latestUser?.mfaEnabled) {
      return reply.code(409).send({
        error: 'TOTP MFA is already enabled on this account. Disable MFA before re-enrolling.',
        code: 'MFA_ALREADY_ENABLED',
      });
    }

    const secretBase32 = generateTotpSecret();
    const secretEnc = encryptTotpSecret(secretBase32, services.sessionSecret);
    await services.repo.updateUserMfa(authUser.userId, secretEnc, false);

    const otpauthUri = buildOtpauthUri({
      secretBase32,
      accountName: authUser.email,
      issuer: 'Antigravity AI Governance',
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send({
      secretBase32,
      otpauthUri,
      mfaEnabled: false,
    });
  });

  // Wave 3: Verify 6-digit TOTP code & activate MFA
  app.post('/api/v1/auth/mfa/verify', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return reply.code(401).send({
        error: 'Authentication required to verify MFA',
        code: 'UNAUTHENTICATED',
      });
    }
    if (authUser.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${authUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const input = parseOrReply(MfaVerifyInputSchema, req.body, reply);
    if (!input) return;
    const totpCode = (input.totpCode ?? input.code ?? '').trim();

    const encSecret = await services.repo.getUserMfaSecret(authUser.userId);
    if (!encSecret) {
      return reply.code(400).send({
        error: 'No pending MFA enrollment found. Call POST /api/v1/auth/mfa/enroll first.',
        code: 'MFA_NOT_ENROLLED',
      });
    }
    const secretBase32 = decryptTotpSecret(encSecret, services.sessionSecret);
    if (!secretBase32) {
      return reply.code(500).send({
        error: 'Stored MFA secret could not be decrypted. Please re-enroll MFA.',
        code: 'MFA_SECRET_INVALID',
      });
    }
    if (!verifyTotpCode(secretBase32, totpCode)) {
      return reply.code(401).send({
        error: 'Invalid or expired TOTP verification code',
        code: 'INVALID_TOTP_CODE',
      });
    }

    await services.repo.updateUserMfa(authUser.userId, encSecret, true);

    await recordAdminAudit(services, req, {
      action: 'auth.mfa_enabled',
      targetType: 'user',
      targetId: authUser.userId,
      buId: authUser.buId,
      summary: `User '${authUser.email}' enabled local TOTP MFA`,
      after: {
        userId: authUser.userId,
        email: authUser.email,
        mfaEnabled: true,
      },
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send({ mfaEnabled: true });
  });

  // Wave 3: Disable TOTP MFA (requires current password + valid TOTP code)
  app.post('/api/v1/auth/mfa/disable', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return reply.code(401).send({
        error: 'Authentication required to disable MFA',
        code: 'UNAUTHENTICATED',
      });
    }
    if (authUser.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${authUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    const input = parseOrReply(MfaDisableInputSchema, req.body, reply);
    if (!input) return;
    const currentPassword = input.currentPassword ?? input.password ?? '';
    const totpCode = (input.totpCode ?? input.code ?? '').trim();

    const existingHash = await services.repo.getUserPasswordHashByEmail(authUser.email);
    if (!existingHash || !verifyPassword(currentPassword, existingHash)) {
      return reply.code(401).send({
        error: 'Current password is incorrect',
        code: 'INVALID_CURRENT_PASSWORD',
      });
    }

    const latestUser = await services.repo.getUser(authUser.userId);
    const encSecret = await services.repo.getUserMfaSecret(authUser.userId);
    if (!latestUser?.mfaEnabled || !encSecret) {
      return reply.code(400).send({
        error: 'TOTP MFA is not currently enabled on this account',
        code: 'MFA_NOT_ENABLED',
      });
    }
    const secretBase32 = decryptTotpSecret(encSecret, services.sessionSecret);
    if (!secretBase32 || !verifyTotpCode(secretBase32, totpCode)) {
      return reply.code(401).send({
        error: 'Invalid or expired TOTP verification code',
        code: 'INVALID_TOTP_CODE',
      });
    }

    await services.repo.updateUserMfa(authUser.userId, null, false);

    await recordAdminAudit(services, req, {
      action: 'auth.mfa_disabled',
      targetType: 'user',
      targetId: authUser.userId,
      buId: authUser.buId,
      summary: `User '${authUser.email}' disabled local TOTP MFA`,
      after: {
        userId: authUser.userId,
        email: authUser.email,
        mfaEnabled: false,
      },
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send({ mfaEnabled: false });
  });

  // Logout (revokes server-side session version & clears `agy_session` cookie)
  app.post('/api/v1/auth/logout', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && !authUser.userId.startsWith('sa:')) {
      await services.repo.bumpUserSessionVersion(authUser.userId);
    }
    reply.header(
      'Set-Cookie',
      buildClearSessionCookieHeader({
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );
    return reply.code(200).send({ authenticated: false });
  });
}
