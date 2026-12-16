import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_DOWNGRADE_MAP,
  DeploymentProfileSchema,
  OnboardingCompleteInputSchema,
  OnboardingSaveBillingInputSchema,
  OnboardingSaveIdpInputSchema,
  OnboardingSaveRoleMappingsInputSchema,
  OnboardingSaveUsersInputSchema,
  OnboardingTestBillingInputSchema,
  OnboardingTestIdpInputSchema,
  TenantConfigImportInputSchema,
  isSafeHttpsIssuerUrl,
  type BudgetPolicy,
  type IdpConfig,
  type OnboardingHierarchySummary,
  type OnboardingStatusResponse,
  type OnboardingTestBillingResponse,
  type OnboardingTestIdpResponse,
  type OpsSettings,
  type RolePermissionEntry,
  type Team,
  type TenantConfigExport,
  type TenantConfigImportResult,
  type User,
} from '@agy/shared';
import { isExternalIdpProvider, isStandaloneIdpProvider } from '../config.js';
import { hashPassword } from '../services/sessionAuth.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';
import { buildOpsCapabilities } from './models.js';

const OnboardingSaveIdpExtendedSchema = OnboardingSaveIdpInputSchema.extend({
  deploymentProfile: DeploymentProfileSchema.optional(),
});

const OnboardingCompleteExtendedSchema = OnboardingCompleteInputSchema.extend({
  deploymentProfile: DeploymentProfileSchema.optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
});

