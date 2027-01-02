import fs from 'node:fs';
import {
  BootstrapConfigSchema,
  DEFAULT_1P_MODEL_CATALOG,
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_MODEL_CATALOG,
  DEPRECATED_LEGACY_MODEL_IDS,
  type BootstrapConfig,
  type IdpProvider,
  type ModelCatalogEntry,
  type UserRole,
} from '@agy/shared';
import { DEFAULT_GEMINI_CACHE_WRITE_PRICING } from '@agy/shared/pricing';
import { isLocalAuthMode, isStandaloneIdpProvider, type AppConfig } from '../config.js';
import { hashPasswordAsync } from '../services/sessionAuth.js';
import type { ControlPlaneRepository } from './repository.js';

export const DEFAULT_STARTER_BOOTSTRAP_CONFIG: BootstrapConfig = {
  organization: {
    orgId: 'org-enterprise',
    name: 'Enterprise AI Platform',
    costCenter: 'CC-AI-PLATFORM',
    monthlyUsdLimit: 5000,
  },
  businessUnits: [
    {
      buId: 'bu-engineering',
      name: 'Engineering',
      costCenter: 'CC-ENG',
      monthlyUsdLimit: 3500,
      teams: [
        {
          teamId: 'team-platform',
          name: 'Platform Engineering',
          managerEmail: 'admin@example.com',
          monthlyUsdLimit: 1500,
        },
        {
          teamId: 'team-product',
          name: 'Product Engineering',
          managerEmail: 'admin@example.com',
          monthlyUsdLimit: 1500,
        },
      ],
    },
    {
      buId: 'bu-pilot',
      name: 'AI Pilot',
      costCenter: 'CC-PILOT',
      monthlyUsdLimit: 1500,
      teams: [
        {
          teamId: 'team-early-adopters',
          name: 'Early Adopters',
          managerEmail: 'admin@example.com',
          monthlyUsdLimit: 1000,
        },
      ],
    },
  ],
  defaultUserPolicy: {
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    dailyUsdLimit: 25,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
  },
  idp: {
    gcpDomain: '',
    gcpCustomerId: '',
    gcpClientId: '',
    entraTenantId: '',
    entraClientId: '',
    entraIssuerUrl: '',
    oidcIssuerUrl: '',
    oidcClientId: '',
    oidcGroupsClaim: 'groups',
    unmappedUserPolicy: 'deny',
    defaultTeamId: 'team-early-adopters',
    allowLocalSelfRegistration: false,
    autoOffboardEnabled: true,
  },
  roleMappings: [],
  initialAdmins: [],
};

