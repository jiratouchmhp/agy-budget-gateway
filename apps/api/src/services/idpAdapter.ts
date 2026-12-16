import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  isSafeHttpsIssuerUrl,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpProvider,
  type IdpSyncResult,
  type User,
  type UserRole,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import type { ControlPlaneRepository } from '../db/repository.js';
import type { BudgetEngine } from './budgetEngine.js';
import { IdpDirectorySyncService } from './idpDirectorySync.js';
import type { LiteLlmClient } from './litellmClient.js';

export interface IdpSyncPlannedAction {
  email: string;
  action: 'create' | 'update' | 'offboard' | 'reactivate' | 'skip_admin_suspended';
  fromTeam: string | null;
  toTeam: string | null;
  fromRole: UserRole | null;
  toRole: UserRole | null;
  reason: string;
}

export interface DetailedIdpSyncResult extends IdpSyncResult {
  plannedActions: IdpSyncPlannedAction[];
}

const MAX_PLANNED_ACTIONS = 100;

export interface VerifiedOidcClaims {
  provider: IdpProvider;
  subject: string;
  email: string | null;
  displayName: string | null;
  groups: string[];
  verifiedByJwks: boolean;
}

/**
 * Extracts normalized group identifiers from an OIDC ID token or `/userinfo` payload
 * using the configured claim name (default: `'groups'`).
 */