export const ROLE_PERMISSIONS_MATRIX: RolePermissionEntry[] = [
  {
    role: 'org_admin',
    label: 'Org Admin',
    description: 'Full platform governance, onboarding wizard, IdP config, budgets, and SOC prompt audit.',
    permissions: {
      viewOverview: true,
      manageHierarchy: true,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: true,
      manageIdentityAndOnboarding: true,
      viewFinopsLogs: true,
      viewSocAuditLogs: true,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'bu_admin',
    label: 'BU Admin',
    description: 'Manages Business Units, Teams, budgets, top-ups, models, identity sync, and SOC audit.',
    permissions: {
      viewOverview: true,
      manageHierarchy: true,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: true,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: true,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'team_manager',
    label: 'Team Manager',
    description: 'Approves team/developer top-ups, tunes budget policies, and monitors FinOps spend.',
    permissions: {
      viewOverview: true,
      manageHierarchy: false,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'finops_viewer',
    label: 'FinOps Viewer',
    description: 'Read-only access to Overview KPIs, FinOps ledger, and alert acknowledgements (zero prompt bodies).',
    permissions: {
      viewOverview: true,
      manageHierarchy: false,
      manageBudgets: false,
      approveTopups: false,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'developer',
    label: 'Developer',
    description: 'Self-serve Developer Portal access for personal virtual keys, quota tracking, and top-up requests.',
    permissions: {
      viewOverview: false,
      manageHierarchy: false,
      manageBudgets: false,
      approveTopups: false,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: false,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
];

function assertOrgAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  const authUser = getAuthenticatedUser(req);
  if (authUser && authUser.role !== 'org_admin') {
    reply.code(403).send({
      error: `Onboarding administration requires 'org_admin' role (current role: '${authUser.role}')`,
      code: 'FORBIDDEN_ROLE',
    });
    return false;
  }
  return true;
}

async function buildHierarchySummary(services: AppServices): Promise<OnboardingHierarchySummary> {
  const [orgs, bus, teams, users, policies] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(),
    services.repo.listBudgetPolicies(),
  ]);

  const policyMap = new Map<string, BudgetPolicy>();
  for (const p of policies) {
    policyMap.set(`${p.scopeType}:${p.scopeId}`, p);
  }
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const primaryOrg = orgs[0] ?? null;

  const activeUserCount = users.filter((u) => u.status === 'active').length;
  const offboardedUserCount = users.filter((u) => u.status === 'offboarded').length;

  return {
    organization: primaryOrg
      ? {
          orgId: primaryOrg.orgId,
          name: primaryOrg.name,
          costCenter: primaryOrg.costCenter,
          monthlyUsdLimit: policyMap.get(`org:${primaryOrg.orgId}`)?.monthlyUsdLimit ?? 0,
        }
      : null,
    businessUnits: bus.map((b) => ({
      buId: b.buId,
      name: b.name,
      costCenter: b.costCenter,
      monthlyUsdLimit: policyMap.get(`bu:${b.buId}`)?.monthlyUsdLimit ?? 0,
    })),
    teams: teams.map((t) => ({
      teamId: t.teamId,
      buId: t.buId,
      buName: buNameById.get(t.buId) ?? t.buId,
      name: t.name,
      managerEmail: t.managerEmail,
      monthlyUsdLimit: policyMap.get(`team:${t.teamId}`)?.monthlyUsdLimit ?? 0,
    })),
    userCount: users.length,
    activeUserCount,
    offboardedUserCount,
    // Keep status payload O(1) bounded for 1,000+ user orgs; Step 4 uses paginated GET /api/v1/users
    users: users.slice(0, 50),
  };
}

export function registerOnboardingRoutes(app: FastifyInstance, services: AppServices): void {
  const getFetch = () => services.oidcFetchImpl ?? fetch;

  // Status: non-admins receive minimal { completed }; org_admin receives full wizard state
  app.get('/api/v1/onboarding/status', async (req) => {
    const onboardingState = await services.repo.getOnboardingState();
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      const minimal: OnboardingStatusResponse = {
        completed: onboardingState.completed,
      };
      return minimal;
    }

    const [idpConfig, mappings, hierarchySummary, opsSettings, capabilities] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpGroupMappings(),
      buildHierarchySummary(services),
      services.repo.getOpsSettings(),
      buildOpsCapabilities(services),
    ]);

    const response: OnboardingStatusResponse = {
      completed: onboardingState.completed,
      onboardingState,
      idpConfig,
      mappings,
      hierarchySummary,
      opsSettings,
      capabilities,
      rolePermissionsMatrix: ROLE_PERMISSIONS_MATRIX,
    };
    return response;
  });

  // Step 1 Test: Live OIDC Discovery (with SSRF guard) + Real IdP Group Discovery
  app.post('/api/v1/onboarding/test-idp', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingTestIdpInputSchema, req.body, reply);
    if (!input) return;

    if (isStandaloneIdpProvider(input.provider)) {
      const ok = services.sessionSecret.length >= 16;
      const response: OnboardingTestIdpResponse = {
        ok,
        provider: input.provider,
        message: ok
          ? 'Standalone local signed session authentication is configured and healthy.'
          : 'SESSION_SECRET is missing or shorter than 16 characters.',
        discoveredGroups: [],
        directorySyncMode: 'standalone_local',
        directorySyncMessage:
          'Standalone local mode manages users directly in PostgreSQL without an external IdP directory.',
        controlPlaneServiceAccountEmail: null,
      };
      return response;
    }

    let issuer = '';
    if (input.provider === 'gcp_cloud_identity') {
      issuer = 'https://accounts.google.com';
    } else if (input.provider === 'generic_oidc') {
      issuer = input.oidcIssuerUrl?.trim() || '';
    } else {
      issuer = input.entraIssuerUrl?.trim() || '';
      if (!issuer && input.entraTenantId?.trim()) {
        issuer = `https://login.microsoftonline.com/${encodeURIComponent(input.entraTenantId.trim())}/v2.0`;
      }
    }

    if (!issuer || !isSafeHttpsIssuerUrl(issuer)) {
      return reply.code(400).send({
        error:
          'Provide a valid public HTTPS OIDC issuer URL (or Entra tenant ID). Private/metadata URLs are blocked.',
        code: 'INVALID_ISSUER_URL',
      });
    }

    const currentConfig = await services.repo.getIdpConfig();
    const probeConfig: IdpConfig = {
      ...currentConfig,
      activeProvider: input.provider,
      entraTenantId: input.entraTenantId ?? currentConfig.entraTenantId,
      entraClientId: input.entraClientId ?? currentConfig.entraClientId,
      entraIssuerUrl: input.entraIssuerUrl ?? currentConfig.entraIssuerUrl,
      gcpDomain: input.gcpDomain ?? currentConfig.gcpDomain,
      gcpCustomerId: input.gcpCustomerId ?? currentConfig.gcpCustomerId,
      gcpClientId: input.gcpClientId ?? currentConfig.gcpClientId,
      oidcIssuerUrl: input.oidcIssuerUrl ?? currentConfig.oidcIssuerUrl,
      oidcClientId: input.oidcClientId ?? currentConfig.oidcClientId,
    };

    const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const fetchImpl = getFetch();

    // Run OIDC discovery + live IdP group discovery in parallel
    const [discoveryResult, groupDiscovery] = await Promise.all([
      (async (): Promise<{
        ok: boolean;
        issuer: string;
        jwksUri?: string;
        message: string;
      }> => {
        try {
          const res = await fetchImpl(discoveryUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) {
            return {
              ok: false,
              issuer,
              message: `OIDC discovery endpoint returned HTTP ${res.status} (${discoveryUrl}).`,
            };
          }
          const doc = (await res.json()) as { issuer?: string; jwks_uri?: string };
          if (!doc.jwks_uri || !isSafeHttpsIssuerUrl(doc.jwks_uri)) {
            return {
              ok: false,
              issuer: doc.issuer || issuer,
              message: 'OIDC discovery document is missing a valid HTTPS jwks_uri.',
            };
          }
          return {
            ok: true,
            issuer: doc.issuer || issuer,
            jwksUri: doc.jwks_uri,
            message: `Verified live OIDC discovery and JWKS endpoint (${doc.jwks_uri}).`,
          };
        } catch (err) {
          return {
            ok: false,
            issuer,
            message: `OIDC discovery request failed: ${err instanceof Error ? err.message : 'network error'}`,
          };
        }
      })(),
      services.idpDirectorySync.discoverGroups(probeConfig),
    ]);

    const directorySyncMessage =
      groupDiscovery.syncMode === 'directory_api_live'
        ? `Live directory connected: discovered ${groupDiscovery.groups.length} group(s).`
        : [groupDiscovery.warning, groupDiscovery.actionRequired].filter(Boolean).join(' ');

    const response: OnboardingTestIdpResponse = {
      ok: discoveryResult.ok,
      provider: input.provider,
      issuer: discoveryResult.issuer,
      ...(discoveryResult.jwksUri ? { jwksUri: discoveryResult.jwksUri } : {}),
      message: discoveryResult.message,
      discoveredGroups: groupDiscovery.groups,
      directorySyncMode: groupDiscovery.syncMode,
      directorySyncMessage,
      controlPlaneServiceAccountEmail: groupDiscovery.serviceAccountEmail,
    };
    return response;
  });

  // Step 1 Save: Identity Provider configuration -> advances to Step 2 (Org, Teams & Billing)
  app.post('/api/v1/onboarding/idp', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveIdpExtendedSchema, req.body, reply);
    if (!input) return;

    const idpConfig = await services.repo.upsertIdpConfig({
      activeProvider: input.activeProvider,
      entraTenantId: input.entraTenantId,
      entraClientId: input.entraClientId,
      entraIssuerUrl: input.entraIssuerUrl,
      gcpClientId: input.gcpClientId,
      gcpDomain: input.gcpDomain,
      gcpCustomerId: input.gcpCustomerId,
      oidcIssuerUrl: input.oidcIssuerUrl,
      oidcClientId: input.oidcClientId,
      oidcGroupsClaim: input.oidcGroupsClaim,
      oidcScopes: input.oidcScopes,
      oidcAcrValues: input.oidcAcrValues,
      oidcCitizenIdClaim: input.oidcCitizenIdClaim,
      allowLocalSelfRegistration: input.allowLocalSelfRegistration,
      unmappedUserPolicy: input.unmappedUserPolicy,
      defaultTeamId: input.defaultTeamId,
      syncIntervalMinutes: input.syncIntervalMinutes,
      autoOffboardEnabled: input.autoOffboardEnabled,
    });

    let opsSettings: OpsSettings | undefined;
    if (input.deploymentProfile !== undefined) {
      opsSettings = await services.repo.upsertOpsSettings({
        deploymentProfile: input.deploymentProfile,
        ...(input.deploymentProfile === 'government_citizen'
          ? { allowPhase1StaticKeys: false }
          : {}),
        updatedBy: resolveActorEmail(req, 'onboarding-wizard'),
      });
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 2),
      stepsCompleted: { ...prev.stepsCompleted, '1': true },
    });

    return {
      idpConfig,
      onboardingState,
      ...(opsSettings ? { opsSettings } : {}),
    };
  });

  // Step 2 Test: Validate BigQuery Cloud Billing Export table read access
  app.post('/api/v1/onboarding/test-billing', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingTestBillingInputSchema, req.body, reply);
    if (!input) return;

    const result: OnboardingTestBillingResponse = await services.bqTelemetry.testTableAccess(
      input.bqBillingExportTable,
    );
    return result;
  });

  // Step 2 Save: Org / BU / Team structure, newTeams, progressive 70/85/90/100% caps & Cloud Billing Export -> advances to Step 3
  app.post('/api/v1/onboarding/billing', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveBillingInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const updatedBy = resolveActorEmail(req, 'onboarding-wizard');

    const orgs = await services.repo.listOrganizations();
    const targetOrg =
      (input.orgId ? orgs.find((o) => o.orgId === input.orgId) : orgs[0]) ?? null;
    if (!targetOrg) {
      return reply.code(404).send({ error: 'Organization not found', code: 'ORG_NOT_FOUND' });
    }

    // Verify all referenced BUs, Teams, and newTeams' parent BUs exist before applying mutations
    const buOrgMap = new Map<string, string>();
    for (const buItem of input.businessUnits ?? []) {
      const bu = await services.repo.getBusinessUnit(buItem.buId);
      if (!bu) {
        return reply.code(404).send({
          error: `Business unit '${buItem.buId}' not found`,
          code: 'BU_NOT_FOUND',
        });
      }
      buOrgMap.set(bu.buId, bu.orgId);
    }
    for (const teamItem of input.teams ?? []) {
      const team = await services.repo.getTeam(teamItem.teamId);
      if (!team) {
        return reply.code(404).send({
          error: `Team '${teamItem.teamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }
    for (const newTeam of input.newTeams ?? []) {
      if (!buOrgMap.has(newTeam.buId)) {
        const bu = await services.repo.getBusinessUnit(newTeam.buId);
        if (!bu) {
          return reply.code(404).send({
            error: `Business unit '${newTeam.buId}' not found`,
            code: 'BU_NOT_FOUND',
          });
        }
        buOrgMap.set(bu.buId, bu.orgId);
      }
      if (newTeam.teamId) {
        const existingTeam = await services.repo.getTeam(newTeam.teamId);
        if (existingTeam) {
          return reply.code(409).send({
            error: `Team '${newTeam.teamId}' already exists`,
            code: 'TEAM_EXISTS',
          });
        }
      }
    }

    const policiesToSync: BudgetPolicy[] = [];
    const createdTeams: Team[] = [];
    const thresholdPatch = {
      ...(input.alertPct1 !== undefined ? { alertPct1: input.alertPct1 } : {}),
      ...(input.alertPct2 !== undefined ? { alertPct2: input.alertPct2 } : {}),
      ...(input.downgradePct !== undefined ? { downgradePct: input.downgradePct } : {}),
      ...(input.hardStopPct !== undefined ? { hardStopPct: input.hardStopPct } : {}),
    };
    const hasThresholdChanges = Object.keys(thresholdPatch).length > 0;

    let updatedOrg = targetOrg;
    let opsSettings = await services.repo.getOpsSettings();
    let opsUpdated = false;

    await services.repo.withTransaction(async () => {
      if (input.orgName !== undefined || input.orgCostCenter !== undefined) {
        updatedOrg =
          (await services.repo.updateOrganization(targetOrg.orgId, {
            name: input.orgName,
            costCenter: input.orgCostCenter,
          })) ?? targetOrg;
      }

      if (input.orgMonthlyUsdLimit !== undefined || hasThresholdChanges) {
        const existingOrgPolicy = await services.repo.getBudgetPolicy('org', targetOrg.orgId);
        const savedOrgPolicy = await services.repo.upsertBudgetPolicy('org', targetOrg.orgId, {
          monthlyUsdLimit: input.orgMonthlyUsdLimit ?? existingOrgPolicy?.monthlyUsdLimit ?? 5000,
          dailyUsdLimit: existingOrgPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingOrgPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(savedOrgPolicy);
      }

      for (const buItem of input.businessUnits ?? []) {
        if (buItem.name !== undefined) {
          await services.repo.updateBusinessUnit(buItem.buId, { name: buItem.name });
        }
        const existingBuPolicy = await services.repo.getBudgetPolicy('bu', buItem.buId);
        const saved = await services.repo.upsertBudgetPolicy('bu', buItem.buId, {
          monthlyUsdLimit: buItem.monthlyUsdLimit,
          dailyUsdLimit: existingBuPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingBuPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      for (const teamItem of input.teams ?? []) {
        if (teamItem.name !== undefined) {
          await services.repo.updateTeam(teamItem.teamId, { name: teamItem.name });
        }
        const existingTeamPolicy = await services.repo.getBudgetPolicy('team', teamItem.teamId);
        const saved = await services.repo.upsertBudgetPolicy('team', teamItem.teamId, {
          monthlyUsdLimit: teamItem.monthlyUsdLimit,
          dailyUsdLimit: existingTeamPolicy?.dailyUsdLimit ?? null,
          ...thresholdPatch,
          downgradeMap: existingTeamPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          tpmLimit: existingTeamPolicy?.tpmLimit ?? null,
          rpmLimit: existingTeamPolicy?.rpmLimit ?? null,
          maxParallelRequests: existingTeamPolicy?.maxParallelRequests ?? null,
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      const defaultManagerEmail =
        authUser?.email || services.config.bootstrapAdminEmail || 'admin@example.com';
      for (const newTeam of input.newTeams ?? []) {
        const orgId = buOrgMap.get(newTeam.buId) ?? targetOrg.orgId;
        const created = await services.repo.createTeam({
          teamId: newTeam.teamId,
          orgId,
          buId: newTeam.buId,
          name: newTeam.name,
          managerEmail: newTeam.managerEmail || defaultManagerEmail,
        });
        createdTeams.push(created);

        const saved = await services.repo.upsertBudgetPolicy('team', created.teamId, {
          monthlyUsdLimit: newTeam.monthlyUsdLimit,
          dailyUsdLimit: null,
          ...thresholdPatch,
          downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy,
        });
        policiesToSync.push(saved);
      }

      if (input.bqBillingExportTable !== undefined) {
        opsSettings = await services.repo.upsertOpsSettings({
          bqBillingExportTable: input.bqBillingExportTable,
          updatedBy,
        });
        opsUpdated = true;
      }
    });

    if (opsUpdated) {
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    for (const policy of policiesToSync) {
      await services.budgetEngine.syncPolicyToRedis(policy);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 3),
      stepsCompleted: { ...prev.stepsCompleted, '2': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.billing_save',
      targetType: 'org',
      targetId: updatedOrg.orgId,
      summary: `Saved onboarding Step 2 billing & ${policiesToSync.length} policy cap(s)`,
      after: { createdTeamsCount: createdTeams.length, syncedPoliciesCount: policiesToSync.length },
    });

    return {
      organization: updatedOrg,
      opsSettings,
      createdTeams,
      syncedPoliciesCount: policiesToSync.length,
      onboardingState,
    };
  });

  // Step 3 Save: Role & IdP Group Authorization Mappings + Unmapped User Policy -> advances to Step 4
  app.post('/api/v1/onboarding/role-mappings', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveRoleMappingsInputSchema, req.body, reply);
    if (!input) return;

    // Validate all referenced teams up front before modifying DB
    const teamById = new Map<string, { orgId: string; buId: string; teamId: string }>();
    for (const rule of input.mappings) {
      if (!teamById.has(rule.teamId)) {
        const team = await services.repo.getTeam(rule.teamId);
        if (!team) {
          return reply.code(404).send({
            error: `Team '${rule.teamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        teamById.set(rule.teamId, { orgId: team.orgId, buId: team.buId, teamId: team.teamId });
      }
    }

    if (input.defaultTeamId) {
      const defTeam = await services.repo.getTeam(input.defaultTeamId);
      if (!defTeam) {
        return reply.code(404).send({
          error: `Default team '${input.defaultTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }

    await services.repo.withTransaction(async () => {
      if (input.replaceExisting) {
        await services.repo.deleteAllIdpGroupMappings();
      }
      const existingMappings = await services.repo.listIdpGroupMappings();
      const existingByKey = new Map(
        existingMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
      );

      for (const rule of input.mappings) {
        const team = teamById.get(rule.teamId)!;
        const key = `${rule.idpProvider}:${rule.idpGroupId.toLowerCase()}`;
        const existing = existingByKey.get(key);
        if (existing) {
          await services.repo.updateIdpGroupMapping(existing.mappingId, {
            idpGroupName: rule.idpGroupName,
            buId: team.buId,
            teamId: team.teamId,
            assignedRole: rule.assignedRole,
            priority: rule.priority,
          });
        } else {
          const created = await services.repo.createIdpGroupMapping({
            idpProvider: rule.idpProvider,
            idpGroupId: rule.idpGroupId,
            idpGroupName: rule.idpGroupName,
            orgId: team.orgId,
            buId: team.buId,
            teamId: team.teamId,
            assignedRole: rule.assignedRole,
            priority: rule.priority,
          });
          existingByKey.set(key, created);
        }
      }
    });

    let idpConfig = await services.repo.getIdpConfig();
    if (input.unmappedUserPolicy !== undefined || input.defaultTeamId !== undefined) {
      idpConfig = await services.repo.upsertIdpConfig({
        ...(input.unmappedUserPolicy !== undefined
          ? { unmappedUserPolicy: input.unmappedUserPolicy }
          : {}),
        ...(input.defaultTeamId !== undefined ? { defaultTeamId: input.defaultTeamId } : {}),
      });
    }

    const [mappings, prev] = await Promise.all([
      services.repo.listIdpGroupMappings(),
      services.repo.getOnboardingState(),
    ]);
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: Math.max(prev.currentStep, 4),
      stepsCompleted: { ...prev.stepsCompleted, '3': true },
    });

    return { mappings, idpConfig, onboardingState };
  });

  // Step 4 Live Sync: Run real IdP directory sync & return refreshed hierarchy summary for preview
  app.post('/api/v1/onboarding/sync-idp-users', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;

    const syncResult = await services.idpAdapter.runDirectorySync(
      services.repo,
      services.litellmClient,
      services.budgetEngine,
      services.config,
      services.idpDirectorySync,
    );

    const [hierarchySummary, prev] = await Promise.all([
      buildHierarchySummary(services),
      services.repo.getOnboardingState(),
    ]);

    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: 4,
      stepsCompleted: { ...prev.stepsCompleted, '4': true },
    });

    return {
      syncResult,
      hierarchySummary,
      onboardingState,
    };
  });

  // Step 4 Manual/Standalone Fallback: Bulk-add / update initial users & admins with personal budget caps
  app.post('/api/v1/onboarding/users', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingSaveUsersInputSchema, req.body, reply);
    if (!input) return;

    const updatedBy = resolveActorEmail(req, 'onboarding-wizard');

    // Validate all teams exist before mutating
    const teamById = new Map<string, { orgId: string; buId: string; teamId: string }>();
    for (const item of input.users) {
      if (!teamById.has(item.teamId)) {
        const team = await services.repo.getTeam(item.teamId);
        if (!team) {
          return reply.code(404).send({
            error: `Team '${item.teamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        teamById.set(item.teamId, { orgId: team.orgId, buId: team.buId, teamId: team.teamId });
      }
    }

    const idpConfig = await services.repo.getIdpConfig();
    const processedUsers: User[] = [];
    const policiesToSync: BudgetPolicy[] = [];
    let createdCount = 0;
    let updatedCount = 0;

    await services.repo.withTransaction(async () => {
      for (const item of input.users) {
        const team = teamById.get(item.teamId)!;
        const existing = await services.repo.getUserByEmail(item.email);
        let user: User;

        if (!existing) {
          user = await services.repo.createUser({
            email: item.email,
            displayName: item.displayName,
            orgId: team.orgId,
            buId: team.buId,
            teamId: team.teamId,
            role: item.role,
            status: 'active',
            idpProvider: idpConfig.activeProvider,
            idpSubject: `${idpConfig.activeProvider}:onboarding:${item.email}`,
          });
          createdCount += 1;
        } else {
          user =
            (await services.repo.updateUser(existing.userId, {
              displayName: item.displayName,
              buId: team.buId,
              teamId: team.teamId,
              role: item.role,
              status: 'active',
            })) ?? existing;
          updatedCount += 1;
        }

        if (item.tempPassword) {
          await services.repo.setUserPasswordHash(user.userId, hashPassword(item.tempPassword));
        }

        // Preserve existing user downgradeMap, thresholds, and velocity caps on non-destructive re-runs
        const existingPolicy = await services.repo.getBudgetPolicy('user', user.userId);
        const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
          monthlyUsdLimit: item.monthlyUsdLimit,
          dailyUsdLimit: item.dailyUsdLimit,
          alertPct1: existingPolicy?.alertPct1,
          alertPct2: existingPolicy?.alertPct2,
          downgradePct: existingPolicy?.downgradePct,
          hardStopPct: existingPolicy?.hardStopPct,
          downgradeMap: existingPolicy?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
          tpmLimit: existingPolicy?.tpmLimit ?? null,
          rpmLimit: existingPolicy?.rpmLimit ?? null,
          maxParallelRequests: existingPolicy?.maxParallelRequests ?? null,
          updatedBy,
        });
        policiesToSync.push(policy);
        processedUsers.push(user);
      }
    });

    for (const policy of policiesToSync) {
      await services.budgetEngine.syncPolicyToRedis(policy);
    }
    for (const user of processedUsers) {
      await services.budgetEngine.syncUserIdentityToRedis(user);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      currentStep: 4,
      stepsCompleted: { ...prev.stepsCompleted, '4': true },
    });

    await recordAdminAudit(services, req, {
      action: 'onboarding.users_save',
      targetType: 'users',
      targetId: `batch:${processedUsers.length}`,
      summary: `Saved ${processedUsers.length} user(s) in onboarding Step 4 (created=${createdCount}, updated=${updatedCount})`,
      after: { createdCount, updatedCount },
    });

    return {
      createdCount,
      updatedCount,
      users: processedUsers,
      onboardingState,
    };
  });

  // Mark Onboarding Complete (optionally rotates local admin password or retires bootstrap admin password)
  app.post('/api/v1/onboarding/complete', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const input = parseOrReply(OnboardingCompleteExtendedSchema, req.body ?? {}, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    let idpConfig = await services.repo.getIdpConfig();

    // ONB-07: Persist citizen OIDC claims if supplied during Step 4 completion
    if (
      input.oidcScopes !== undefined ||
      input.oidcAcrValues !== undefined ||
      input.oidcCitizenIdClaim !== undefined
    ) {
      idpConfig = await services.repo.upsertIdpConfig({
        ...(input.oidcScopes !== undefined ? { oidcScopes: input.oidcScopes } : {}),
        ...(input.oidcAcrValues !== undefined ? { oidcAcrValues: input.oidcAcrValues } : {}),
        ...(input.oidcCitizenIdClaim !== undefined
          ? { oidcCitizenIdClaim: input.oidcCitizenIdClaim }
          : {}),
      });
    }

    // ONB-01: Safe Bootstrap Retirement Guard — refuse retirement until an org_admin has
    // completed a verified SSO login AND an org_admin group mapping exists (or an active IAP
    // org_admin exists in gcp_identity mode).
    if (input.retireBootstrapAdmin === true && isExternalIdpProvider(idpConfig.activeProvider)) {
      const [mappings, activeUsers] = await Promise.all([
        services.repo.listIdpGroupMappings(),
        services.repo.listUsers({ status: 'active' }),
      ]);
      const hasOrgAdminMapping = mappings.some(
        (m) => m.idpProvider === idpConfig.activeProvider && m.assignedRole === 'org_admin',
      );
      const hasVerifiedAdminSso =
        Boolean(idpConfig.lastVerifiedAdminSsoAt && idpConfig.lastVerifiedAdminSsoAt.trim()) &&
        hasOrgAdminMapping;
      const iapIdentity = getIapIdentity(req);
      const hasActiveIapOrgAdmin =
        services.config.authMode === 'gcp_identity' &&
        activeUsers.some(
          (u) =>
            u.role === 'org_admin' &&
            u.status === 'active' &&
            (u.idpProvider === 'gcp_cloud_identity' ||
              u.idpSubject.startsWith('iap:') ||
              (iapIdentity !== undefined && u.email.toLowerCase() === iapIdentity.email.toLowerCase())),
        );

      if (!hasVerifiedAdminSso && !hasActiveIapOrgAdmin) {
        return reply.code(409).send({
          error:
            'Cannot retire bootstrap admin password until an org_admin completes a verified SSO login and at least one org_admin group mapping exists (or an active IAP org_admin exists in gcp_identity mode).',
          code: 'SSO_ADMIN_UNVERIFIED',
        });
      }

      idpConfig = await services.repo.upsertIdpConfig({
        bootstrapAdminRetired: true,
      });
    }

    if (input.newAdminPassword) {
      const targetUser =
        authUser ??
        (services.config.bootstrapAdminEmail
          ? await services.repo.getUserByEmail(services.config.bootstrapAdminEmail)
          : null);
      if (targetUser) {
        await services.repo.setUserPasswordHash(
          targetUser.userId,
          hashPassword(input.newAdminPassword),
        );
      }
    }

    let opsSettings = await services.repo.getOpsSettings();
    const shouldUpdateOps =
      input.allowPhase1StaticKeys !== undefined ||
      input.deploymentProfile !== undefined ||
      (input.gatewayPublicHost && input.gatewayPublicHost.trim().length > 0);
    if (shouldUpdateOps) {
      opsSettings = await services.repo.upsertOpsSettings({
        ...(input.allowPhase1StaticKeys !== undefined
          ? { allowPhase1StaticKeys: input.allowPhase1StaticKeys }
          : {}),
        ...(input.deploymentProfile !== undefined
          ? { deploymentProfile: input.deploymentProfile }
          : {}),
        ...(input.deploymentProfile === 'government_citizen'
          ? { allowPhase1StaticKeys: false }
          : {}),
        ...(input.gatewayPublicHost ? { gatewayPublicHost: input.gatewayPublicHost.trim() } : {}),
        updatedBy: authUser?.email ?? 'org-admin',
      });
      await services.budgetEngine.syncOpsSettingsToRedis(opsSettings);
    }

    const prev = await services.repo.getOnboardingState();
    const onboardingState = await services.repo.upsertOnboardingState({
      completed: true,
      currentStep: 4,
      stepsCompleted: prev.stepsCompleted,
      completedBy: authUser?.email ?? 'org-admin',
      completedAt: new Date().toISOString(),
    });
    return { onboardingState, idpConfig, opsSettings };
  });

  // Reset Onboarding so org_admin can re-open the wizard anytime from Ops & Guardrails
  app.post('/api/v1/onboarding/reset', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;
    const onboardingState = await services.repo.upsertOnboardingState({
      completed: false,
      currentStep: 1,
      stepsCompleted: {},
      completedBy: null,
      completedAt: null,
    });
    return { onboardingState };
  });

  // -------------------------------------------------------------------------
  // Workstream 6C: Sanitized Tenant Config Export & Idempotent Dry-Run Import
  // -------------------------------------------------------------------------

  app.get('/api/v1/ops/export-config', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;

    const [orgs, bus, teams, policies, models, opsSettings, idpConfig, mappings, partners] =
      await Promise.all([
        services.repo.listOrganizations(),
        services.repo.listBusinessUnits(),
        services.repo.listTeams(),
        services.repo.listBudgetPolicies(),
        services.repo.listModels(),
        services.repo.getOpsSettings(),
        services.repo.getIdpConfig(),
        services.repo.listIdpGroupMappings(),
        services.repo.listPartnerConfigs(),
      ]);

    const exported: TenantConfigExport = {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      exportedBy: resolveActorEmail(req, 'org-admin'),
      organizations: orgs.map((o) => ({
        orgId: o.orgId,
        name: o.name,
        costCenter: o.costCenter,
        active: o.active,
      })),
      businessUnits: bus.map((b) => ({
        buId: b.buId,
        orgId: b.orgId,
        name: b.name,
        costCenter: b.costCenter,
        buAdminEmail: b.buAdminEmail,
        active: b.active,
      })),
      teams: teams.map((t) => ({
        teamId: t.teamId,
        buId: t.buId,
        orgId: t.orgId,
        name: t.name,
        managerEmail: t.managerEmail,
        litellmTeamId: t.litellmTeamId,
        active: t.active,
        expiresAt: t.expiresAt ?? null,
      })),
      budgetPolicies: policies
        .filter((p) => p.scopeType !== 'user')
        .map((p) => ({
          scopeType: p.scopeType,
          scopeId: p.scopeId,
          monthlyUsdLimit: p.monthlyUsdLimit,
          ...(p.monthlyUncapped !== undefined ? { monthlyUncapped: p.monthlyUncapped } : {}),
          dailyUsdLimit: p.dailyUsdLimit,
          alertPct1: p.alertPct1,
          alertPct2: p.alertPct2,
          downgradePct: p.downgradePct,
          hardStopPct: p.hardStopPct,
          downgradeMap: p.downgradeMap,
          resetTimezone: p.resetTimezone,
          tpmLimit: p.tpmLimit ?? null,
          rpmLimit: p.rpmLimit ?? null,
          maxParallelRequests: p.maxParallelRequests ?? null,
          allowedModelIds: p.allowedModelIds ?? null,
        })),
      models: models.map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        tier: m.tier,
        enabled: m.enabled,
        inputUsdPer1m: m.inputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        cachedInputUsdPer1m: m.cachedInputUsdPer1m,
        thinkingOutputUsdPer1m: m.thinkingOutputUsdPer1m,
        longContextThreshold: m.longContextThreshold,
        longContextMultiplier: m.longContextMultiplier,
        downgradeTargetModelId: m.downgradeTargetModelId,
      })),
      // Strictly omit webhook URLs (slackWebhookUrl / teamsWebhookUrl) from export
      opsSettings: {
        modelArmorMode: opsSettings.modelArmorMode,
        modelArmorTemplateId: opsSettings.modelArmorTemplateId,
        failClosedOnRedisError: opsSettings.failClosedOnRedisError,
        alertEmailRecipients: [...opsSettings.alertEmailRecipients],
        defaultResetTimezone: opsSettings.defaultResetTimezone,
        gatewayPublicHost: opsSettings.gatewayPublicHost,
        controlPlaneHost: opsSettings.controlPlaneHost,
        promptAuditRetentionDays: opsSettings.promptAuditRetentionDays,
        autoDowngradeEnabled: opsSettings.autoDowngradeEnabled,
        allowPhase1StaticKeys: opsSettings.allowPhase1StaticKeys,
        defaultUserMonthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit,
        defaultUserDailyUsdLimit: opsSettings.defaultUserDailyUsdLimit,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser,
        cacheTargetPct: opsSettings.cacheTargetPct,
        runawayHourlyUsdThreshold: opsSettings.runawayHourlyUsdThreshold,
        runawayHourlyReqThreshold: opsSettings.runawayHourlyReqThreshold,
        bqBillingExportTable: opsSettings.bqBillingExportTable,
        bqAgyVertexDirectTable: opsSettings.bqAgyVertexDirectTable ?? null,
        bqAgyVertexAuditTable: opsSettings.bqAgyVertexAuditTable ?? null,
        deploymentProfile: opsSettings.deploymentProfile ?? 'enterprise',
        zeroExposureBrokerEnabled: opsSettings.zeroExposureBrokerEnabled ?? true,
        brokerAccessTokenTtlSeconds: opsSettings.brokerAccessTokenTtlSeconds ?? 900,
        brokerRefreshTokenTtlDays: opsSettings.brokerRefreshTokenTtlDays ?? 30,
        maxDevicesPerUser: opsSettings.maxDevicesPerUser ?? 2,
        enforceAntigravityClientOnly: opsSettings.enforceAntigravityClientOnly ?? false,
        requireCitizenIdDedup: opsSettings.requireCitizenIdDedup ?? false,
        distIdeExtensionEnabled: opsSettings.distIdeExtensionEnabled ?? true,
        distDesktopInstallerEnabled: opsSettings.distDesktopInstallerEnabled ?? true,
        distMdmKitsEnabled: opsSettings.distMdmKitsEnabled ?? true,
        distBrowserWorkspaceEnabled: opsSettings.distBrowserWorkspaceEnabled ?? false,
        allowPipeToShellInstallers: opsSettings.allowPipeToShellInstallers ?? false,
        primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
        extensionPublisherId: opsSettings.extensionPublisherId ?? 'gov-agy.agy-connect',
        extensionMarketplaceUrl: opsSettings.extensionMarketplaceUrl ?? null,
        officialDownloadDomain: opsSettings.officialDownloadDomain ?? null,
        hostedCloudIdeUrl: opsSettings.hostedCloudIdeUrl ?? null,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
      },
      // Strictly omit secrets & ephemeral sync timestamps from IdP export
      idpConfig: {
        activeProvider: idpConfig.activeProvider,
        entraTenantId: idpConfig.entraTenantId,
        entraClientId: idpConfig.entraClientId,
        entraIssuerUrl: idpConfig.entraIssuerUrl,
        gcpClientId: idpConfig.gcpClientId,
        gcpDomain: idpConfig.gcpDomain,
        gcpCustomerId: idpConfig.gcpCustomerId,
        oidcIssuerUrl: idpConfig.oidcIssuerUrl,
        oidcClientId: idpConfig.oidcClientId,
        oidcGroupsClaim: idpConfig.oidcGroupsClaim,
        oidcScopes: idpConfig.oidcScopes ?? '',
        oidcAcrValues: idpConfig.oidcAcrValues ?? '',
        oidcCitizenIdClaim: idpConfig.oidcCitizenIdClaim ?? '',
        unmappedUserPolicy: idpConfig.unmappedUserPolicy,
        defaultTeamId: idpConfig.defaultTeamId,
        allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
        syncIntervalMinutes: idpConfig.syncIntervalMinutes,
        autoOffboardEnabled: idpConfig.autoOffboardEnabled,
      },
      idpGroupMappings: mappings.map((m) => ({
        idpProvider: m.idpProvider,
        idpGroupId: m.idpGroupId,
        idpGroupName: m.idpGroupName,
        orgId: m.orgId,
        buId: m.buId,
        teamId: m.teamId,
        assignedRole: m.assignedRole,
        priority: m.priority,
      })),
      partnerConfigs: partners.map((p) => ({
        partnerId: p.partnerId,
        name: p.name,
        enabled: p.enabled,
        issuer: p.issuer,
        audience: p.audience,
        verificationMethod: p.verificationMethod,
        jwksUrl: p.jwksUrl,
        publicKeyPem: p.publicKeyPem,
        secretEnvVar: p.secretEnvVar,
        citizenIdClaim: p.citizenIdClaim,
        emailDomainFallback: p.emailDomainFallback,
        defaultTeamId: p.defaultTeamId,
        allowedTeamIds: [...(p.allowedTeamIds ?? [])],
        allowAutoProvision: p.allowAutoProvision,
        defaultMonthlyUsdLimit: p.defaultMonthlyUsdLimit,
        defaultDailyUsdLimit: p.defaultDailyUsdLimit,
        maxParallelRequests: p.maxParallelRequests,
      })),
    };

    await recordAdminAudit(services, req, {
      action: 'ops.config_export',
      targetType: 'tenant_config',
      targetId: exported.schemaVersion,
      summary: `Exported sanitized tenant config (${exported.organizations.length} org, ${exported.businessUnits.length} BUs, ${exported.teams.length} teams, ${exported.models.length} models)`,
    });

    reply.header('Cache-Control', 'no-store');
    return exported;
  });

  app.post<{ Querystring: { dryRun?: string } }>('/api/v1/ops/import-config', async (req, reply) => {
    if (!assertOrgAdmin(req, reply)) return;

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const normalizedBody =
      'config' in rawBody && rawBody.config && typeof rawBody.config === 'object'
        ? rawBody
        : { config: rawBody };

    const input = parseOrReply(TenantConfigImportInputSchema, normalizedBody, reply);
    if (!input) return;

    const queryDryRun = String(req.query?.dryRun ?? '').trim().toLowerCase() === 'true';
    const dryRun = queryDryRun || input.dryRun === true;
    const cfg = input.config;
    const actorEmail = resolveActorEmail(req, 'org-admin');
    const warnings: string[] = [];

    const [
      existingOrgs,
      existingBus,
      existingTeams,
      existingPolicies,
      existingModels,
      existingMappings,
      existingPartners,
    ] = await Promise.all([
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listBudgetPolicies(),
      services.repo.listModels(),
      services.repo.listIdpGroupMappings(),
      services.repo.listPartnerConfigs(),
    ]);

    const existingOrgMap = new Map(existingOrgs.map((o) => [o.orgId, o]));
    const existingBuMap = new Map(existingBus.map((b) => [b.buId, b]));
    const existingTeamMap = new Map(existingTeams.map((t) => [t.teamId, t]));
    const existingPolicyMap = new Map(
      existingPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
    );
    const existingModelMap = new Map(existingModels.map((m) => [m.modelId, m]));
    const existingMappingMap = new Map(
      existingMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
    );
    const existingPartnerById = new Map(existingPartners.map((p) => [p.partnerId, p]));
    const existingPartnerByIssuer = new Map(existingPartners.map((p) => [p.issuer, p]));

    const diff: {
      creates: string[];
      updates: string[];
    } = { creates: [], updates: [] };

    for (const o of cfg.organizations) {
      (existingOrgMap.has(o.orgId) ? diff.updates : diff.creates).push(`org:${o.orgId}`);
    }
    for (const b of cfg.businessUnits) {
      (existingBuMap.has(b.buId) ? diff.updates : diff.creates).push(`bu:${b.buId}`);
    }
    for (const t of cfg.teams) {
      (existingTeamMap.has(t.teamId) ? diff.updates : diff.creates).push(`team:${t.teamId}`);
    }
    for (const p of cfg.budgetPolicies) {
      const key = `${p.scopeType}:${p.scopeId}`;
      (existingPolicyMap.has(key) ? diff.updates : diff.creates).push(`policy:${key}`);
    }
    for (const m of cfg.models) {
      (existingModelMap.has(m.modelId) ? diff.updates : diff.creates).push(`model:${m.modelId}`);
    }
    if (cfg.opsSettings) {
      diff.updates.push('ops_settings:default');
      if (cfg.opsSettings.slackWebhookUrl || cfg.opsSettings.teamsWebhookUrl) {
        warnings.push(
          'Imported opsSettings contains webhook URLs; webhooks are intentionally omitted from standard exports.',
        );
      }
    }
    if (cfg.idpConfig) {
      diff.updates.push(`idp_config:${cfg.idpConfig.activeProvider ?? 'default'}`);
    }
    for (const m of cfg.idpGroupMappings ?? []) {
      const key = `${m.idpProvider}:${m.idpGroupId.toLowerCase()}`;
      (existingMappingMap.has(key) && !input.replaceIdpGroupMappings
        ? diff.updates
        : diff.creates
      ).push(`idp_mapping:${key}`);
    }
    for (const p of cfg.partnerConfigs ?? []) {
      const exists =
        (p.partnerId && existingPartnerById.has(p.partnerId)) ||
        existingPartnerByIssuer.has(p.issuer);
      (exists ? diff.updates : diff.creates).push(`partner:${p.partnerId ?? p.issuer}`);
    }

    const summary: TenantConfigImportResult['summary'] = {
      organizationsUpserted: cfg.organizations.length,
      businessUnitsUpserted: cfg.businessUnits.length,
      teamsUpserted: cfg.teams.length,
      policiesUpserted: cfg.budgetPolicies.length,
      modelsUpserted: cfg.models.length,
      opsSettingsUpdated: Boolean(cfg.opsSettings),
      idpConfigUpdated: Boolean(cfg.idpConfig),
      idpGroupMappingsUpserted: (cfg.idpGroupMappings ?? []).length,
      partnerConfigsUpserted: (cfg.partnerConfigs ?? []).length,
    };

    const appliedAt = new Date().toISOString();

    if (!dryRun) {
      const policiesToSync: BudgetPolicy[] = [];

      const updatedOpsSettings = await services.repo.withTransaction(async () => {
        let savedOpsSettings: OpsSettings | null = null;
        for (const o of cfg.organizations) {
          if (await services.repo.getOrganization(o.orgId)) {
            await services.repo.updateOrganization(o.orgId, {
              name: o.name,
              costCenter: o.costCenter ?? null,
              active: o.active,
            });
          } else {
            await services.repo.createOrganization({
              orgId: o.orgId,
              name: o.name,
              costCenter: o.costCenter ?? null,
            });
            if (o.active === false) {
              await services.repo.updateOrganization(o.orgId, { active: false });
            }
          }
        }

        for (const b of cfg.businessUnits) {
          if (await services.repo.getBusinessUnit(b.buId)) {
            await services.repo.updateBusinessUnit(b.buId, {
              name: b.name,
              costCenter: b.costCenter ?? null,
              buAdminEmail: b.buAdminEmail ?? null,
              active: b.active,
            });
          } else {
            await services.repo.createBusinessUnit({
              buId: b.buId,
              orgId: b.orgId,
              name: b.name,
              costCenter: b.costCenter ?? null,
              buAdminEmail: b.buAdminEmail ?? null,
            });
            if (b.active === false) {
              await services.repo.updateBusinessUnit(b.buId, { active: false });
            }
          }
        }

        for (const t of cfg.teams) {
          if (await services.repo.getTeam(t.teamId)) {
            await services.repo.updateTeam(t.teamId, {
              buId: t.buId,
              name: t.name,
              managerEmail: t.managerEmail,
              litellmTeamId: t.litellmTeamId ?? null,
              active: t.active,
              expiresAt: t.expiresAt ?? null,
            });
          } else {
            await services.repo.createTeam({
              teamId: t.teamId,
              orgId: t.orgId,
              buId: t.buId,
              name: t.name,
              managerEmail: t.managerEmail,
              litellmTeamId: t.litellmTeamId ?? null,
              expiresAt: t.expiresAt ?? null,
            });
            if (t.active === false) {
              await services.repo.updateTeam(t.teamId, { active: false });
            }
          }
        }

        for (const p of cfg.budgetPolicies) {
          const existing = await services.repo.getBudgetPolicy(p.scopeType, p.scopeId);
          const saved = await services.repo.upsertBudgetPolicy(p.scopeType, p.scopeId, {
            monthlyUsdLimit: p.monthlyUsdLimit,
            monthlyUncapped: p.monthlyUncapped,
            dailyUsdLimit: p.dailyUsdLimit,
            alertPct1: p.alertPct1,
            alertPct2: p.alertPct2,
            downgradePct: p.downgradePct,
            hardStopPct: p.hardStopPct,
            downgradeMap: p.downgradeMap ?? existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
            resetTimezone: p.resetTimezone ?? existing?.resetTimezone,
            tpmLimit: p.tpmLimit,
            rpmLimit: p.rpmLimit,
            maxParallelRequests: p.maxParallelRequests,
            allowedModelIds: p.allowedModelIds,
            updatedBy: actorEmail,
          });
          policiesToSync.push(saved);
        }

        for (const m of cfg.models) {
          if (await services.repo.getModel(m.modelId)) {
            await services.repo.updateModel(m.modelId, {
              displayName: m.displayName,
              provider: m.provider,
              tier: m.tier,
              enabled: m.enabled,
              inputUsdPer1m: m.inputUsdPer1m,
              outputUsdPer1m: m.outputUsdPer1m,
              cachedInputUsdPer1m: m.cachedInputUsdPer1m,
              thinkingOutputUsdPer1m: m.thinkingOutputUsdPer1m,
              longContextThreshold: m.longContextThreshold,
              longContextMultiplier: m.longContextMultiplier,
              downgradeTargetModelId: m.downgradeTargetModelId,
            });
          } else {
            await services.repo.createModel(m);
          }
        }

        if (cfg.opsSettings) {
          const { expectedUpdatedAt: _ignoreExpected, ...safeOpsPatch } = cfg.opsSettings;
          savedOpsSettings = await services.repo.upsertOpsSettings({
            ...safeOpsPatch,
            updatedBy: actorEmail,
          });
        }

        if (cfg.idpConfig) {
          await services.repo.upsertIdpConfig(cfg.idpConfig);
        }

        if (input.replaceIdpGroupMappings) {
          await services.repo.deleteAllIdpGroupMappings();
        }
        const currentMappings = await services.repo.listIdpGroupMappings();
        const currentByKey = new Map(
          currentMappings.map((m) => [`${m.idpProvider}:${m.idpGroupId.toLowerCase()}`, m]),
        );
        for (const m of cfg.idpGroupMappings ?? []) {
          const key = `${m.idpProvider}:${m.idpGroupId.toLowerCase()}`;
          const existing = currentByKey.get(key);
          if (existing) {
            await services.repo.updateIdpGroupMapping(existing.mappingId, {
              idpGroupName: m.idpGroupName,
              buId: m.buId,
              teamId: m.teamId,
              assignedRole: m.assignedRole,
              priority: m.priority,
            });
          } else {
            const created = await services.repo.createIdpGroupMapping(m);
            currentByKey.set(key, created);
          }
        }

        for (const p of cfg.partnerConfigs ?? []) {
          const existing =
            (p.partnerId ? await services.repo.getPartnerConfig(p.partnerId) : null) ??
            (await services.repo.getPartnerConfigByIssuer(p.issuer));
          if (existing) {
            await services.repo.updatePartnerConfig(existing.partnerId, {
              name: p.name,
              enabled: p.enabled,
              issuer: p.issuer,
              audience: p.audience,
              verificationMethod: p.verificationMethod,
              jwksUrl: p.jwksUrl,
              publicKeyPem: p.publicKeyPem,
              secretEnvVar: p.secretEnvVar,
              citizenIdClaim: p.citizenIdClaim,
              emailDomainFallback: p.emailDomainFallback,
              defaultTeamId: p.defaultTeamId,
              allowedTeamIds: p.allowedTeamIds,
              allowAutoProvision: p.allowAutoProvision,
              defaultMonthlyUsdLimit: p.defaultMonthlyUsdLimit,
              defaultDailyUsdLimit: p.defaultDailyUsdLimit,
              maxParallelRequests: p.maxParallelRequests,
            });
          } else {
            await services.repo.createPartnerConfig(p);
          }
        }
        return savedOpsSettings;
      });

      for (const pol of policiesToSync) {
        await services.budgetEngine.syncPolicyToRedis(pol);
      }
      if (cfg.models.length > 0) {
        await services.budgetEngine.syncAllModelsToRedis();
      }
      if (updatedOpsSettings) {
        await services.budgetEngine.syncOpsSettingsToRedis(updatedOpsSettings);
      }

      await recordAdminAudit(services, req, {
        action: 'ops.config_import',
        targetType: 'tenant_config',
        targetId: cfg.schemaVersion,
        summary: `Imported tenant config v${cfg.schemaVersion}: orgs=${summary.organizationsUpserted}, bus=${summary.businessUnitsUpserted}, teams=${summary.teamsUpserted}, policies=${summary.policiesUpserted}, models=${summary.modelsUpserted}`,
        after: { summary, warnings },
      });
    }

    const result: TenantConfigImportResult & {
      diff: { creates: string[]; updates: string[] };
    } = {
      dryRun,
      appliedAt,
      summary,
      warnings,
      diff,
    };
    return result;
  });
}
