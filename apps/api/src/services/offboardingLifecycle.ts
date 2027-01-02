import type { ServiceAccount, UpdateUserInput, User, UserStatusSource } from '@agy/shared';
import type { ControlPlaneRepository, EnrolledDeviceRecord } from '../db/repository.js';
import type { BudgetEngine } from './budgetEngine.js';
import type { LiteLlmClient } from './litellmClient.js';

export interface OffboardUserLifecycleParams {
  repo: ControlPlaneRepository;
  budgetEngine?: BudgetEngine | null;
  litellmClient?: LiteLlmClient | null;
  user: User;
  targetStatus: 'offboarded' | 'suspended';
  statusSource: UserStatusSource;
  reason: string;
  nowIso?: string;
  extraUserPatch?: UpdateUserInput & { lastIdpSyncAt?: string };
  skipUserUpdate?: boolean;
  /** Optional active user ID to receive ownership of active service accounts owned by `user` instead of revoking them. */
  reassignServiceAccountsToUserId?: string | null;
  /** When true (e.g., inside an caller-managed outer transaction), skips running Redis/LiteLLM side effects until caller invokes `flushExternalSideEffects()`. */
  deferExternalSideEffects?: boolean;
  logger?: {
    warn?: (objOrMsg: unknown, msg?: string) => void;
  };
}

export interface OffboardUserLifecycleResult {
  user: User;
  offboardedAt: string | null;
  revokedAt: string;
  revokedKeysCount: number;
  revokedDevicesCount: number;
  revokedAdminTokensCount: number;
  canceledTopupRequestsCount: number;
  enrollmentsInvalidated: number;
  ssoCodesInvalidated: number;
  revokedServiceAccountsCount: number;
  reassignedServiceAccountsCount: number;
  removedSecondaryMembershipsCount: number;
  outboxEnqueuedCount: number;
  litellmDeleteErrors: string[];
  flushExternalSideEffects: () => Promise<void>;
}

/**
 * Centralized, atomic-first user offboarding & suspension lifecycle helper.
 *
 * Enforces complete credential & grant teardown across every entry point
 * (manual revoke, PATCH user, bulk assign, IdP directory sync, SCIM 2.0, and permanent delete):
 * 1. Persists status, statusSource, offboardedAt/offboardedReason, and bumps sessionVersion.
 * 2. Revokes all enrolled DPoP devices, all virtual keys, and all owned Admin PATs (`pat_agy_*`).
 * 3. Invalidates pending broker enrollments & partner SSO codes.
 * 4. Auto-cancels pending top-up requests submitted by or targeting the user.
 * 5. Writes Redis revocation tombstones (`agy:revoked:user:<id>`, `agy:revoked:device:<did>`)
 *    and updates live `agy:user_id:<id>` / `agy:user_email:<email>` records.
 * 6. Best-effort deletes LiteLLM virtual keys without throwing post-commit 500 errors.
 */