export function extractGroupsFromClaims(
  payload: Record<string, unknown>,
  claimName = 'groups',
): string[] {
  const key = claimName.trim() || 'groups';
  const raw = payload[key];
  if (Array.isArray(raw)) {
    return raw
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

/**
 * Pluggable Enterprise Identity Provider Adapter
 * (Google Cloud Identity, Microsoft Entra ID, Generic OIDC, and Standalone Local).
 * - When `OIDC_ENFORCE=true`: performs full cryptographic JWKS verification using `jose`,
 *   enforces `https://` non-private/non-metadata discovery URLs (SSRF guard), ignores client
 *   provider overrides, and validates `email_verified` + hosted domain (`hd`) for Google tokens.
 * - In local/dev mode (`OIDC_ENFORCE=false`): cleanly validates structured demo tokens and
 *   decodes unsigned/dev JWT payloads for zero-SaaS local testing.
 */
export class IdpAdapter {
  private readonly jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(private readonly config: AppConfig) {}

  private async resolveJwksUri(issuerUrl: string): Promise<string> {
    if (this.config.oidcJwksUri) {
      if (!isSafeHttpsIssuerUrl(this.config.oidcJwksUri)) {
        throw new Error('Configured OIDC_JWKS_URI must be a safe https:// URL');
      }
      return this.config.oidcJwksUri;
    }
    if (!isSafeHttpsIssuerUrl(issuerUrl)) {
      throw new Error(
        `Unsafe OIDC issuer URL rejected (must be https:// on a non-private, non-metadata host): ${issuerUrl}`,
      );
    }
    const cleanIssuer = issuerUrl.replace(/\/+$/, '');
    const discoveryUrl = `${cleanIssuer}/.well-known/openid-configuration`;
    const res = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      throw new Error(`OIDC discovery failed at ${discoveryUrl} (${res.status})`);
    }
    const doc = (await res.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) {
      throw new Error(`OIDC discovery document missing jwks_uri at ${discoveryUrl}`);
    }
    if (!isSafeHttpsIssuerUrl(doc.jwks_uri)) {
      throw new Error(`Unsafe jwks_uri rejected in OIDC discovery document: ${doc.jwks_uri}`);
    }
    return doc.jwks_uri;
  }

  private async getJwks(issuerUrl: string): Promise<ReturnType<typeof createRemoteJWKSet>> {
    const cached = this.jwksCache.get(issuerUrl);
    if (cached) return cached;
    const jwksUri = await this.resolveJwksUri(issuerUrl);
    const jwks = createRemoteJWKSet(new URL(jwksUri));
    this.jwksCache.set(issuerUrl, jwks);
    return jwks;
  }

  public async verifyOidcToken(
    token: string,
    idpConfig: IdpConfig,
    overrideProvider?: IdpProvider,
  ): Promise<VerifiedOidcClaims> {
    // Enforce full cryptographic JWKS verification whenever OIDC_ENFORCE=true OR running in any
    // non-dev_open authentication mode (blocks unsigned/dev-oidc bearer tokens on pilot deploys).
    const requireCryptoVerify = this.config.oidcEnforce || this.config.authMode !== 'dev_open';

    // In enforced mode, never trust client-supplied provider overrides
    const provider = requireCryptoVerify
      ? idpConfig.activeProvider
      : (overrideProvider ?? idpConfig.activeProvider);
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error('Empty OIDC token');
    }

    const groupsClaim = idpConfig.oidcGroupsClaim || 'groups';

    if (requireCryptoVerify) {
      let issuer = '';
      let audience = '';
      if (provider === 'gcp_cloud_identity') {
        issuer = 'https://accounts.google.com';
        audience = idpConfig.gcpClientId || this.config.oidcClientId;
      } else if (provider === 'generic_oidc') {
        issuer = idpConfig.oidcIssuerUrl || this.config.oidcIssuerUrl;
        audience = idpConfig.oidcClientId || this.config.oidcClientId;
      } else {
        issuer = idpConfig.entraIssuerUrl || this.config.oidcIssuerUrl;
        audience = idpConfig.entraClientId || this.config.oidcClientId;
      }

      const jwks = await this.getJwks(issuer);
      const { payload } = await jwtVerify(trimmed, jwks, {
        issuer,
        audience,
      });

      const subject = String(payload.oid ?? payload.sub ?? '');
      if (!subject) {
        throw new Error('OIDC token missing subject/oid claim');
      }
      const emailRaw =
        payload.email ?? payload.preferred_username ?? payload.upn ?? null;
      const normalizedEmail = emailRaw ? String(emailRaw).toLowerCase() : null;

      if (provider === 'gcp_cloud_identity') {
        if (payload.email_verified !== true) {
          throw new Error('Google OIDC token email is not verified');
        }
        const isAllowlistedServiceAccount =
          normalizedEmail !== null &&
          this.config.oidcAllowedServiceAccounts.includes(normalizedEmail);
        const requiredDomain = (this.config.oidcGcpDomain || idpConfig.gcpDomain || '')
          .trim()
          .toLowerCase();
        if (requiredDomain && !isAllowlistedServiceAccount) {
          const tokenHd = typeof payload.hd === 'string' ? payload.hd.trim().toLowerCase() : '';
          if (tokenHd !== requiredDomain) {
            throw new Error(
              `Google OIDC token hosted domain '${tokenHd || '<none>'}' does not match required domain '${requiredDomain}'`,
            );
          }
        }
      }

      const groups = extractGroupsFromClaims(payload as Record<string, unknown>, groupsClaim);
      return {
        provider,
        subject,
        email: normalizedEmail,
        displayName: payload.name ? String(payload.name) : null,
        groups,
        verifiedByJwks: true,
      };
    }

    // Local / Dev token validation:
    // 1) Structured demo tokens: "dev-oidc:<email-or-id>", "entra-demo:<email>", "gcp-demo:<email>"
    const demoMatch = /^(dev-oidc|entra-demo|gcp-demo|oidc-demo):(.+)$/i.exec(trimmed);
    if (demoMatch) {
      const prefix = demoMatch[1].toLowerCase();
      const target = demoMatch[2].trim();
      const resolvedProvider: IdpProvider =
        prefix === 'gcp-demo'
          ? 'gcp_cloud_identity'
          : prefix === 'entra-demo'
            ? 'entra_id'
            : prefix === 'oidc-demo'
              ? 'generic_oidc'
              : provider;
      const isEmail = target.includes('@');
      return {
        provider: resolvedProvider,
        subject: isEmail ? `demo-sub:${target.toLowerCase()}` : target,
        email: isEmail ? target.toLowerCase() : null,
        displayName: null,
        groups: [],
        verifiedByJwks: false,
      };
    }

    // 2) Standard 3-part JWT decoded in local mode (checks JSON payload & optional exp)
    const parts = trimmed.split('.');
    if (parts.length === 3) {
      try {
        const json = Buffer.from(parts[1], 'base64url').toString('utf8');
        const payload = JSON.parse(json) as Record<string, unknown>;
        if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
          throw new Error('OIDC token is expired');
        }
        const subject = String(payload.oid ?? payload.sub ?? '');
        const emailRaw =
          payload.email ?? payload.preferred_username ?? payload.upn ?? null;
        if (!subject && !emailRaw) {
          throw new Error('JWT payload missing sub/oid/email claim');
        }
        const groups = extractGroupsFromClaims(payload, groupsClaim);
        return {
          provider,
          subject: subject || `jwt:${String(emailRaw)}`,
          email: emailRaw ? String(emailRaw).toLowerCase() : null,
          displayName: payload.name ? String(payload.name) : null,
          groups,
          verifiedByJwks: false,
        };
      } catch (err) {
        if (err instanceof Error && err.message.includes('expired')) {
          throw err;
        }
        throw new Error('Malformed OIDC JWT payload');
      }
    }

    throw new Error(
      'Invalid OIDC token format. Provide a valid JWT or dev token (e.g. dev-oidc:developer@company.example).',
    );
  }

  /**
   * Resolves highest-priority (lowest integer priority) group mapping for a user's IdP groups.
   */
  public resolveMappingForGroups(
    provider: IdpProvider,
    groups: string[],
    mappings: IdpGroupMapping[],
  ): IdpGroupMapping | null {
    if (groups.length === 0) return null;
    const normalized = new Set(groups.map((g) => g.toLowerCase()));
    const matches = mappings
      .filter(
        (m) =>
          m.idpProvider === provider &&
          (normalized.has(m.idpGroupId.toLowerCase()) ||
            normalized.has(m.idpGroupName.toLowerCase())),
      )
      .sort((a, b) => a.priority - b.priority);
    return matches[0] ?? null;
  }

  private getDefaultUserPolicySpec(config: AppConfig): {
    monthlyUsdLimit: number;
    dailyUsdLimit: number | null;
    alertPct1: number;
    alertPct2: number;
    downgradePct: number;
    hardStopPct: number;
  } {
    try {
      const starter = loadStarterBootstrapConfig(config);
      return starter.defaultUserPolicy;
    } catch {
      return {
        monthlyUsdLimit: 100,
        dailyUsdLimit: 25,
        alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
        alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
        downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
        hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
      };
    }
  }

  private async revokeUserVirtualKeys(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
    userId: string,
    email: string,
    reason: string,
    syncedAt: string,
  ): Promise<number> {
    let keysRevoked = 0;
    const revoked = await repo.revokeAllUserKeys(userId, reason, syncedAt);
    for (const key of revoked) {
      try {
        await litellmClient.deleteKey(key.litellmKeyHash);
        keysRevoked += 1;
      } catch (err) {
        console.error(
          `[IdpAdapter] Failed to delete LiteLLM key ${key.keyId} for ${email} during directory sync:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return keysRevoked;
  }

  private async revokeUserDevicesAndRedis(
    repo: ControlPlaneRepository,
    budgetEngine: BudgetEngine | undefined,
    user: User,
    reason: string,
    syncedAt: string,
  ): Promise<number> {
    const revokedDevices = await repo.revokeAllDevicesForUser(user.userId, reason, syncedAt);
    if (budgetEngine) {
      await budgetEngine.revokeUserInRedis(
        user.userId,
        revokedDevices.map((d) => d.deviceId),
      );
      await budgetEngine.syncUserIdentityToRedis(user);
    }
    return revokedDevices.length;
  }

  /**
   * Runs live IdP directory reconciliation (Google Cloud Identity Groups API or
   * Microsoft Entra ID Graph API when configured) and enforces key & device revocation for
   * offboarded, disabled, or removed users when `autoOffboardEnabled` is true.
   */
  public async runDirectorySync(
    repo: ControlPlaneRepository,
    litellmClient: LiteLlmClient,
    budgetEngine?: BudgetEngine,
    configOverride?: AppConfig,
    directorySyncService?: IdpDirectorySyncService,
    options?: { dryRun?: boolean; forceOffboard?: boolean },
  ): Promise<DetailedIdpSyncResult> {
    const dryRun = options?.dryRun === true;
    const forceOffboard = options?.forceOffboard === true;
    const effectiveConfig = configOverride ?? this.config;
    const dirSync = directorySyncService ?? new IdpDirectorySyncService(effectiveConfig);
    const syncedAt = new Date().toISOString();
    const [idpConfig, opsSettings, users, mappings] = await Promise.all([
      repo.getIdpConfig(),
      repo.getOpsSettings(),
      repo.listUsers(),
      repo.listIdpGroupMappings(),
    ]);
    const activeProvider = idpConfig.activeProvider;
    const providerMappings = mappings.filter((m) => m.idpProvider === activeProvider);
    const bootstrapAdminEmail = effectiveConfig.bootstrapAdminEmail.trim().toLowerCase();
    const fallbackPolicy = this.getDefaultUserPolicySpec(effectiveConfig);
    const defaultPolicy = {
      ...fallbackPolicy,
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? fallbackPolicy.monthlyUsdLimit,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : fallbackPolicy.dailyUsdLimit,
    };

    const liveResult = await dirSync.fetchMappedMemberships(idpConfig, mappings);

    let usersCreated = 0;
    let usersUpdated = 0;
    let usersOffboarded = 0;
    let keysRevoked = 0;
    let plannedCreates = 0;
    let plannedUpdates = 0;
    let plannedOffboards = 0;
    let offboardSkippedReason: string | null = null;
    const processedUserIds = new Set<string>();
    const plannedActions: IdpSyncPlannedAction[] = [];
    const pushPlannedAction = (action: IdpSyncPlannedAction) => {
      if (plannedActions.length < MAX_PLANNED_ACTIONS) {
        plannedActions.push(action);
      }
    };

    // Track remaining active org_admins so sync never offboards the final org_admin
    const activeOrgAdminIds = new Set(
      users.filter((u) => u.status === 'active' && u.role === 'org_admin').map((u) => u.userId),
    );
    const canSafelyOffboardUser = (userId: string): boolean => {
      if (!activeOrgAdminIds.has(userId)) return true;
      return activeOrgAdminIds.size > 1;
    };

    if (liveResult.syncMode === 'directory_api_live') {
      const discoveredByEmail = new Map<string, (typeof liveResult.members)[number]>();
      for (const member of liveResult.members) {
        discoveredByEmail.set(member.email.toLowerCase(), member);
      }

      // 1. Reconcile all members returned by the live IdP directory
      for (const member of liveResult.members) {
        const emailLower = member.email.toLowerCase();
        let existing = await repo.getUserByEmail(emailLower);
        if (!existing) {
          existing = await repo.getUserByIdpSubject(activeProvider, member.idpSubject);
        }

        if (!member.accountEnabled) {
          if (existing) {
            processedUserIds.add(existing.userId);
            if (
              existing.status !== 'offboarded' &&
              emailLower !== bootstrapAdminEmail &&
              idpConfig.autoOffboardEnabled &&
              canSafelyOffboardUser(existing.userId)
            ) {
              plannedOffboards += 1;
              plannedUpdates += 1;
              pushPlannedAction({
                email: existing.email,
                action: 'offboard',
                fromTeam: existing.teamId,
                toTeam: null,
                fromRole: existing.role,
                toRole: null,
                reason: 'idp_account_disabled',
              });
              if (!dryRun) {
                const updated =
                  (await repo.updateUser(existing.userId, {
                    status: 'offboarded',
                    statusSource: 'idp',
                    lastIdpSyncAt: syncedAt,
                  })) ?? { ...existing, status: 'offboarded', statusSource: 'idp' as const };
                activeOrgAdminIds.delete(existing.userId);
                keysRevoked += await this.revokeUserVirtualKeys(
                  repo,
                  litellmClient,
                  existing.userId,
                  existing.email,
                  'idp_sync_account_disabled',
                  syncedAt,
                );
                await this.revokeUserDevicesAndRedis(
                  repo,
                  budgetEngine,
                  updated,
                  'idp_sync_account_disabled',
                  syncedAt,
                );
                usersOffboarded += 1;
                usersUpdated += 1;
              }
            } else if (!dryRun) {
              await repo.updateUser(existing.userId, { lastIdpSyncAt: syncedAt });
              if (existing.status === 'offboarded' && idpConfig.autoOffboardEnabled) {
                keysRevoked += await this.revokeUserVirtualKeys(
                  repo,
                  litellmClient,
                  existing.userId,
                  existing.email,
                  'idp_sync_account_disabled',
                  syncedAt,
                );
                await this.revokeUserDevicesAndRedis(
                  repo,
                  budgetEngine,
                  existing,
                  'idp_sync_account_disabled',
                  syncedAt,
                );
              }
            }
          }
          continue;
        }

        const bestMapping = this.resolveMappingForGroups(
          activeProvider,
          member.groupIds,
          providerMappings,
        );
        if (!bestMapping) {
          continue;
        }

        const targetTeam = await repo.getTeam(bestMapping.teamId);
        if (!targetTeam) {
          continue;
        }

        if (!existing) {
          plannedCreates += 1;
          pushPlannedAction({
            email: emailLower,
            action: 'create',
            fromTeam: null,
            toTeam: targetTeam.teamId,
            fromRole: null,
            toRole: bestMapping.assignedRole,
            reason: `matched_group:${bestMapping.idpGroupId}`,
          });
          if (!dryRun) {
            const created = await repo.createUser({
              email: emailLower,
              displayName: member.displayName,
              orgId: targetTeam.orgId,
              buId: targetTeam.buId,
              teamId: targetTeam.teamId,
              role: bestMapping.assignedRole,
              status: 'active',
              statusSource: 'idp',
              idpProvider: activeProvider,
              idpSubject: member.idpSubject,
              lastIdpSyncAt: syncedAt,
            });
            if (created.role === 'org_admin') {
              activeOrgAdminIds.add(created.userId);
            }
            const policy = await repo.upsertBudgetPolicy('user', created.userId, {
              monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
              dailyUsdLimit: defaultPolicy.dailyUsdLimit,
              alertPct1: defaultPolicy.alertPct1,
              alertPct2: defaultPolicy.alertPct2,
              downgradePct: defaultPolicy.downgradePct,
              hardStopPct: defaultPolicy.hardStopPct,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'idp-directory-sync',
            });
            if (budgetEngine) {
              await budgetEngine.syncPolicyToRedis(policy);
            }
            usersCreated += 1;
            processedUserIds.add(created.userId);
          }
        } else {
          // ACC-01: Preserve admin-initiated suspensions durably — IdP sync MUST NEVER reactivate them
          const isAdminSuspended =
            existing.status === 'suspended' && existing.statusSource === 'admin';
          const nextStatus: User['status'] = isAdminSuspended
            ? 'suspended'
            : existing.status === 'suspended'
              ? 'active'
              : existing.status;
          const nextStatusSource = isAdminSuspended
            ? ('admin' as const)
            : existing.status === 'suspended' && nextStatus === 'active'
              ? ('idp' as const)
              : existing.statusSource;
          const nextDisplayName = member.displayName || existing.displayName;
          const nextRole =
            existing.role === 'org_admin' &&
            bestMapping.assignedRole !== 'org_admin' &&
            activeOrgAdminIds.size <= 1
              ? 'org_admin'
              : bestMapping.assignedRole;
          const nextBuId = targetTeam.buId;
          const nextTeamId = targetTeam.teamId;
          const statusReactivated = existing.status === 'suspended' && nextStatus === 'active';
          const hasFieldChange =
            nextDisplayName !== existing.displayName ||
            nextBuId !== existing.buId ||
            nextTeamId !== existing.teamId ||
            nextRole !== existing.role ||
            nextStatus !== existing.status;

          if (isAdminSuspended) {
            pushPlannedAction({
              email: existing.email,
              action: 'skip_admin_suspended',
              fromTeam: existing.teamId,
              toTeam: nextTeamId,
              fromRole: existing.role,
              toRole: nextRole,
              reason: 'admin_suspension_preserved',
            });
          } else if (hasFieldChange) {
            pushPlannedAction({
              email: existing.email,
              action: statusReactivated ? 'reactivate' : 'update',
              fromTeam: existing.teamId,
              toTeam: nextTeamId,
              fromRole: existing.role,
              toRole: nextRole,
              reason: statusReactivated
                ? 'idp_member_reactivated'
                : `matched_group:${bestMapping.idpGroupId}`,
            });
          }

          if (hasFieldChange) {
            plannedUpdates += 1;
          }

          if (!dryRun) {
            await repo.updateUser(existing.userId, {
              displayName: nextDisplayName,
              buId: nextBuId,
              teamId: nextTeamId,
              role: nextRole,
              status: nextStatus,
              ...(nextStatusSource ? { statusSource: nextStatusSource } : {}),
              lastIdpSyncAt: syncedAt,
            });
            if (nextRole === 'org_admin' && nextStatus === 'active') {
              activeOrgAdminIds.add(existing.userId);
            }
            if (!(await repo.getBudgetPolicy('user', existing.userId))) {
              const policy = await repo.upsertBudgetPolicy('user', existing.userId, {
                monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
                dailyUsdLimit: defaultPolicy.dailyUsdLimit,
                alertPct1: defaultPolicy.alertPct1,
                alertPct2: defaultPolicy.alertPct2,
                downgradePct: defaultPolicy.downgradePct,
                hardStopPct: defaultPolicy.hardStopPct,
                downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
                updatedBy: 'idp-directory-sync',
              });
              if (budgetEngine) {
                await budgetEngine.syncPolicyToRedis(policy);
              }
            }
            if (hasFieldChange) {
              usersUpdated += 1;
            }
          }
          processedUserIds.add(existing.userId);
        }
      }

      // 2. Auto-offboard active IdP-managed users absent from ALL mapped groups
      // Safety gate: NEVER auto-offboard when any mapped group failed, pagination truncated,
      // or >25% of active IdP-managed users would be offboarded at once (circuit breaker).
      if (idpConfig.autoOffboardEnabled && liveResult.groupsDiscovered > 0) {
        if (!liveResult.allMappedGroupsSucceeded) {
          offboardSkippedReason =
            'Auto-offboarding skipped because one or more mapped IdP groups returned an API error during sync.';
        } else if (liveResult.truncated) {
          offboardSkippedReason =
            'Auto-offboarding skipped because IdP group membership pagination hit the safety cap (truncated result).';
        } else {
          const activeIdpUsers = users.filter(
            (u) => u.status === 'active' && u.idpProvider === activeProvider,
          );
          const candidatesToOffboard = activeIdpUsers.filter((user) => {
            if (processedUserIds.has(user.userId)) return false;
            const emailLower = user.email.toLowerCase();
            if (emailLower === bootstrapAdminEmail) return false;
            if (discoveredByEmail.has(emailLower)) return false;
            return canSafelyOffboardUser(user.userId);
          });

          const offboardRatio =
            activeIdpUsers.length > 0 ? candidatesToOffboard.length / activeIdpUsers.length : 0;
          if (!forceOffboard && activeIdpUsers.length >= 5 && offboardRatio > 0.25) {
            offboardSkippedReason =
              `Safety circuit breaker paused auto-offboarding: ${candidatesToOffboard.length} of ` +
              `${activeIdpUsers.length} active IdP users (${Math.round(offboardRatio * 100)}%) were absent ` +
              `from mapped groups (>25% threshold). Inspect group mappings or pass forceOffboard=true.`;
          } else {
            for (const user of candidatesToOffboard) {
              if (!canSafelyOffboardUser(user.userId)) continue;
              plannedOffboards += 1;
              plannedUpdates += 1;
              pushPlannedAction({
                email: user.email,
                action: 'offboard',
                fromTeam: user.teamId,
                toTeam: null,
                fromRole: user.role,
                toRole: null,
                reason: 'removed_from_mapped_groups',
              });
              if (!dryRun) {
                const updated =
                  (await repo.updateUser(user.userId, {
                    status: 'offboarded',
                    statusSource: 'idp',
                    lastIdpSyncAt: syncedAt,
                  })) ?? { ...user, status: 'offboarded', statusSource: 'idp' as const };
                activeOrgAdminIds.delete(user.userId);
                keysRevoked += await this.revokeUserVirtualKeys(
                  repo,
                  litellmClient,
                  user.userId,
                  user.email,
                  'idp_sync_removed_from_mapped_groups',
                  syncedAt,
                );
                await this.revokeUserDevicesAndRedis(
                  repo,
                  budgetEngine,
                  updated,
                  'idp_sync_removed_from_mapped_groups',
                  syncedAt,
                );
                usersOffboarded += 1;
                usersUpdated += 1;
              }
              processedUserIds.add(user.userId);
            }
          }
        }
      }
    }

    // 3. Local revocation & alignment enforcement for all remaining users
    for (const user of users) {
      if (processedUserIds.has(user.userId)) continue;

      if (user.status === 'offboarded' || user.status === 'suspended') {
        if (!dryRun && idpConfig.autoOffboardEnabled) {
          keysRevoked += await this.revokeUserVirtualKeys(
            repo,
            litellmClient,
            user.userId,
            user.email,
            `idp_sync_${user.status}`,
            syncedAt,
          );
          await this.revokeUserDevicesAndRedis(
            repo,
            budgetEngine,
            user,
            `idp_sync_${user.status}`,
            syncedAt,
          );
        }
        if (!dryRun) {
          await repo.updateUser(user.userId, { lastIdpSyncAt: syncedAt });
        }
        continue;
      }

      const teamMapping = mappings.find(
        (m) => m.idpProvider === activeProvider && m.teamId === user.teamId,
      );
      if (teamMapping && teamMapping.buId !== user.buId) {
        plannedUpdates += 1;
        pushPlannedAction({
          email: user.email,
          action: 'update',
          fromTeam: user.teamId,
          toTeam: user.teamId,
          fromRole: user.role,
          toRole: user.role,
          reason: 'bu_alignment_with_team_mapping',
        });
        if (!dryRun) {
          await repo.updateUser(user.userId, {
            buId: teamMapping.buId,
            lastIdpSyncAt: syncedAt,
          });
          usersUpdated += 1;
        }
      } else if (!dryRun) {
        // No-op sync: refresh timestamp without inflating usersUpdated counter (ACC-05)
        await repo.updateUser(user.userId, { lastIdpSyncAt: syncedAt });
      }
    }

    if (!dryRun) {
      await repo.updateIdpConfigSyncDiagnostics({
        lastSyncMode: liveResult.syncMode,
        lastSyncGroupsDiscovered: liveResult.groupsDiscovered,
        lastOffboardSkippedReason: offboardSkippedReason,
        lastSyncAt: syncedAt,
      });
      if (budgetEngine) {
        await budgetEngine.syncAllUserIdentitiesToRedis();
      }
    }

    const warningParts = [liveResult.warning, offboardSkippedReason].filter(
      (w): w is string => Boolean(w && w.trim().length > 0),
    );

    return {
      provider: activeProvider,
      syncMode: liveResult.syncMode,
      syncedAt,
      groupsDiscovered: liveResult.groupsDiscovered,
      usersChecked: users.length + (dryRun ? plannedCreates : usersCreated),
      usersCreated: dryRun ? 0 : usersCreated,
      usersUpdated: dryRun ? 0 : usersUpdated,
      usersOffboarded: dryRun ? 0 : usersOffboarded,
      keysRevoked: dryRun ? 0 : keysRevoked,
      warning: warningParts.length > 0 ? warningParts.join(' ') : null,
      actionRequired: liveResult.actionRequired,
      dryRun,
      truncated: liveResult.truncated,
      offboardSkippedReason,
      plannedCreates,
      plannedUpdates,
      plannedOffboards,
      plannedActions,
    };
  }
}
