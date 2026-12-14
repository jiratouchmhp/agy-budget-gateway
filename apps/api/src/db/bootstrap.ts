import fs from 'node:fs';
import {
  BootstrapConfigSchema,
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_MODEL_CATALOG,
  type BootstrapConfig,
  type IdpProvider,
} from '@agy/shared';
import { isLocalAuthMode, type AppConfig } from '../config.js';
import { hashPassword } from '../services/sessionAuth.js';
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
    monthlyUsdLimit: 100,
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
  roleMappingsSeeded: number;
  adminEmailsEnsured: string[];
  onboardingCompleted: boolean;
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
      const primaryAdminEmail =
        config.bootstrapAdminEmail || starter.initialAdmins[0]?.email || '';

      // 1. Always ensure live 6-model Vertex AI catalog (3P models disabled by default until enabled)
      let modelsEnsured = 0;
      for (const model of DEFAULT_MODEL_CATALOG) {
        const existing = await repo.getModel(model.modelId);
        if (!existing) {
          await repo.createModel({
            modelId: model.modelId,
            displayName: model.displayName,
            provider: model.provider,
            tier: model.tier,
            enabled: model.provider === 'google',
            inputUsdPer1m: model.inputUsdPer1m,
            outputUsdPer1m: model.outputUsdPer1m,
            cachedInputUsdPer1m: model.cachedInputUsdPer1m,
            thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
            longContextThreshold: model.longContextThreshold,
            longContextMultiplier: model.longContextMultiplier,
            downgradeTargetModelId: model.downgradeTargetModelId,
          });
          modelsEnsured += 1;
        }
      }

      // 2. Ensure clean ops_settings (zero fake acme-enterprise.internal emails)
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
          promptAuditRetentionDays: 90,
          autoDowngradeEnabled: true,
          bqBillingExportTable: config.bqBillingExportTable || null,
          updatedBy: 'system-bootstrap',
        });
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
          unmappedUserPolicy: starter.idp?.unmappedUserPolicy ?? 'deny',
          defaultTeamId: starter.idp?.defaultTeamId ?? null,
          allowLocalSelfRegistration: starter.idp?.allowLocalSelfRegistration ?? false,
          bootstrapAdminRetired: false,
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

      if (await repo.isEmpty()) {
        await repo.createOrganization({
          orgId: starter.organization.orgId,
          name: starter.organization.name,
          costCenter: starter.organization.costCenter ?? null,
        });
        await repo.upsertBudgetPolicy('org', starter.organization.orgId, {
          monthlyUsdLimit: starter.organization.monthlyUsdLimit,
          dailyUsdLimit: null,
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
          role: 'developer' | 'team_manager' | 'bu_admin' | 'org_admin' | 'finops_viewer';
          monthlyUsdLimit: number;
          dailyUsdLimit: number | null;
        }
      >();

      for (const spec of starter.initialAdmins) {
        const email = spec.email.trim().toLowerCase();
        if (!email) continue;
        adminSpecs.set(email, {
          email,
          displayName: spec.displayName,
          teamId: spec.teamId,
          role: spec.role ?? 'org_admin',
          monthlyUsdLimit: spec.monthlyUsdLimit ?? 200,
          dailyUsdLimit:
            spec.dailyUsdLimit !== undefined
              ? spec.dailyUsdLimit
              : (starter.defaultUserPolicy.dailyUsdLimit ?? 25),
        });
      }

      if (config.bootstrapAdminEmail) {
        const envAdminEmail = config.bootstrapAdminEmail.trim().toLowerCase();
        if (!adminSpecs.has(envAdminEmail)) {
          adminSpecs.set(envAdminEmail, {
            email: envAdminEmail,
            role: 'org_admin',
            monthlyUsdLimit: 200,
            dailyUsdLimit: starter.defaultUserPolicy.dailyUsdLimit ?? 25,
          });
        }
      }

      const allTeams = await repo.listTeams();
      const firstActiveTeam = allTeams.find((t) => t.active) ?? allTeams[0] ?? null;

      // 4b. Idempotently seed starter IdP group-to-role mappings from starter.roleMappings
      let roleMappingsSeeded = 0;
      if (starter.roleMappings && starter.roleMappings.length > 0) {
        const existingMappings = await repo.listIdpGroupMappings();
        const existingKeys = new Set(
          existingMappings.map((m) => `${m.idpProvider}:${m.idpGroupId.toLowerCase()}`),
        );
        for (const rm of starter.roleMappings) {
          const team = allTeams.find((t) => t.teamId === rm.teamId);
          if (!team) continue;
          const mappingProvider: IdpProvider = rm.idpProvider ?? activeProvider;
          const dedupKey = `${mappingProvider}:${rm.idpGroupId.toLowerCase()}`;
          if (existingKeys.has(dedupKey)) continue;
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
          existingKeys.add(dedupKey);
          roleMappingsSeeded += 1;
        }
      }

      const adminEmailsEnsured: string[] = [];

      if (firstActiveTeam) {
        for (const admin of adminSpecs.values()) {
          const targetTeam =
            (admin.teamId ? allTeams.find((t) => t.teamId === admin.teamId && t.active) : null) ??
            firstActiveTeam;

          let user = await repo.getUserByEmail(admin.email);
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
            });
            await repo.upsertBudgetPolicy('user', user.userId, {
              monthlyUsdLimit: admin.monthlyUsdLimit,
              dailyUsdLimit: admin.dailyUsdLimit,
              ...thresholds,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'system-bootstrap',
            });
          } else if (!(await repo.getBudgetPolicy('user', user.userId))) {
            await repo.upsertBudgetPolicy('user', user.userId, {
              monthlyUsdLimit: admin.monthlyUsdLimit,
              dailyUsdLimit: admin.dailyUsdLimit,
              ...thresholds,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: 'system-bootstrap',
            });
          }

          if (
            config.bootstrapAdminPassword &&
            (!config.bootstrapAdminEmail || admin.email === config.bootstrapAdminEmail)
          ) {
            const existingHash = await repo.getUserPasswordHashByEmail(admin.email);
            if (!existingHash) {
              await repo.setUserPasswordHash(
                user.userId,
                hashPassword(config.bootstrapAdminPassword),
              );
            }
          }

          adminEmailsEnsured.push(admin.email);
        }
      }

      // 6. Initialize onboarding_state row if absent (completed: false in bootstrap mode)
      let onboardingState = await repo.getOnboardingState();
      if (!(await repo.hasOnboardingState())) {
        onboardingState = await repo.upsertOnboardingState({
          completed: false,
          currentStep: 1,
          stepsCompleted: {},
          completedBy: null,
          completedAt: null,
        });
      }

      return {
        seededHierarchy,
        modelsEnsured,
        roleMappingsSeeded,
        adminEmailsEnsured,
        onboardingCompleted: onboardingState.completed,
      };
    }),
  );
}