export async function offboardUserLifecycle(
  params: OffboardUserLifecycleParams,
): Promise<OffboardUserLifecycleResult> {
  const {
    repo,
    budgetEngine,
    litellmClient,
    user,
    targetStatus,
    statusSource,
    reason,
    extraUserPatch,
    skipUserUpdate = false,
    reassignServiceAccountsToUserId,
    deferExternalSideEffects = false,
    logger,
  } = params;

  const nowIso = params.nowIso ?? new Date().toISOString();
  const cleanReason =
    reason.trim() || (targetStatus === 'offboarded' ? 'user_offboarded' : 'user_suspended');
  const nextOffboardedAt =
    targetStatus === 'offboarded' ? nowIso : (user.offboardedAt ?? null);

  let updatedUser: User = {
    ...user,
    ...(extraUserPatch ?? {}),
    status: targetStatus,
    statusSource,
    offboardedAt: nextOffboardedAt,
    offboardedReason: cleanReason,
  };
  let revokedDevices: EnrolledDeviceRecord[] = [];
  let revokedKeys: Awaited<ReturnType<ControlPlaneRepository['revokeAllUserKeys']>> = [];
  let revokedAdminTokensCount = 0;
  let canceledTopupRequestsCount = 0;
  let invalidated = { enrollmentsInvalidated: 0, ssoCodesInvalidated: 0 };
  let removedSecondaryMembershipsCount = 0;
  const revokedServiceAccounts: ServiceAccount[] = [];
  const reassignedServiceAccounts: ServiceAccount[] = [];

  await repo.withTransaction(async () => {
    if (!skipUserUpdate) {
      const saved = await repo.updateUser(user.userId, {
        ...(extraUserPatch ?? {}),
        status: targetStatus,
        statusSource,
        offboardedAt: nextOffboardedAt,
        offboardedReason: cleanReason,
      });
      if (saved) {
        updatedUser = saved;
      }
      await repo.bumpUserSessionVersion(user.userId);
    }

    revokedDevices = await repo.revokeAllDevicesForUser(user.userId, cleanReason, nowIso);
    revokedKeys = await repo.revokeAllUserKeys(user.userId, cleanReason, nowIso);
    revokedAdminTokensCount = await repo.revokeAllAdminApiTokensForUser(user.userId);
    canceledTopupRequestsCount = await repo.cancelPendingTopUpRequestsForUser(
      user.userId,
      cleanReason,
    );
    invalidated = await repo.invalidatePendingEnrollmentsForUser(user.userId);

    const memberships = await repo.listUserMemberships(user.userId);
    for (const membership of memberships) {
      if (membership.membershipType !== 'primary') {
        const removed = await repo.removeUserSecondaryMembership(user.userId, membership.teamId);
        if (removed.removed) {
          removedSecondaryMembershipsCount += 1;
        }
      }
    }

    const orgServiceAccounts = await repo.listServiceAccounts({ orgId: user.orgId });
    const ownedActiveSas = orgServiceAccounts.filter(
      (sa) => sa.ownerUserId === user.userId && sa.status === 'active',
    );
    if (ownedActiveSas.length > 0) {
      const targetOwnerId = reassignServiceAccountsToUserId?.trim() || null;
      let canReassign = false;
      if (targetOwnerId && targetOwnerId !== user.userId) {
        const targetOwner = await repo.getUser(targetOwnerId);
        canReassign = Boolean(targetOwner && targetOwner.status === 'active');
      }
      for (const sa of ownedActiveSas) {
        if (canReassign && targetOwnerId) {
          const reassigned = await repo.updateServiceAccount(sa.saId, {
            ownerUserId: targetOwnerId,
          });
          if (reassigned) {
            reassignedServiceAccounts.push(reassigned);
          }
        } else {
          const revokedSa = await repo.revokeServiceAccount(sa.saId);
          if (revokedSa) {
            revokedServiceAccounts.push(revokedSa);
          }
        }
      }
    }
  });

  const litellmDeleteErrors: string[] = [];
  let outboxEnqueuedCount = 0;
  let flushed = false;

  const enqueueOutbox = async (
    kind: string,
    targetId: string,
    payload: Record<string, unknown>,
    errorMsg: string,
  ): Promise<void> => {
    if (typeof repo.enqueueRevocationOutbox !== 'function') return;
    try {
      await repo.enqueueRevocationOutbox({
        kind,
        targetId,
        payload,
        lastError: errorMsg.slice(0, 1_000),
      });
      outboxEnqueuedCount += 1;
    } catch (enqueueErr) {
      logger?.warn?.(
        {
          userId: user.userId,
          kind,
          targetId,
          err: enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr),
        },
        'Failed to enqueue revocation_outbox retry entry during offboarding',
      );
    }
  };

  const result: OffboardUserLifecycleResult = {
    user: updatedUser,
    offboardedAt: updatedUser.offboardedAt ?? nextOffboardedAt,
    revokedAt: nowIso,
    revokedKeysCount: revokedKeys.length,
    revokedDevicesCount: revokedDevices.length,
    revokedAdminTokensCount,
    canceledTopupRequestsCount,
    enrollmentsInvalidated: invalidated.enrollmentsInvalidated,
    ssoCodesInvalidated: invalidated.ssoCodesInvalidated,
    revokedServiceAccountsCount: revokedServiceAccounts.length,
    reassignedServiceAccountsCount: reassignedServiceAccounts.length,
    removedSecondaryMembershipsCount,
    outboxEnqueuedCount: 0,
    litellmDeleteErrors,
    flushExternalSideEffects: async () => {
      if (flushed) return;
      flushed = true;

      if (budgetEngine) {
        const deviceIds = revokedDevices.map((d) => d.deviceId);
        const redisDown = budgetEngine.mode === 'redis' && !budgetEngine.redisConnected;
        let userRedisFailed = redisDown;
        let userRedisErr = redisDown ? 'Redis is not connected' : '';
        try {
          await budgetEngine.revokeUserInRedis(user.userId, deviceIds, undefined, {
            throwOnError: true,
          });
        } catch (err) {
          userRedisFailed = true;
          userRedisErr = err instanceof Error ? err.message : String(err);
          logger?.warn?.(
            { userId: user.userId, err: userRedisErr },
            'Redis user revocation failed during offboarding; enqueueing outbox retry',
          );
        }
        try {
          await budgetEngine.syncUserIdentityToRedis(updatedUser);
        } catch (err) {
          const syncErr = err instanceof Error ? err.message : String(err);
          if (!userRedisFailed) {
            userRedisFailed = true;
            userRedisErr = syncErr;
          }
          logger?.warn?.(
            { userId: user.userId, err: syncErr },
            'Redis user identity sync failed during offboarding; enqueueing outbox retry',
          );
        }
        if (userRedisFailed) {
          await enqueueOutbox(
            'redis_revoke_user',
            user.userId,
            { deviceIds, ttlSeconds: 3600 },
            userRedisErr,
          );
        }

        for (const revokedSa of revokedServiceAccounts) {
          let saRedisFailed = budgetEngine.mode === 'redis' && !budgetEngine.redisConnected;
          let saRedisErr = saRedisFailed ? 'Redis is not connected' : '';
          try {
            await budgetEngine.revokeServiceAccountInRedis(revokedSa.saId, undefined, {
              throwOnError: true,
            });
          } catch (err) {
            saRedisFailed = true;
            saRedisErr = err instanceof Error ? err.message : String(err);
          }
          try {
            await budgetEngine.syncServiceAccountIdentityToRedis(revokedSa);
          } catch (err) {
            if (!saRedisFailed) {
              saRedisFailed = true;
              saRedisErr = err instanceof Error ? err.message : String(err);
            }
          }
          if (saRedisFailed) {
            await enqueueOutbox(
              'redis_revoke_service_account',
              revokedSa.saId,
              { ttlSeconds: 86_400 },
              saRedisErr,
            );
          }
        }
      }

      if (litellmClient) {
        for (const key of revokedKeys) {
          try {
            await litellmClient.deleteKey(key.litellmKeyHash);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            litellmDeleteErrors.push(`${key.keyId}: ${msg}`);
            logger?.warn?.(
              { userId: user.userId, keyId: key.keyId, err: msg },
              'Non-fatal LiteLLM /key/delete failure during offboarding; enqueueing outbox retry',
            );
            await enqueueOutbox(
              'litellm_delete_key',
              key.litellmKeyHash,
              { keyId: key.keyId, userId: user.userId },
              msg,
            );
          }
        }
        try {
          await litellmClient.invalidateGatewayCache({ reloadRouter: false });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger?.warn?.(
            { userId: user.userId, err: msg },
            'Non-fatal gateway cache invalidation failure during offboarding; enqueueing outbox retry',
          );
          await enqueueOutbox(
            'gateway_cache_invalidate',
            user.userId,
            { reloadRouter: false },
            msg,
          );
        }
      }

      result.outboxEnqueuedCount = outboxEnqueuedCount;
    },
  };

  if (!deferExternalSideEffects) {
    await result.flushExternalSideEffects();
  }

  return result;
}

