import type { IdpConfig, IdpProvider, IdpSourceConfig, User } from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import type { DetailedIdpSyncResult } from './idpAdapter.js';
import { extractOktaBaseUrl } from './idpDirectorySync.js';

const DEFAULT_SYNC_INTERVAL_MINUTES = 15;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
export const IDP_AUTO_SYNC_LOCK_JOB = 'idp_auto_sync';
export const IDP_AUTO_SYNC_LOCK_TTL_SECONDS = 600;
export const IDP_SYNC_JOB_LOCK_TTL_SECONDS = 600;
export const MAX_UNSYNCED_DEVICE_AGE_DAYS = 30;

export interface DirectorySyncableProviderContext {
  oidcIssuerUrl?: string | null;
  clientSecretRef?: string | null;
  directoryApiMode?: string | null;
}

/**
 * Returns true for IdP providers with automated directory sync support:
 * Google Cloud Identity, Microsoft Entra ID, and Okta (`generic_oidc` with Okta issuer + API credentials).
 */
export function isDirectorySyncableProvider(
  provider: IdpProvider,
  context?: DirectorySyncableProviderContext,
): boolean {
  if (provider === 'gcp_cloud_identity' || provider === 'entra_id') {
    return true;
  }
  if (provider === 'generic_oidc' && context) {
    const hasOktaBase =
      extractOktaBaseUrl(context.oidcIssuerUrl, context.directoryApiMode) !== null;
    const hasOktaCredentials = Boolean(
      context.clientSecretRef?.trim() || process.env.OKTA_API_TOKEN?.trim(),
    );
    return hasOktaBase && hasOktaCredentials;
  }
  return false;
}

export type AutoOffboardSourceLike = Pick<
  IdpSourceConfig,
  'sourceId' | 'provider' | 'enabled' | 'autoOffboardEnabled'
> &
  Partial<
    Pick<
      IdpSourceConfig,
      'isPrimary' | 'oidcIssuerUrl' | 'clientSecretRef' | 'scimEnabled' | 'scimTokenConfigured'
    >
  > & {
    directoryApiMode?: string | null;
  };

function sourceSupportsAutoOffboarding(source: AutoOffboardSourceLike): boolean {
  if (!source.enabled) {
    return false;
  }
  if (source.scimEnabled === true && source.scimTokenConfigured === true) {
    return true;
  }
  if (!source.autoOffboardEnabled) {
    return false;
  }
  return isDirectorySyncableProvider(source.provider, {
    oidcIssuerUrl: source.oidcIssuerUrl,
    clientSecretRef: source.clientSecretRef,
    directoryApiMode: source.directoryApiMode,
  });
}

/**
 * Returns true only when automated offboarding is active for the given user (or primary
 * provider when `user` is omitted):
 * - Google Cloud Identity / Workspace with directory-sync offboarding enabled,
 * - Microsoft Entra ID with directory-sync offboarding enabled,
 * - Okta (`generic_oidc` with Okta issuer and an API token ref or `OKTA_API_TOKEN`) with
 *   directory-sync offboarding enabled, or
 * - SCIM 2.0 enabled with a configured bearer token for that source.
 *
 * Returns false for SAML, Ping, Keycloak, Auth0 without SCIM, Okta without an API token,
 * disabled sources, local/self-serve accounts, or sources with `autoOffboardEnabled === false`
 * (unless SCIM is enabled and configured).
 */
export function providerSupportsAutoOffboarding(
  idpConfig: IdpConfig | null | undefined,
  sources?: readonly AutoOffboardSourceLike[] | null,
  user?: Pick<User, 'idpProvider' | 'authoritativeSourceId'> | null,
): boolean {
  const sourceList = sources ?? [];
  if (sourceList.length > 0) {
    if (user) {
      const authSourceId = user.authoritativeSourceId?.trim();
      if (authSourceId) {
        const direct = sourceList.find((s) => s.sourceId === authSourceId);
        // Fail closed when a user's authoritative source was deleted or cannot be resolved.
        return direct ? sourceSupportsAutoOffboarding(direct) : false;
      }
      const matchingByProvider = sourceList.filter(
        (s) => s.enabled && s.provider === user.idpProvider,
      );
      if (matchingByProvider.length === 0) {
        return false;
      }
      // Require every enabled source of that provider to support auto-offboarding when the
      // user has no authoritativeSourceId, so an unsynced secondary source cannot be exempted.
      return matchingByProvider.every(sourceSupportsAutoOffboarding);
    }
    const primaryEnabled =
      sourceList.find((s) => s.isPrimary && s.enabled) ??
      sourceList.find((s) => s.enabled) ??
      null;
    return primaryEnabled ? sourceSupportsAutoOffboarding(primaryEnabled) : false;
  }

  if (!idpConfig) {
    return false;
  }
  if (user?.idpProvider && user.idpProvider !== idpConfig.activeProvider) {
    return false;
  }
  if (!idpConfig.autoOffboardEnabled) {
    return false;
  }
  return isDirectorySyncableProvider(idpConfig.activeProvider, {
    oidcIssuerUrl: idpConfig.oidcIssuerUrl,
  });
}

function clampSyncIntervalMinutes(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_SYNC_INTERVAL_MINUTES;
  }
  return Math.max(1, Math.min(1440, Math.round(raw)));
}

