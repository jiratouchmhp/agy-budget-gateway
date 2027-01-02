import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthDiscoverInputSchema,
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  BRAND_NAME,
  ChangeOwnPasswordInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  type AuthDiscoverResponse,
  type AuthMethod,
  type AuthSessionResponse,
  type MfaSetupResponse,
  type MfaVerifyResponse,
  type PublicLoginMethodsResponse,
  type PublicTeamOption,
  type UserRole,
} from '@agy/shared';
import {
  isLocalAuthMode,
  isStandaloneIdpProvider,
} from '../config.js';
import { applyInheritedAllowanceForUser } from '../services/memberAllowanceSync.js';
import {
  extractClientIp,
  getAppRateLimiter,
  sendRateLimitedReply,
} from '../services/rateLimiter.js';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  hashPasswordAsync,
  verifyPasswordConstantTimeAsync,
} from '../services/sessionAuth.js';
import {
  buildOtpauthUri,
  computeCandidateRecoveryCodeHashes,
  decryptTotpSecretWithConfig,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCodeV2,
  resolveMfaEncryptionKeys,
  validateLocalPasswordStrength,
  verifyTotpCodeWithStep,
} from '../services/totp.js';
import {
  getAuthenticatedUser,
  isCohortExpired,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';
import {
  computeAuthPostureMode,
  isLocalAuthEnabledForDeployment,
  resolveEnabledSsoLoginProviders,
  toPublicAuthLoginMethodProvider,
} from './models.js';

export const ADMIN_MFA_ROLES: ReadonlySet<UserRole> = new Set([
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
]);

const MFA_LOCKOUT_MAX_ATTEMPTS = 5;
const MFA_LOCKOUT_WINDOW_SECONDS = 900;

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
    recoveryCode: z.string().trim().min(6).max(64).optional(),
  })
  .refine(
    (d) => Boolean((d.currentPassword || d.password) && (d.totpCode || d.code || d.recoveryCode)),
    {
      message: 'currentPassword and totpCode (or recoveryCode) are required',
    },
  );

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
  // Public sign-in posture & enabled OIDC + SAML 2.0 providers (zero sensitive infra leaks)
  app.get('/api/v1/auth/methods', async (_req, reply) => {
    const [onboardingState, idpConfig, allSources, opsSettings] = await Promise.all([
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);

    const resolvedProviders = resolveEnabledSsoLoginProviders(
      idpConfig,
      allSources,
      services.config,
    );
    const providers = resolvedProviders.map(toPublicAuthLoginMethodProvider);
    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    const authPosture = computeAuthPostureMode({
      config: services.config,
      localAuthEnabled,
      enabledExternalSourceCount: providers.length,
    });
    const allowSelfRegistration = Boolean(
      idpConfig.allowLocalSelfRegistration &&
        localAuthEnabled &&
        onboardingState.completed &&
        isLocalAuthMode(services.config.authMode) &&
        isStandaloneIdpProvider(idpConfig.activeProvider),
    );
    const autoRedirectSso =
      Boolean(idpConfig.autoRedirectSso) && !localAuthEnabled && providers.length === 1;
    const iapProtected =
      services.config.trustIapHeaders || services.config.authMode === 'gcp_identity';
    const breakGlassAvailable = services.config.allowBootstrapRecovery === true;
    const hrdEnabled = providers.filter((p) => p.domainCount > 0).length >= 2;

    const response: PublicLoginMethodsResponse = {
      authPosture,
      localAuthEnabled,
      allowSelfRegistration,
      onboardingCompleted: onboardingState.completed,
      autoRedirectSso,
      iapProtected,
      breakGlassAvailable,
      hrdEnabled,
      providers,
      deviceFlowSupported: opsSettings.zeroExposureBrokerEnabled !== false,
    };

    reply.header('Cache-Control', 'no-store');
    return response;
  });

  // Public privacy-preserving Home Realm Discovery (domain-only routing, NEVER queries users table)
  app.post('/api/v1/auth/discover', async (req, reply) => {
    const input = parseOrReply(AuthDiscoverInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const atIdx = input.email.lastIndexOf('@');
    const emailDomain = atIdx > 0 ? input.email.slice(atIdx + 1).trim().toLowerCase() : '';

    const [idpConfig, allSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);

    const resolvedProviders = resolveEnabledSsoLoginProviders(
      idpConfig,
      allSources,
      services.config,
    );
    const matchedProviders = emailDomain
      ? resolvedProviders.filter((p) => p.routingDomains.includes(emailDomain))
      : [];

    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    let response: AuthDiscoverResponse;

    if (matchedProviders.length === 1) {
      response = {
        strategy: 'sso',
        provider: toPublicAuthLoginMethodProvider(matchedProviders[0]),
      };
    } else if (matchedProviders.length > 1) {
      response = { strategy: 'choose' };
    } else if (localAuthEnabled) {
      response = { strategy: 'local' };
    } else {
      response = { strategy: 'choose' };
    }

    reply.header('Cache-Control', 'no-store');
    return response;
  });

  // Public minimal list of active teams for the Self-Serve registration dropdown.
  // Strictly gated: disabled unless self-registration + local auth + onboarding are ALL enabled.
  app.get('/api/v1/auth/teams', async (_req, reply) => {
    const [onboardingState, idpConfig] = await Promise.all([
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
    ]);
    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    if (
      !(
        idpConfig.allowLocalSelfRegistration === true &&
        localAuthEnabled &&
        onboardingState.completed === true
      )
    ) {
      return reply.code(403).send({
        error: 'SELF_REGISTRATION_DISABLED',
        code: 'SELF_REGISTRATION_DISABLED',
      });
    }

    const [bus, teams] = await Promise.all([
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
    ]);
    const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
    const activeTeams: PublicTeamOption[] = teams
      .filter((t) => t.active && !isCohortExpired(t.expiresAt))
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
  // Only permitted when localAuthEnabled === true, onboardingCompleted === true,
  // activeProvider is standalone_local/self_serve, allowLocalSelfRegistration === true,
  // and authMode is local_pilot/self_serve.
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

    if (!isLocalAuthEnabledForDeployment(services.config, idpConfig)) {
      return reply.code(403).send({
        error:
          'Platform password authentication has been disabled. Sign in with your enterprise identity provider.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }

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
    if (isCohortExpired(team.expiresAt)) {
      return reply.code(400).send({
        error: `Team '${input.teamId}' cohort registration period has expired`,
        code: 'COHORT_EXPIRED',
      });
    }

    const existing = await services.repo.getUserByEmail(input.email);
    if (existing) {
      return reply.code(409).send({
        error: `An account with email '${input.email}' already exists`,
        code: 'EMAIL_EXISTS',
      });
    }

    // 4. Create active developer account + async scrypt (N=32768) password hash + default budget policy
    const passwordHash = await hashPasswordAsync(input.password);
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

    await applyInheritedAllowanceForUser(services, createdUser, 'self-serve-register');
    await services.budgetEngine.syncUserIdentityToRedis(createdUser);

    const token = await createSessionToken(createdUser, services.sessionSecret, {
      authMethod: 'password',
      mfaVerified: false,
    });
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
      authMethod: 'password',
    };
    return reply.code(201).send(response);
  });

  // Email + Password Login:
  // - Stage 1 (platform_only) / Stage 2 (hybrid): active users with a password_hash sign in via email + password (+ TOTP/recovery code when MFA enabled)
  // - Stage 3 (idp_only) / gcp_identity: rejected with 403 LOCAL_AUTH_DISABLED unless ALLOW_BOOTSTRAP_RECOVERY=true AND user is an active org_admin
  app.post('/api/v1/auth/login', async (req, reply) => {
    const allowBootstrapRecovery = services.config.allowBootstrapRecovery === true;

    const [onboardingState, idpConfig] = await Promise.all([
      services.repo.getOnboardingState(),
      services.repo.getIdpConfig(),
    ]);

    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    const isRecoveryBypass = allowBootstrapRecovery && !localAuthEnabled;

    if (!localAuthEnabled && !allowBootstrapRecovery) {
      return reply.code(403).send({
        error:
          services.config.authMode === 'gcp_identity'
            ? 'Password login is disabled when AUTH_MODE=gcp_identity. Sign in via Google Cloud Identity SSO.'
            : 'Platform password authentication has been disabled. Sign in with your enterprise IdP.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }

    const input = parseOrReply(AuthLoginInputSchema, req.body, reply);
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

    // Run constant-time async scrypt even when the user does not exist or is ineligible for
    // break-glass recovery — and BEFORE checking the per-user MFA lockout bucket — so responses
    // do not leak email existence, password validity, or MFA enrollment status (429 vs 401).
    const ineligibleRecoveryUser = Boolean(isRecoveryBypass && user && user.role !== 'org_admin');
    const passwordValid = await verifyPasswordConstantTimeAsync(
      input.password,
      user && storedHash && !ineligibleRecoveryUser ? storedHash : null,
    );

    if (ineligibleRecoveryUser) {
      return reply.code(403).send({
        error:
          'Break-glass bootstrap recovery login is restricted strictly to organization administrators. Sign in with your enterprise IdP.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }

    if (!user || !storedHash || !passwordValid) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(emailFailBucket, 5, 900);
      }
      return reply.code(401).send({
        error: 'Invalid email or password',
        code: 'INVALID_CREDENTIALS',
      });
    }

    if (user.status !== 'active') {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${user.status}'`,
        code: 'USER_INACTIVE',
      });
    }

    // Enforce RFC 6238 TOTP MFA with step-based replay defense & single-use recovery code fallback
    const mfaFailBucket = `mfa-fail-user:${user.userId}`;
    const recordMfaLoginFailure = async () => {
      if (!rateLimiter) return;
      await rateLimiter.recordFailure(emailFailBucket, 5, 900);
      if (mfaFailBucket) {
        await rateLimiter.recordFailure(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
    };
    if (user.mfaEnabled) {
      const providedTotp = input.totpCode?.trim() ?? '';
      const providedRecovery = input.recoveryCode?.trim() ?? '';
      if (!providedTotp && !providedRecovery) {
        return reply.code(401).send({
          authenticated: false,
          mfaRequired: true,
          code: 'MFA_REQUIRED',
          error: 'MFA_REQUIRED',
          message: 'Multi-factor authentication (TOTP or backup recovery code) is required',
        });
      }

      if (rateLimiter) {
        const mfaLockCheck = await rateLimiter.peek(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
        if (!mfaLockCheck.allowed) {
          return sendRateLimitedReply(
            reply,
            mfaLockCheck,
            'Too many failed MFA verification attempts for this account. Please retry later.',
          );
        }
      }

      const mfaState = await services.repo.getUserMfaState(user.userId);
      if (providedRecovery) {
        let consumed = false;
        try {
          const candidates = computeCandidateRecoveryCodeHashes(
            providedRecovery,
            services.config,
            services.sessionSecret,
          );
          for (const candidateHash of candidates) {
            if (await services.repo.consumeUserMfaRecoveryCode(user.userId, candidateHash)) {
              consumed = true;
              break;
            }
          }
        } catch {
          consumed = false;
        }
        if (!consumed) {
          await recordMfaLoginFailure();
          return reply.code(401).send({
            authenticated: false,
            mfaRequired: true,
            code: 'INVALID_RECOVERY_CODE',
            error: 'Invalid or already-used MFA recovery code',
          });
        }
        try {
          await services.repo.recordAdminAuditEvent({
            actorEmail: user.email,
            actorRole: user.role,
            action: 'auth.mfa_recovery_code_used',
            targetType: 'user',
            targetId: user.userId,
            buId: user.buId,
            summary: `User '${user.email}' consumed a single-use MFA backup recovery code to sign in`,
            afterJson: JSON.stringify({
              userId: user.userId,
              email: user.email,
              clientIp: extractClientIp(req, services.config.trustedProxyHops),
            }),
          });
        } catch {
          // Non-fatal audit write
        }
      } else {
        const encSecret = mfaState?.secretEnc ?? null;
        const { secretBase32, usedFallbackKey, usedLegacyVersion } = encSecret
          ? decryptTotpSecretWithConfig(
              encSecret,
              services.config,
              services.sessionSecret,
              user.userId,
            )
          : { secretBase32: null, usedFallbackKey: false, usedLegacyVersion: false };
        if (!secretBase32) {
          await recordMfaLoginFailure();
          return reply.code(401).send({
            authenticated: false,
            mfaRequired: true,
            code: 'INVALID_TOTP_CODE',
            error: 'Invalid or expired TOTP verification code',
          });
        }

        const verification = verifyTotpCodeWithStep(secretBase32, providedTotp, {
          lastUsedStep: mfaState?.lastUsedStep ?? null,
        });
        if (verification.replayed) {
          await recordMfaLoginFailure();
          return reply.code(401).send({
            authenticated: false,
            mfaRequired: true,
            code: 'TOTP_CODE_REPLAYED',
            error: 'This TOTP verification code was already used. Wait for the next 30-second code.',
          });
        }
        if (!verification.valid || verification.matchedStep === null) {
          await recordMfaLoginFailure();
          return reply.code(401).send({
            authenticated: false,
            mfaRequired: true,
            code: 'INVALID_TOTP_CODE',
            error: 'Invalid or expired TOTP verification code',
          });
        }

        const stepRecorded = await services.repo.recordUserMfaUsedStep(
          user.userId,
          verification.matchedStep,
        );
        if (!stepRecorded) {
          return reply.code(401).send({
            authenticated: false,
            mfaRequired: true,
            code: 'TOTP_CODE_REPLAYED',
            error: 'This TOTP verification code was already used. Wait for the next 30-second code.',
          });
        }

        // Opportunistically re-encrypt legacy v1 or fallback-key MFA secret under v2 (userId-bound AAD) + primary key
        if (usedFallbackKey || usedLegacyVersion) {
          try {
            const { primaryKey } = resolveMfaEncryptionKeys(
              services.config,
              services.sessionSecret,
            );
            const reEncrypted = encryptTotpSecret(secretBase32, primaryKey, user.userId);
            await services.repo.updateUserMfa(user.userId, reEncrypted, true);
          } catch {
            // Non-fatal migration
          }
        }
      }
    }

    if (rateLimiter) {
      await rateLimiter.reset(emailFailBucket, 900);
      if (mfaFailBucket) {
        await rateLimiter.reset(mfaFailBucket, MFA_LOCKOUT_WINDOW_SECONDS);
      }
    }

    const authMethod: AuthMethod = isRecoveryBypass ? 'break_glass' : 'password';

    // ONB-01: Emit high-severity admin audit log whenever ALLOW_BOOTSTRAP_RECOVERY=true bypasses local auth disablement
    if (isRecoveryBypass) {
      req.log.warn(
        {
          email: user.email,
          userId: user.userId,
          clientIp: extractClientIp(req, services.config.trustedProxyHops),
        },
        'SECURITY ALERT: Emergency bootstrap recovery password login used while ALLOW_BOOTSTRAP_RECOVERY=true',
      );
      try {
        await services.repo.recordAdminAuditEvent({
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.bootstrap_recovery_login',
          targetType: 'user',
          targetId: user.userId,
          buId: user.buId,
          authSource: 'break_glass',
          summary: `SECURITY ALERT: Emergency break-glass recovery login used for org_admin '${user.email}' while localAuthEnabled=false (ALLOW_BOOTSTRAP_RECOVERY=true)`,
          afterJson: JSON.stringify({
            severity: 'high',
            allowBootstrapRecovery: true,
            bootstrapAdminRetired: idpConfig.bootstrapAdminRetired,
            authMode: services.config.authMode,
            mfaUsed: Boolean(user.mfaEnabled),
            clientIp: extractClientIp(req, services.config.trustedProxyHops),
          }),
        });
      } catch (err) {
        req.log.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to write auth.bootstrap_recovery_login audit record',
        );
      }
    }

    const mfaVerified = Boolean(user.mfaEnabled);
    const token = await createSessionToken(user, services.sessionSecret, {
      authMethod,
      mfaVerified,
    });
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(token, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

    const mustChangePassword = Boolean(user.mustChangePassword);
    const mfaEnrollmentRequired = Boolean(
      idpConfig.requireAdminMfa && !user.mfaEnabled && ADMIN_MFA_ROLES.has(user.role),
    );
    const response: AuthSessionResponse & {
      mustChangePassword: boolean;
      mfaEnrollmentRequired?: boolean;
    } = {
      authenticated: true,
      user: { ...user, mustChangePassword },
      mustChangePassword,
      ...(mfaEnrollmentRequired ? { mfaEnrollmentRequired: true } : {}),
      onboardingCompleted: onboardingState.completed,
      authMethod,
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

    const idpConfig = await services.repo.getIdpConfig();
    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    const isBreakGlassAdmin =
      req.authContext?.authMethod === 'break_glass' &&
      services.config.allowBootstrapRecovery === true &&
      authUser.role === 'org_admin';

    if (!localAuthEnabled && !isBreakGlassAdmin) {
      return reply.code(403).send({
        error:
          'Platform password authentication has been disabled. Manage your password in your enterprise IdP.',
        code: 'LOCAL_AUTH_DISABLED',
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

    const rateLimiter = getAppRateLimiter(app);
    const pwFailBucket = `change-password-fail-user:${authUser.userId}`;
    if (rateLimiter) {
      const check = await rateLimiter.peek(
        pwFailBucket,
        MFA_LOCKOUT_MAX_ATTEMPTS,
        MFA_LOCKOUT_WINDOW_SECONDS,
      );
      if (!check.allowed) {
        return sendRateLimitedReply(
          reply,
          check,
          'Too many failed password change attempts for this account. Please retry later.',
        );
      }
    }

    const existingHash = await services.repo.getUserPasswordHashByEmail(authUser.email);
    if (!existingHash) {
      return reply.code(400).send({
        error:
          'Your account does not have a local password. Manage credentials through your identity provider.',
        code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
      });
    }

    if (!(await verifyPasswordConstantTimeAsync(input.currentPassword, existingHash))) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(
          pwFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
      return reply.code(401).send({
        error: 'Current password is incorrect',
        code: 'INVALID_CURRENT_PASSWORD',
      });
    }
    if (rateLimiter) {
      await rateLimiter.reset(pwFailBucket, MFA_LOCKOUT_WINDOW_SECONDS);
    }

    const newHash = await hashPasswordAsync(input.newPassword);
    await services.repo.setUserPasswordHash(authUser.userId, newHash);
    await services.repo.setUserMustChangePassword(authUser.userId, false);
    const nextSessionVersion = await services.repo.bumpUserSessionVersion(authUser.userId);
    const preservedAuthMethod: AuthMethod = req.authContext?.authMethod ?? 'password';
    const rotatedToken = await createSessionToken(
      { ...authUser, sessionVersion: nextSessionVersion },
      services.sessionSecret,
      {
        authMethod: preservedAuthMethod,
        ...(req.authContext?.mfaVerified !== undefined
          ? { mfaVerified: req.authContext.mfaVerified }
          : {}),
      },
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
        mustChangePassword: false,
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
    const { primaryKey } = resolveMfaEncryptionKeys(services.config, services.sessionSecret);
    const secretEnc = encryptTotpSecret(secretBase32, primaryKey, authUser.userId);
    await services.repo.updateUserMfa(authUser.userId, secretEnc, false);

    const otpauthUri = buildOtpauthUri({
      secretBase32,
      accountName: authUser.email,
      issuer: BRAND_NAME,
    });

    const response: MfaSetupResponse = {
      secretBase32,
      otpauthUri,
      mfaEnabled: false,
    };
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send(response);
  });

  // Wave 3: Verify 6-digit TOTP code, activate MFA & mint 8 single-use backup recovery codes (displayed once)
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

    const latestUser = await services.repo.getUser(authUser.userId);
    const mfaState = await services.repo.getUserMfaState(authUser.userId);
    if (authUser.mfaEnabled === true || latestUser?.mfaEnabled === true || mfaState?.enabled) {
      return reply.code(409).send({
        error:
          'TOTP MFA is already enabled on this account. Disable MFA before re-verifying or regenerating recovery codes.',
        code: 'MFA_ALREADY_ENABLED',
      });
    }

    const input = parseOrReply(MfaVerifyInputSchema, req.body, reply);
    if (!input) return;
    const totpCode = (input.totpCode ?? input.code ?? '').trim();

    const rateLimiter = getAppRateLimiter(app);
    const mfaFailBucket = `mfa-fail-user:${authUser.userId}`;
    if (rateLimiter) {
      const mfaCheck = await rateLimiter.peek(
        mfaFailBucket,
        MFA_LOCKOUT_MAX_ATTEMPTS,
        MFA_LOCKOUT_WINDOW_SECONDS,
      );
      if (!mfaCheck.allowed) {
        return sendRateLimitedReply(
          reply,
          mfaCheck,
          'Too many failed MFA verification attempts for this account. Please retry later.',
        );
      }
    }

    const encSecret = mfaState?.secretEnc ?? (await services.repo.getUserMfaSecret(authUser.userId));
    if (!encSecret) {
      return reply.code(400).send({
        error: 'No pending MFA enrollment found. Call POST /api/v1/auth/mfa/enroll first.',
        code: 'MFA_NOT_ENROLLED',
      });
    }
    const { secretBase32, usedFallbackKey, usedLegacyVersion } = decryptTotpSecretWithConfig(
      encSecret,
      services.config,
      services.sessionSecret,
      authUser.userId,
    );
    if (!secretBase32) {
      return reply.code(500).send({
        error: 'Stored MFA secret could not be decrypted. Please re-enroll MFA.',
        code: 'MFA_SECRET_INVALID',
      });
    }
    const verification = verifyTotpCodeWithStep(secretBase32, totpCode, {
      lastUsedStep: mfaState?.lastUsedStep ?? null,
    });
    if (verification.replayed) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
      return reply.code(401).send({
        error: 'This TOTP verification code was already used. Wait for the next 30-second code.',
        code: 'TOTP_CODE_REPLAYED',
      });
    }
    if (!verification.valid || verification.matchedStep === null) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
      return reply.code(401).send({
        error: 'Invalid or expired TOTP verification code',
        code: 'INVALID_TOTP_CODE',
      });
    }

    const stepRecorded = await services.repo.recordUserMfaUsedStep(
      authUser.userId,
      verification.matchedStep,
    );
    if (!stepRecorded) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
      return reply.code(401).send({
        error: 'This TOTP verification code was already used. Wait for the next 30-second code.',
        code: 'TOTP_CODE_REPLAYED',
      });
    }
    if (rateLimiter) {
      await rateLimiter.reset(mfaFailBucket, MFA_LOCKOUT_WINDOW_SECONDS);
    }

    const { primaryKey } = resolveMfaEncryptionKeys(services.config, services.sessionSecret);
    const finalEncSecret =
      usedFallbackKey || usedLegacyVersion
        ? encryptTotpSecret(secretBase32, primaryKey, authUser.userId)
        : encSecret;
    const recoveryCodes = generateRecoveryCodes();
    const hashedCodes = recoveryCodes.map((c) => hashRecoveryCodeV2(c, primaryKey));

    await services.repo.updateUserMfa(authUser.userId, finalEncSecret, true);
    await services.repo.setUserMfaRecoveryCodes(authUser.userId, hashedCodes);

    // Rotate session version & issue a fresh MFA-verified session token (invalidating prior sessions)
    const nextSessionVersion = await services.repo.bumpUserSessionVersion(authUser.userId);
    const preservedAuthMethod: AuthMethod = req.authContext?.authMethod ?? 'password';
    const rotatedToken = await createSessionToken(
      { ...authUser, sessionVersion: nextSessionVersion },
      services.sessionSecret,
      { authMethod: preservedAuthMethod, mfaVerified: true },
    );
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(rotatedToken, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

    await recordAdminAudit(services, req, {
      action: 'auth.mfa_enabled',
      targetType: 'user',
      targetId: authUser.userId,
      buId: authUser.buId,
      summary: `User '${authUser.email}' enabled local TOTP MFA (8 backup recovery codes issued)`,
      after: {
        userId: authUser.userId,
        email: authUser.email,
        mfaEnabled: true,
        recoveryCodesCount: recoveryCodes.length,
      },
    });

    const response: MfaVerifyResponse = {
      mfaEnabled: true,
      recoveryCodes,
    };
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send(response);
  });

  // Wave 3: Disable TOTP MFA (requires current password + valid TOTP code or recovery code)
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
    const recoveryCode = (input.recoveryCode ?? '').trim();

    const rateLimiter = getAppRateLimiter(app);
    const mfaFailBucket = `mfa-fail-user:${authUser.userId}`;
    if (rateLimiter) {
      const mfaCheck = await rateLimiter.peek(
        mfaFailBucket,
        MFA_LOCKOUT_MAX_ATTEMPTS,
        MFA_LOCKOUT_WINDOW_SECONDS,
      );
      if (!mfaCheck.allowed) {
        return sendRateLimitedReply(
          reply,
          mfaCheck,
          'Too many failed MFA attempts for this account. Please retry later.',
        );
      }
    }

    const existingHash = await services.repo.getUserPasswordHashByEmail(authUser.email);
    if (!existingHash || !(await verifyPasswordConstantTimeAsync(currentPassword, existingHash))) {
      if (rateLimiter) {
        await rateLimiter.recordFailure(
          mfaFailBucket,
          MFA_LOCKOUT_MAX_ATTEMPTS,
          MFA_LOCKOUT_WINDOW_SECONDS,
        );
      }
      return reply.code(401).send({
        error: 'Current password is incorrect',
        code: 'INVALID_CURRENT_PASSWORD',
      });
    }

    const mfaState = await services.repo.getUserMfaState(authUser.userId);
    if (!mfaState?.enabled || !mfaState.secretEnc) {
      return reply.code(400).send({
        error: 'TOTP MFA is not currently enabled on this account',
        code: 'MFA_NOT_ENABLED',
      });
    }

    if (recoveryCode) {
      let consumed = false;
      try {
        const candidates = computeCandidateRecoveryCodeHashes(
          recoveryCode,
          services.config,
          services.sessionSecret,
        );
        for (const candidateHash of candidates) {
          if (await services.repo.consumeUserMfaRecoveryCode(authUser.userId, candidateHash)) {
            consumed = true;
            break;
          }
        }
      } catch {
        consumed = false;
      }
      if (!consumed) {
        if (rateLimiter) {
          await rateLimiter.recordFailure(
            mfaFailBucket,
            MFA_LOCKOUT_MAX_ATTEMPTS,
            MFA_LOCKOUT_WINDOW_SECONDS,
          );
        }
        return reply.code(401).send({
          error: 'Invalid or already-used MFA recovery code',
          code: 'INVALID_RECOVERY_CODE',
        });
      }
    } else {
      const { secretBase32 } = decryptTotpSecretWithConfig(
        mfaState.secretEnc,
        services.config,
        services.sessionSecret,
        authUser.userId,
      );
      const verification = secretBase32
        ? verifyTotpCodeWithStep(secretBase32, totpCode, {
            lastUsedStep: mfaState.lastUsedStep,
          })
        : { valid: false, matchedStep: null, replayed: false };
      if (!verification.valid) {
        if (rateLimiter) {
          await rateLimiter.recordFailure(
            mfaFailBucket,
            MFA_LOCKOUT_MAX_ATTEMPTS,
            MFA_LOCKOUT_WINDOW_SECONDS,
          );
        }
        return reply.code(401).send({
          error: verification.replayed
            ? 'This TOTP verification code was already used. Wait for the next 30-second code.'
            : 'Invalid or expired TOTP verification code',
          code: verification.replayed ? 'TOTP_CODE_REPLAYED' : 'INVALID_TOTP_CODE',
        });
      }
    }
    if (rateLimiter) {
      await rateLimiter.reset(mfaFailBucket, MFA_LOCKOUT_WINDOW_SECONDS);
    }

    await services.repo.clearUserMfa(authUser.userId);

    // Rotate session version & issue a fresh session token on MFA disablement
    const nextSessionVersion = await services.repo.bumpUserSessionVersion(authUser.userId);
    const preservedAuthMethod: AuthMethod = req.authContext?.authMethod ?? 'password';
    const rotatedToken = await createSessionToken(
      { ...authUser, sessionVersion: nextSessionVersion },
      services.sessionSecret,
      { authMethod: preservedAuthMethod, mfaVerified: false },
    );
    reply.header(
      'Set-Cookie',
      buildSessionCookieHeader(rotatedToken, {
        secure: isSecureCookieRequest(req, services.config.nodeEnv),
      }),
    );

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