export interface ReactivateUserLifecycleParams {
  repo: ControlPlaneRepository;
  budgetEngine?: BudgetEngine | null;
  user: User;
  statusSource?: UserStatusSource;
  nowIso?: string;
  extraUserPatch?: UpdateUserInput & { lastIdpSyncAt?: string };
}

export interface ReactivateUserLifecycleResult {
  user: User;
  reactivatedIdentitiesCount: number;
}

/**
 * Restores a suspended or offboarded user back to `active`:
 * 1. Clears `offboardedAt` / `offboardedReason` and sets `status = 'active'`.
 * 2. Re-activates any `disabled_in_idp` or `unlinked` rows in `user_identities`.
 * 3. Syncs updated identity to Redis and removes the `agy:revoked:user:<id>` tombstone.
 */
export async function reactivateUserLifecycle(
  params: ReactivateUserLifecycleParams,
): Promise<ReactivateUserLifecycleResult> {
  const { repo, budgetEngine, user, extraUserPatch } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();
  const statusSource: UserStatusSource = params.statusSource ?? 'idp';

  const saved = await repo.updateUser(user.userId, {
    ...(extraUserPatch ?? {}),
    status: 'active',
    statusSource,
    offboardedAt: null,
    offboardedReason: null,
  });
  const updatedUser: User = saved ?? {
    ...user,
    ...(extraUserPatch ?? {}),
    status: 'active',
    statusSource,
    offboardedAt: null,
    offboardedReason: null,
  };

  const identities = await repo.listUserIdentities(user.userId);
  let reactivatedIdentitiesCount = 0;
  for (const ui of identities) {
    if (ui.status === 'disabled_in_idp' || ui.status === 'unlinked') {
      await repo.updateUserIdentityStatus(ui.identityId, {
        status: 'active',
        lastSeenAt: nowIso,
      });
      reactivatedIdentitiesCount += 1;
    }
  }

  if (budgetEngine) {
    await budgetEngine.syncUserIdentityToRedis(updatedUser);
    await budgetEngine.restoreUserInRedis(updatedUser.userId);
  }

  return {
    user: updatedUser,
    reactivatedIdentitiesCount,
  };
}
