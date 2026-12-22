import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DeploymentProfile,
  DiscoveredIdpGroup,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSyncResult,
  OnboardingStatusResponse,
  OnboardingTestBillingResponse,
  OnboardingTestIdpResponse,
  PrimaryDistributionChannel,
  UnmappedUserPolicy,
} from '@agy/shared';
import { AlertCircle, Check } from 'lucide-react';
import {
  completeOnboarding,
  discoverIdentityGroups,
  getHierarchy,
  getOnboardingStatus,
  getPaginatedUsers,
  saveOnboardingBilling,
  saveOnboardingIdp,
  saveOnboardingRoleMappings,
  saveOnboardingUsers,
  syncOnboardingIdpUsers,
  testOnboardingBilling,
  testOnboardingIdp,
  updateOpsSettings,
  type OnboardingNewTeamInput,
  type OnboardingUserItemInput,
} from '../api/client';
import { SetupStepActivate } from '../components/setup/SetupStepActivate';
import { SetupStepBilling } from '../components/setup/SetupStepBilling';
import { SetupStepIdp } from '../components/setup/SetupStepIdp';
import { SetupStepRoles } from '../components/setup/SetupStepRoles';
import {
  STEP_META,
  getIdpIncompatibilityReason,
  isStandaloneProvider,
  makeLocalId,
  parseStrictBudgetCap,
  type EditableBuRow,
  type EditableMappingRow,
  type EditablePilotUserRow,
  type EditableTeamRow,
  type ExtendedCompleteInput,
  type ExtendedSaveIdpInput,
  type PendingNewTeamRow,
  type UserBudgetLookup,
  type WizardStep,
} from '../components/setup/types';
import { ThemeSegmentedToggle } from '../components/ThemeProvider';
import { useToast } from '../components/ToastProvider';
import { LoadError, Skeleton } from '../components/ui/Page';
import { useSession } from '../session';
import { formatIdpProviderLabel, formatSyncModeLabel } from '../utils/format';

interface OnboardingWizardPageProps {
  adminEmail?: string | null;
  onSkip: () => void;
  onCompleted: () => Promise<void> | void;
}