function deriveDisplayName(email: string): string {
  const local = email.split('@')[0] ?? 'Admin';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

/**
 * Loads and validates the declarative Day-1 starter configuration from
 * `BOOTSTRAP_CONFIG_JSON`, `BOOTSTRAP_CONFIG_PATH`, or the built-in neutral default.
 */
export function loadStarterBootstrapConfig(config: AppConfig): BootstrapConfig {
  if (config.bootstrapConfigJson) {
    const parsed = JSON.parse(config.bootstrapConfigJson) as unknown;
    return BootstrapConfigSchema.parse(parsed);
  }
  if (config.bootstrapConfigPath && fs.existsSync(config.bootstrapConfigPath)) {
    const raw = fs.readFileSync(config.bootstrapConfigPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return BootstrapConfigSchema.parse(parsed);
  }
  return BootstrapConfigSchema.parse(DEFAULT_STARTER_BOOTSTRAP_CONFIG);
}

export interface BootstrapProductionResult {
  seededHierarchy: boolean;
  modelsEnsured: number;
  modelsPruned: number;
  modelsRefreshed: number;
  policiesMigrated: number;
  roleMappingsSeeded: number;
  adminEmailsEnsured: string[];
  onboardingCompleted: boolean;
}

const LEGACY_DOWNGRADE_TARGETS = new Set([
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
]);

const PLACEHOLDER_IDP_GROUP_PATTERNS = [
  'company.example',
  '00000000-0000-0000-0000-000000000000',
] as const;

function isPlaceholderIdpGroupId(groupId: string): boolean {
  const normalized = groupId.trim().toLowerCase();
  return PLACEHOLDER_IDP_GROUP_PATTERNS.some((pattern) => normalized.includes(pattern));
}

function needsCanonicalCatalogRefresh(
  existing: ModelCatalogEntry,
  canonical: ModelCatalogEntry,
): boolean {
  if (
    existing.downgradeTargetModelId &&
    LEGACY_DOWNGRADE_TARGETS.has(existing.downgradeTargetModelId)
  ) {
    return true;
  }
  // Refresh known pre-December-2026 baseline rows when unchanged from legacy rates
  if (
    canonical.modelId === 'claude-sonnet-5-5' &&
    existing.inputUsdPer1m === 3.0 &&
    existing.outputUsdPer1m === 15.0
  ) {
    return true;
  }
  if (
    canonical.modelId === 'claude-opus-5-5' &&
    existing.inputUsdPer1m === 15.0 &&
    existing.outputUsdPer1m === 75.0
  ) {
    return true;
  }
  if (
    canonical.modelId === 'gemini-4-argon' &&
    existing.longContextThreshold === 200_000 &&
    existing.longContextMultiplier === 2.0
  ) {
    return true;
  }
  return false;
}

/**
 * Idempotent Day-1 production bootstrapper.
 * Guarantees ZERO fake users, ZERO fake spend, ZERO fake FinOps/SOC rows,
 * ZERO fake alerts, and ZERO fake top-ups.
 */
export async function bootstrapProductionData(
  repo: ControlPlaneRepository,
  config: AppConfig,
): Promise<BootstrapProductionResult> {
  return repo.withBootstrapLock(() =>
    repo.withTransaction(async () => {
      const starter = loadStarterBootstrapConfig(config);
      const explicitBootstrapEmail = config.bootstrapAdminEmail.trim().toLowerCase();
      const hasConfiguredAdmin =
        Boolean(explicitBootstrapEmail) || starter.initialAdmins.length > 0;
      const defaultLocalAdminEmail =
        !hasConfiguredAdmin && isLocalAuthMode(config.authMode) ? 'admin@local.dev' : '';
      const effectiveBootstrapAdminEmail = explicitBootstrapEmail || defaultLocalAdminEmail;
      const effectiveBootstrapAdminPassword =
        config.bootstrapAdminPassword.trim() ||
        (isLocalAuthMode(config.authMode) && config.nodeEnv !== 'production'
          ? 'local-admin-password-change-me'
          : '');
      const primaryAdminEmail =
        effectiveBootstrapAdminEmail || starter.initialAdmins[0]?.email || '';

      // 1a. Automatically prune deprecated legacy model IDs (preserving any custom admin-created models)
      let modelsPruned = 0;
      for (const legacyModelId of DEPRECATED_LEGACY_MODEL_IDS) {
        const deleted = await repo.deleteModel(legacyModelId);
        if (deleted) {
          modelsPruned += 1;
        }
      }

      // 1b. Seed ONLY the 5 active 1P Google Gemini models on Day-0 bootstrap (Option A:
      //     zero pre-seeded disabled 3P draft rows; 3P MaaS models are discovered dynamically at runtime
      //     from Vertex AI Model Garden and activated on demand).
      //     For any pre-existing canonical rows already present from earlier deployments, refresh
      //     stale pre-Dec-2026 baseline rates / legacy downgrade targets without creating missing 3P drafts.
      let modelsEnsured = 0;
      let modelsRefreshed = 0;
      const seed1pIds = new Set(DEFAULT_1P_MODEL_CATALOG.map((m) => m.modelId));
      for (const model of DEFAULT_MODEL_CATALOG) {
        const existing = await repo.getModel(model.modelId);
        const isVerified1p = seed1pIds.has(model.modelId);
        if (!existing) {
          if (!isVerified1p) {
            continue;
          }
          await repo.createModel({
            modelId: model.modelId,
            displayName: model.displayName,
            provider: model.provider,
            publisherId: 'google',
            tier: model.tier,
            enabled: true,
            lifecycleStatus: 'active',
            deploymentBackend: 'vertex_model_garden_maas',
            wireProtocol: 'genai',
            upstreamModelId: `vertex_ai/${model.modelId}`,
            vertexLocation: 'global',
            inputUsdPer1m: model.inputUsdPer1m,
            outputUsdPer1m: model.outputUsdPer1m,
            cachedInputUsdPer1m: model.cachedInputUsdPer1m,
            cacheWriteUsdPer1m: model.cacheWriteUsdPer1m ?? null,
            cacheWriteEffectiveAt: model.cacheWriteEffectiveAt ?? null,
            thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
            longContextThreshold: model.longContextThreshold,
            longContextMultiplier: model.longContextMultiplier,
            downgradeTargetModelId: model.downgradeTargetModelId,
          });
          modelsEnsured += 1;
        } else {
          const isUnverifiedDisabled3pTemplate =
            !isVerified1p &&
            !existing.enabled &&
            (existing.lifecycleStatus ?? 'active') === 'active' &&
            !existing.litellmModelId &&
            !existing.lastLiveTestAt;
          const needsRefresh = needsCanonicalCatalogRefresh(existing, model);
          const defaultCacheWrite = DEFAULT_GEMINI_CACHE_WRITE_PRICING[model.modelId];
          const needsCacheWriteBackfill = Boolean(
            defaultCacheWrite &&
              existing.cacheWriteUsdPer1m == null &&
              existing.cacheWriteEffectiveAt == null,
          );
          if (needsRefresh || isUnverifiedDisabled3pTemplate || needsCacheWriteBackfill) {
            await repo.updateModel(model.modelId, {
              ...(needsRefresh
                ? {
                    displayName: model.displayName,
                    provider: model.provider,
                    tier: model.tier,
                    inputUsdPer1m: model.inputUsdPer1m,
                    outputUsdPer1m: model.outputUsdPer1m,
                    cachedInputUsdPer1m: model.cachedInputUsdPer1m,
                    thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
                    longContextThreshold: model.longContextThreshold,
                    longContextMultiplier: model.longContextMultiplier,
                    downgradeTargetModelId: model.downgradeTargetModelId,
                  }
                : {}),
              ...(needsCacheWriteBackfill && defaultCacheWrite
                ? {
                    cacheWriteUsdPer1m: defaultCacheWrite.cacheWriteUsdPer1m,
                    cacheWriteEffectiveAt: defaultCacheWrite.cacheWriteEffectiveAt,
                  }
                : {}),
              ...(isUnverifiedDisabled3pTemplate ? { lifecycleStatus: 'draft' as const } : {}),
            });
            modelsRefreshed += 1;
          }
        }
      }

      // 1c. Migrate any existing budget_policies whose downgradeMap still targets legacy Flash models
      let policiesMigrated = 0;
      const existingPolicies = await repo.listBudgetPolicies();
      for (const policy of existingPolicies) {
        let changed = false;
        const migratedEntries: Record<string, string> = {};
        for (const [src, dst] of Object.entries(policy.downgradeMap)) {
          if (LEGACY_DOWNGRADE_TARGETS.has(dst)) {
            migratedEntries[src] = 'gemini-4-hydrogen';
            changed = true;
          } else {
            migratedEntries[src] = dst;
          }
        }
        if (changed) {
          const mergedMap: Record<string, string> = {
            ...DEFAULT_DOWNGRADE_MAP,
            ...migratedEntries,
          };
          for (const legacySrc of DEPRECATED_LEGACY_MODEL_IDS) {
            delete mergedMap[legacySrc];
          }
          await repo.upsertBudgetPolicy(policy.scopeType, policy.scopeId, {
            monthlyUsdLimit: policy.monthlyUsdLimit,
            dailyUsdLimit: policy.dailyUsdLimit,
            alertPct1: policy.alertPct1,
            alertPct2: policy.alertPct2,
            downgradePct: policy.downgradePct,
            hardStopPct: policy.hardStopPct,
            downgradeMap: mergedMap,
            tempTopupUsd: policy.tempTopupUsd,
            tempTopupExpiresAt: policy.tempTopupExpiresAt,
            resetTimezone: policy.resetTimezone,
            updatedBy: 'system-bootstrap-migration',
          });
          policiesMigrated += 1;
        }
      }

      // 2. Ensure clean ops_settings (zero fake acme-enterprise.internal emails)
      //    and reconcile promptAuditRetentionDays with deployed BigQuery TTL on startup.
      if (!(await repo.hasOpsSettings())) {
        await repo.upsertOpsSettings({
          modelArmorMode: 'enforce_mask',
          modelArmorTemplateId: config.modelArmorTemplateId || 'agy-enterprise-sdp-template',
          failClosedOnRedisError: true,
          slackWebhookUrl: null,
          teamsWebhookUrl: null,
          alertEmailRecipients: primaryAdminEmail ? [primaryAdminEmail] : [],
          defaultResetTimezone: 'UTC',
          gatewayPublicHost: config.gatewayPublicHost,
          controlPlaneHost: config.controlPlaneHost,
          promptAuditRetentionDays: config.deployedPromptAuditRetentionDays,
          autoDowngradeEnabled: true,
          allowPhase1StaticKeys: config.allowPhase1StaticKeysDefault,
          distIdeExtensionEnabled: true,
          distDesktopInstallerEnabled: false,
          distBrowserWorkspaceEnabled: false,
          distTerminalAgentEnabled: false,
          allowPipeToShellInstallers: false,
          claudeCodeEnabled: false,
          claudeCodeDefaultModelId: null,
          claudeCodeSmallTaskModelId: null,
          claudeCodeOpusModelId: null,
          claudeCodeSonnetModelId: null,
          claudeCodeDisableNonessentialTraffic: false,
          codexEnabled: false,
          codexDefaultModelId: null,
          codexReasoningEffort: null,
          primaryDistributionChannel: 'ide_extension',
          brokerRefreshTokenTtlDays: 14,
          bqBillingExportTable: config.bqBillingExportTable || null,
          updatedBy: 'system-bootstrap',
        });
      } else {
        const currentOps = await repo.getOpsSettings();
        const envExplicitRetention = Boolean(process.env.PROMPT_AUDIT_RETENTION_DAYS?.trim());
        const targetRetention = envExplicitRetention
          ? config.deployedPromptAuditRetentionDays
          : Math.min(currentOps.promptAuditRetentionDays, config.deployedPromptAuditRetentionDays);
        if (targetRetention !== currentOps.promptAuditRetentionDays) {
          await repo.upsertOpsSettings({
            promptAuditRetentionDays: targetRetention,
            updatedBy: 'system-bootstrap-retention-sync',
          });
        }
      }

      // 3. Ensure clean idp_config from starter.idp merged with env vars
      //    (zero fake Entra GUIDs or acme-fin.internal placeholders)
      const activeProvider: IdpProvider =
        starter.idp?.activeProvider ??
        (isLocalAuthMode(config.authMode) ? 'standalone_local' : config.idpProvider);
      const explicitClientId =
        config.oidcClientId &&
        config.oidcClientId !== 'agy-enterprise-control-plane' &&
        config.oidcClientId !== 'agy-gateway-oidc-client-id'
          ? config.oidcClientId
          : '';
      const primaryAdminDomain = primaryAdminEmail.includes('@')
        ? (primaryAdminEmail.split('@')[1]?.trim().toLowerCase() ?? '')
        : '';
      const inferredGcpDomain =
        activeProvider === 'gcp_cloud_identity' &&
        primaryAdminDomain &&
        primaryAdminDomain !== 'example.com' &&
        !primaryAdminDomain.endsWith('.gserviceaccount.com')
          ? primaryAdminDomain
          : '';
      if (!(await repo.hasIdpConfig())) {
        await repo.upsertIdpConfig({
          activeProvider,
          entraTenantId: starter.idp?.entraTenantId ?? '',
          entraClientId:
            (activeProvider === 'entra_id' ? explicitClientId : '') ||
            starter.idp?.entraClientId ||
            '',
          entraIssuerUrl:
            (activeProvider === 'entra_id' ? config.oidcIssuerUrl : '') ||
            starter.idp?.entraIssuerUrl ||
            '',
          gcpClientId:
            (activeProvider === 'gcp_cloud_identity' ? explicitClientId : '') ||
            starter.idp?.gcpClientId ||
            '',
          gcpDomain: config.oidcGcpDomain || starter.idp?.gcpDomain || inferredGcpDomain,
          gcpCustomerId:
            config.gcpDirectoryCustomerId || starter.idp?.gcpCustomerId || '',
          oidcIssuerUrl:
            (activeProvider === 'generic_oidc' ? config.oidcIssuerUrl : '') ||
            starter.idp?.oidcIssuerUrl ||
            '',
          oidcClientId:
            (activeProvider === 'generic_oidc' ? explicitClientId : '') ||
            starter.idp?.oidcClientId ||
            '',
          oidcGroupsClaim: starter.idp?.oidcGroupsClaim || 'groups',
          samlEntityId: starter.idp?.samlEntityId ?? null,
          samlSsoUrl: starter.idp?.samlSsoUrl ?? null,
          samlCertificatePem:
            starter.idp?.samlCertificatePem ?? starter.idp?.samlCertPem ?? null,
          samlMetadataUrl: starter.idp?.samlMetadataUrl ?? null,
          samlAllowIdpInitiated: starter.idp?.samlAllowIdpInitiated ?? false,
          unmappedUserPolicy: starter.idp?.unmappedUserPolicy ?? 'deny',
          roleManagementMode: 'platform_managed',
          defaultTeamId: starter.idp?.defaultTeamId ?? null,
          allowLocalSelfRegistration: starter.idp?.allowLocalSelfRegistration ?? false,
          bootstrapAdminRetired: false,
          localAuthEnabled: true,
          autoRedirectSso: false,
          requireAdminMfa: false,
          syncIntervalMinutes: 15,
          lastSyncAt: null,
          autoOffboardEnabled: starter.idp?.autoOffboardEnabled ?? true,
        });
      }

      // 4. If DB has no organizations, create starter Org -> BUs -> Teams & policies
      let seededHierarchy = false;
      const thresholds = {
        alertPct1: starter.defaultUserPolicy.alertPct1,
        alertPct2: starter.defaultUserPolicy.alertPct2,
        downgradePct: starter.defaultUserPolicy.downgradePct,
        hardStopPct: starter.defaultUserPolicy.hardStopPct,
      };

      const starterMonthlyUncapped = starter.defaultUserPolicy.monthlyUncapped !== false;

      if (await repo.isEmpty()) {
        await repo.createOrganization({
          orgId: starter.organization.orgId,
          name: starter.organization.name,
          costCenter: starter.organization.costCenter ?? null,
        });
        await repo.upsertBudgetPolicy('org', starter.organization.orgId, {
          monthlyUsdLimit: starter.organization.monthlyUsdLimit,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: starter.defaultUserPolicy.dailyUsdLimit ?? 25,
          defaultMemberMonthlyUsdLimit: starterMonthlyUncapped
            ? 0
            : starter.defaultUserPolicy.monthlyUsdLimit,
          defaultMemberMonthlyUncapped: starterMonthlyUncapped,
          ...thresholds,
          downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy: 'system-bootstrap',
        });

        for (const bu of starter.businessUnits) {
          const buAdminEmail =
            bu.buAdminEmail ?? (primaryAdminEmail ? primaryAdminEmail : null);
          await repo.createBusinessUnit({
            buId: bu.buId,
            orgId: starter.organization.orgId,
            name: bu.name,
            costCenter: bu.costCenter ?? null,
            buAdminEmail,
          });
          await repo.upsertBudgetPolicy('bu', bu.buId, {
            monthlyUsdLimit: bu.monthlyUsdLimit,
            dailyUsdLimit: null,
            ...thresholds,
            downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
            updatedBy: 'system-bootstrap',
          });

          for (const team of bu.teams) {
            const rawMgr = team.managerEmail?.trim() || '';
            const managerEmail =
              primaryAdminEmail && (!rawMgr || rawMgr.toLowerCase() === 'admin@example.com')
                ? primaryAdminEmail
                : rawMgr || 'admin@example.com';

            await repo.createTeam({
              teamId: team.teamId,
              orgId: starter.organization.orgId,
              buId: bu.buId,
              name: team.name,
              managerEmail,
            });
            await repo.upsertBudgetPolicy('team', team.teamId, {
              monthlyUsdLimit: team.monthlyUsdLimit,
              dailyUsdLimit: null,
              ...thresholds,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'system-bootstrap',
            });
          }
        }
        seededHierarchy = true;
      }

      // 5. Ensure configured initial admins + BOOTSTRAP_ADMIN_EMAIL exist as active org_admin users
      const adminSpecs = new Map<
        string,
        {
          email: string;
          displayName?: string;
          teamId?: string;
          role: UserRole;
          monthlyUsdLimit: number;
          monthlyUncapped: boolean;
          dailyUsdLimit: number | null;
        }
      >();

      for (const spec of starter.initialAdmins) {
        const email = spec.email.trim().toLowerCase();
        if (!email) continue;
        const adminUncapped =
          spec.monthlyUncapped !== undefined
            ? spec.monthlyUncapped
            : spec.monthlyUsdLimit !== undefined
              ? false
              : starterMonthlyUncapped;
        adminSpecs.set(email, {
          email,
          displayName: spec.displayName,
          teamId: spec.teamId,
          role: spec.role ?? 'org_admin',
          monthlyUsdLimit: adminUncapped
            ? 0
            : (spec.monthlyUsdLimit ?? starter.defaultUserPolicy.monthlyUsdLimit ?? 0),
          monthlyUncapped: adminUncapped,
          dailyUsdLimit:
            spec.dailyUsdLimit !== undefined
              ? spec.dailyUsdLimit
              : (starter.defaultUserPolicy.dailyUsdLimit ?? 25),
        });
      }

      if (effectiveBootstrapAdminEmail) {
        if (!adminSpecs.has(effectiveBootstrapAdminEmail)) {
          adminSpecs.set(effectiveBootstrapAdminEmail, {
            email: effectiveBootstrapAdminEmail,
            ...(effectiveBootstrapAdminEmail === 'admin@local.dev'
              ? { displayName: 'Platform Admin' }
              : {}),
            role: 'org_admin',
            monthlyUsdLimit: starterMonthlyUncapped
              ? 0
              : (starter.defaultUserPolicy.monthlyUsdLimit ?? 0),
            monthlyUncapped: starterMonthlyUncapped,
            dailyUsdLimit: starter.defaultUserPolicy.dailyUsdLimit ?? 25,
          });
        }
      }

      const allTeams = await repo.listTeams();
      const firstActiveTeam = allTeams.find((t) => t.active) ?? allTeams[0] ?? null;

      // 4b. Seed starter IdP group-to-role mappings ONLY when idp_group_mappings has 0 rows,
      //     and skip template placeholder groups containing `company.example` or nil GUIDs.
      let roleMappingsSeeded = 0;
      if (starter.roleMappings && starter.roleMappings.length > 0) {
        const existingMappings = await repo.listIdpGroupMappings();
        if (existingMappings.length === 0) {
          const seededKeys = new Set<string>();
          for (const rm of starter.roleMappings) {
            if (isPlaceholderIdpGroupId(rm.idpGroupId)) continue;
            const team = allTeams.find((t) => t.teamId === rm.teamId);
            if (!team) continue;
            const mappingProvider: IdpProvider = rm.idpProvider ?? activeProvider;
            const dedupKey = `${mappingProvider}:${rm.idpGroupId.toLowerCase()}`;
            if (seededKeys.has(dedupKey)) continue;
            await repo.createIdpGroupMapping({
              idpProvider: mappingProvider,
              idpGroupId: rm.idpGroupId,
              idpGroupName: rm.idpGroupName,
              orgId: team.orgId,
              buId: team.buId,
              teamId: team.teamId,
              assignedRole: rm.assignedRole ?? 'developer',
              priority: rm.priority ?? 100,
            });
            seededKeys.add(dedupKey);
            roleMappingsSeeded += 1;
          }
        }
      }

      const adminEmailsEnsured: string[] = [];
      const persistedIdpConfig = await repo.getIdpConfig();
      const bootstrapAdminRetired = Boolean(persistedIdpConfig.bootstrapAdminRetired);

      if (firstActiveTeam) {
        for (const admin of adminSpecs.values()) {
          const isExplicitBootstrapEmail =
            Boolean(effectiveBootstrapAdminEmail) &&
            admin.email === effectiveBootstrapAdminEmail;
          if (bootstrapAdminRetired && isExplicitBootstrapEmail) {
            // Never recreate, re-enable, or reset password for a retired bootstrap admin.
            continue;
          }

          const targetTeam =
            (admin.teamId ? allTeams.find((t) => t.teamId === admin.teamId && t.active) : null) ??
            firstActiveTeam;

          let user = await repo.getUserByEmail(admin.email);
          const isInitialBootstrapPasswordTarget =
            !bootstrapAdminRetired &&
            Boolean(effectiveBootstrapAdminPassword) &&
            (!effectiveBootstrapAdminEmail || isExplicitBootstrapEmail);
          const shouldForcePasswordChange =
            isInitialBootstrapPasswordTarget &&
            config.bootstrapForcePasswordChange === true &&
            Boolean(config.bootstrapAdminPassword.trim());

          const adminMatchesStarterDefault =
            admin.monthlyUncapped === starterMonthlyUncapped &&
            (admin.monthlyUncapped ||
              admin.monthlyUsdLimit === (starter.defaultUserPolicy.monthlyUsdLimit ?? 0)) &&
            (admin.dailyUsdLimit ?? null) === (starter.defaultUserPolicy.dailyUsdLimit ?? 25);
          const adminAllowanceSource = adminMatchesStarterDefault ? 'inherited' : 'custom';

          if (!user) {
            user = await repo.createUser({
              email: admin.email,
              displayName: admin.displayName || deriveDisplayName(admin.email),
              orgId: targetTeam.orgId,
              buId: targetTeam.buId,
              teamId: targetTeam.teamId,
              role: admin.role,
              status: 'active',
              idpProvider: activeProvider,
              idpSubject: `${activeProvider}:bootstrap:${admin.email}`,
              mustChangePassword: shouldForcePasswordChange,
            });
            await repo.upsertBudgetPolicy('user', user.userId, {
              monthlyUsdLimit: admin.monthlyUsdLimit,
              monthlyUncapped: admin.monthlyUncapped,
              dailyUsdLimit: admin.dailyUsdLimit,
              allowanceSource: adminAllowanceSource,
              ...thresholds,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'system-bootstrap',
            });
          } else if (user.status !== 'active') {
            // Preserve suspended/offboarded state on restart; never re-enable or attach a password.
            continue;
          } else if (!(await repo.getBudgetPolicy('user', user.userId))) {
            await repo.upsertBudgetPolicy('user', user.userId, {
              monthlyUsdLimit: admin.monthlyUsdLimit,
              monthlyUncapped: admin.monthlyUncapped,
              dailyUsdLimit: admin.dailyUsdLimit,
              allowanceSource: adminAllowanceSource,
              ...thresholds,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'system-bootstrap',
            });
          }

          const isLinkedExternalSsoUser =
            !isStandaloneIdpProvider(user.idpProvider) &&
            !user.idpSubject.includes(':bootstrap:');
          if (isInitialBootstrapPasswordTarget && !isLinkedExternalSsoUser) {
            const existingHash = await repo.getUserPasswordHashByEmail(admin.email);
            if (!existingHash) {
              await repo.setUserPasswordHash(
                user.userId,
                await hashPasswordAsync(effectiveBootstrapAdminPassword),
              );
              if (shouldForcePasswordChange && !user.mustChangePassword) {
                await repo.setUserMustChangePassword(user.userId, true);
              }
            }
          }

          adminEmailsEnsured.push(admin.email);
        }
      }

      // 6. Initialize onboarding_state row if absent (completed: false unless BOOTSTRAP_SKIP_WIZARD=true)
      let onboardingState = await repo.getOnboardingState();
      const hasOnboardingRow = await repo.hasOnboardingState();
      if (!hasOnboardingRow) {
        const skipWizard = config.bootstrapSkipWizard === true;
        const nowIso = new Date().toISOString();
        onboardingState = await repo.upsertOnboardingState({
          completed: skipWizard,
          currentStep: skipWizard ? 4 : 1,
          stepsCompleted: skipWizard ? { '1': true, '2': true, '3': true, '4': true } : {},
          completedBy: skipWizard ? primaryAdminEmail || 'system-bootstrap' : null,
          completedAt: skipWizard ? nowIso : null,
        });
      } else if (config.bootstrapSkipWizard === true && !onboardingState.completed) {
        const nowIso = new Date().toISOString();
        onboardingState = await repo.upsertOnboardingState({
          completed: true,
          currentStep: 4,
          stepsCompleted: {
            ...onboardingState.stepsCompleted,
            '1': true,
            '2': true,
            '3': true,
            '4': true,
          },
          completedBy: primaryAdminEmail || 'system-bootstrap',
          completedAt: nowIso,
        });
      }

      return {
        seededHierarchy,
        modelsEnsured,
        modelsPruned,
        modelsRefreshed,
        policiesMigrated,
        roleMappingsSeeded,
        adminEmailsEnsured,
        onboardingCompleted: onboardingState.completed,
      };
    }),
  );
}