function isTimestampDue(
  lastSyncAt: string | null | undefined,
  intervalMinutes: number,
  nowMs: number,
): boolean {
  if (!lastSyncAt) {
    return true;
  }
  const lastMs = Date.parse(lastSyncAt);
  if (!Number.isFinite(lastMs)) {
    return true;
  }
  return nowMs - lastMs >= intervalMinutes * 60_000;
}

export interface ScheduledIdpSyncTickOptions {
  force?: boolean;
  nowMs?: number;
}

/**
 * Executes one scheduled IdP directory reconciliation tick if an enabled external
 * directory-capable IdP (`gcp_cloud_identity`, `entra_id`, or Okta `generic_oidc`) is configured
 * and `syncIntervalMinutes` has elapsed since its last sync (or `options.force === true`).
 */
export async function runScheduledIdpSyncTick(
  services: AppServices,
  options: ScheduledIdpSyncTickOptions = {},
): Promise<DetailedIdpSyncResult | null> {
  const force = options.force === true;
  const nowMs = options.nowMs ?? Date.now();

  const [idpConfig, idpSources] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
  ]);

  let isDue = false;
  if (idpSources.length > 0) {
    const syncableSources = idpSources.filter(
      (s) =>
        s.enabled &&
        isDirectorySyncableProvider(s.provider, {
          oidcIssuerUrl: s.oidcIssuerUrl,
          clientSecretRef: s.clientSecretRef,
        }),
    );
    if (syncableSources.length === 0) {
      return null;
    }
    if (force) {
      isDue = true;
    } else {
      isDue = syncableSources.some((s) => {
        const intervalMin = clampSyncIntervalMinutes(
          s.syncIntervalMinutes ?? idpConfig.syncIntervalMinutes,
        );
        const effectiveLastSync = s.lastSyncAt ?? (s.isPrimary ? idpConfig.lastSyncAt : null);
        return isTimestampDue(effectiveLastSync, intervalMin, nowMs);
      });
    }
  } else {
    if (
      !isDirectorySyncableProvider(idpConfig.activeProvider, {
        oidcIssuerUrl: idpConfig.oidcIssuerUrl,
      })
    ) {
      return null;
    }
    const intervalMin = clampSyncIntervalMinutes(idpConfig.syncIntervalMinutes);
    isDue = force || isTimestampDue(idpConfig.lastSyncAt, intervalMin, nowMs);
  }

  if (!isDue) {
    return null;
  }

  const lock = await services.budgetEngine.acquireDistributedLock(
    IDP_AUTO_SYNC_LOCK_JOB,
    IDP_AUTO_SYNC_LOCK_TTL_SECONDS,
    { failClosed: true },
  );
  if (!lock.acquired) {
    return null;
  }

  let result: DetailedIdpSyncResult;
  try {
    result = await services.idpAdapter.runDirectorySync(
      services.repo,
      services.litellmClient,
      services.budgetEngine,
      services.config,
      services.idpDirectorySync,
      { syncAllSources: true, lockAlreadyHeld: true },
    );
  } finally {
    await services.budgetEngine.releaseDistributedLock(IDP_AUTO_SYNC_LOCK_JOB, lock.token);
  }

  if (result.usersCreated > 0 || result.usersOffboarded > 0 || result.keysRevoked > 0) {
    try {
      await services.repo.recordAdminAuditEvent({
        actorEmail: 'idp-auto-sync-scheduler@system',
        actorRole: 'org_admin',
        action: 'idp.auto_sync_completed',
        targetType: 'idp',
        targetId: result.provider,
        summary: `Scheduled IdP sync (${result.syncMode}): created=${result.usersCreated}, updated=${result.usersUpdated}, offboarded=${result.usersOffboarded}, keysRevoked=${result.keysRevoked}`,
        beforeJson: null,
        afterJson: JSON.stringify({
          provider: result.provider,
          syncMode: result.syncMode,
          syncedAt: result.syncedAt,
          groupsDiscovered: result.groupsDiscovered,
          usersChecked: result.usersChecked,
          usersCreated: result.usersCreated,
          usersUpdated: result.usersUpdated,
          usersOffboarded: result.usersOffboarded,
          keysRevoked: result.keysRevoked,
          offboardSkippedReason: result.offboardSkippedReason ?? null,
        }),
      });
    } catch (err) {
      console.warn(
        '[IdpAutoSyncScheduler] Non-fatal audit write error:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return result;
}

export interface StartIdpAutoSyncSchedulerOptions {
  pollIntervalMs?: number;
}

/**
 * Starts the non-overlapping in-process background IdP directory auto-sync scheduler.
 * Automatically disabled in test environments (`nodeEnv === 'test'`) or when
 * `DISABLE_IN_PROCESS_IDP_SYNC=true`.
 */
export function startIdpAutoSyncScheduler(
  services: AppServices,
  options: StartIdpAutoSyncSchedulerOptions = {},
): { stop: () => void } {
  if (
    services.config.nodeEnv === 'test' ||
    process.env.DISABLE_IN_PROCESS_IDP_SYNC === 'true'
  ) {
    return { stop: () => {} };
  }

  const pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  let inFlight = false;
  let stopped = false;

  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = true;
    void runScheduledIdpSyncTick(services)
      .catch((err) => {
        console.error(
          '[IdpAutoSyncScheduler] Scheduled IdP directory sync tick failed:',
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        inFlight = false;
      });
  }, pollIntervalMs);

  timer.unref();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