export function OnboardingWizardPage({
  adminEmail,
  onSkip,
  onCompleted,
}: OnboardingWizardPageProps) {
  const { pushToast } = useToast();
  const { tree: sessionTree } = useSession();

  const [status, setStatus] = useState<OnboardingStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<WizardStep>(1);
  const [stepsCompleted, setStepsCompleted] = useState<Record<string, boolean>>({});
  const [stepError, setStepError] = useState<string | null>(null);

  // Step 1
  const [deploymentProfile, setDeploymentProfile] = useState<DeploymentProfile>('enterprise');
  const [activeProvider, setActiveProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [gcpDomain, setGcpDomain] = useState('');
  const [gcpCustomerId, setGcpCustomerId] = useState('');
  const [gcpClientId, setGcpClientId] = useState('');
  const [entraTenantId, setEntraTenantId] = useState('');
  const [entraClientId, setEntraClientId] = useState('');
  const [entraIssuerUrl, setEntraIssuerUrl] = useState('');
  const [oidcIssuerUrl, setOidcIssuerUrl] = useState('');
  const [oidcClientId, setOidcClientId] = useState('');
  const [oidcGroupsClaim, setOidcGroupsClaim] = useState('groups');
  const [oidcScopes, setOidcScopes] = useState('openid email profile');
  const [oidcAcrValues, setOidcAcrValues] = useState('');
  const [oidcCitizenIdClaim, setOidcCitizenIdClaim] = useState('');
  const [allowLocalSelfRegistration, setAllowLocalSelfRegistration] = useState(false);
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState('15');
  const [autoOffboardEnabled, setAutoOffboardEnabled] = useState(true);
  const [testingIdp, setTestingIdp] = useState(false);
  const [idpTestResult, setIdpTestResult] = useState<OnboardingTestIdpResponse | null>(null);
  const [discoveredGroups, setDiscoveredGroups] = useState<DiscoveredIdpGroup[]>([]);
  const [savingStep1, setSavingStep1] = useState(false);

  // Step 2
  const [orgId, setOrgId] = useState('');
  const [orgName, setOrgName] = useState('');
  const [orgCostCenter, setOrgCostCenter] = useState('');
  const [orgMonthlyUsdLimit, setOrgMonthlyUsdLimit] = useState('5000');
  const [buRows, setBuRows] = useState<EditableBuRow[]>([]);
  const [teamRows, setTeamRows] = useState<EditableTeamRow[]>([]);
  const [pendingNewTeams, setPendingNewTeams] = useState<PendingNewTeamRow[]>([]);
  const [showAddTeamForm, setShowAddTeamForm] = useState(false);
  const [newTeamBuId, setNewTeamBuId] = useState('');
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamManagerEmail, setNewTeamManagerEmail] = useState('');
  const [newTeamLimit, setNewTeamLimit] = useState('1000');
  const [alertPct1, setAlertPct1] = useState('70');
  const [alertPct2, setAlertPct2] = useState('85');
  const [downgradePct, setDowngradePct] = useState('90');
  const [hardStopPct, setHardStopPct] = useState('100');
  const [bqBillingExportTable, setBqBillingExportTable] = useState('');
  const [testingBilling, setTestingBilling] = useState(false);
  const [billingTestResult, setBillingTestResult] = useState<OnboardingTestBillingResponse | null>(
    null,
  );
  const [capFieldErrors, setCapFieldErrors] = useState<Record<string, string>>({});
  const [savingStep2, setSavingStep2] = useState(false);

  // Step 3
  const [roleManagementMode, setRoleManagementMode] =
    useState<IdpRoleManagementMode>('platform_managed');
  const [mappingRows, setMappingRows] = useState<EditableMappingRow[]>([]);
  const [selectedDiscoveredGroupId, setSelectedDiscoveredGroupId] = useState('');
  const [discoveringInStep3, setDiscoveringInStep3] = useState(false);
  const [unmappedUserPolicy, setUnmappedUserPolicy] = useState<UnmappedUserPolicy>('deny');
  const [defaultTeamId, setDefaultTeamId] = useState('');
  const [savingStep3, setSavingStep3] = useState(false);

  // Step 4
  const [syncingUsers, setSyncingUsers] = useState(false);
  const [syncResult, setSyncResult] = useState<IdpSyncResult | null>(null);
  const [userBudgetsById, setUserBudgetsById] = useState<Record<string, UserBudgetLookup>>({});
  const [retireBootstrapAdmin, setRetireBootstrapAdmin] = useState(false);
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [pilotUsers, setPilotUsers] = useState<EditablePilotUserRow[]>([]);
  const [savingUsers, setSavingUsers] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [workstationAuthMode, setWorkstationAuthMode] = useState<
    'zero_exposure' | 'mtls' | 'phase1'
  >('zero_exposure');
  const [distributionChannel, setDistributionChannel] = useState<
    'ide_extension' | 'desktop_installer'
  >('ide_extension');
  const [step4UsersRes, setStep4UsersRes] = useState<Awaited<
    ReturnType<typeof getPaginatedUsers>
  > | null>(null);
  const [step4UserSearch, setStep4UserSearch] = useState('');
  const [step4ShowOffboarded, setStep4ShowOffboarded] = useState(false);
  const [step4UserPage, setStep4UserPage] = useState(1);

  useEffect(() => {
    document.title = `Setup (${step} of 4): ${STEP_META[step - 1].shortLabel} · Antigravity FinOps`;
  }, [step]);

  const loadStep4Users = useCallback(async () => {
    try {
      const pageRes = await getPaginatedUsers({
        q: step4UserSearch.trim() || undefined,
        userStatus: step4ShowOffboarded ? undefined : 'active',
        page: step4UserPage,
        pageSize: 15,
        sortBy: 'name_asc',
      });
      setStep4UsersRes(pageRes);
      const map: Record<string, UserBudgetLookup> = {};
      for (const user of pageRes.items) {
        map[user.userId] = {
          monthlyUsdLimit: user.effectiveLimitUsd,
          dailyUsdLimit: user.dailyLimitUsd,
        };
      }
      setUserBudgetsById((prev) => ({ ...prev, ...map }));
    } catch {
      // Non-fatal fallback
    }
  }, [step4UserSearch, step4ShowOffboarded, step4UserPage]);

  useEffect(() => {
    if (step !== 4) return;
    const t = window.setTimeout(() => {
      void loadStep4Users();
    }, 150);
    return () => window.clearTimeout(t);
  }, [step, loadStep4Users]);

  const loadPolicyThresholds = useCallback(async () => {
    try {
      const tree = sessionTree ?? (await getHierarchy({ includeUsers: false }));
      for (const org of tree.organizations) {
        if (org.policy) {
          setAlertPct1((prev) => (prev === '70' ? String(org.policy.alertPct1) : prev));
          setAlertPct2((prev) => (prev === '85' ? String(org.policy.alertPct2) : prev));
          setDowngradePct((prev) => (prev === '90' ? String(org.policy.downgradePct) : prev));
          setHardStopPct((prev) => (prev === '100' ? String(org.policy.hardStopPct) : prev));
        }
      }
    } catch {
      // Non-fatal
    }
  }, [sessionTree]);

  const hydrateFromStatus = useCallback((res: OnboardingStatusResponse, setInitialStep: boolean) => {
    setStatus(res);
    if (res.onboardingState) {
      setStepsCompleted(res.onboardingState.stepsCompleted ?? {});
      if (setInitialStep) {
        const clamped = Math.min(4, Math.max(1, res.onboardingState.currentStep || 1)) as WizardStep;
        setStep(clamped);
      }
    }

    if (res.idpConfig) {
      setActiveProvider(res.idpConfig.activeProvider);
      setGcpDomain(res.idpConfig.gcpDomain ?? '');
      setGcpCustomerId(res.idpConfig.gcpCustomerId ?? '');
      setGcpClientId(res.idpConfig.gcpClientId ?? '');
      setEntraTenantId(res.idpConfig.entraTenantId ?? '');
      setEntraClientId(res.idpConfig.entraClientId ?? '');
      setEntraIssuerUrl(res.idpConfig.entraIssuerUrl ?? '');
      setOidcIssuerUrl(res.idpConfig.oidcIssuerUrl ?? '');
      setOidcClientId(res.idpConfig.oidcClientId ?? '');
      setOidcGroupsClaim(res.idpConfig.oidcGroupsClaim || 'groups');
      setOidcScopes(res.idpConfig.oidcScopes || 'openid email profile');
      setOidcAcrValues(res.idpConfig.oidcAcrValues ?? '');
      setOidcCitizenIdClaim(res.idpConfig.oidcCitizenIdClaim ?? '');
      setAllowLocalSelfRegistration(Boolean(res.idpConfig.allowLocalSelfRegistration));
      setRoleManagementMode(res.idpConfig.roleManagementMode ?? 'platform_managed');
      setUnmappedUserPolicy(res.idpConfig.unmappedUserPolicy ?? 'deny');
      setDefaultTeamId(res.idpConfig.defaultTeamId ?? '');
      setSyncIntervalMinutes(String(res.idpConfig.syncIntervalMinutes ?? 15));
      setAutoOffboardEnabled(res.idpConfig.autoOffboardEnabled);
    }

    if (res.mappings) {
      setMappingRows(
        res.mappings.map((m) => ({
          localId: m.mappingId,
          idpProvider: m.idpProvider,
          idpGroupId: m.idpGroupId,
          idpGroupName: m.idpGroupName,
          teamId: m.teamId,
          assignedRole: m.assignedRole,
          priority: String(m.priority),
        })),
      );
    }

    if (res.hierarchySummary) {
      const org = res.hierarchySummary.organization;
      if (org) {
        setOrgId(org.orgId);
        setOrgName(org.name);
        setOrgCostCenter(org.costCenter ?? '');
        setOrgMonthlyUsdLimit(String(org.monthlyUsdLimit));
      }
      setBuRows(
        res.hierarchySummary.businessUnits.map((b) => ({
          buId: b.buId,
          name: b.name,
          costCenter: b.costCenter,
          monthlyUsdLimit: String(b.monthlyUsdLimit),
        })),
      );
      if (res.hierarchySummary.businessUnits.length > 0) {
        setNewTeamBuId((prev) => prev || res.hierarchySummary!.businessUnits[0].buId);
      }
      setTeamRows(
        res.hierarchySummary.teams.map((t) => ({
          teamId: t.teamId,
          buId: t.buId,
          buName: t.buName,
          name: t.name,
          monthlyUsdLimit: String(t.monthlyUsdLimit),
        })),
      );
      if (res.hierarchySummary.teams.length > 0 && !res.idpConfig?.defaultTeamId) {
        setDefaultTeamId((prev) => prev || res.hierarchySummary!.teams[0].teamId);
      }
    }

    if (res.opsSettings) {
      setBqBillingExportTable(res.opsSettings.bqBillingExportTable ?? '');
      const resolvedProfile: DeploymentProfile =
        res.opsSettings.deploymentProfile ??
        res.capabilities?.deploymentProfile ??
        'enterprise';
      setDeploymentProfile(resolvedProfile);

      const resolvedDist: PrimaryDistributionChannel =
        res.opsSettings.primaryDistributionChannel ?? 'ide_extension';
      setDistributionChannel(
        resolvedDist === 'desktop_installer' ? 'desktop_installer' : 'ide_extension',
      );

      if (resolvedProfile === 'government_citizen') {
        setWorkstationAuthMode('zero_exposure');
      } else if (res.opsSettings.allowPhase1StaticKeys === false) {
        setWorkstationAuthMode(res.capabilities?.mtlsEnabled ? 'mtls' : 'zero_exposure');
      } else {
        setWorkstationAuthMode('phase1');
      }
    }
  }, []);

  const loadWizardStatus = useCallback(
    async (setInitialStep: boolean) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await getOnboardingStatus();
        hydrateFromStatus(res, setInitialStep);
        void loadPolicyThresholds();
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Could not load setup status.');
      } finally {
        setLoading(false);
      }
    },
    [hydrateFromStatus, loadPolicyThresholds],
  );

  useEffect(() => {
    void loadWizardStatus(true);
  }, [loadWizardStatus]);

  const availableTeams = useMemo(
    () => status?.hierarchySummary?.teams ?? [],
    [status?.hierarchySummary?.teams],
  );
  const teamNameById = useMemo(
    () => new Map(availableTeams.map((t) => [t.teamId, `${t.name} (${t.buName})`])),
    [availableTeams],
  );

  const isStandalone = isStandaloneProvider(activeProvider);
  const currentAuthMode = status?.capabilities?.authMode;
  const isNonIapMode = currentAuthMode !== 'gcp_identity';
  const verifiedAdminSsoAt = status?.idpConfig?.lastVerifiedAdminSsoAt ?? null;
  const verifiedAdminSsoEmail = status?.idpConfig?.lastVerifiedAdminSsoEmail ?? null;
  const hasVerifiedAdminSso = Boolean(verifiedAdminSsoAt && verifiedAdminSsoAt.trim());

  const gatewayHost =
    status?.opsSettings?.gatewayPublicHost || 'https://agy-gateway.corp.internal';
  const controlPlaneHost =
    status?.opsSettings?.controlPlaneHost ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://agy-console.corp.internal');

  const controlPlaneOrigin = useMemo(() => {
    try {
      return new URL(controlPlaneHost).origin;
    } catch {
      return typeof window !== 'undefined'
        ? window.location.origin
        : 'https://agy-console.corp.internal';
    }
  }, [controlPlaneHost]);

  const oidcRedirectUri = `${controlPlaneOrigin}/api/v1/auth/oidc/callback`;
  const developerPortalUrl = `${controlPlaneOrigin}/me`;
  const ssoLandingUrl = `${controlPlaneOrigin}/`;
  const serviceAccountEmail =
    idpTestResult?.controlPlaneServiceAccountEmail ??
    status?.capabilities?.controlPlaneServiceAccountEmail ??
    null;

  const agyCliSetupSnippet = useMemo(
    () =>
      [
        `export AGY_LLM_GATEWAY_URL="${gatewayHost}"`,
        `export AGY_LLM_GATEWAY_API_KEY="<PASTE_PERSONAL_KEY>"`,
        `export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"`,
        `agy models && agy --model gemini-4-hydrogen -p "Hello"`,
      ].join('\n'),
    [gatewayHost],
  );

  function goToStep(next: WizardStep) {
    setStepError(null);
    setStep(next);
    window.scrollTo(0, 0);
  }

  // Step 1 handlers
  async function handleTestIdp() {
    setStepError(null);
    setTestingIdp(true);
    setIdpTestResult(null);
    try {
      const res = await testOnboardingIdp({
        provider: activeProvider,
        ...(activeProvider === 'entra_id'
          ? {
              entraTenantId: entraTenantId.trim() || undefined,
              entraClientId: entraClientId.trim() || undefined,
              entraIssuerUrl: entraIssuerUrl.trim() || undefined,
            }
          : {}),
        ...(activeProvider === 'gcp_cloud_identity'
          ? {
              gcpDomain: gcpDomain.trim() || undefined,
              gcpCustomerId: gcpCustomerId.trim() || undefined,
              gcpClientId: gcpClientId.trim() || undefined,
            }
          : {}),
        ...(activeProvider === 'generic_oidc'
          ? {
              oidcIssuerUrl: oidcIssuerUrl.trim() || undefined,
              oidcClientId: oidcClientId.trim() || undefined,
            }
          : {}),
      });
      setIdpTestResult(res);
      if (Array.isArray(res.discoveredGroups)) {
        setDiscoveredGroups(res.discoveredGroups);
        if (res.discoveredGroups.length > 0) {
          setSelectedDiscoveredGroupId(res.discoveredGroups[0].groupId);
        }
      }
    } catch (err) {
      setIdpTestResult({
        ok: false,
        provider: activeProvider,
        message: err instanceof Error ? err.message : 'Connection test failed',
        discoveredGroups: [],
      });
    } finally {
      setTestingIdp(false);
    }
  }

  function handleApplyThaiIdPreset() {
    setDeploymentProfile('government_citizen');
    setOidcScopes('openid pid given_name family_name email');
    setOidcCitizenIdClaim('pid');
    setWorkstationAuthMode('zero_exposure');
    if (!getIdpIncompatibilityReason(currentAuthMode, 'generic_oidc')) {
      setActiveProvider('generic_oidc');
    }
    pushToast({
      variant: 'success',
      title: 'Applied ThaID preset',
      description: 'Set citizen OIDC scopes and closed personal static keys.',
    });
  }

  async function handleSaveStep1(e: React.FormEvent) {
    e.preventDefault();
    setStepError(null);
    const incompat = getIdpIncompatibilityReason(currentAuthMode, activeProvider);
    if (incompat) {
      setStepError(incompat);
      return;
    }
    setSavingStep1(true);
    try {
      const payload: ExtendedSaveIdpInput = {
        activeProvider,
        deploymentProfile,
        entraTenantId: entraTenantId.trim(),
        entraClientId: entraClientId.trim(),
        entraIssuerUrl: entraIssuerUrl.trim(),
        gcpClientId: gcpClientId.trim(),
        gcpDomain: gcpDomain.trim(),
        gcpCustomerId: gcpCustomerId.trim(),
        oidcIssuerUrl: oidcIssuerUrl.trim(),
        oidcClientId: oidcClientId.trim(),
        oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
        oidcScopes: oidcScopes.trim() || 'openid email profile',
        oidcAcrValues: oidcAcrValues.trim(),
        oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
        allowLocalSelfRegistration,
        roleManagementMode,
        syncIntervalMinutes: Math.max(
          5,
          Math.min(1440, Math.round(Number(syncIntervalMinutes) || 15)),
        ),
        autoOffboardEnabled,
      };
      const res = await saveOnboardingIdp(payload);
      setStepsCompleted(res.onboardingState.stepsCompleted);
      pushToast({
        variant: 'success',
        title: 'Sign-in settings saved',
        description: `Provider set to ${formatIdpProviderLabel(activeProvider)}.`,
      });
      goToStep(2);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not save sign-in settings.');
    } finally {
      setSavingStep1(false);
    }
  }

  // Step 2 handlers
  function handleQueueNewTeam() {
    setStepError(null);
    const trimmedName = newTeamName.trim();
    const targetBuId = newTeamBuId || buRows[0]?.buId || '';
    if (trimmedName.length < 2) {
      setStepError('Team name must be at least 2 characters.');
      return;
    }
    if (!targetBuId) {
      setStepError('Choose a business unit for the new team.');
      return;
    }
    const parsedLimit = parseStrictBudgetCap(newTeamLimit, 'New team monthly cap');
    if (!parsedLimit.ok) {
      setCapFieldErrors((prev) => ({ ...prev, newTeamLimit: parsedLimit.error }));
      setStepError(parsedLimit.error);
      return;
    }
    setCapFieldErrors((prev) => {
      const next = { ...prev };
      delete next.newTeamLimit;
      return next;
    });
    const buName = buRows.find((b) => b.buId === targetBuId)?.name ?? targetBuId;
    setPendingNewTeams((prev) => [
      ...prev,
      {
        localId: makeLocalId('new-team'),
        buId: targetBuId,
        buName,
        name: trimmedName,
        managerEmail: newTeamManagerEmail.trim(),
        monthlyUsdLimit: String(parsedLimit.value),
      },
    ]);
    setNewTeamName('');
    setNewTeamManagerEmail('');
    setNewTeamLimit('1000');
  }

  async function handleTestBillingTable() {
    setStepError(null);
    const trimmed = bqBillingExportTable.trim();
    if (!trimmed) {
      setBillingTestResult({
        ok: false,
        tableFqn: '',
        message: 'Enter a BigQuery table name (project.dataset.table) to test access.',
      });
      return;
    }
    setTestingBilling(true);
    setBillingTestResult(null);
    try {
      const res = await testOnboardingBilling({ bqBillingExportTable: trimmed });
      setBillingTestResult(res);
    } catch (err) {
      setBillingTestResult({
        ok: false,
        tableFqn: trimmed,
        message: err instanceof Error ? err.message : 'BigQuery table check failed.',
      });
    } finally {
      setTestingBilling(false);
    }
  }

  async function handleSaveStep2(e: React.FormEvent) {
    e.preventDefault();
    setStepError(null);
    const nextCapErrors: Record<string, string> = {};

    const a1 = Math.round(Number(alertPct1));
    const a2 = Math.round(Number(alertPct2));
    const dg = Math.round(Number(downgradePct));
    const hs = Math.round(Number(hardStopPct));

    if (
      alertPct1.trim() === '' ||
      alertPct2.trim() === '' ||
      downgradePct.trim() === '' ||
      hardStopPct.trim() === '' ||
      !Number.isFinite(a1) ||
      !Number.isFinite(a2) ||
      !Number.isFinite(dg) ||
      !Number.isFinite(hs) ||
      a1 < 1 ||
      hs > 100 ||
      !(a1 <= a2 && a2 <= dg && dg <= hs)
    ) {
      setStepError(
        'Thresholds must be between 1% and 100% in ascending order from first alert to stop at cap.',
      );
      return;
    }

    const orgCap = parseStrictBudgetCap(orgMonthlyUsdLimit, 'Organization monthly cap');
    if (!orgCap.ok) nextCapErrors.org = orgCap.error;

    const parsedBus: Array<{ buId: string; name?: string; monthlyUsdLimit: number }> = [];
    for (const b of buRows) {
      const res = parseStrictBudgetCap(b.monthlyUsdLimit, `Unit "${b.name || b.buId}" monthly cap`);
      if (!res.ok) nextCapErrors[`bu:${b.buId}`] = res.error;
      else parsedBus.push({ buId: b.buId, name: b.name.trim() || undefined, monthlyUsdLimit: res.value });
    }

    const parsedTeams: Array<{ teamId: string; name?: string; monthlyUsdLimit: number }> = [];
    for (const t of teamRows) {
      const res = parseStrictBudgetCap(t.monthlyUsdLimit, `Team "${t.name || t.teamId}" monthly cap`);
      if (!res.ok) nextCapErrors[`team:${t.teamId}`] = res.error;
      else parsedTeams.push({ teamId: t.teamId, name: t.name.trim() || undefined, monthlyUsdLimit: res.value });
    }

    const newTeamsPayload: OnboardingNewTeamInput[] = [];
    for (const nt of pendingNewTeams) {
      const res = parseStrictBudgetCap(nt.monthlyUsdLimit, `New team "${nt.name}" monthly cap`);
      if (!res.ok) nextCapErrors[`newTeam:${nt.localId}`] = res.error;
      else {
        newTeamsPayload.push({
          buId: nt.buId,
          name: nt.name,
          ...(nt.managerEmail ? { managerEmail: nt.managerEmail } : {}),
          monthlyUsdLimit: res.value,
        });
      }
    }

    if (showAddTeamForm && newTeamName.trim().length > 0) {
      if (newTeamName.trim().length < 2) {
        setStepError('Team name must be at least 2 characters.');
        return;
      }
      const draftBuId = newTeamBuId || buRows[0]?.buId || '';
      if (!draftBuId) {
        setStepError('Choose a business unit for the new team.');
        return;
      }
      const draftCap = parseStrictBudgetCap(newTeamLimit, 'New team monthly cap');
      if (!draftCap.ok) nextCapErrors.newTeamLimit = draftCap.error;
      else {
        newTeamsPayload.push({
          buId: draftBuId,
          name: newTeamName.trim(),
          ...(newTeamManagerEmail.trim() ? { managerEmail: newTeamManagerEmail.trim() } : {}),
          monthlyUsdLimit: draftCap.value,
        });
      }
    }

    setCapFieldErrors(nextCapErrors);
    const firstCapError = Object.values(nextCapErrors)[0];
    if (firstCapError || !orgCap.ok) {
      setStepError(firstCapError ?? 'Fix the highlighted cap fields before continuing.');
      return;
    }

    setSavingStep2(true);
    try {
      const res = await saveOnboardingBilling({
        orgId: orgId || undefined,
        orgName: orgName.trim() || undefined,
        orgCostCenter: orgCostCenter.trim() || null,
        orgMonthlyUsdLimit: orgCap.value,
        businessUnits: parsedBus,
        teams: parsedTeams,
        ...(newTeamsPayload.length > 0 ? { newTeams: newTeamsPayload } : {}),
        alertPct1: a1,
        alertPct2: a2,
        downgradePct: dg,
        hardStopPct: hs,
        bqBillingExportTable: bqBillingExportTable.trim() || null,
      });

      setStepsCompleted(res.onboardingState.stepsCompleted);
      setPendingNewTeams([]);
      setNewTeamName('');
      setNewTeamManagerEmail('');
      setShowAddTeamForm(false);

      pushToast({
        variant: 'success',
        title: 'Budgets and teams saved',
        description: `Updated ${res.syncedPoliciesCount} budget policies.`,
      });

      const refreshed = await getOnboardingStatus().catch(() => null);
      if (refreshed) hydrateFromStatus(refreshed, false);
      goToStep(3);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not save budgets and teams.');
    } finally {
      setSavingStep2(false);
    }
  }

  // Step 3 handlers
  async function handleDiscoverGroupsInStep3() {
    setStepError(null);
    setDiscoveringInStep3(true);
    try {
      const res = await discoverIdentityGroups();
      setDiscoveredGroups(res.groups);
      if (res.groups.length > 0) {
        setSelectedDiscoveredGroupId(res.groups[0].groupId);
        pushToast({
          variant: 'success',
          title: `Found ${res.groups.length} group(s)`,
          description: 'Select any group below to map it to a team and role.',
        });
      } else {
        pushToast({
          variant: res.warning ? 'warning' : 'info',
          title: 'No groups returned',
          description: res.warning ?? 'You can still enter any group ID or email manually.',
        });
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not discover groups',
        description: err instanceof Error ? err.message : 'Unable to reach your directory.',
      });
    } finally {
      setDiscoveringInStep3(false);
    }
  }

  function handleAddMappingRow(prefill?: DiscoveredIdpGroup) {
    const fallbackTeam = defaultTeamId || availableTeams[0]?.teamId || '';
    setMappingRows((prev) => [
      ...prev,
      {
        localId: makeLocalId('map'),
        idpProvider: prefill?.provider ?? activeProvider,
        idpGroupId: prefill?.groupId ?? '',
        idpGroupName: prefill?.displayName ?? '',
        teamId: fallbackTeam,
        assignedRole: 'developer',
        priority: String((prev.length + 1) * 10),
      },
    ]);
  }

  function updateMappingRow(localId: string, patch: Partial<EditableMappingRow>) {
    setMappingRows((prev) =>
      prev.map((row) => {
        if (row.localId !== localId) return row;
        const next = { ...row, ...patch };
        if (patch.idpGroupId && !row.idpGroupName.trim()) {
          const matched = discoveredGroups.find(
            (g) => g.groupId.toLowerCase() === patch.idpGroupId!.trim().toLowerCase(),
          );
          if (matched) next.idpGroupName = matched.displayName;
        }
        return next;
      }),
    );
  }

  async function handleSaveStep3(e: React.FormEvent) {
    e.preventDefault();
    setStepError(null);
    const isGroupMapped = !isStandalone && roleManagementMode === 'idp_group_mapped';
    const prepared = !isGroupMapped
      ? []
      : mappingRows
          .filter((r) => r.idpGroupId.trim() !== '' || r.idpGroupName.trim() !== '')
          .map((r) => ({
            idpProvider: r.idpProvider,
            idpGroupId: r.idpGroupId.trim(),
            idpGroupName: r.idpGroupName.trim(),
            teamId: r.teamId,
            assignedRole: r.assignedRole,
            priority: Math.max(1, Math.min(1000, Math.round(Number(r.priority) || 100))),
          }));

    for (const row of prepared) {
      if (row.idpGroupId.length < 2 || row.idpGroupName.length < 2) {
        setStepError('Each rule needs both a group ID or email and a display label.');
        return;
      }
      if (!row.teamId) {
        setStepError('Choose a team for every group mapping rule.');
        return;
      }
    }

    const effectiveDefaultTeamId = defaultTeamId || availableTeams[0]?.teamId || null;
    if (
      !isStandalone &&
      (roleManagementMode === 'platform_managed' || unmappedUserPolicy === 'jit_default_team') &&
      !effectiveDefaultTeamId
    ) {
      setStepError('Choose a default team for new people.');
      return;
    }

    setSavingStep3(true);
    try {
      const effectiveRoleMode: IdpRoleManagementMode = isStandalone
        ? 'platform_managed'
        : roleManagementMode;
      const res = await saveOnboardingRoleMappings({
        replaceExisting: isGroupMapped,
        mappings: prepared,
        roleManagementMode: effectiveRoleMode,
        unmappedUserPolicy:
          isStandalone || effectiveRoleMode === 'platform_managed'
            ? 'jit_default_team'
            : unmappedUserPolicy,
        defaultTeamId: effectiveDefaultTeamId,
      });
      setStepsCompleted(res.onboardingState.stepsCompleted);
      setMappingRows(
        res.mappings.map((m) => ({
          localId: m.mappingId,
          idpProvider: m.idpProvider,
          idpGroupId: m.idpGroupId,
          idpGroupName: m.idpGroupName,
          teamId: m.teamId,
          assignedRole: m.assignedRole,
          priority: String(m.priority),
        })),
      );
      pushToast({ variant: 'success', title: 'Role settings saved' });
      goToStep(4);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not save role settings.');
    } finally {
      setSavingStep3(false);
    }
  }

  // Step 4 handlers
  async function handleSyncIdpUsersNow() {
    setStepError(null);
    setSyncingUsers(true);
    try {
      const res = await syncOnboardingIdpUsers();
      setSyncResult(res.syncResult);
      setStepsCompleted(res.onboardingState.stepsCompleted);
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              hierarchySummary: res.hierarchySummary,
              onboardingState: res.onboardingState,
            }
          : prev,
      );
      await loadStep4Users();
      pushToast({
        variant: res.syncResult.actionRequired || res.syncResult.warning ? 'warning' : 'success',
        title: `Directory sync finished (${formatSyncModeLabel(res.syncResult.syncMode)})`,
        description: `${res.syncResult.usersCreated} added · ${res.syncResult.usersUpdated} updated.`,
      });
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not sync people from your directory.');
    } finally {
      setSyncingUsers(false);
    }
  }

  function handleAddPilotUserRow() {
    setPilotUsers((prev) => [
      ...prev,
      {
        localId: makeLocalId('user'),
        email: '',
        displayName: '',
        teamId: defaultTeamId || availableTeams[0]?.teamId || '',
        role: 'developer',
        monthlyUsdLimit: '100',
        dailyUsdLimit: '25',
        tempPassword: '',
      },
    ]);
  }

  function validateAndBuildPilotUsers(): { valid: boolean; payload: OnboardingUserItemInput[] } {
    const filled = pilotUsers.filter((u) => u.email.trim() !== '' || u.displayName.trim() !== '');
    const payload: OnboardingUserItemInput[] = [];
    for (const row of filled) {
      if (!row.email.trim() || !row.email.includes('@')) {
        setStepError('Enter a valid email address for every person.');
        return { valid: false, payload: [] };
      }
      if (row.displayName.trim().length < 2) {
        setStepError(`Enter at least 2 characters for ${row.email.trim()}’s name.`);
        return { valid: false, payload: [] };
      }
      if (!row.teamId) {
        setStepError(`Choose a team for ${row.email.trim()}.`);
        return { valid: false, payload: [] };
      }
      if (row.tempPassword && row.tempPassword.length < 10) {
        setStepError(`Initial password for ${row.email.trim()} must be at least 10 characters.`);
        return { valid: false, payload: [] };
      }
      const monthly = Number(row.monthlyUsdLimit);
      const dailyRaw = row.dailyUsdLimit.trim();
      const daily = dailyRaw === '' ? null : Number(dailyRaw);
      payload.push({
        email: row.email.trim().toLowerCase(),
        displayName: row.displayName.trim(),
        teamId: row.teamId,
        role: row.role,
        monthlyUsdLimit: Number.isFinite(monthly) && monthly >= 0 ? monthly : 100,
        dailyUsdLimit: daily !== null && Number.isFinite(daily) && daily >= 0 ? daily : null,
        ...(row.tempPassword ? { tempPassword: row.tempPassword } : {}),
      });
    }
    return { valid: true, payload };
  }

  async function handleSavePilotUsers() {
    setStepError(null);
    const { valid, payload } = validateAndBuildPilotUsers();
    if (!valid) return;
    if (payload.length === 0) {
      setStepError('Add at least one person before saving.');
      return;
    }
    setSavingUsers(true);
    try {
      const res = await saveOnboardingUsers({ users: payload });
      setStepsCompleted(res.onboardingState.stepsCompleted);
      setPilotUsers([]);
      pushToast({
        variant: 'success',
        title: 'Accounts saved',
        description: `${res.createdCount} added · ${res.updatedCount} updated.`,
      });
      const refreshed = await getOnboardingStatus().catch(() => null);
      if (refreshed) hydrateFromStatus(refreshed, false);
      await loadStep4Users();
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not save accounts.');
    } finally {
      setSavingUsers(false);
    }
  }

  async function handleCompleteOnboarding() {
    setStepError(null);
    const { valid, payload } = validateAndBuildPilotUsers();
    if (!valid) return;
    if (isStandalone && newAdminPassword && newAdminPassword.length < 10) {
      setStepError('New admin password must be at least 10 characters (or leave blank).');
      return;
    }

    const effectiveAllowPhase1 =
      deploymentProfile === 'government_citizen' ? false : workstationAuthMode === 'phase1';

    setCompleting(true);
    try {
      if (payload.length > 0) {
        await saveOnboardingUsers({ users: payload });
        setPilotUsers([]);
      }
      await updateOpsSettings({
        primaryDistributionChannel: distributionChannel,
        deploymentProfile,
      });

      const completePayload: ExtendedCompleteInput = {
        allowPhase1StaticKeys: effectiveAllowPhase1,
        deploymentProfile,
        ...(activeProvider === 'generic_oidc'
          ? {
              oidcScopes: oidcScopes.trim() || 'openid email profile',
              oidcAcrValues: oidcAcrValues.trim(),
              oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
            }
          : {}),
        ...(!isStandalone && isNonIapMode ? { retireBootstrapAdmin } : {}),
        ...(isStandalone && newAdminPassword ? { newAdminPassword } : {}),
      };
      await completeOnboarding(completePayload);

      pushToast({
        variant: 'success',
        title: 'Setup complete',
        description: 'Your workspace is ready. You can adjust any setting later under Settings.',
      });
      await onCompleted();
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Could not finish setup.');
    } finally {
      setCompleting(false);
    }
  }

  const currentMeta = STEP_META[step - 1];

  return (
    <div data-testid="onboarding-wizard-page" className="min-h-screen bg-canvas text-ink">
      {/* Calm top bar */}
      <header className="sticky top-0 z-20 border-b border-line bg-card">
        <div className="mx-auto flex max-w-[1040px] flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-8">
          <div className="min-w-0">
            <span className="text-lead font-semibold tracking-[-0.01em] text-ink">
              Antigravity <span className="font-medium text-muted">FinOps</span>
            </span>
            <p className="text-caption text-muted">
              {adminEmail ? `Setup · ${adminEmail}` : 'Initial setup'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <ThemeSegmentedToggle size="sm" />
            <button
              type="button"
              id="btn-onboarding-skip"
              data-testid="btn-onboarding-skip"
              onClick={onSkip}
              className="ledger-btn-secondary"
            >
              Finish later
            </button>
          </div>
        </div>

        {/* 4-step progress navigation */}
        <nav
          aria-label="Setup steps"
          className="border-t border-line bg-paper"
        >
          <div className="mx-auto grid max-w-[1040px] grid-cols-2 gap-2 px-4 py-2.5 sm:grid-cols-4 sm:px-8">
            {STEP_META.map((item) => {
              const isCurrent = step === item.step;
              const isOnboardingCompleted = Boolean(
                status?.completed || status?.onboardingState?.completed,
              );
              const hasConfiguredIdp = Boolean(
                status?.idpConfig &&
                  (status.idpConfig.gcpDomain?.trim() ||
                    status.idpConfig.gcpCustomerId?.trim() ||
                    status.idpConfig.entraTenantId?.trim() ||
                    status.idpConfig.oidcIssuerUrl?.trim() ||
                    status.idpConfig.lastSyncAt),
              );
              const hasConfiguredHierarchy = Boolean(
                status?.hierarchySummary?.organization &&
                  status.hierarchySummary.businessUnits.length > 0 &&
                  status.hierarchySummary.teams.length > 0,
              );
              const hasConfiguredMappings = Boolean(status?.mappings && status.mappings.length > 0);
              const isDone =
                Boolean(stepsCompleted[String(item.step)]) ||
                (item.step <= 3 && isOnboardingCompleted) ||
                (item.step === 1 && hasConfiguredIdp) ||
                (item.step === 2 && hasConfiguredHierarchy) ||
                (item.step === 3 && hasConfiguredMappings);

              return (
                <button
                  key={item.step}
                  type="button"
                  id={`onboarding-stepper-${item.step}`}
                  data-testid={`onboarding-stepper-${item.step}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  onClick={() => goToStep(item.step)}
                  className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                    isCurrent
                      ? 'border-plot bg-card'
                      : 'border-transparent bg-transparent hover:border-line hover:bg-card'
                  }`}
                >
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-full font-mono-tabular text-caption font-semibold ${
                      isCurrent
                        ? 'bg-[var(--plot-fill)] text-white'
                        : isDone
                          ? 'border border-status-healthy-border bg-positive-soft text-positive'
                          : 'border border-line-strong bg-well text-mid'
                    }`}
                  >
                    {isDone && !isCurrent ? (
                      <Check className="size-3.5" aria-hidden="true" />
                    ) : (
                      item.step
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-small font-medium text-ink" title={item.shortLabel}>
                      {item.shortLabel}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      </header>

      {/* Main step body */}
      <main className="mx-auto max-w-[1040px] px-4 py-8 sm:px-8">
        {loading && !status ? (
          <div className="space-y-4">
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-5 w-96 max-w-full" />
            <Skeleton className="h-56 w-full" />
          </div>
        ) : loadError && !status ? (
          <LoadError
            what="Setup wizard"
            detail={loadError}
            onRetry={() => void loadWizardStatus(true)}
          />
        ) : (
          <div className="space-y-6">
            <header className="space-y-1">
              <p className="text-small text-muted">Step {step} of 4</p>
              <h1 className="text-display font-semibold text-ink">{currentMeta.title}</h1>
              <p className="max-w-[70ch] text-body text-mid">{currentMeta.whyItMatters}</p>
            </header>

            {stepError ? (
              <div
                role="alert"
                data-testid="onboarding-step-error"
                className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg px-4 py-3 text-small text-status-blocked"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{stepError}</span>
              </div>
            ) : null}

            {step === 1 ? (
              <SetupStepIdp
                status={status}
                currentAuthMode={currentAuthMode}
                deploymentProfile={deploymentProfile}
                setDeploymentProfile={setDeploymentProfile}
                onApplyThaiIdPreset={handleApplyThaiIdPreset}
                activeProvider={activeProvider}
                setActiveProvider={setActiveProvider}
                gcpDomain={gcpDomain}
                setGcpDomain={setGcpDomain}
                gcpCustomerId={gcpCustomerId}
                setGcpCustomerId={setGcpCustomerId}
                gcpClientId={gcpClientId}
                setGcpClientId={setGcpClientId}
                entraTenantId={entraTenantId}
                setEntraTenantId={setEntraTenantId}
                entraClientId={entraClientId}
                setEntraClientId={setEntraClientId}
                entraIssuerUrl={entraIssuerUrl}
                setEntraIssuerUrl={setEntraIssuerUrl}
                oidcIssuerUrl={oidcIssuerUrl}
                setOidcIssuerUrl={setOidcIssuerUrl}
                oidcClientId={oidcClientId}
                setOidcClientId={setOidcClientId}
                oidcGroupsClaim={oidcGroupsClaim}
                setOidcGroupsClaim={setOidcGroupsClaim}
                oidcScopes={oidcScopes}
                setOidcScopes={setOidcScopes}
                oidcAcrValues={oidcAcrValues}
                setOidcAcrValues={setOidcAcrValues}
                oidcCitizenIdClaim={oidcCitizenIdClaim}
                setOidcCitizenIdClaim={setOidcCitizenIdClaim}
                allowLocalSelfRegistration={allowLocalSelfRegistration}
                setAllowLocalSelfRegistration={setAllowLocalSelfRegistration}
                syncIntervalMinutes={syncIntervalMinutes}
                setSyncIntervalMinutes={setSyncIntervalMinutes}
                autoOffboardEnabled={autoOffboardEnabled}
                setAutoOffboardEnabled={setAutoOffboardEnabled}
                serviceAccountEmail={serviceAccountEmail}
                oidcRedirectUri={oidcRedirectUri}
                testingIdp={testingIdp}
                idpTestResult={idpTestResult}
                onClearTestResult={() => setIdpTestResult(null)}
                onTestIdp={() => void handleTestIdp()}
                savingStep1={savingStep1}
                onSave={handleSaveStep1}
              />
            ) : null}

            {step === 2 ? (
              <SetupStepBilling
                adminEmail={adminEmail}
                orgName={orgName}
                setOrgName={setOrgName}
                orgCostCenter={orgCostCenter}
                setOrgCostCenter={setOrgCostCenter}
                orgMonthlyUsdLimit={orgMonthlyUsdLimit}
                setOrgMonthlyUsdLimit={setOrgMonthlyUsdLimit}
                buRows={buRows}
                setBuRows={setBuRows}
                teamRows={teamRows}
                setTeamRows={setTeamRows}
                pendingNewTeams={pendingNewTeams}
                onRemovePendingNewTeam={(id) =>
                  setPendingNewTeams((prev) => prev.filter((t) => t.localId !== id))
                }
                showAddTeamForm={showAddTeamForm}
                setShowAddTeamForm={setShowAddTeamForm}
                newTeamBuId={newTeamBuId}
                setNewTeamBuId={setNewTeamBuId}
                newTeamName={newTeamName}
                setNewTeamName={setNewTeamName}
                newTeamManagerEmail={newTeamManagerEmail}
                setNewTeamManagerEmail={setNewTeamManagerEmail}
                newTeamLimit={newTeamLimit}
                setNewTeamLimit={setNewTeamLimit}
                onQueueNewTeam={handleQueueNewTeam}
                alertPct1={alertPct1}
                setAlertPct1={setAlertPct1}
                alertPct2={alertPct2}
                setAlertPct2={setAlertPct2}
                downgradePct={downgradePct}
                setDowngradePct={setDowngradePct}
                hardStopPct={hardStopPct}
                setHardStopPct={setHardStopPct}
                bqBillingExportTable={bqBillingExportTable}
                setBqBillingExportTable={setBqBillingExportTable}
                testingBilling={testingBilling}
                billingTestResult={billingTestResult}
                onClearBillingTest={() => setBillingTestResult(null)}
                onTestBilling={() => void handleTestBillingTable()}
                capFieldErrors={capFieldErrors}
                onClearCapFieldError={(key) =>
                  setCapFieldErrors((prev) => {
                    if (!prev[key]) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                  })
                }
                savingStep2={savingStep2}
                onBack={() => goToStep(1)}
                onSave={handleSaveStep2}
              />
            ) : null}

            {step === 3 ? (
              <SetupStepRoles
                activeProvider={activeProvider}
                allowLocalSelfRegistration={allowLocalSelfRegistration}
                completedPreviously={Boolean(status?.completed)}
                roleManagementMode={roleManagementMode}
                setRoleManagementMode={setRoleManagementMode}
                unmappedUserPolicy={unmappedUserPolicy}
                setUnmappedUserPolicy={setUnmappedUserPolicy}
                defaultTeamId={defaultTeamId}
                setDefaultTeamId={setDefaultTeamId}
                availableTeams={availableTeams}
                discoveredGroups={discoveredGroups}
                selectedDiscoveredGroupId={selectedDiscoveredGroupId}
                setSelectedDiscoveredGroupId={setSelectedDiscoveredGroupId}
                discoveringInStep3={discoveringInStep3}
                onDiscoverGroups={() => void handleDiscoverGroupsInStep3()}
                mappingRows={mappingRows}
                onAddMappingRow={handleAddMappingRow}
                onAddSelectedDiscoveredGroup={() => {
                  const match = discoveredGroups.find(
                    (g) => g.groupId === selectedDiscoveredGroupId,
                  );
                  if (match) handleAddMappingRow(match);
                }}
                onUpdateMappingRow={updateMappingRow}
                onRemoveMappingRow={(id) =>
                  setMappingRows((prev) => prev.filter((r) => r.localId !== id))
                }
                savingStep3={savingStep3}
                onBack={() => goToStep(2)}
                onSave={handleSaveStep3}
              />
            ) : null}

            {step === 4 ? (
              <SetupStepActivate
                status={status}
                activeProvider={activeProvider}
                deploymentProfile={deploymentProfile}
                roleManagementMode={roleManagementMode}
                mappingCount={mappingRows.length}
                isNonIapMode={isNonIapMode}
                hasVerifiedAdminSso={hasVerifiedAdminSso}
                verifiedAdminSsoAt={verifiedAdminSsoAt}
                verifiedAdminSsoEmail={verifiedAdminSsoEmail}
                retireBootstrapAdmin={retireBootstrapAdmin}
                setRetireBootstrapAdmin={setRetireBootstrapAdmin}
                newAdminPassword={newAdminPassword}
                setNewAdminPassword={setNewAdminPassword}
                syncingUsers={syncingUsers}
                syncResult={syncResult}
                onSyncIdpUsersNow={() => void handleSyncIdpUsersNow()}
                step4UsersRes={step4UsersRes}
                step4UserSearch={step4UserSearch}
                setStep4UserSearch={setStep4UserSearch}
                step4ShowOffboarded={step4ShowOffboarded}
                setStep4ShowOffboarded={setStep4ShowOffboarded}
                step4UserPage={step4UserPage}
                setStep4UserPage={setStep4UserPage}
                userBudgetsById={userBudgetsById}
                teamNameById={teamNameById}
                availableTeams={availableTeams}
                pilotUsers={pilotUsers}
                onAddPilotUserRow={handleAddPilotUserRow}
                onUpdatePilotUserRow={(localId, patch) =>
                  setPilotUsers((prev) =>
                    prev.map((row) => (row.localId === localId ? { ...row, ...patch } : row)),
                  )
                }
                onRemovePilotUserRow={(localId) =>
                  setPilotUsers((prev) => prev.filter((row) => row.localId !== localId))
                }
                savingUsers={savingUsers}
                onSavePilotUsers={() => void handleSavePilotUsers()}
                distributionChannel={distributionChannel}
                setDistributionChannel={setDistributionChannel}
                workstationAuthMode={workstationAuthMode}
                setWorkstationAuthMode={setWorkstationAuthMode}
                controlPlaneOrigin={controlPlaneOrigin}
                developerPortalUrl={developerPortalUrl}
                ssoLandingUrl={ssoLandingUrl}
                agyCliSetupSnippet={agyCliSetupSnippet}
                completing={completing}
                onBack={() => goToStep(3)}
                onComplete={() => void handleCompleteOnboarding()}
              />
            ) : null}
          </div>
        )}
      </main>
    </div>
  );
}
