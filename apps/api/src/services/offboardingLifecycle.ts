import type { UpdateUserInput, User, UserStatusSource } from '@agy/shared';
import type { ControlPlaneRepository } from '../db/repository.js';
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
  litellmDeleteErrors: string[];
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
    logger,
  } = params;

  const nowIso = params.nowIso ?? new Date().toISOString();
  const cleanReason = reason.trim() || (targetStatus === 'offboarded' ? 'user_offboarded' : 'user_suspended');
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

  const [
    revokedDevices,
    revokedKeys,
    revokedAdminTokensCount,
    canceledTopupRequestsCount,
    invalidated,
  ] = await Promise.all([
    repo.revokeAllDevicesForUser(user.userId, cleanReason, nowIso),
    repo.revokeAllUserKeys(user.userId, cleanReason, nowIso),
    repo.revokeAllAdminApiTokensForUser(user.userId),
    repo.cancelPendingTopUpRequestsForUser(user.userId, cleanReason),
    repo.invalidatePendingEnrollmentsForUser(user.userId),
  ]);

  if (budgetEngine) {
    await budgetEngine.revokeUserInRedis(
      user.userId,
      revokedDevices.map((d) => d.deviceId),
    );
    if (!skipUserUpdate) {
      await budgetEngine.syncUserIdentityToRedis(updatedUser);
    }
  }

  const litellmDeleteErrors: string[] = [];
  if (litellmClient) {
    for (const key of revokedKeys) {
      try {
        await litellmClient.deleteKey(key.litellmKeyHash);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        litellmDeleteErrors.push(`${key.keyId}: ${msg}`);
        logger?.warn?.(
          { userId: user.userId, keyId: key.keyId, err: msg },
          'Non-fatal LiteLLM /key/delete failure during offboarding (DB & Redis revocation already enforced)',
        );
      }
    }
  }

  return {
    user: updatedUser,
    offboardedAt: updatedUser.offboardedAt ?? nextOffboardedAt,
    revokedAt: nowIso,
    revokedKeysCount: revokedKeys.length,
    revokedDevicesCount: revokedDevices.length,
    revokedAdminTokensCount,
    canceledTopupRequestsCount,
    enrollmentsInvalidated: invalidated.enrollmentsInvalidated,
    ssoCodesInvalidated: invalidated.ssoCodesInvalidated,
    litellmDeleteErrors,
  };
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
