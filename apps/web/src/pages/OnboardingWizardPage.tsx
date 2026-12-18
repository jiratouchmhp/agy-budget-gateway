import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AntigravityLogo } from '../components/icons/BrandIcons';
import {
  ROLE_PERMISSIONS_MATRIX,
  type AuthMode,
  type DeploymentProfile,
  type DiscoveredIdpGroup,
  type IdpLiveTestResponse,
  type IdpProvider,
  type IdpRoleManagementMode,
  type IdpSyncResult,
  type OnboardingCompleteInput,
  type OnboardingStatusResponse,
  type OnboardingTestBillingResponse,
  type OnboardingTestIdpResponse,
  type PrimaryDistributionChannel,
  type UnmappedUserPolicy,
  type UserRole,
} from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Database,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  XCircle,
} from 'lucide-react';
import {
  completeOnboarding,
  discoverIdentityGroups,
  getHierarchy,
  getMdmConfig,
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
  type OnboardingSaveIdpInput,
  type OnboardingUserItemInput,
} from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { StatusTag, UserStatusTag } from '../components/StatusTag';
import { ThemeSegmentedToggle } from '../components/ThemeProvider';
import { IdpLiveTestChecklist } from '../components/identity/IdpLiveTestChecklist';
import { useToast } from '../components/ToastProvider';
import {
  formatAuthModeLabel,
  formatCurrency,
  formatDateTime,
  formatIdpProviderLabel,
  formatRoleLabel,
  formatSyncModeLabel,
} from '../utils/format';

interface OnboardingWizardPageProps {
  adminEmail?: string | null;
  onSkip: () => void;
  onCompleted: () => Promise<void> | void;
}

type WizardStep = 1 | 2 | 3 | 4;

interface EditableMappingRow {
  localId: string;
  idpProvider: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  teamId: string;
  assignedRole: UserRole;
  priority: string;
}

interface EditableBuRow {
  buId: string;
  name: string;
  costCenter: string | null;
  monthlyUsdLimit: string;
}

interface EditableTeamRow {
  teamId: string;
  buId: string;
  buName: string;
  name: string;
  monthlyUsdLimit: string;
}

interface PendingNewTeamRow {
  localId: string;
  buId: string;
  buName: string;
  name: string;
  managerEmail: string;
  monthlyUsdLimit: string;
}

interface EditablePilotUserRow {
  localId: string;
  email: string;
  displayName: string;
  teamId: string;
  role: UserRole;
  monthlyUsdLimit: string;
  dailyUsdLimit: string;
  tempPassword: string;
}

interface UserBudgetLookup {
  monthlyUsdLimit: number;
  dailyUsdLimit: number | null;
}

interface ExtendedSaveIdpInput extends OnboardingSaveIdpInput {
  deploymentProfile?: DeploymentProfile;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
}

interface ExtendedCompleteInput extends OnboardingCompleteInput {
  deploymentProfile?: DeploymentProfile;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
}

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function getIdpIncompatibilityReason(
  authMode: AuthMode | undefined,
  providerId: IdpProvider,
): string | null {
  if (
    !authMode ||
    authMode === 'dev_open' ||
    authMode === 'local_pilot' ||
    authMode === 'self_serve'
  ) {
    return null;
  }
  if (authMode === 'gcp_identity') {
    if (providerId === 'gcp_cloud_identity') return null;
    if (providerId === 'standalone_local') {
      return 'Disabled under AUTH_MODE=gcp_identity (Cloud Run IAP disables local password login).';
    }
    return 'Disabled under AUTH_MODE=gcp_identity — redeploy with AUTH_MODE=oidc_sso for external OIDC.';
  }
  if (authMode === 'oidc_sso') {
    if (providerId === 'standalone_local') {
      return 'Disabled under AUTH_MODE=oidc_sso — redeploy with AUTH_MODE=local_pilot for local password accounts.';
    }
    return null;
  }
  return null;
}

function parseStrictBudgetCap(
  raw: string,
  fieldLabel: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, error: `${fieldLabel} cannot be blank (enter a dollar amount or 0).` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${fieldLabel} must be a valid non-negative number.` };
  }
  return { ok: true, value: num };
}

function isExplicitZeroCap(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const num = Number(trimmed);
  return Number.isFinite(num) && num === 0;
}

const STEP_META: Array<{ step: WizardStep; title: string; shortLabel: string; subtitle: string }> = [
  {
    step: 1,
    title: 'Connect Customer IdP (or Standalone No-IdP)',
    shortLabel: 'Connect IdP',
    subtitle:
      'Choose your enterprise identity provider, verify OIDC discovery, and discover live directory groups.',
  },
  {
    step: 2,
    title: 'Organization, Teams & Billing Guardrails',
    shortLabel: 'Org & Billing',
    subtitle:
      'Configure Org, BU, and Team caps, add new engineering teams, set 70/85/90/100% thresholds, and optionally test BigQuery Cloud Billing export.',
  },
  {
    step: 3,
    title: 'Roles & Access Governance',
    shortLabel: 'Roles & Access',
    subtitle:
      'Review the canonical 5-role RBAC matrix and choose Platform-Managed Roles (Recommended) or IdP Group-Mapped Roles.',
  },
  {
    step: 4,
    title: 'Sync Real Users from IdP & Activate Platform',
    shortLabel: 'Sync & Activate',
    subtitle:
      'Reconcile real directory users, configure bootstrap admin handoff, share setup commands, and activate the platform.',
  },
];

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function PermissionCell({ allowed }: { allowed: boolean }) {
  return allowed ? (
    <span
      aria-label="Allowed"
      className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-status-healthy-bg text-status-healthy"
    >
      <Check className="h-3.5 w-3.5" />
    </span>
  ) : (
    <span
      aria-label="Not permitted"
      className="inline-flex h-5 w-5 items-center justify-center text-ink-muted/60"
    >
      <Minus className="h-3.5 w-3.5" />
    </span>
  );
}

export function OnboardingWizardPage({
  adminEmail,
  onSkip,
  onCompleted,
}: OnboardingWizardPageProps) {
  const { pushToast } = useToast();
  const [status, setStatus] = useState<OnboardingStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<WizardStep>(1);
  const [stepsCompleted, setStepsCompleted] = useState<Record<string, boolean>>({});
  const [stepError, setStepError] = useState<string | null>(null);

  // Step 1: Deployment Profile, Connect IdP & Discover Live Groups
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
  const [copiedSaEmail, setCopiedSaEmail] = useState(false);
  const [copiedRedirectUri, setCopiedRedirectUri] = useState(false);

  // Step 2: Organization, Teams & Billing Guardrails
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

  // Step 3: Role Authentication & IdP Group Authorization Mapping
  const [roleManagementMode, setRoleManagementMode] =
    useState<IdpRoleManagementMode>('platform_managed');
  const [mappingRows, setMappingRows] = useState<EditableMappingRow[]>([]);
  const [selectedDiscoveredGroupId, setSelectedDiscoveredGroupId] = useState('');
  const [discoveringInStep3, setDiscoveringInStep3] = useState(false);
  const [unmappedUserPolicy, setUnmappedUserPolicy] = useState<UnmappedUserPolicy>('deny');
  const [defaultTeamId, setDefaultTeamId] = useState('');
  const [savingStep3, setSavingStep3] = useState(false);

  // Step 4: Sync Real Users from IdP & Activate Platform
  const [syncingUsers, setSyncingUsers] = useState(false);
  const [syncResult, setSyncResult] = useState<IdpSyncResult | null>(null);
  const [userBudgetsById, setUserBudgetsById] = useState<Record<string, UserBudgetLookup>>({});
  // ONB-01: Always default retireBootstrapAdmin to false so admins never lock themselves out accidentally
  const [retireBootstrapAdmin, setRetireBootstrapAdmin] = useState(false);
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [showNewAdminPassword, setShowNewAdminPassword] = useState(false);
  const [pilotUsers, setPilotUsers] = useState<EditablePilotUserRow[]>([]);
  const [savingUsers, setSavingUsers] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [copiedPortalUrl, setCopiedPortalUrl] = useState(false);
  const [copiedCliCmd, setCopiedCliCmd] = useState(false);
  const [workstationAuthMode, setWorkstationAuthMode] = useState<
    'zero_exposure' | 'mtls' | 'phase1'
  >('zero_exposure');
  const [distributionChannel, setDistributionChannel] = useState<
    'ide_extension' | 'desktop_installer'
  >('ide_extension');
  const [installOs, setInstallOs] = useState<'macos' | 'linux' | 'windows'>('macos');
  const [downloadingMdm, setDownloadingMdm] = useState(false);
  // Step 4 scalable paginated users list (handles 1,000+ synced users smoothly)
  const [step4UsersRes, setStep4UsersRes] = useState<Awaited<
    ReturnType<typeof getPaginatedUsers>
  > | null>(null);
  const [step4UserSearch, setStep4UserSearch] = useState('');
  const [step4ShowOffboarded, setStep4ShowOffboarded] = useState(false);
  const [step4UserPage, setStep4UserPage] = useState(1);

  useEffect(() => {
    document.title = `Step ${step} of 4: ${STEP_META[step - 1].shortLabel} — Antigravity Setup`;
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
  const loadUserBudgets = useCallback(async () => {
    try {
      const [tree, usersPage] = await Promise.all([
        getHierarchy({ includeUsers: false }),
        getPaginatedUsers({ page: 1, pageSize: 25 }).catch(() => null),
      ]);
      const map: Record<string, UserBudgetLookup> = {};
      for (const org of tree.organizations) {
        if (org.policy) {
          setAlertPct1((prev) => (prev === '70' ? String(org.policy.alertPct1) : prev));
          setAlertPct2((prev) => (prev === '85' ? String(org.policy.alertPct2) : prev));
          setDowngradePct((prev) => (prev === '90' ? String(org.policy.downgradePct) : prev));
          setHardStopPct((prev) => (prev === '100' ? String(org.policy.hardStopPct) : prev));
        }
      }
      for (const user of usersPage?.items ?? []) {
        map[user.userId] = {
          monthlyUsdLimit: user.effectiveLimitUsd,
          dailyUsdLimit: user.dailyLimitUsd,
        };
      }
      setUserBudgetsById(map);
    } catch {
      // Non-fatal fallback; budget caps display default placeholder when unavailable
    }
  }, []);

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

      // ONB-06: Strictly preserve hardened allowPhase1StaticKeys=false when re-opening the wizard!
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
        void loadUserBudgets();
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Failed to load onboarding state');
      } finally {
        setLoading(false);
      }
    },
    [hydrateFromStatus, loadUserBudgets],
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

  const rbacMatrix = ROLE_PERMISSIONS_MATRIX;
  const existingUsers = status?.hierarchySummary?.users ?? [];
  const isStandalone = isStandaloneProvider(activeProvider);
  const currentAuthMode = status?.capabilities?.authMode;
  const isNonIapMode = currentAuthMode !== 'gcp_identity';
  // ONB-01: Only treat SSO Admin as verified when server recorded an actual verified admin SSO login timestamp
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
      return typeof window !== 'undefined' ? window.location.origin : 'https://agy-console.corp.internal';
    }
  }, [controlPlaneHost]);

  const oidcRedirectUri = `${controlPlaneOrigin}/api/v1/auth/oidc/callback`;
  const developerPortalUrl = `${controlPlaneOrigin}/?mode=portal`;
  const ssoLandingUrl = `${controlPlaneOrigin}/`;

  const serviceAccountEmail =
    idpTestResult?.controlPlaneServiceAccountEmail ??
    status?.capabilities?.controlPlaneServiceAccountEmail ??
    null;

  const agyCliSetupSnippet = useMemo(
    () =>
      [
        `export AGY_LLM_GATEWAY_URL="${gatewayHost}"`,
        `export AGY_LLM_GATEWAY_API_KEY="<PASTE_PERSONAL_KEY_FROM_DEV_PORTAL>"`,
        `export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"`,
        `export AGY_LLM_GATEWAY_MODELS="gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon"`,
        `export AGY_LLM_GATEWAY_TIER_FLASH_LITE="gemini-4-hydrogen"`,
        `export AGY_LLM_GATEWAY_TIER_FLASH="gemini-4-hydrogen"`,
        `export AGY_LLM_GATEWAY_TIER_PRO="gemini-4-neon"`,
        `agy models && agy --model gemini-4-hydrogen -p "Verify enterprise gateway"`,
      ].join('\n'),
    [gatewayHost],
  );

  function goToStep(next: WizardStep) {
    setStepError(null);
    setStep(next);
  }

  // ---- Step 1 Actions: Connect IdP & Discover Live Groups ----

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
        message: err instanceof Error ? err.message : 'IdP verification failed',
        discoveredGroups: [],
      });
    } finally {
      setTestingIdp(false);
    }
  }

  function handleApplyThaiIdOnboardingPreset() {
    setDeploymentProfile('government_citizen');
    setOidcScopes('openid pid given_name family_name email');
    setOidcCitizenIdClaim('pid');
    setWorkstationAuthMode('zero_exposure');
    const genericBlocked = getIdpIncompatibilityReason(currentAuthMode, 'generic_oidc');
    if (!genericBlocked) {
      setActiveProvider('generic_oidc');
    }
    pushToast({
      variant: 'success',
      title: 'Applied Government / Citizen (ThaID) preset',
      description:
        'Populated OIDC scopes ("openid pid given_name family_name email") and citizen ID claim ("pid"), and disabled Phase 1 static keys.',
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
        title: 'Step 1 saved',
        description: `Identity provider configured as ${formatIdpProviderLabel(activeProvider)}.`,
      });
      goToStep(2);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to save Identity Provider settings');
    } finally {
      setSavingStep1(false);
    }
  }

  // ---- Step 2 Actions: Organization, Teams (+ Inline Add Team) & Billing Guardrails ----

  function handleQueueNewTeam() {
    setStepError(null);
    const trimmedName = newTeamName.trim();
    const targetBuId = newTeamBuId || buRows[0]?.buId || '';
    if (trimmedName.length < 2) {
      setStepError('New team name must be at least 2 characters.');
      return;
    }
    if (!targetBuId) {
      setStepError('Select a parent Business Unit for the new team.');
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

  function removePendingNewTeam(localId: string) {
    setPendingNewTeams((prev) => prev.filter((t) => t.localId !== localId));
  }

  async function handleTestBillingTable() {
    setStepError(null);
    const trimmed = bqBillingExportTable.trim();
    if (!trimmed) {
      setBillingTestResult({
        ok: false,
        tableFqn: '',
        message: 'Enter a fully qualified BigQuery table (project.dataset.table) to test access.',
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
        message: err instanceof Error ? err.message : 'BigQuery table validation failed',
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
        'Guardrail thresholds must be between 1% and 100% and satisfy Alert 1 ≤ Alert 2 ≤ Downgrade ≤ Hard Stop.',
      );
      return;
    }

    // ONB-05: Strict validation on ALL cap fields — never coerce blank or NaN to $0 hard stop!
    const orgCap = parseStrictBudgetCap(orgMonthlyUsdLimit, 'Organization monthly cap');
    if (!orgCap.ok) {
      nextCapErrors.org = orgCap.error;
    }

    const parsedBus: Array<{ buId: string; name?: string; monthlyUsdLimit: number }> = [];
    for (const b of buRows) {
      const res = parseStrictBudgetCap(b.monthlyUsdLimit, `BU "${b.name || b.buId}" monthly cap`);
      if (!res.ok) {
        nextCapErrors[`bu:${b.buId}`] = res.error;
      } else {
        parsedBus.push({
          buId: b.buId,
          name: b.name.trim() || undefined,
          monthlyUsdLimit: res.value,
        });
      }
    }

    const parsedTeams: Array<{ teamId: string; name?: string; monthlyUsdLimit: number }> = [];
    for (const t of teamRows) {
      const res = parseStrictBudgetCap(
        t.monthlyUsdLimit,
        `Team "${t.name || t.teamId}" monthly cap`,
      );
      if (!res.ok) {
        nextCapErrors[`team:${t.teamId}`] = res.error;
      } else {
        parsedTeams.push({
          teamId: t.teamId,
          name: t.name.trim() || undefined,
          monthlyUsdLimit: res.value,
        });
      }
    }

    const newTeamsPayload: OnboardingNewTeamInput[] = [];
    for (const nt of pendingNewTeams) {
      const res = parseStrictBudgetCap(nt.monthlyUsdLimit, `New team "${nt.name}" monthly cap`);
      if (!res.ok) {
        nextCapErrors[`newTeam:${nt.localId}`] = res.error;
      } else {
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
        setStepError('New team name must be at least 2 characters.');
        return;
      }
      const draftBuId = newTeamBuId || buRows[0]?.buId || '';
      if (!draftBuId) {
        setStepError('Select a parent Business Unit for the new team.');
        return;
      }
      const draftCap = parseStrictBudgetCap(newTeamLimit, 'New team monthly cap');
      if (!draftCap.ok) {
        nextCapErrors.newTeamLimit = draftCap.error;
      } else {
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
      setStepError(firstCapError ?? 'Fix blank or invalid budget cap fields highlighted below.');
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

      const createdSummary =
        res.createdTeams.length > 0 ? ` · Created ${res.createdTeams.length} new team(s)` : '';
      pushToast({
        variant: 'success',
        title: 'Step 2 saved & synced to gateway',
        description: `Updated ${res.syncedPoliciesCount} budget policies${createdSummary}.`,
      });

      // Refresh status so Step 3 immediately receives all persisted & newly created Teams
      const refreshed = await getOnboardingStatus().catch(() => null);
      if (refreshed) hydrateFromStatus(refreshed, false);
      void loadUserBudgets();
      goToStep(3);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to save org, teams & billing config');
    } finally {
      setSavingStep2(false);
    }
  }

  // ---- Step 3 Actions: Role Authentication & IdP Group Authorization Mapping ----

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
          title: `Discovered ${res.groups.length} live group(s)`,
          description: `Live ${formatIdpProviderLabel(res.provider)} groups are ready for quick-pick mapping.`,
        });
      } else {
        pushToast({
          variant: res.warning ? 'warning' : 'info',
          title: 'Group discovery completed',
          description: res.warning ?? 'No live groups returned. You can still type any group ID/email manually.',
        });
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Group discovery failed',
        description: err instanceof Error ? err.message : 'Unable to discover live IdP groups',
      });
    } finally {
      setDiscoveringInStep3(false);
    }
  }

  function handleAddMappingRow(prefill?: DiscoveredIdpGroup) {
    const defaultTeam = defaultTeamId || availableTeams[0]?.teamId || '';
    setMappingRows((prev) => [
      ...prev,
      {
        localId: makeLocalId('map'),
        idpProvider: prefill?.provider ?? activeProvider,
        idpGroupId: prefill?.groupId ?? '',
        idpGroupName: prefill?.displayName ?? '',
        teamId: defaultTeam,
        assignedRole: 'developer',
        priority: String((prev.length + 1) * 10),
      },
    ]);
  }

  function handleAddSelectedDiscoveredGroup() {
    const match = discoveredGroups.find((g) => g.groupId === selectedDiscoveredGroupId);
    if (!match) return;
    handleAddMappingRow(match);
  }

  function updateMappingRow(localId: string, patch: Partial<EditableMappingRow>) {
    setMappingRows((prev) =>
      prev.map((row) => {
        if (row.localId !== localId) return row;
        const next = { ...row, ...patch };
        // If user selected a discovered group ID from the datalist and label is empty, auto-fill display name
        if (patch.idpGroupId && !row.idpGroupName.trim()) {
          const matched = discoveredGroups.find(
            (g) => g.groupId.toLowerCase() === patch.idpGroupId!.trim().toLowerCase(),
          );
          if (matched) {
            next.idpGroupName = matched.displayName;
          }
        }
        return next;
      }),
    );
  }

  function removeMappingRow(localId: string) {
    setMappingRows((prev) => prev.filter((row) => row.localId !== localId));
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
        setStepError(
          'Each mapping rule requires both an IdP Group ID/email and a display label (min 2 chars).',
        );
        return;
      }
      if (!row.teamId) {
        setStepError('Select a target Team for every group mapping rule.');
        return;
      }
    }

    const effectiveDefaultTeamId =
      defaultTeamId || availableTeams[0]?.teamId || null;

    if (
      !isStandalone &&
      (roleManagementMode === 'platform_managed' || unmappedUserPolicy === 'jit_default_team') &&
      !effectiveDefaultTeamId
    ) {
      setStepError('Select a Default Team for newly synced or enrolled users.');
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
      pushToast({
        variant: 'success',
        title: 'Step 3 saved',
        description: isStandalone
          ? 'Local role settings and default self-registration team saved.'
          : effectiveRoleMode === 'platform_managed'
            ? 'Platform-Managed Roles enabled — IdP syncs user directory & offboarding while roles stay managed in platform.'
            : prepared.length > 0
              ? `Saved ${prepared.length} IdP group mapping rule(s) and access policy.`
              : 'Group-mapped access policy saved (no IdP group mappings added yet).',
      });
      goToStep(4);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to save role mappings');
    } finally {
      setSavingStep3(false);
    }
  }

  // ---- Step 4 Actions: Live IdP Sync, Handoff & Activation ----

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
      await loadUserBudgets();
      await loadStep4Users();
      pushToast({
        variant: res.syncResult.actionRequired || res.syncResult.warning ? 'warning' : 'success',
        title:
          res.syncResult.syncMode === 'directory_api_live'
            ? 'Live IdP directory sync complete'
            : `Directory sync finished (${formatSyncModeLabel(res.syncResult.syncMode)})`,
        description: `${res.syncResult.groupsDiscovered} groups · ${res.syncResult.usersCreated} created · ${res.syncResult.usersUpdated} updated · ${res.syncResult.keysRevoked} keys revoked.`,
      });
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to synchronize users from IdP');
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

  function updatePilotUserRow(localId: string, patch: Partial<EditablePilotUserRow>) {
    setPilotUsers((prev) =>
      prev.map((row) => (row.localId === localId ? { ...row, ...patch } : row)),
    );
  }

  function removePilotUserRow(localId: string) {
    setPilotUsers((prev) => prev.filter((row) => row.localId !== localId));
  }

  function validateAndBuildPilotUsers(): {
    valid: boolean;
    payload: OnboardingUserItemInput[];
  } {
    const filled = pilotUsers.filter(
      (u) => u.email.trim() !== '' || u.displayName.trim() !== '',
    );
    const payload: OnboardingUserItemInput[] = [];
    for (const row of filled) {
      if (!row.email.trim() || !row.email.includes('@')) {
        setStepError('Enter a valid email address for every user row.');
        return { valid: false, payload: [] };
      }
      if (row.displayName.trim().length < 2) {
        setStepError(`Display name for ${row.email.trim()} must be at least 2 characters.`);
        return { valid: false, payload: [] };
      }
      if (!row.teamId) {
        setStepError(`Select a team for ${row.email.trim()}.`);
        return { valid: false, payload: [] };
      }
      if (row.tempPassword && row.tempPassword.length < 10) {
        setStepError(
          `Initial password for ${row.email.trim()} must be at least 10 characters (or leave blank).`,
        );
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
      setStepError('Add at least one user row before clicking Provision Users.');
      return;
    }

    setSavingUsers(true);
    try {
      const res = await saveOnboardingUsers({ users: payload });
      setStepsCompleted(res.onboardingState.stepsCompleted);
      setPilotUsers([]);
      pushToast({
        variant: 'success',
        title: 'Users provisioned',
        description: `${res.createdCount} created · ${res.updatedCount} updated with Redis budget caps.`,
      });
      const refreshed = await getOnboardingStatus().catch(() => null);
      if (refreshed) hydrateFromStatus(refreshed, false);
      await loadUserBudgets();
      await loadStep4Users();
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to provision users');
    } finally {
      setSavingUsers(false);
    }
  }

  async function handleCompleteOnboarding() {
    setStepError(null);
    const { valid, payload } = validateAndBuildPilotUsers();
    if (!valid) return;

    if (isStandalone && newAdminPassword && newAdminPassword.length < 10) {
      setStepError('Permanent admin password must be at least 10 characters (or leave blank).');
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
        title: 'Platform activated',
        description: effectiveAllowPhase1
          ? 'Onboarding complete — Phase 1 Testing Keys open for pilot laptops (close anytime in Gateway → Guardrails & MDM).'
          : workstationAuthMode === 'mtls'
            ? 'Onboarding complete — hardened for corporate mTLS workstation certificates (Phase 1 static keys closed).'
            : 'Onboarding complete — hardened for Zero-Key-Exposure hardware-bound sign-in (Phase 1 static keys closed).',
      });
      await onCompleted();
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to complete onboarding');
    } finally {
      setCompleting(false);
    }
  }

  const currentMeta = STEP_META[step - 1];
  const allocatedBuTotal = buRows.reduce((sum, b) => sum + (Number(b.monthlyUsdLimit) || 0), 0);
  const orgCapNumber = Number(orgMonthlyUsdLimit) || 0;

  return (
    <div
      data-testid="onboarding-wizard-page"
      className="min-h-screen bg-canvas text-ink"
    >
      {/* Top Sticky Preline Header */}
      <header className="sticky top-0 z-20 border-b border-line bg-card/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-3 px-5 py-3.5 lg:px-8">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-line bg-card shadow-2xs">
              <AntigravityLogo size={22} />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[15.5px] font-semibold tracking-tight text-ink">
                  First-Time Platform Setup
                </h1>
                <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-mid">
                  STEP {step} OF 4
                </span>
              </div>
              <p className="text-[11.5px] text-muted">
                {adminEmail
                  ? `Signed in as ${adminEmail} (Org Admin)`
                  : 'Antigravity Org Admin Onboarding'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <ThemeSegmentedToggle size="sm" />
            <button
              type="button"
              id="btn-onboarding-skip"
              data-testid="btn-onboarding-skip"
              onClick={onSkip}
              className="ledger-btn-secondary text-xs"
            >
              Skip for now / Go to Ops Console
              <ExternalLink className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* 4-Step Horizontal Stepper Bar */}
        <div className="border-t border-line bg-paper/90">
          <nav
            aria-label="Onboarding progress"
            className="mx-auto grid max-w-[1160px] grid-cols-2 gap-2 px-5 py-2.5 sm:grid-cols-4 lg:px-8"
          >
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
              const hasConfiguredMappings = Boolean(
                status?.mappings && status.mappings.length > 0,
              );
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
                  onClick={() => goToStep(item.step)}
                  className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                    isCurrent
                      ? 'border-plot bg-card shadow-2xs ring-1 ring-plot/20'
                      : isDone
                        ? 'border-status-healthy-border bg-positive-soft/45 hover:bg-positive-soft/75'
                        : 'border-line bg-card/70 hover:bg-card'
                  }`}
                >
                  <span
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono-tabular text-[11px] font-semibold ${
                      isCurrent
                        ? 'bg-plot text-white'
                        : isDone
                          ? 'bg-positive text-white'
                          : 'border border-line-strong bg-well text-mid'
                    }`}
                  >
                    {isDone && !isCurrent ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : item.step}
                  </span>
                  <div className="min-w-0">
                    <span className="block truncate text-xs font-semibold text-ink">
                      {item.shortLabel}
                    </span>
                    <span className="block truncate text-[10.5px] text-muted">
                      {isDone ? 'Saved' : isCurrent ? 'In progress' : 'Pending'}
                    </span>
                  </div>
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Step Content */}
      <main className="mx-auto max-w-[1160px] px-5 py-7 lg:px-8">
        {loading && !status ? (
          <LoadingLedger rows={5} />
        ) : loadError && !status ? (
          <ErrorBanner message={loadError} onRetry={() => void loadWizardStatus(true)} />
        ) : (
          <div className="space-y-5">
            {/* Step Section Heading */}
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="text-[20px] font-semibold tracking-tight text-ink-primary">
                  {step}. {currentMeta.title}
                </h2>
                <p className="mt-1 text-xs text-ink-secondary">{currentMeta.subtitle}</p>
              </div>
              {status?.capabilities ? (
                <div className="flex flex-wrap items-center gap-2">
                  <StatusTag
                    label={`AUTH: ${formatAuthModeLabel(status.capabilities.authMode).toUpperCase()}`}
                    tone="cobalt"
                    mono
                  />
                  <StatusTag
                    label={
                      status.capabilities.telemetrySource === 'bigquery'
                        ? 'LIVE BIGQUERY'
                        : 'SQL LEDGER'
                    }
                    tone={status.capabilities.telemetrySource === 'bigquery' ? 'healthy' : 'neutral'}
                    mono
                  />
                </div>
              ) : null}
            </div>

            {stepError ? (
              <div
                role="alert"
                data-testid="onboarding-step-error"
                className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-4 py-3 text-xs text-status-blocked"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{stepError}</span>
              </div>
            ) : null}

            {/* ============================================================= */}
            {/* STEP 1: CONNECT CUSTOMER IDP (OR STANDALONE NO-IDP)           */}
            {/* ============================================================= */}
            {step === 1 ? (
              <form
                onSubmit={handleSaveStep1}
                data-testid="onboarding-step-1"
                className="space-y-5"
              >
                <section className="ledger-surface space-y-5 p-5">
                  {/* ONB-07: Deployment Profile Selector (Enterprise vs Government / Citizen ThaID) */}
                  <div>
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
                        Deployment Profile
                      </p>
                      <button
                        type="button"
                        id="btn-onboarding-thaid-preset"
                        data-testid="btn-onboarding-thaid-preset"
                        onClick={handleApplyThaiIdOnboardingPreset}
                        className="inline-flex items-center gap-1 rounded-md border border-accent-border bg-accent-subtle/70 px-2.5 py-1 text-[11px] font-medium text-blue-5 transition-colors hover:bg-blue-1"
                      >
                        <Sparkles className="h-3 w-3" />
                        Apply ThaID OIDC Preset
                      </button>
                    </div>
                    <div
                      role="radiogroup"
                      aria-label="Deployment profile selection"
                      className="grid grid-cols-1 gap-3 md:grid-cols-2"
                    >
                      <button
                        type="button"
                        id="onboarding-profile-enterprise"
                        data-testid="onboarding-profile-enterprise"
                        onClick={() => setDeploymentProfile('enterprise')}
                        className={`rounded-lg border p-4 text-left transition-colors ${
                          deploymentProfile === 'enterprise'
                            ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                            : 'border-border bg-surface hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13.5px] font-semibold text-ink-primary">
                            Enterprise Organization
                          </span>
                          <StatusTag
                            label="ENTERPRISE"
                            tone={deploymentProfile === 'enterprise' ? 'healthy' : 'neutral'}
                            mono
                          />
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                          Corporate engineering teams using Workspace, Entra ID, or enterprise OIDC
                          with Org / BU / Team budgets and MDM support.
                        </p>
                      </button>

                      <button
                        type="button"
                        id="onboarding-profile-gov-citizen"
                        data-testid="onboarding-profile-gov-citizen"
                        onClick={handleApplyThaiIdOnboardingPreset}
                        className={`rounded-lg border p-4 text-left transition-colors ${
                          deploymentProfile === 'government_citizen'
                            ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                            : 'border-border bg-surface hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13.5px] font-semibold text-ink-primary">
                            Government / Citizen (ThaID)
                          </span>
                          <StatusTag
                            label="THAID · ZERO STATIC KEY"
                            tone={
                              deploymentProfile === 'government_citizen' ? 'healthy' : 'neutral'
                            }
                            mono
                          />
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                          National digital ID (DOPA ThaID / DGA) preset with PDPA-safe{' '}
                          <code className="font-mono-tabular">pid</code> deduplication and Phase 1
                          static keys permanently closed.
                        </p>
                      </button>
                    </div>
                  </div>

                  <div className="rounded-md border border-accent-border bg-accent-subtle/65 px-3.5 py-2.5 text-xs leading-relaxed text-ink-secondary">
                    <strong className="font-semibold text-ink-primary">
                      Enterprise Gateway Auth (No GCP WIF Pool Required):
                    </strong>{' '}
                    Whether your organization uses Google Cloud Identity / Workspace or BYOID
                    (Microsoft Entra ID, Okta, ThaID), users sign in to{' '}
                    <strong className="font-semibold text-ink-primary">this Control Plane</strong>{' '}
                    and Antigravity connects straight to the Gateway — no Google Cloud Workforce
                    Identity Federation (WIF) pool and no per-user{' '}
                    <code className="font-mono-tabular">roles/aiplatform.user</code> IAM grants are
                    needed.
                  </div>
                  <div>
                    <p className="mb-2.5 text-xs font-semibold tracking-wide text-ink-secondary uppercase">
                      Select Customer Identity Provider
                    </p>
                    <div
                      role="radiogroup"
                      aria-label="Identity provider selection"
                      className="grid grid-cols-1 gap-3 md:grid-cols-2"
                    >
                      {(
                        [
                          {
                            id: 'gcp_cloud_identity' as IdpProvider,
                            title: 'Google Cloud Identity / Workspace',
                            badge: 'GCP IAP + Cloud Identity Groups API',
                            desc: 'Verify corporate Workspace accounts via IAP or OIDC and sync live Google Groups via keyless ADC.',
                          },
                          {
                            id: 'entra_id' as IdpProvider,
                            title: 'Microsoft Entra ID',
                            badge: 'OIDC PKCE SSO + Microsoft Graph API',
                            desc: 'Browser PKCE single sign-in and automated security group reconciliation via Microsoft Graph.',
                          },
                          {
                            id: 'generic_oidc' as IdpProvider,
                            title: 'Generic OIDC (ThaID / Okta / Ping)',
                            badge: 'OIDC PKCE + Claims',
                            desc: 'Standards-compliant OIDC Authorization Code + PKCE with group and national ID claim support.',
                          },
                          {
                            id: 'standalone_local' as IdpProvider,
                            title: 'Standalone Local (No IdP)',
                            badge: 'Optional · No External IdP',
                            desc: 'Manage users directly in PostgreSQL with scrypt passwords and HTTP-only signed session cookies.',
                          },
                        ] as const
                      ).map((opt) => {
                        const selected =
                          opt.id === 'standalone_local'
                            ? isStandaloneProvider(activeProvider)
                            : activeProvider === opt.id;
                        const incompatReason = getIdpIncompatibilityReason(currentAuthMode, opt.id);
                        const isDisabled = Boolean(incompatReason);
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            id={`onboarding-provider-${opt.id}`}
                            data-testid={`onboarding-provider-${opt.id}`}
                            disabled={isDisabled}
                            aria-disabled={isDisabled}
                            onClick={() => {
                              if (isDisabled) return;
                              setActiveProvider(opt.id);
                              setIdpTestResult(null);
                            }}
                            className={`rounded-lg border p-4 text-left transition-colors ${
                              isDisabled
                                ? 'cursor-not-allowed border-border bg-surface-subtle/50 opacity-60'
                                : selected
                                  ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                                  : 'border-border bg-surface hover:bg-surface-hover'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[13.5px] font-semibold text-ink-primary">
                                {opt.title}
                              </span>
                              <StatusTag
                                label={isDisabled ? 'INCOMPATIBLE' : opt.badge}
                                tone={isDisabled ? 'neutral' : selected ? 'healthy' : 'neutral'}
                                mono
                              />
                            </div>
                            <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                              {opt.desc}
                            </p>
                            {incompatReason ? (
                              <p
                                data-testid={`onboarding-provider-disabled-${opt.id}`}
                                className="mt-2 text-[11px] font-medium text-status-alert"
                              >
                                {incompatReason}
                              </p>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Provider-specific fields */}
                  {activeProvider === 'gcp_cloud_identity' ? (
                    <div className="space-y-4 rounded-lg border border-border bg-surface-subtle/40 p-5">
                      <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                        <div>
                          <label htmlFor="onboarding-gcp-domain" className="ledger-label">
                            Workspace / Cloud Identity Domain
                          </label>
                          <input
                            id="onboarding-gcp-domain"
                            data-testid="onboarding-gcp-domain"
                            type="text"
                            placeholder="company.example.com"
                            value={gcpDomain}
                            onChange={(e) => setGcpDomain(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">
                            Primary corporate Google Workspace or Cloud Identity domain.
                          </p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-gcp-customer-id" className="ledger-label">
                            Directory Customer ID
                          </label>
                          <input
                            id="onboarding-gcp-customer-id"
                            data-testid="onboarding-gcp-customer-id"
                            type="text"
                            placeholder="C01234567"
                            value={gcpCustomerId}
                            onChange={(e) => setGcpCustomerId(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">
                            Found in Google Admin Console under Account settings.
                          </p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-gcp-client-id" className="ledger-label">
                            OAuth 2.0 Client ID
                          </label>
                          <input
                            id="onboarding-gcp-client-id"
                            data-testid="onboarding-gcp-client-id"
                            type="text"
                            placeholder="123456789012-abc.apps.googleusercontent.com"
                            value={gcpClientId}
                            onChange={(e) => setGcpClientId(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">
                            Optional — required only for direct browser OIDC SSO (not needed for IAP).
                          </p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-sync-interval" className="ledger-label">
                            Directory Sync Interval (Minutes)
                          </label>
                          <input
                            id="onboarding-sync-interval"
                            type="number"
                            min="5"
                            max="1440"
                            value={syncIntervalMinutes}
                            onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">
                            Background group reconciliation cadence (5 to 1,440 minutes).
                          </p>
                        </div>
                      </div>

                      {/* Copyable Control Plane Service Account email + Groups Reader note */}
                      <div className="rounded-md border border-accent-border bg-accent-subtle/60 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-blue-5">
                            Control Plane Service Account (Keyless Cloud Identity Sync)
                          </span>
                          {serviceAccountEmail ? (
                            <button
                              type="button"
                              data-testid="btn-copy-sa-email"
                              onClick={() => {
                                void navigator.clipboard.writeText(serviceAccountEmail);
                                setCopiedSaEmail(true);
                                window.setTimeout(() => setCopiedSaEmail(false), 1800);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-accent-border bg-card px-2 py-0.5 text-[11px] font-medium text-blue-5 hover:bg-surface-hover"
                            >
                              {copiedSaEmail ? (
                                <Check className="h-3 w-3 text-status-healthy" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              {copiedSaEmail ? 'Copied' : 'Copy SA Email'}
                            </button>
                          ) : null}
                        </div>
                        <code
                          data-testid="onboarding-sa-email"
                          className="mt-1.5 block truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-[11.5px] text-ink-primary"
                        >
                          {serviceAccountEmail ??
                            '<control-plane-sa>@<project-id>.iam.gserviceaccount.com (auto-detected on Cloud Run)'}
                        </code>
                        <p className="mt-1.5 text-[11.5px] text-ink-secondary">
                          Assign <strong className="font-semibold text-ink-primary">Groups Reader</strong>{' '}
                          to this service account in Google Admin Console (
                          <code className="font-mono-tabular">
                            admin.google.com → Account → Admin roles → Groups Reader
                          </code>
                          ) to enable live group discovery &amp; directory sync.
                        </p>
                      </div>
                    </div>
                  ) : activeProvider === 'entra_id' ? (
                    <div className="space-y-4 rounded-lg border border-border bg-surface-subtle/40 p-5">
                      <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                        <div>
                          <label htmlFor="onboarding-entra-tenant" className="ledger-label">
                            Entra Tenant ID
                          </label>
                          <input
                            id="onboarding-entra-tenant"
                            data-testid="onboarding-entra-tenant"
                            type="text"
                            placeholder="00000000-0000-0000-0000-000000000000"
                            value={entraTenantId}
                            onChange={(e) => setEntraTenantId(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Microsoft Entra directory tenant UUID.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-entra-client" className="ledger-label">
                            Application Client ID
                          </label>
                          <input
                            id="onboarding-entra-client"
                            data-testid="onboarding-entra-client"
                            type="text"
                            placeholder="11111111-1111-1111-1111-111111111111"
                            value={entraClientId}
                            onChange={(e) => setEntraClientId(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Enterprise App Registration client UUID.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-entra-issuer" className="ledger-label">
                            OIDC Issuer URL
                          </label>
                          <input
                            id="onboarding-entra-issuer"
                            data-testid="onboarding-entra-issuer"
                            type="url"
                            placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                            value={entraIssuerUrl}
                            onChange={(e) => setEntraIssuerUrl(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Must be HTTPS v2.0 discovery issuer.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-sync-interval-entra" className="ledger-label">
                            Directory Sync Interval (Minutes)
                          </label>
                          <input
                            id="onboarding-sync-interval-entra"
                            type="number"
                            min="5"
                            max="1440"
                            value={syncIntervalMinutes}
                            onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Microsoft Graph polling cadence (5–1,440 min).</p>
                        </div>
                      </div>

                      <div className="rounded-md border border-accent-border bg-accent-subtle/60 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-blue-5">
                            OIDC Redirect URI &amp; Microsoft Graph Permissions
                          </span>
                          <button
                            type="button"
                            data-testid="btn-copy-redirect-uri"
                            onClick={() => {
                              void navigator.clipboard.writeText(oidcRedirectUri);
                              setCopiedRedirectUri(true);
                              window.setTimeout(() => setCopiedRedirectUri(false), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-accent-border bg-card px-2 py-0.5 text-[11px] font-medium text-blue-5 hover:bg-surface-hover"
                          >
                            {copiedRedirectUri ? (
                              <Check className="h-3 w-3 text-status-healthy" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            {copiedRedirectUri ? 'Copied' : 'Copy Redirect URI'}
                          </button>
                        </div>
                        <code
                          data-testid="onboarding-redirect-uri"
                          className="mt-1.5 block truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-[11.5px] text-ink-primary"
                        >
                          {oidcRedirectUri}
                        </code>
                        <p className="mt-1.5 text-[11.5px] text-ink-secondary">
                          Store the App Registration client secret in Secret Manager (
                          <code className="font-mono-tabular font-medium text-ink-primary">
                            agy-oidc-client-secret
                          </code>
                          ) and grant admin-consented Microsoft Graph Application permissions{' '}
                          <code className="font-mono-tabular font-medium text-ink-primary">
                            GroupMember.Read.All
                          </code>{' '}
                          &amp;{' '}
                          <code className="font-mono-tabular font-medium text-ink-primary">
                            User.Read.All
                          </code>
                          .
                        </p>
                      </div>
                    </div>
                  ) : activeProvider === 'generic_oidc' ? (
                    <div className="space-y-4 rounded-lg border border-border bg-surface-subtle/40 p-5">
                      <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                        <div className="md:col-span-2">
                          <label htmlFor="onboarding-oidc-issuer" className="ledger-label">
                            OIDC Issuer URL
                          </label>
                          <input
                            id="onboarding-oidc-issuer"
                            data-testid="onboarding-oidc-issuer"
                            type="url"
                            placeholder="https://idp.company.example.com/oauth2/default"
                            value={oidcIssuerUrl}
                            onChange={(e) => setOidcIssuerUrl(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">
                            HTTPS OIDC discovery issuer exposing .well-known/openid-configuration.
                          </p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-oidc-client-id" className="ledger-label">
                            OIDC Client ID
                          </label>
                          <input
                            id="onboarding-oidc-client-id"
                            data-testid="onboarding-oidc-client-id"
                            type="text"
                            placeholder="0oa1bcdef234567890"
                            value={oidcClientId}
                            onChange={(e) => setOidcClientId(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Registered OAuth 2.0 / OIDC client identifier.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-oidc-groups-claim" className="ledger-label">
                            Groups Claim Name
                          </label>
                          <input
                            id="onboarding-oidc-groups-claim"
                            data-testid="onboarding-oidc-groups-claim"
                            type="text"
                            placeholder="groups"
                            value={oidcGroupsClaim}
                            onChange={(e) => setOidcGroupsClaim(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">JWT or userinfo claim carrying user group arrays.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-oidc-scopes" className="ledger-label">
                            OIDC Scopes
                          </label>
                          <input
                            id="onboarding-oidc-scopes"
                            data-testid="onboarding-oidc-scopes"
                            type="text"
                            placeholder="openid pid given_name family_name email"
                            value={oidcScopes}
                            onChange={(e) => setOidcScopes(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Space-separated OIDC scopes requested during login.</p>
                        </div>
                        <div>
                          <label htmlFor="onboarding-oidc-citizen-claim" className="ledger-label">
                            Citizen ID Claim (Optional · ThaID)
                          </label>
                          <input
                            id="onboarding-oidc-citizen-claim"
                            data-testid="onboarding-oidc-citizen-claim"
                            type="text"
                            placeholder="pid"
                            value={oidcCitizenIdClaim}
                            onChange={(e) => setOidcCitizenIdClaim(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                          <p className="ledger-hint">Hashed via HMAC-SHA256 for 1-citizen = 1-grant deduplication.</p>
                        </div>
                        <div className="md:col-span-2">
                          <label htmlFor="onboarding-oidc-acr" className="ledger-label">
                            ACR Values (Optional · IAL Level)
                          </label>
                          <input
                            id="onboarding-oidc-acr"
                            data-testid="onboarding-oidc-acr"
                            type="text"
                            placeholder="e.g. ial2.3"
                            value={oidcAcrValues}
                            onChange={(e) => setOidcAcrValues(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                        </div>
                      </div>

                      <div className="rounded-md border border-accent-border bg-accent-subtle/60 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-blue-5">
                            OIDC Redirect URI (Authorization Code + PKCE)
                          </span>
                          <button
                            type="button"
                            data-testid="btn-copy-redirect-uri"
                            onClick={() => {
                              void navigator.clipboard.writeText(oidcRedirectUri);
                              setCopiedRedirectUri(true);
                              window.setTimeout(() => setCopiedRedirectUri(false), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-accent-border bg-card px-2 py-0.5 text-[11px] font-medium text-blue-5 hover:bg-surface-hover"
                          >
                            {copiedRedirectUri ? (
                              <Check className="h-3 w-3 text-status-healthy" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            {copiedRedirectUri ? 'Copied' : 'Copy Redirect URI'}
                          </button>
                        </div>
                        <code
                          data-testid="onboarding-redirect-uri"
                          className="mt-1.5 block truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-[11.5px] text-ink-primary"
                        >
                          {oidcRedirectUri}
                        </code>
                        <p className="mt-1.5 text-[11.5px] text-ink-secondary">
                          Configure your IdP to include user group memberships in the{' '}
                          <code className="font-mono-tabular font-medium text-ink-primary">
                            {oidcGroupsClaim || 'groups'}
                          </code>{' '}
                          ID token or userinfo claim.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3.5 rounded-lg border border-border bg-surface-subtle/40 p-4 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <label className="flex items-center gap-2.5 font-semibold text-ink-primary">
                          <input
                            id="onboarding-allow-local-reg"
                            data-testid="onboarding-allow-local-reg"
                            type="checkbox"
                            checked={allowLocalSelfRegistration}
                            onChange={(e) => setAllowLocalSelfRegistration(e.target.checked)}
                            className="h-4 w-4 accent-accent"
                          />
                          Allow developer self-registration
                        </label>
                        <StatusTag
                          label={
                            status?.capabilities?.selfServeInviteRequired
                              ? 'INVITE CODE ENFORCED'
                              : 'NO INVITE CODE SET'
                          }
                          tone={status?.capabilities?.selfServeInviteRequired ? 'cobalt' : 'neutral'}
                          mono
                        />
                      </div>
                      <p className="leading-relaxed text-ink-secondary">
                        When disabled, the login screen displays only Email + Password Sign-In and
                        accounts are provisioned directly by your platform administrator.
                      </p>
                      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                        <span className="text-ink-muted">Domain allowlist:</span>
                        {status?.capabilities?.selfServeAllowedDomains?.length ? (
                          status.capabilities.selfServeAllowedDomains.map((dom) => (
                            <span
                              key={dom}
                              className="rounded border border-border bg-surface px-2 py-0.5 font-mono-tabular text-[11px] text-ink-primary"
                            >
                              @{dom}
                            </span>
                          ))
                        ) : (
                          <span className="font-mono-tabular text-ink-secondary">
                            Any domain (restrict via SELF_SERVE_ALLOWED_DOMAINS env)
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Auto-offboard toggle + Test IdP & Discover Live Groups */}
                  <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
                    {!isStandalone ? (
                      <label className="flex items-center gap-2.5 text-xs font-medium text-ink-primary">
                        <input
                          id="onboarding-auto-offboard"
                          data-testid="onboarding-auto-offboard"
                          type="checkbox"
                          checked={autoOffboardEnabled}
                          onChange={(e) => setAutoOffboardEnabled(e.target.checked)}
                          className="h-4 w-4 accent-accent"
                        />
                        Auto-offboard users and revoke LiteLLM virtual keys on directory removal
                      </label>
                    ) : (
                      <span className="text-xs text-ink-muted">
                        Standalone mode uses local PostgreSQL accounts with instant admin key
                        revocation.
                      </span>
                    )}

                    <button
                      type="button"
                      id="btn-onboarding-test-idp"
                      data-testid="btn-onboarding-test-idp"
                      disabled={testingIdp}
                      onClick={() => void handleTestIdp()}
                      className="ledger-btn-secondary"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${testingIdp ? 'animate-spin' : ''}`} />
                      {testingIdp
                        ? 'Testing & Discovering…'
                        : 'Test IdP & Discover Live Groups'}
                    </button>
                  </div>

                  {/* Discovery & Live Group Result Panel */}
                  {testingIdp || (idpTestResult?.checks && idpTestResult.checks.length > 0) ? (
                    <div data-testid="onboarding-idp-test-result">
                      <IdpLiveTestChecklist
                        result={
                          idpTestResult?.checks && idpTestResult.checks.length > 0
                            ? ({
                                ...idpTestResult,
                                overallStatus:
                                  idpTestResult.overallStatus ??
                                  (idpTestResult.ok ? 'passed' : 'failed'),
                                canApply: idpTestResult.canApply ?? idpTestResult.ok,
                                testedAt: idpTestResult.testedAt ?? new Date().toISOString(),
                                totalLatencyMs: idpTestResult.totalLatencyMs ?? 0,
                                checks: idpTestResult.checks,
                                userPreview: idpTestResult.userPreview ?? null,
                              } satisfies IdpLiveTestResponse)
                            : null
                        }
                        loading={testingIdp}
                        onRerun={() => void handleTestIdp()}
                      />
                    </div>
                  ) : idpTestResult ? (
                    <div
                      data-testid="onboarding-idp-test-result"
                      className={`space-y-2.5 rounded-lg border px-4 py-3.5 text-xs ${
                        idpTestResult.ok
                          ? 'border-status-healthy-border bg-status-healthy-bg/65 text-ink-primary'
                          : 'border-status-blocked-border bg-status-blocked-bg/65 text-ink-primary'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {idpTestResult.ok ? (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
                          ) : (
                            <XCircle className="h-4 w-4 shrink-0 text-status-blocked" />
                          )}
                          <span
                            className={`font-semibold ${
                              idpTestResult.ok ? 'text-status-healthy' : 'text-status-blocked'
                            }`}
                          >
                            {idpTestResult.ok
                              ? 'OIDC discovery verified'
                              : 'OIDC discovery check failed'}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {idpTestResult.directorySyncMode ? (
                            <StatusTag
                              label={formatSyncModeLabel(idpTestResult.directorySyncMode)}
                              tone={
                                idpTestResult.directorySyncMode === 'directory_api_live'
                                  ? 'healthy'
                                  : idpTestResult.directorySyncMode === 'jit_claims_only'
                                    ? 'alert'
                                    : 'neutral'
                              }
                              mono
                            />
                          ) : null}
                          <StatusTag
                            label={`${idpTestResult.discoveredGroups?.length ?? 0} GROUPS DISCOVERED`}
                            tone={
                              (idpTestResult.discoveredGroups?.length ?? 0) > 0
                                ? 'cobalt'
                                : 'neutral'
                            }
                            mono
                          />
                        </div>
                      </div>

                      <p className="text-ink-primary">{idpTestResult.message}</p>

                      {idpTestResult.issuer ? (
                        <p className="font-mono-tabular text-[11px] text-ink-secondary">
                          Issuer: {idpTestResult.issuer}
                        </p>
                      ) : null}

                      {idpTestResult.directorySyncMessage ? (
                        <p
                          data-testid="onboarding-directory-sync-msg"
                          className="rounded border border-border/80 bg-surface/80 px-3 py-2 text-[11.5px] leading-relaxed text-ink-secondary"
                        >
                          {idpTestResult.directorySyncMessage}
                        </p>
                      ) : null}

                      {idpTestResult.discoveredGroups &&
                      idpTestResult.discoveredGroups.length > 0 ? (
                        <div className="space-y-1.5 pt-1">
                          <p className="text-[11px] font-semibold text-ink-secondary">
                            Discovered groups (saved for Step 3 autocomplete):
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {idpTestResult.discoveredGroups.slice(0, 8).map((g) => (
                              <span
                                key={g.groupId}
                                className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2 py-0.5 text-[11px]"
                              >
                                <span className="font-medium text-ink-primary">
                                  {g.displayName}
                                </span>
                                <code className="font-mono-tabular text-[10px] text-ink-muted">
                                  {g.groupId}
                                </code>
                              </span>
                            ))}
                            {idpTestResult.discoveredGroups.length > 8 ? (
                              <span className="rounded border border-border bg-surface-subtle px-2 py-0.5 font-mono-tabular text-[11px] text-ink-muted">
                                +{idpTestResult.discoveredGroups.length - 8} more
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </section>

                <div className="flex items-center justify-end gap-3">
                  <button
                    type="submit"
                    id="btn-onboarding-save-step1"
                    data-testid="btn-onboarding-save-step1"
                    disabled={savingStep1}
                    className="ledger-btn-primary px-5 py-2.5"
                  >
                    {savingStep1 ? 'Saving…' : 'Save & Continue to Org & Billing'}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </form>
            ) : null}

            {/* ============================================================= */}
            {/* STEP 2: ORGANIZATION, TEAMS & BILLING GUARDRAILS              */}
            {/* ============================================================= */}
            {step === 2 ? (
              <form
                onSubmit={handleSaveStep2}
                data-testid="onboarding-step-2"
                className="space-y-5"
              >
                {/* Organization & Starter BU / Team Caps */}
                <section className="ledger-surface space-y-5 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                    <div className="flex items-center gap-2">
                      <Building2 className="h-4 w-4 text-accent" />
                      <div>
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          Organization Ceiling, Business Units &amp; Teams
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Define your teams before mapping IdP groups in Step 3. Monthly USD caps sync
                          atomically to Redis on save.
                        </p>
                      </div>
                    </div>
                    <StatusTag label="100% VERTEX AI PAY-AS-YOU-GO · NO SEAT LICENSES" tone="cobalt" mono />
                  </div>

                  <div className="grid grid-cols-1 items-start gap-x-5 gap-y-4 md:grid-cols-2">
                    <div className="md:col-span-2">
                      <label htmlFor="onboarding-org-name" className="ledger-label">
                        Organization Name
                      </label>
                      <input
                        id="onboarding-org-name"
                        data-testid="onboarding-org-name"
                        type="text"
                        required
                        minLength={2}
                        placeholder="Acme Enterprise AI"
                        value={orgName}
                        onChange={(e) => setOrgName(e.target.value)}
                        className="ledger-input"
                      />
                    </div>
                    <div>
                      <label htmlFor="onboarding-org-cc" className="ledger-label">
                        Cost Center Code
                      </label>
                      <input
                        id="onboarding-org-cc"
                        type="text"
                        placeholder="CC-AI-PLATFORM"
                        value={orgCostCenter}
                        onChange={(e) => setOrgCostCenter(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">Optional FinOps chargeback cost center tag.</p>
                    </div>
                    <div>
                      <label htmlFor="onboarding-org-limit" className="ledger-label">
                        Org Monthly Cap (USD)
                      </label>
                      <input
                        id="onboarding-org-limit"
                        data-testid="onboarding-org-limit"
                        type="number"
                        min="0"
                        step="50"
                        value={orgMonthlyUsdLimit}
                        onChange={(e) => {
                          setOrgMonthlyUsdLimit(e.target.value);
                          setCapFieldErrors((prev) => {
                            if (!prev.org) return prev;
                            const next = { ...prev };
                            delete next.org;
                            return next;
                          });
                        }}
                        className={`ledger-input font-mono-tabular ${
                          capFieldErrors.org ? 'border-status-blocked' : ''
                        }`}
                      />
                      {capFieldErrors.org ? (
                        <p
                          role="alert"
                          data-testid="onboarding-org-limit-error"
                          className="mt-1 text-[11px] font-medium text-status-blocked"
                        >
                          {capFieldErrors.org}
                        </p>
                      ) : isExplicitZeroCap(orgMonthlyUsdLimit) ? (
                        <p
                          data-testid="onboarding-org-limit-zero-warn"
                          className="mt-1 text-[11px] font-medium text-status-alert"
                        >
                          Warning: $0 blocks all usage (hard stop).
                        </p>
                      ) : (
                        <p className="ledger-hint">Top-level monthly spend ceiling synced to Redis.</p>
                      )}
                    </div>
                  </div>

                  {/* Business Units & Teams Grid */}
                  <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                    <div className="rounded-lg border border-border bg-surface-subtle/35 p-4">
                      <div className="mb-3 flex items-center justify-between">
                        <h4 className="text-xs font-semibold text-ink-primary">
                          Business Units ({buRows.length})
                        </h4>
                        <span className="font-mono-tabular text-[11px] text-ink-muted">
                          Allocated: ${allocatedBuTotal.toLocaleString()} / $
                          {orgCapNumber.toLocaleString()}
                        </span>
                      </div>
                      <div className="space-y-2.5">
                        {buRows.map((bu) => {
                          const errKey = `bu:${bu.buId}`;
                          const buErr = capFieldErrors[errKey];
                          const buZero = !buErr && isExplicitZeroCap(bu.monthlyUsdLimit);
                          return (
                            <div
                              key={bu.buId}
                              className="space-y-1.5 rounded-md border border-border bg-surface p-2.5"
                            >
                              <div className="grid grid-cols-12 items-center gap-2">
                                <div className="col-span-7">
                                  <input
                                    type="text"
                                    aria-label={`Business unit name for ${bu.buId}`}
                                    value={bu.name}
                                    onChange={(e) =>
                                      setBuRows((prev) =>
                                        prev.map((item) =>
                                          item.buId === bu.buId
                                            ? { ...item, name: e.target.value }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="ledger-input py-1 text-xs"
                                  />
                                </div>
                                <div className="col-span-5">
                                  <div className="relative">
                                    <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono-tabular text-xs text-ink-muted">
                                      $
                                    </span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="50"
                                      aria-label={`Monthly cap for ${bu.name}`}
                                      value={bu.monthlyUsdLimit}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setBuRows((prev) =>
                                          prev.map((item) =>
                                            item.buId === bu.buId
                                              ? { ...item, monthlyUsdLimit: val }
                                              : item,
                                          ),
                                        );
                                        setCapFieldErrors((prev) => {
                                          if (!prev[errKey]) return prev;
                                          const next = { ...prev };
                                          delete next[errKey];
                                          return next;
                                        });
                                      }}
                                      className={`ledger-input py-1 pl-6 font-mono-tabular text-xs ${
                                        buErr ? 'border-status-blocked' : ''
                                      }`}
                                    />
                                  </div>
                                </div>
                              </div>
                              {buErr ? (
                                <p role="alert" className="text-[11px] font-medium text-status-blocked">
                                  {buErr}
                                </p>
                              ) : buZero ? (
                                <p className="text-[11px] font-medium text-status-alert">
                                  Warning: $0 blocks all usage for this BU.
                                </p>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Teams + Inline "+ Add Team" Form */}
                    <div className="rounded-lg border border-border bg-surface-subtle/35 p-4">
                      <div className="mb-3 flex items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold text-ink-primary">
                          Engineering Teams ({teamRows.length + pendingNewTeams.length})
                        </h4>
                        <button
                          type="button"
                          id="btn-onboarding-toggle-add-team"
                          data-testid="btn-onboarding-toggle-add-team"
                          onClick={() => setShowAddTeamForm((v) => !v)}
                          className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2.5 py-1 text-[11px] font-semibold text-accent hover:bg-surface-hover"
                        >
                          <Plus className="h-3 w-3" />
                          Add Team
                        </button>
                      </div>

                      <div className="space-y-2.5">
                        {teamRows.map((team) => {
                          const errKey = `team:${team.teamId}`;
                          const teamErr = capFieldErrors[errKey];
                          const teamZero = !teamErr && isExplicitZeroCap(team.monthlyUsdLimit);
                          return (
                            <div
                              key={team.teamId}
                              className="space-y-1.5 rounded-md border border-border bg-surface p-2.5"
                            >
                              <div className="grid grid-cols-12 items-center gap-2">
                                <div className="col-span-7">
                                  <input
                                    type="text"
                                    aria-label={`Team name for ${team.teamId}`}
                                    value={team.name}
                                    onChange={(e) =>
                                      setTeamRows((prev) =>
                                        prev.map((item) =>
                                          item.teamId === team.teamId
                                            ? { ...item, name: e.target.value }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="ledger-input py-1 text-xs"
                                  />
                                  <p className="mt-0.5 px-0.5 text-[10.5px] text-ink-muted">
                                    BU: {team.buName}
                                  </p>
                                </div>
                                <div className="col-span-5">
                                  <div className="relative">
                                    <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono-tabular text-xs text-ink-muted">
                                      $
                                    </span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="25"
                                      aria-label={`Monthly cap for ${team.name}`}
                                      value={team.monthlyUsdLimit}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setTeamRows((prev) =>
                                          prev.map((item) =>
                                            item.teamId === team.teamId
                                              ? { ...item, monthlyUsdLimit: val }
                                              : item,
                                          ),
                                        );
                                        setCapFieldErrors((prev) => {
                                          if (!prev[errKey]) return prev;
                                          const next = { ...prev };
                                          delete next[errKey];
                                          return next;
                                        });
                                      }}
                                      className={`ledger-input py-1 pl-6 font-mono-tabular text-xs ${
                                        teamErr ? 'border-status-blocked' : ''
                                      }`}
                                    />
                                  </div>
                                </div>
                              </div>
                              {teamErr ? (
                                <p role="alert" className="text-[11px] font-medium text-status-blocked">
                                  {teamErr}
                                </p>
                              ) : teamZero ? (
                                <p className="text-[11px] font-medium text-status-alert">
                                  Warning: $0 blocks all usage for this team.
                                </p>
                              ) : null}
                            </div>
                          );
                        })}

                        {/* Newly queued teams pending Step 2 save */}
                        {pendingNewTeams.map((nt) => (
                          <div
                            key={nt.localId}
                            data-testid="onboarding-pending-new-team"
                            className="flex items-center justify-between gap-2 rounded-md border border-accent-border bg-accent-subtle/60 p-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <StatusTag label="NEW" tone="cobalt" mono />
                                <span className="truncate font-semibold text-ink-primary">
                                  {nt.name}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate text-[10.5px] text-ink-muted">
                                BU: {nt.buName}
                                {nt.managerEmail ? ` · Mgr: ${nt.managerEmail}` : ''}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="font-mono-tabular text-xs font-semibold text-ink-primary">
                                ${Number(nt.monthlyUsdLimit).toLocaleString()}/mo
                              </span>
                              <button
                                type="button"
                                aria-label={`Remove new team ${nt.name}`}
                                onClick={() => removePendingNewTeam(nt.localId)}
                                className="rounded border border-border bg-surface p-1 text-ink-muted hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}

                        {/* Inline "+ Add Team" Form */}
                        {showAddTeamForm ? (
                          <div
                            data-testid="onboarding-add-team-form"
                            className="space-y-2.5 rounded-md border border-accent-border bg-surface p-3"
                          >
                            <p className="text-[11px] font-semibold tracking-wide text-accent uppercase">
                              New Engineering Team
                            </p>
                            <div className="grid grid-cols-1 items-start gap-x-4 gap-y-3 sm:grid-cols-2">
                              <div>
                                <label htmlFor="onboarding-new-team-bu" className="ledger-label">
                                  Business Unit
                                </label>
                                <select
                                  id="onboarding-new-team-bu"
                                  data-testid="onboarding-new-team-bu"
                                  value={newTeamBuId || buRows[0]?.buId || ''}
                                  onChange={(e) => setNewTeamBuId(e.target.value)}
                                  className="ledger-input"
                                >
                                  {buRows.map((b) => (
                                    <option key={b.buId} value={b.buId}>
                                      {b.name}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label htmlFor="onboarding-new-team-name" className="ledger-label">
                                  Team Name
                                </label>
                                <input
                                  id="onboarding-new-team-name"
                                  data-testid="onboarding-new-team-name"
                                  type="text"
                                  placeholder="e.g. Core Platform SRE"
                                  value={newTeamName}
                                  onChange={(e) => setNewTeamName(e.target.value)}
                                  className="ledger-input"
                                />
                              </div>
                              <div>
                                <label htmlFor="onboarding-new-team-limit" className="ledger-label">
                                  Monthly Cap (USD)
                                </label>
                                <input
                                  id="onboarding-new-team-limit"
                                  data-testid="onboarding-new-team-limit"
                                  type="number"
                                  min="0"
                                  step="50"
                                  value={newTeamLimit}
                                  onChange={(e) => {
                                    setNewTeamLimit(e.target.value);
                                    setCapFieldErrors((prev) => {
                                      if (!prev.newTeamLimit) return prev;
                                      const next = { ...prev };
                                      delete next.newTeamLimit;
                                      return next;
                                    });
                                  }}
                                  className={`ledger-input font-mono-tabular ${
                                    capFieldErrors.newTeamLimit ? 'border-status-blocked' : ''
                                  }`}
                                />
                                {capFieldErrors.newTeamLimit ? (
                                  <p role="alert" className="mt-1 text-[11px] font-medium text-status-blocked">
                                    {capFieldErrors.newTeamLimit}
                                  </p>
                                ) : isExplicitZeroCap(newTeamLimit) ? (
                                  <p className="mt-1 text-[11px] font-medium text-status-alert">
                                    Warning: $0 blocks all usage.
                                  </p>
                                ) : null}
                              </div>
                              <div>
                                <label htmlFor="onboarding-new-team-manager" className="ledger-label">
                                  Manager Email
                                </label>
                                <input
                                  id="onboarding-new-team-manager"
                                  data-testid="onboarding-new-team-manager"
                                  type="email"
                                  placeholder={adminEmail || 'manager@company.example.com'}
                                  value={newTeamManagerEmail}
                                  onChange={(e) => setNewTeamManagerEmail(e.target.value)}
                                  className="ledger-input"
                                />
                                <p className="ledger-hint">Optional — defaults to org admin.</p>
                              </div>
                            </div>
                            <div className="flex items-center justify-end gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() => {
                                  setShowAddTeamForm(false);
                                  setNewTeamName('');
                                  setNewTeamManagerEmail('');
                                }}
                                className="ledger-btn-secondary py-1 text-xs"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                id="btn-onboarding-queue-team"
                                data-testid="btn-onboarding-queue-team"
                                onClick={handleQueueNewTeam}
                                className="ledger-btn-primary py-1 text-xs"
                              >
                                <Plus className="h-3 w-3" />
                                Add to List
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Progressive Guardrail Thresholds */}
                <section className="ledger-surface space-y-4 p-5">
                  <div className="border-b border-border pb-3">
                    <h3 className="text-[14px] font-semibold text-ink-primary">
                      Progressive Budget Guardrail Thresholds
                    </h3>
                    <p className="text-xs text-ink-muted">
                      Synced atomically to Redis across Org, Business Unit, and Team policies for
                      deterministic alerts, Flash fallback routing, and fail-closed hard stops.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-3.5 md:grid-cols-4">
                    <div className="rounded-lg border border-border bg-surface-subtle/35 p-3">
                      <label
                        htmlFor="onboarding-alert-1"
                        className="block text-[11px] font-semibold text-status-alert uppercase"
                      >
                        Alert 1 (Notify)
                      </label>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          id="onboarding-alert-1"
                          type="number"
                          min="1"
                          max="100"
                          value={alertPct1}
                          onChange={(e) => setAlertPct1(e.target.value)}
                          className="ledger-input py-1 font-mono-tabular text-xs"
                        />
                        <span className="font-mono-tabular text-xs text-ink-muted">%</span>
                      </div>
                    </div>

                    <div className="rounded-lg border border-border bg-surface-subtle/35 p-3">
                      <label
                        htmlFor="onboarding-alert-2"
                        className="block text-[11px] font-semibold text-status-alert uppercase"
                      >
                        Alert 2 (Escalate)
                      </label>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          id="onboarding-alert-2"
                          type="number"
                          min="1"
                          max="100"
                          value={alertPct2}
                          onChange={(e) => setAlertPct2(e.target.value)}
                          className="ledger-input py-1 font-mono-tabular text-xs"
                        />
                        <span className="font-mono-tabular text-xs text-ink-muted">%</span>
                      </div>
                    </div>

                    <div className="rounded-lg border border-status-downgraded-border bg-status-downgraded-bg/35 p-3">
                      <label
                        htmlFor="onboarding-downgrade-pct"
                        className="block text-[11px] font-semibold text-status-downgraded uppercase"
                      >
                        Auto-Downgrade
                      </label>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          id="onboarding-downgrade-pct"
                          type="number"
                          min="1"
                          max="100"
                          value={downgradePct}
                          onChange={(e) => setDowngradePct(e.target.value)}
                          className="ledger-input py-1 font-mono-tabular text-xs"
                        />
                        <span className="font-mono-tabular text-xs text-ink-muted">%</span>
                      </div>
                    </div>

                    <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/35 p-3">
                      <label
                        htmlFor="onboarding-hardstop-pct"
                        className="block text-[11px] font-semibold text-status-blocked uppercase"
                      >
                        Hard Stop (429)
                      </label>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          id="onboarding-hardstop-pct"
                          type="number"
                          min="1"
                          max="100"
                          value={hardStopPct}
                          onChange={(e) => setHardStopPct(e.target.value)}
                          className="ledger-input py-1 font-mono-tabular text-xs"
                        />
                        <span className="font-mono-tabular text-xs text-ink-muted">%</span>
                      </div>
                    </div>
                  </div>
                </section>

                {/* Optional BigQuery Cloud Billing Export Table */}
                <section className="ledger-surface space-y-4 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
                    <div className="flex items-center gap-2">
                      <Database className="h-4 w-4 text-accent" />
                      <div>
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          BigQuery Cloud Billing Export Table (Optional)
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Cross-check daily gateway spend estimates against actual GCP Cloud Billing
                          net costs.
                        </p>
                      </div>
                    </div>
                    <StatusTag label="OPTIONAL" tone="neutral" mono />
                  </div>

                  <div>
                    <label htmlFor="onboarding-bq-table" className="ledger-label">
                      BigQuery Billing Export Table
                    </label>
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                      <input
                        id="onboarding-bq-table"
                        data-testid="onboarding-bq-table"
                        type="text"
                        placeholder="demo-ai-project.billing_export.gcp_billing_export_v1_012345_6789AB_CDEF01"
                        value={bqBillingExportTable}
                        onChange={(e) => {
                          setBqBillingExportTable(e.target.value);
                          setBillingTestResult(null);
                        }}
                        className="ledger-input flex-1 font-mono-tabular"
                      />
                      <button
                        type="button"
                        id="btn-onboarding-test-billing"
                        data-testid="btn-onboarding-test-billing"
                        disabled={testingBilling || !bqBillingExportTable.trim()}
                        onClick={() => void handleTestBillingTable()}
                        className="ledger-btn-secondary h-9 shrink-0 px-3.5"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${testingBilling ? 'animate-spin' : ''}`} />
                        {testingBilling ? 'Testing Table…' : 'Test BigQuery Table'}
                      </button>
                    </div>
                    <p className="ledger-hint">
                      Fully qualified <code className="font-mono-tabular">project.dataset.table</code>. Leaving blank safely displays Export Not Configured on FinOps Overview.
                    </p>
                  </div>

                  {billingTestResult ? (
                    <div
                      data-testid="onboarding-billing-test-result"
                      className={`flex items-start gap-2.5 rounded-lg border px-4 py-3 text-xs ${
                        billingTestResult.ok
                          ? 'border-status-healthy-border bg-status-healthy-bg/70 text-status-healthy'
                          : 'border-status-blocked-border bg-status-blocked-bg/70 text-status-blocked'
                      }`}
                    >
                      {billingTestResult.ok ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                      ) : (
                        <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      )}
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-semibold">
                          {billingTestResult.ok
                            ? 'BigQuery table read access verified'
                            : 'BigQuery table check failed'}
                        </p>
                        <p className="text-ink-primary">{billingTestResult.message}</p>
                        {billingTestResult.rowCountSampled !== undefined ? (
                          <p className="font-mono-tabular text-[11px] text-ink-secondary">
                            Sampled rows: {billingTestResult.rowCountSampled}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </section>

                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => goToStep(1)}
                    className="ledger-btn-secondary"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Connect IdP
                  </button>
                  <button
                    type="submit"
                    id="btn-onboarding-save-step2"
                    data-testid="btn-onboarding-save-step2"
                    disabled={savingStep2}
                    className="ledger-btn-primary px-5 py-2.5"
                  >
                    {savingStep2 ? 'Saving & Syncing…' : 'Save & Continue to Role Mapping'}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </form>
            ) : null}

            {/* ============================================================= */}
            {/* STEP 3: ROLE AUTHENTICATION & IDP GROUP AUTHORIZATION MAPPING */}
            {/* ============================================================= */}
            {step === 3 ? (
              <form
                onSubmit={handleSaveStep3}
                data-testid="onboarding-step-3"
                className="space-y-5"
              >
                {/* Visual 5-Role RBAC Permission Matrix */}
                <section className="ledger-surface overflow-hidden">
                  <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4 text-accent" />
                      <div>
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          5-Role RBAC Permission Matrix
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Enforced server-side across every Control Plane API route and UI workspace.
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table
                      data-testid="onboarding-rbac-matrix"
                      className="w-full min-w-[780px] border-collapse text-left text-xs"
                    >
                      <thead>
                        <tr>
                          <th className="ledger-th">Role</th>
                          <th className="ledger-th text-center">Ops Console</th>
                          <th className="ledger-th text-center">Budget Policies</th>
                          <th className="ledger-th text-center">Top-Up Approvals</th>
                          <th className="ledger-th text-center">Models &amp; Ops</th>
                          <th className="ledger-th text-center">Plane A FinOps</th>
                          <th className="ledger-th text-center">Plane B SOC Audit</th>
                          <th className="ledger-th text-center">Dev Portal</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {rbacMatrix.map((entry) => (
                          <tr key={entry.role} className="hover:bg-surface-hover">
                            <td className="px-3.5 py-3">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-ink-primary">
                                  {entry.label}
                                </span>
                                <code className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-ink-muted">
                                  {entry.role}
                                </code>
                              </div>
                              <p className="mt-0.5 max-w-sm text-[11px] text-ink-secondary">
                                {entry.description}
                              </p>
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.viewOverview} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.manageBudgets} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.approveTopups} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.manageModelsAndOps} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.viewFinopsLogs} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.viewSocAuditLogs} />
                            </td>
                            <td className="px-2 py-3 text-center">
                              <PermissionCell allowed={entry.permissions.useDeveloperPortal} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                {!isStandalone ? (
                  <>
                    {/* Role Assignment Mode Selector (Default: Platform-Managed Roles) */}
                    <section
                      data-testid="onboarding-role-mode-section"
                      className="ledger-surface space-y-4 p-5"
                    >
                      <div className="border-b border-border pb-3">
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          Role &amp; Lifecycle Assignment Mode
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Choose whether to manage roles inside this platform (Recommended) or
                          derive roles automatically from IdP security groups.
                        </p>
                      </div>

                      <div
                        role="radiogroup"
                        aria-label="Role management mode"
                        className="grid grid-cols-1 gap-3 md:grid-cols-2"
                      >
                        <button
                          type="button"
                          id="onboarding-role-mode-platform"
                          data-testid="onboarding-role-mode-platform"
                          role="radio"
                          aria-checked={roleManagementMode === 'platform_managed'}
                          onClick={() => setRoleManagementMode('platform_managed')}
                          className={`rounded-lg border p-4 text-left transition-colors ${
                            roleManagementMode === 'platform_managed'
                              ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                              : 'border-border bg-surface hover:bg-surface-hover'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-ink-primary">
                              Manage Roles in Platform (Recommended)
                            </span>
                            <StatusTag
                              label="RECOMMENDED"
                              tone={roleManagementMode === 'platform_managed' ? 'healthy' : 'neutral'}
                              mono
                            />
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                            IdP syncs users &amp; offboarding only — no IdP group mappings required.
                            Admins assign roles &amp; teams in this platform, and departing employees
                            are automatically offboarded &amp; revoked.
                          </p>
                        </button>

                        <button
                          type="button"
                          id="onboarding-role-mode-groups"
                          data-testid="onboarding-role-mode-groups"
                          role="radio"
                          aria-checked={roleManagementMode === 'idp_group_mapped'}
                          onClick={() => setRoleManagementMode('idp_group_mapped')}
                          className={`rounded-lg border p-4 text-left transition-colors ${
                            roleManagementMode === 'idp_group_mapped'
                              ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                              : 'border-border bg-surface hover:bg-surface-hover'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-ink-primary">
                              Map IdP Groups to Roles
                            </span>
                            <StatusTag
                              label="GROUP-MAPPED"
                              tone={roleManagementMode === 'idp_group_mapped' ? 'cobalt' : 'neutral'}
                              mono
                            />
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                            Map live Google Groups, Entra Security Groups, or OIDC claims directly to
                            Teams and RBAC roles on every sign-in and directory sync.
                          </p>
                        </button>
                      </div>

                      {roleManagementMode === 'platform_managed' ? (
                        <div className="max-w-md pt-1">
                          <label
                            htmlFor="onboarding-platform-default-team"
                            className="mb-1.5 block text-xs font-medium text-ink-secondary"
                          >
                            Default Team for Newly Synced IdP Users
                          </label>
                          <select
                            id="onboarding-platform-default-team"
                            data-testid="onboarding-platform-default-team"
                            value={defaultTeamId || availableTeams[0]?.teamId || ''}
                            onChange={(e) => setDefaultTeamId(e.target.value)}
                            className="ledger-input text-xs"
                          >
                            {availableTeams.map((t) => (
                              <option key={t.teamId} value={t.teamId}>
                                {t.name} ({t.buName})
                              </option>
                            ))}
                          </select>
                          <p className="ledger-hint">
                            New users imported from your IdP start as Developer in this team; admins
                            can promote or move users anytime under Budgets → People.
                          </p>
                        </div>
                      ) : null}
                    </section>

                    {roleManagementMode === 'idp_group_mapped' ? (
                      <>
                        {/* Shared datalist for discovered live groups autocomplete */}
                        <datalist id="onboarding-discovered-groups-datalist">
                          {discoveredGroups.map((g) => (
                            <option key={g.groupId} value={g.groupId}>
                              {g.displayName}
                            </option>
                          ))}
                        </datalist>

                        {/* Interactive IdP Group -> BU / Team / Role Mapping Builder */}
                        <section className="ledger-surface overflow-hidden">
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-[14px] font-semibold text-ink-primary">
                              IdP Group → BU / Team / Role Mapping Rules
                            </h3>
                            <StatusTag
                              label={formatIdpProviderLabel(activeProvider)}
                              tone="cobalt"
                            />
                            {discoveredGroups.length > 0 ? (
                              <StatusTag
                                label={`${discoveredGroups.length} LIVE GROUPS READY`}
                                tone="healthy"
                                mono
                              />
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-xs text-ink-muted">
                            Map discovered groups (or type any Group ID/email) to the Teams
                            configured in Step 2 (lower priority number wins).
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            id="btn-onboarding-discover-step3"
                            data-testid="btn-onboarding-discover-step3"
                            disabled={discoveringInStep3}
                            onClick={() => void handleDiscoverGroupsInStep3()}
                            className="ledger-btn-secondary text-xs"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${discoveringInStep3 ? 'animate-spin' : ''}`}
                            />
                            {discoveringInStep3 ? 'Discovering…' : 'Discover Live Groups'}
                          </button>
                          <button
                            type="button"
                            id="btn-onboarding-add-mapping"
                            data-testid="btn-onboarding-add-mapping"
                            onClick={() => handleAddMappingRow()}
                            className="ledger-btn-secondary text-xs"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            Add Custom Rule
                          </button>
                        </div>
                      </div>

                      {/* Quick-Pick Bar from Step 1 Discovered Groups */}
                      {discoveredGroups.length > 0 ? (
                        <div
                          data-testid="onboarding-discovered-quickpick"
                          className="flex flex-wrap items-center gap-2.5 border-b border-border bg-accent-subtle/40 px-5 py-3 text-xs"
                        >
                          <span className="font-semibold text-accent">Quick-pick live group:</span>
                          <select
                            aria-label="Select discovered IdP group"
                            value={selectedDiscoveredGroupId || discoveredGroups[0].groupId}
                            onChange={(e) => setSelectedDiscoveredGroupId(e.target.value)}
                            className="ledger-input max-w-md flex-1 py-1 text-xs"
                          >
                            {discoveredGroups.map((g) => (
                              <option key={g.groupId} value={g.groupId}>
                                {g.displayName} ({g.groupId})
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            id="btn-onboarding-add-discovered-group"
                            data-testid="btn-onboarding-add-discovered-group"
                            onClick={handleAddSelectedDiscoveredGroup}
                            className="ledger-btn-primary py-1.5 text-xs"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            Map Selected Group
                          </button>
                        </div>
                      ) : null}

                      {mappingRows.length > 0 && status?.completed ? (
                        <div className="border-b border-border bg-status-alert-bg/45 px-5 py-2 text-[11.5px] text-ink-secondary">
                          <strong className="font-semibold text-status-alert">Note:</strong> Saving
                          this step replaces the existing group mapping list atomically — keep any
                          rules you want to retain in the list below.
                        </div>
                      ) : null}

                      {mappingRows.length === 0 ? (
                        <div className="px-5 py-8 text-center text-xs text-ink-muted">
                          No IdP group mapping rules configured yet. Pick a discovered group above or
                          click <strong className="text-ink-primary">Add Custom Rule</strong> to map
                          a Group ID / email to a Team and RBAC role.
                        </div>
                      ) : (
                        <div className="divide-y divide-border">
                          {mappingRows.map((row, idx) => (
                            <div
                              key={row.localId}
                              data-testid={`onboarding-mapping-row-${idx}`}
                              className="space-y-3.5 p-4"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                                  Mapping Rule #{idx + 1}
                                </span>
                                <button
                                  type="button"
                                  aria-label="Remove mapping rule"
                                  onClick={() => removeMappingRow(row.localId)}
                                  className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Remove
                                </button>
                              </div>

                              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-3.5 md:grid-cols-2">
                                <div>
                                  <label className="ledger-label">Identity Provider</label>
                                  <select
                                    aria-label="Mapping identity provider"
                                    value={row.idpProvider}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, {
                                        idpProvider: e.target.value as IdpProvider,
                                      })
                                    }
                                    className="ledger-input"
                                  >
                                    <option value="gcp_cloud_identity">Google Cloud Identity</option>
                                    <option value="entra_id">Microsoft Entra ID</option>
                                    <option value="generic_oidc">Generic OIDC SSO</option>
                                  </select>
                                </div>

                                <div>
                                  <label className="ledger-label">IdP Group ID / Email</label>
                                  <input
                                    type="text"
                                    aria-label="IdP Group ID or email"
                                    list="onboarding-discovered-groups-datalist"
                                    placeholder="ai-admins@company.example.com"
                                    value={row.idpGroupId}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, { idpGroupId: e.target.value })
                                    }
                                    className="ledger-input font-mono-tabular"
                                  />
                                </div>

                                <div>
                                  <label className="ledger-label">Group Display Label</label>
                                  <input
                                    type="text"
                                    aria-label="Group display label"
                                    placeholder="Platform Engineering"
                                    value={row.idpGroupName}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, { idpGroupName: e.target.value })
                                    }
                                    className="ledger-input"
                                  />
                                </div>

                                <div>
                                  <label className="ledger-label">Target Team</label>
                                  <select
                                    aria-label="Target team"
                                    value={row.teamId}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, { teamId: e.target.value })
                                    }
                                    className="ledger-input"
                                  >
                                    {availableTeams.map((t) => (
                                      <option key={t.teamId} value={t.teamId}>
                                        {t.name} ({t.buName})
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                <div>
                                  <label className="ledger-label">Assigned RBAC Role</label>
                                  <select
                                    aria-label="Assigned RBAC role"
                                    value={row.assignedRole}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, {
                                        assignedRole: e.target.value as UserRole,
                                      })
                                    }
                                    className="ledger-input"
                                  >
                                    <option value="developer">Developer</option>
                                    <option value="team_manager">Team Manager</option>
                                    <option value="bu_admin">BU Admin</option>
                                    <option value="org_admin">Org Admin</option>
                                    <option value="finops_viewer">FinOps Viewer</option>
                                  </select>
                                </div>

                                <div>
                                  <label className="ledger-label">Match Priority</label>
                                  <input
                                    type="number"
                                    aria-label="Match priority"
                                    min="1"
                                    max="1000"
                                    value={row.priority}
                                    onChange={(e) =>
                                      updateMappingRow(row.localId, { priority: e.target.value })
                                    }
                                    className="ledger-input font-mono-tabular"
                                  />
                                  <p className="ledger-hint">Lower numbers match first.</p>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Unmapped Authenticated User Policy Selector */}
                    <section
                      data-testid="onboarding-unmapped-policy-section"
                      className="ledger-surface space-y-4 p-5"
                    >
                      <div className="border-b border-border pb-3">
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          Unmapped Authenticated User Policy
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Choose how to handle corporate users who sign in via SSO / IAP but do not
                          belong to any mapped IdP group above.
                        </p>
                      </div>

                      <div
                        role="radiogroup"
                        aria-label="Unmapped authenticated user policy"
                        className="grid grid-cols-1 gap-3 md:grid-cols-2"
                      >
                        <button
                          type="button"
                          id="onboarding-policy-deny"
                          data-testid="onboarding-policy-deny"
                          onClick={() => setUnmappedUserPolicy('deny')}
                          className={`rounded-lg border p-4 text-left transition-colors ${
                            unmappedUserPolicy === 'deny'
                              ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                              : 'border-border bg-surface hover:bg-surface-hover'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-ink-primary">
                              Strict: Deny until added to a mapped IdP group (Recommended)
                            </span>
                            <StatusTag
                              label="DENY"
                              tone={unmappedUserPolicy === 'deny' ? 'healthy' : 'neutral'}
                              mono
                            />
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                            Fail-closed enterprise governance. Unmapped users see an Access Pending
                            notice until added to a mapped IdP group.
                          </p>
                        </button>

                        <button
                          type="button"
                          id="onboarding-policy-jit"
                          data-testid="onboarding-policy-jit"
                          onClick={() => setUnmappedUserPolicy('jit_default_team')}
                          className={`rounded-lg border p-4 text-left transition-colors ${
                            unmappedUserPolicy === 'jit_default_team'
                              ? 'border-accent bg-accent-subtle/60 ring-1 ring-accent/30'
                              : 'border-border bg-surface hover:bg-surface-hover'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-ink-primary">
                              Auto-Enroll on First Sign-In into Default Pilot Team (Developer)
                            </span>
                            <StatusTag
                              label="AUTO-ENROLL"
                              tone={
                                unmappedUserPolicy === 'jit_default_team' ? 'cobalt' : 'neutral'
                              }
                              mono
                            />
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                            Automatically provision any authenticated corporate user as a Developer
                            under the default pilot team below.
                          </p>
                        </button>
                      </div>

                      {unmappedUserPolicy === 'jit_default_team' ? (
                        <div className="max-w-md pt-1">
                          <label
                            htmlFor="onboarding-default-team"
                            className="mb-1.5 block text-xs font-medium text-ink-secondary"
                          >
                            Default Pilot Team for First-Time Auto-Enrollment
                          </label>
                          <select
                            id="onboarding-default-team"
                            data-testid="onboarding-default-team"
                            value={defaultTeamId || availableTeams[0]?.teamId || ''}
                            onChange={(e) => setDefaultTeamId(e.target.value)}
                            className="ledger-input text-xs"
                          >
                            {availableTeams.map((t) => (
                              <option key={t.teamId} value={t.teamId}>
                                {t.name} ({t.buName})
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}
                    </section>
                      </>
                    ) : null}
                  </>
                ) : (
                  /* Standalone Local (No IdP) Role Summary + Default Self-Registration Team */
                  <section
                    data-testid="onboarding-standalone-role-summary"
                    className="ledger-surface space-y-4 p-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                      <div>
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          Standalone Local Role Assignment &amp; Default Team
                        </h3>
                        <p className="text-xs text-ink-muted">
                          No external IdP group sync rules are required in Standalone Local mode.
                        </p>
                      </div>
                      <StatusTag label="STANDALONE LOCAL" tone="neutral" mono />
                    </div>

                    <p className="text-xs leading-relaxed text-ink-secondary">
                      Platform administrators assign RBAC roles directly when creating accounts in
                      Step 4 or inside <strong className="text-ink-primary">Budgets → Structure</strong>.
                      {allowLocalSelfRegistration
                        ? ' Self-registered developers are always assigned the Developer role.'
                        : ' Developer self-registration is disabled; only administrator-provisioned accounts can sign in.'}
                    </p>

                    <div className="max-w-md">
                      <label
                        htmlFor="onboarding-standalone-default-team"
                        className="mb-1.5 block text-xs font-medium text-ink-secondary"
                      >
                        Default Self-Registration Team
                      </label>
                      <select
                        id="onboarding-standalone-default-team"
                        data-testid="onboarding-standalone-default-team"
                        value={defaultTeamId || availableTeams[0]?.teamId || ''}
                        onChange={(e) => setDefaultTeamId(e.target.value)}
                        className="ledger-input text-xs"
                      >
                        {availableTeams.map((t) => (
                          <option key={t.teamId} value={t.teamId}>
                            {t.name} ({t.buName})
                          </option>
                        ))}
                      </select>
                    </div>
                  </section>
                )}

                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => goToStep(2)}
                    className="ledger-btn-secondary"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Org &amp; Billing
                  </button>
                  <button
                    type="submit"
                    id="btn-onboarding-save-step3"
                    data-testid="btn-onboarding-save-step3"
                    disabled={savingStep3}
                    className="ledger-btn-primary px-5 py-2.5"
                  >
                    {savingStep3 ? 'Saving…' : 'Save & Continue to Sync & Activate'}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </form>
            ) : null}

            {/* ============================================================= */}
            {/* STEP 4: SYNC REAL USERS FROM IDP & ACTIVATE PLATFORM          */}
            {/* ============================================================= */}
            {step === 4 ? (
              <div data-testid="onboarding-step-4" className="space-y-5">
                {/* External IdP Live Directory Sync CTA */}
                {!isStandalone ? (
                  <section
                    data-testid="onboarding-idp-sync-card"
                    className="ledger-surface space-y-4 p-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div className="flex items-start gap-3">
                        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-accent-subtle text-accent">
                          <Sparkles className="h-4 w-4" />
                        </span>
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-[14.5px] font-semibold text-ink-primary">
                              Sync Real Users from {formatIdpProviderLabel(activeProvider)}
                            </h3>
                            <StatusTag
                              label={
                                roleManagementMode === 'platform_managed'
                                  ? 'PLATFORM-MANAGED ROLES'
                                  : `${mappingRows.length} MAPPED GROUP${mappingRows.length === 1 ? '' : 'S'}`
                              }
                              tone="cobalt"
                              mono
                            />
                          </div>
                          <p className="mt-0.5 text-xs text-ink-secondary">
                            {roleManagementMode === 'platform_managed'
                              ? 'Imports directory users and keeps employment/offboarding status in sync automatically while roles stay managed in this platform.'
                              : 'Pulls real members from your mapped IdP groups, creates or updates their Team/Role assignments, and syncs default personal caps to the live gateway.'}
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        id="btn-onboarding-sync-idp-users"
                        data-testid="btn-onboarding-sync-idp-users"
                        disabled={syncingUsers}
                        onClick={() => void handleSyncIdpUsersNow()}
                        className="ledger-btn-primary px-4 py-2.5 text-xs"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${syncingUsers ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        {syncingUsers ? 'Syncing Users from IdP…' : 'Sync Users from IdP Now'}
                      </button>
                    </div>

                    {syncResult ? (
                      <div
                        data-testid="onboarding-sync-result"
                        className="space-y-3 border-t border-border pt-4"
                      >
                        {/* Live Sync Counters */}
                        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                          <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                            <span className="block text-[10.5px] font-semibold text-ink-muted uppercase">
                              Sync Mode
                            </span>
                            <div className="mt-1.5">
                              <StatusTag
                                label={formatSyncModeLabel(syncResult.syncMode)}
                                tone={
                                  syncResult.syncMode === 'directory_api_live'
                                    ? 'healthy'
                                    : syncResult.syncMode === 'jit_claims_only'
                                      ? 'alert'
                                      : 'neutral'
                                }
                                mono
                              />
                            </div>
                          </div>
                          <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                            <span className="block text-[10.5px] font-semibold text-ink-muted uppercase">
                              Groups Discovered
                            </span>
                            <p className="mt-1 font-mono-tabular text-lg font-semibold text-ink-primary">
                              {syncResult.groupsDiscovered}
                            </p>
                          </div>
                          <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                            <span className="block text-[10.5px] font-semibold text-ink-muted uppercase">
                              Users Created
                            </span>
                            <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-healthy">
                              {syncResult.usersCreated}
                            </p>
                          </div>
                          <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                            <span className="block text-[10.5px] font-semibold text-ink-muted uppercase">
                              Users Updated
                            </span>
                            <p className="mt-1 font-mono-tabular text-lg font-semibold text-blue-5">
                              {syncResult.usersUpdated}
                            </p>
                          </div>
                          <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                            <span className="block text-[10.5px] font-semibold text-ink-muted uppercase">
                              Keys Revoked
                            </span>
                            <p className="mt-1 font-mono-tabular text-lg font-semibold text-ink-primary">
                              {syncResult.keysRevoked}
                            </p>
                          </div>
                        </div>

                        <p className="font-mono-tabular text-[11px] text-ink-muted">
                          Synced {formatDateTime(syncResult.syncedAt)} · {syncResult.usersChecked}{' '}
                          checked · {syncResult.usersOffboarded} offboarded
                        </p>

                        {syncResult.warning || syncResult.actionRequired ? (
                          <div
                            data-testid="onboarding-sync-action-required"
                            className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/65 p-3.5 text-xs"
                          >
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" />
                            <div className="space-y-1">
                              {syncResult.warning ? (
                                <p className="font-medium text-ink-primary">{syncResult.warning}</p>
                              ) : null}
                              {syncResult.actionRequired ? (
                                <p className="leading-relaxed text-ink-secondary">
                                  <strong className="font-semibold text-status-alert">
                                    Action Required:
                                  </strong>{' '}
                                  {syncResult.actionRequired}
                                </p>
                              ) : null}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                ) : (
                  /* Standalone Mode: Optional Rotate Permanent Admin Password */
                  <section
                    data-testid="onboarding-standalone-password-card"
                    className="ledger-surface space-y-3 p-5"
                  >
                    <div className="flex items-center gap-2">
                      <Lock className="h-4 w-4 text-accent" />
                      <div>
                        <h3 className="text-[14px] font-semibold text-ink-primary">
                          Set Permanent Admin Password (Optional)
                        </h3>
                        <p className="text-xs text-ink-muted">
                          Rotate off the Day-0 Secret Manager bootstrap password upon activation.
                        </p>
                      </div>
                    </div>
                    <div className="max-w-md">
                      <label
                        htmlFor="onboarding-new-admin-password"
                        className="mb-1.5 block text-xs font-medium text-ink-secondary"
                      >
                        New Admin Password (min 10 characters)
                      </label>
                      <div className="relative">
                        <input
                          id="onboarding-new-admin-password"
                          data-testid="onboarding-new-admin-password"
                          type={showNewAdminPassword ? 'text' : 'password'}
                          minLength={10}
                          autoComplete="new-password"
                          placeholder="Leave blank to keep existing password"
                          value={newAdminPassword}
                          onChange={(e) => setNewAdminPassword(e.target.value)}
                          className="ledger-input pr-10 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => setShowNewAdminPassword((v) => !v)}
                          aria-label={showNewAdminPassword ? 'Hide password' : 'Show password'}
                          className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                        >
                          {showNewAdminPassword ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  </section>
                )}

                {/* Live Paginated Table of Synced / Active Users (1,000+ User Ready) */}
                {(() => {
                  const nonActiveUsersCount = step4UsersRes
                    ? step4UsersRes.facets.offboarded + step4UsersRes.facets.suspended
                    : (status?.hierarchySummary?.offboardedUserCount ??
                        existingUsers.filter((u) => u.status !== 'active').length);
                  const activeHeadingCount =
                    status?.hierarchySummary?.activeUserCount ??
                    step4UsersRes?.facets.active ??
                    existingUsers.filter((u) => u.status === 'active').length;
                  const visibleStep4Users = step4UsersRes
                    ? step4UsersRes.items.map((item) => ({
                        userId: item.userId,
                        displayName: item.displayName,
                        email: item.email,
                        teamLabel: `${item.teamName} (${item.buName})`,
                        role: item.role,
                        monthlyUsdLimit: item.effectiveLimitUsd,
                        dailyUsdLimit: item.dailyLimitUsd,
                        idpProvider: item.idpProvider,
                        status: item.userStatus,
                      }))
                    : (step4ShowOffboarded
                        ? existingUsers
                        : existingUsers.filter((u) => u.status === 'active')
                      ).map((u) => {
                        const cap = userBudgetsById[u.userId];
                        return {
                          userId: u.userId,
                          displayName: u.displayName,
                          email: u.email,
                          teamLabel: teamNameById.get(u.teamId) ?? u.teamId,
                          role: u.role,
                          monthlyUsdLimit: cap?.monthlyUsdLimit ?? null,
                          dailyUsdLimit: cap?.dailyUsdLimit ?? null,
                          idpProvider: u.idpProvider,
                          status: u.status,
                        };
                      });

                  return (
                    <section className="ledger-surface overflow-hidden">
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <Users className="h-4 w-4 text-accent" />
                          <div>
                            <h3 className="text-[14px] font-semibold text-ink-primary">
                              {isStandalone
                                ? `Active Accounts (${activeHeadingCount.toLocaleString('en-US')})`
                                : `Synced & Active Users (${activeHeadingCount.toLocaleString('en-US')})`}
                            </h3>
                            <p className="text-xs text-ink-muted">
                              Mapped Teams, RBAC roles, and live personal budget caps
                              {(status?.hierarchySummary?.offboardedUserCount ?? 0) > 0
                                ? ` · ${status?.hierarchySummary?.offboardedUserCount} offboarded`
                                : ''}
                              .
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {nonActiveUsersCount > 0 || step4ShowOffboarded ? (
                            <button
                              type="button"
                              data-testid="onboarding-toggle-offboarded"
                              aria-pressed={step4ShowOffboarded}
                              onClick={() => {
                                setStep4ShowOffboarded((prev) => !prev);
                                setStep4UserPage(1);
                              }}
                              className={`inline-flex h-8 items-center rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                                step4ShowOffboarded
                                  ? 'border-accent-border bg-accent-subtle text-accent'
                                  : 'border-border bg-surface text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                              }`}
                            >
                              {step4ShowOffboarded
                                ? 'Showing offboarded'
                                : `Show offboarded (${nonActiveUsersCount})`}
                            </button>
                          ) : null}
                          <div className="relative w-full sm:w-56">
                            <Search
                              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                              aria-hidden="true"
                            />
                            <input
                              type="text"
                              aria-label="Search synced users by name or email"
                              value={step4UserSearch}
                              onChange={(e) => {
                                setStep4UserSearch(e.target.value);
                                setStep4UserPage(1);
                              }}
                              placeholder="Search users by name or email…"
                              className="preline-search-soft h-8 min-h-8 pl-8.5 text-xs"
                            />
                          </div>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table
                          data-testid="onboarding-synced-users-table"
                          className="w-full min-w-[740px] border-collapse text-left text-xs"
                        >
                          <thead>
                            <tr>
                              <th className="ledger-th">User</th>
                              <th className="ledger-th">Mapped Team</th>
                              <th className="ledger-th">Role</th>
                              <th className="ledger-th">Budget Cap</th>
                              <th className="ledger-th">Provider</th>
                              <th className="ledger-th">Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {visibleStep4Users.length === 0 ? (
                              <tr>
                                <td
                                  colSpan={6}
                                  className="px-4 py-6 text-center text-xs text-ink-muted"
                                >
                                  No matching {step4ShowOffboarded ? '' : 'active '}users found.
                                </td>
                              </tr>
                            ) : (
                              visibleStep4Users.map((u) => (
                                <tr key={u.userId} className="hover:bg-surface-hover">
                                  <td className="px-3.5 py-2.5">
                                    <p className="font-semibold text-ink-primary">
                                      {u.displayName}
                                    </p>
                                    <p className="font-mono-tabular text-[11px] text-ink-muted">
                                      {u.email}
                                    </p>
                                  </td>
                                  <td className="px-3.5 py-2.5 text-ink-secondary">
                                    {u.teamLabel}
                                  </td>
                                  <td className="px-3.5 py-2.5">
                                    <StatusTag
                                      label={formatRoleLabel(u.role)}
                                      tone={u.role === 'org_admin' ? 'cobalt' : 'neutral'}
                                    />
                                  </td>
                                  <td className="px-3.5 py-2.5 font-mono-tabular text-[11.5px] text-ink-primary">
                                    {u.monthlyUsdLimit !== null ? (
                                      <>
                                        {formatCurrency(u.monthlyUsdLimit, 0)}/mo
                                        {u.dailyUsdLimit !== null
                                          ? ` · ${formatCurrency(u.dailyUsdLimit, 0)}/day`
                                          : ''}
                                      </>
                                    ) : (
                                      <span className="text-ink-muted">Default</span>
                                    )}
                                  </td>
                                  <td className="px-3.5 py-2.5 text-ink-secondary">
                                    {formatIdpProviderLabel(u.idpProvider)}
                                  </td>
                                  <td className="px-3.5 py-2.5">
                                    <UserStatusTag status={u.status} />
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                      {step4UsersRes &&
                      (step4UsersRes.total > step4UsersRes.pageSize || step4UserPage > 1) ? (
                        <PaginationBar
                          page={step4UsersRes.page}
                          pageSize={step4UsersRes.pageSize}
                          total={step4UsersRes.total}
                          totalPages={step4UsersRes.totalPages}
                          itemLabel="users"
                          onPageChange={setStep4UserPage}
                        />
                      ) : null}
                    </section>
                  );
                })()}

                {/* ONB-01: Safe Bootstrap Admin Handoff (defaults unchecked; Verified badge ONLY when lastVerifiedAdminSsoAt is set) */}
                {!isStandalone && isNonIapMode ? (
                  <section
                    data-testid="onboarding-bootstrap-handoff"
                    className="ledger-surface border-accent-border bg-accent-subtle/45 p-5"
                  >
                    <label
                      className={`flex items-start gap-3 ${
                        hasVerifiedAdminSso ? 'cursor-pointer' : 'cursor-not-allowed opacity-85'
                      }`}
                    >
                      <input
                        id="onboarding-retire-bootstrap"
                        data-testid="onboarding-retire-bootstrap"
                        type="checkbox"
                        disabled={!hasVerifiedAdminSso}
                        checked={retireBootstrapAdmin}
                        onChange={(e) => setRetireBootstrapAdmin(e.target.checked)}
                        className="mt-0.5 h-4 w-4 accent-plot"
                      />
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            Retire temporary bootstrap password upon activation
                          </span>
                          {hasVerifiedAdminSso ? (
                            <StatusTag
                              label="SSO ADMIN VERIFIED"
                              tone="healthy"
                              mono
                            />
                          ) : (
                            <StatusTag
                              label="SSO LOGIN NOT YET VERIFIED"
                              tone="alert"
                              mono
                            />
                          )}
                        </div>
                        {hasVerifiedAdminSso ? (
                          <p
                            data-testid="onboarding-sso-verified-meta"
                            className="font-mono-tabular text-[11.5px] font-medium text-status-healthy"
                          >
                            Verified by {verifiedAdminSsoEmail || 'org_admin'} on{' '}
                            {formatDateTime(verifiedAdminSsoAt)}
                          </p>
                        ) : (
                          <p className="text-[11.5px] font-medium text-status-alert">
                            Complete one verified SSO sign-in as an org_admin first before retiring
                            the bootstrap password.
                          </p>
                        )}
                        <p className="text-xs leading-relaxed text-ink-secondary">
                          Leaves break-glass admin recovery enabled by default until you explicitly
                          confirm {formatIdpProviderLabel(activeProvider)} SSO admin access.
                        </p>
                      </div>
                    </label>
                  </section>
                ) : null}

                {/* Manual User Provisioning: Collapsible exception section in IdP mode, primary table in Standalone mode */}
                {!isStandalone ? (
                  <details
                    data-testid="onboarding-exception-users-details"
                    className="ledger-surface group overflow-hidden"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-3.5 hover:bg-surface-hover">
                      <div className="flex items-center gap-2">
                        <UserPlus className="h-4 w-4 text-ink-secondary" />
                        <span className="text-[13.5px] font-semibold text-ink-primary">
                          Add individual exception user (optional)
                        </span>
                        {pilotUsers.length > 0 ? (
                          <StatusTag label={`${pilotUsers.length} QUEUED`} tone="cobalt" mono />
                        ) : null}
                      </div>
                      <ChevronDown className="h-4 w-4 text-ink-muted transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="border-t border-border">
                      <div className="flex items-center justify-between border-b border-border bg-surface-subtle/35 px-5 py-2.5">
                        <span className="text-xs text-ink-secondary">
                          Pre-provision a contractor or break-glass user outside IdP group sync.
                        </span>
                        <button
                          type="button"
                          id="btn-onboarding-add-user"
                          data-testid="btn-onboarding-add-user"
                          onClick={handleAddPilotUserRow}
                          className="ledger-btn-secondary py-1 text-xs"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add Exception User
                        </button>
                      </div>
                      {pilotUsers.length === 0 ? (
                        <div className="px-5 py-6 text-center text-xs text-ink-muted">
                          No exception users queued. Click{' '}
                          <strong className="text-ink-primary">Add Exception User</strong> if needed.
                        </div>
                      ) : (
                        <div className="divide-y divide-border">
                          {pilotUsers.map((row, idx) => (
                            <div
                              key={row.localId}
                              data-testid={`onboarding-user-row-${idx}`}
                              className="space-y-3.5 p-4"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                                  Exception User #{idx + 1}
                                </span>
                                <button
                                  type="button"
                                  aria-label="Remove user row"
                                  onClick={() => removePilotUserRow(row.localId)}
                                  className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Remove
                                </button>
                              </div>

                              <div className="grid grid-cols-1 items-start gap-x-5 gap-y-3.5 md:grid-cols-2">
                                <div>
                                  <label className="ledger-label">Work Email</label>
                                  <input
                                    type="email"
                                    aria-label="Work email"
                                    placeholder="engineer@company.example.com"
                                    value={row.email}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, { email: e.target.value })
                                    }
                                    className="ledger-input font-mono-tabular"
                                  />
                                </div>
                                <div>
                                  <label className="ledger-label">Display Name</label>
                                  <input
                                    type="text"
                                    aria-label="Display name"
                                    placeholder="Jordan Lee"
                                    value={row.displayName}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, { displayName: e.target.value })
                                    }
                                    className="ledger-input"
                                  />
                                </div>
                                <div>
                                  <label className="ledger-label">Engineering Team</label>
                                  <select
                                    aria-label="Engineering team"
                                    value={row.teamId}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, { teamId: e.target.value })
                                    }
                                    className="ledger-input"
                                  >
                                    {availableTeams.map((t) => (
                                      <option key={t.teamId} value={t.teamId}>
                                        {t.name} ({t.buName})
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label className="ledger-label">Assigned Role</label>
                                  <select
                                    aria-label="Assigned role"
                                    value={row.role}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, {
                                        role: e.target.value as UserRole,
                                      })
                                    }
                                    className="ledger-input"
                                  >
                                    <option value="developer">Developer</option>
                                    <option value="team_manager">Team Manager</option>
                                    <option value="bu_admin">BU Admin</option>
                                    <option value="org_admin">Org Admin</option>
                                    <option value="finops_viewer">FinOps Viewer</option>
                                  </select>
                                </div>
                                <div>
                                  <label className="ledger-label">Monthly Cap (USD)</label>
                                  <input
                                    type="number"
                                    aria-label="Monthly cap in USD"
                                    min="0"
                                    value={row.monthlyUsdLimit}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, {
                                        monthlyUsdLimit: e.target.value,
                                      })
                                    }
                                    className="ledger-input font-mono-tabular"
                                  />
                                </div>
                                <div>
                                  <label className="ledger-label">Daily Cap (USD)</label>
                                  <input
                                    type="number"
                                    aria-label="Daily cap in USD"
                                    min="0"
                                    value={row.dailyUsdLimit}
                                    onChange={(e) =>
                                      updatePilotUserRow(row.localId, {
                                        dailyUsdLimit: e.target.value,
                                      })
                                    }
                                    className="ledger-input font-mono-tabular"
                                  />
                                </div>
                              </div>
                            </div>
                          ))}
                          <div className="flex justify-end bg-surface-subtle/35 px-4 py-3">
                            <button
                              type="button"
                              id="btn-onboarding-save-users"
                              data-testid="btn-onboarding-save-users"
                              disabled={savingUsers}
                              onClick={() => void handleSavePilotUsers()}
                              className="ledger-btn-secondary"
                            >
                              <UserPlus className="h-3.5 w-3.5 text-accent" />
                              {savingUsers
                                ? 'Provisioning…'
                                : `Provision ${pilotUsers.length} User(s)`}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </details>
                ) : (
                  <section className="ledger-surface overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
                      <div className="flex items-center gap-2">
                        <UserPlus className="h-4 w-4 text-accent" />
                        <div>
                          <h3 className="text-[14px] font-semibold text-ink-primary">
                            Add Initial Users
                          </h3>
                          <p className="text-xs text-ink-muted">
                            Pre-provision local users with initial passwords and Redis budget caps.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        id="btn-onboarding-add-user"
                        data-testid="btn-onboarding-add-user"
                        onClick={handleAddPilotUserRow}
                        className="ledger-btn-secondary"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add Initial User
                      </button>
                    </div>

                    {pilotUsers.length === 0 ? (
                      <div className="px-5 py-7 text-center text-xs text-ink-muted">
                        No initial users queued. Click{' '}
                        <strong className="text-ink-primary">Add Initial User</strong> to create
                        accounts now, or activate directly.
                      </div>
                    ) : (
                      <div className="divide-y divide-border">
                        {pilotUsers.map((row, idx) => (
                          <div
                            key={row.localId}
                            data-testid={`onboarding-user-row-${idx}`}
                            className="space-y-3.5 p-4"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                                Initial User #{idx + 1}
                              </span>
                              <button
                                type="button"
                                aria-label="Remove initial user row"
                                onClick={() => removePilotUserRow(row.localId)}
                                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                              >
                                <Trash2 className="h-3 w-3" />
                                Remove
                              </button>
                            </div>

                            <div className="grid grid-cols-1 items-start gap-x-5 gap-y-3.5 md:grid-cols-2">
                              <div>
                                <label className="ledger-label">Work Email</label>
                                <input
                                  type="email"
                                  aria-label="Standalone account work email"
                                  placeholder="engineer@company.example.com"
                                  value={row.email}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, { email: e.target.value })
                                  }
                                  className="ledger-input font-mono-tabular"
                                />
                              </div>
                              <div>
                                <label className="ledger-label">Display Name</label>
                                <input
                                  type="text"
                                  aria-label="Standalone account display name"
                                  placeholder="Jordan Lee"
                                  value={row.displayName}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, { displayName: e.target.value })
                                  }
                                  className="ledger-input"
                                />
                              </div>
                              <div>
                                <label className="ledger-label">Engineering Team</label>
                                <select
                                  aria-label="Standalone account engineering team"
                                  value={row.teamId}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, { teamId: e.target.value })
                                  }
                                  className="ledger-input"
                                >
                                  {availableTeams.map((t) => (
                                    <option key={t.teamId} value={t.teamId}>
                                      {t.name} ({t.buName})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="ledger-label">Assigned Role</label>
                                <select
                                  aria-label="Standalone account role"
                                  value={row.role}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, {
                                      role: e.target.value as UserRole,
                                    })
                                  }
                                  className="ledger-input"
                                >
                                  <option value="developer">Developer</option>
                                  <option value="team_manager">Team Manager</option>
                                  <option value="bu_admin">BU Admin</option>
                                  <option value="org_admin">Org Admin</option>
                                  <option value="finops_viewer">FinOps Viewer</option>
                                </select>
                              </div>
                              <div>
                                <label className="ledger-label">Monthly Cap (USD)</label>
                                <input
                                  type="number"
                                  aria-label="Standalone account monthly cap in USD"
                                  min="0"
                                  value={row.monthlyUsdLimit}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, {
                                      monthlyUsdLimit: e.target.value,
                                    })
                                  }
                                  className="ledger-input font-mono-tabular"
                                />
                              </div>
                              <div>
                                <label className="ledger-label">Daily Cap (USD)</label>
                                <input
                                  type="number"
                                  aria-label="Standalone account daily cap in USD"
                                  min="0"
                                  value={row.dailyUsdLimit}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, {
                                      dailyUsdLimit: e.target.value,
                                    })
                                  }
                                  className="ledger-input font-mono-tabular"
                                />
                              </div>
                              <div className="md:col-span-2">
                                <label className="ledger-label">Initial Password</label>
                                <input
                                  type="password"
                                  aria-label="Standalone account initial password"
                                  minLength={10}
                                  placeholder="Temporary initial password (min 10 characters)"
                                  value={row.tempPassword}
                                  onChange={(e) =>
                                    updatePilotUserRow(row.localId, {
                                      tempPassword: e.target.value,
                                    })
                                  }
                                  className="ledger-input"
                                />
                                <p className="ledger-hint">
                                  Optional — minimum 10 characters if setting a local password now.
                                </p>
                              </div>
                            </div>
                          </div>
                        ))}
                        <div className="flex justify-end bg-surface-subtle/35 px-4 py-3">
                          <button
                            type="button"
                            id="btn-onboarding-save-users"
                            data-testid="btn-onboarding-save-users"
                            disabled={savingUsers}
                            onClick={() => void handleSavePilotUsers()}
                            className="ledger-btn-secondary"
                          >
                            <UserPlus className="h-3.5 w-3.5 text-accent" />
                            {savingUsers
                              ? 'Provisioning…'
                              : `Provision ${pilotUsers.length} User(s)`}
                          </button>
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {/* Primary Distribution Channel + Workstation Auth Policy (ONB-06) */}
                <section
                  data-testid="onboarding-workstation-kit"
                  className="ledger-surface space-y-5 p-5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3.5">
                    <div>
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="h-4 w-4 text-accent" />
                        <h3 className="text-[14.5px] font-semibold text-ink-primary">
                          Distribution Channel &amp; Workstation Access Policy
                        </h3>
                      </div>
                      <p className="mt-0.5 text-xs text-ink-secondary">
                        Choose the primary client channel shown in My Workspace and confirm whether
                        legacy Phase 1 static keys remain closed or open for pilot testing.
                      </p>
                    </div>
                    <StatusTag
                      label={
                        deploymentProfile === 'government_citizen' ||
                        workstationAuthMode === 'zero_exposure'
                          ? 'ZERO-KEY HARDWARE BOUND'
                          : workstationAuthMode === 'mtls'
                            ? 'PRODUCTION · MTLS CERT'
                            : 'PILOT · PHASE 1 TESTING'
                      }
                      tone={workstationAuthMode === 'phase1' ? 'alert' : 'healthy'}
                      mono
                    />
                  </div>

                  {/* Calm Distribution Channel Selector (IDE Extension / Desktop Installer) */}
                  <div className="space-y-2">
                    <p className="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
                      Primary Distribution Channel
                    </p>
                    <div
                      role="radiogroup"
                      aria-label="Primary distribution channel"
                      className="grid grid-cols-1 gap-3 md:grid-cols-2"
                    >
                      <button
                        type="button"
                        id="onboarding-dist-ide-extension"
                        data-testid="onboarding-dist-ide-extension"
                        onClick={() => setDistributionChannel('ide_extension')}
                        className={`rounded-xl border p-3.5 text-left transition-colors ${
                          distributionChannel === 'ide_extension'
                            ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                            : 'border-line bg-card hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            IDE Extension
                          </span>
                          <StatusTag
                            label="RECOMMENDED"
                            tone={distributionChannel === 'ide_extension' ? 'healthy' : 'neutral'}
                            mono
                          />
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                          Zero-terminal setup inside Antigravity IDE / VS Code via Open VSX or
                          offline <code className="font-mono-tabular">.vsix</code> with 1-click
                          config backup &amp; revert.
                        </p>
                      </button>

                      <button
                        type="button"
                        id="onboarding-dist-desktop-installer"
                        data-testid="onboarding-dist-desktop-installer"
                        onClick={() => setDistributionChannel('desktop_installer')}
                        className={`rounded-xl border p-3.5 text-left transition-colors ${
                          distributionChannel === 'desktop_installer'
                            ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                            : 'border-line bg-card hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            Desktop Installer
                          </span>
                          <StatusTag
                            label="IDE + CLI"
                            tone={
                              distributionChannel === 'desktop_installer' ? 'cobalt' : 'neutral'
                            }
                            mono
                          />
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                          Native OS helper (<code className="font-mono-tabular">agy-connect</code>)
                          covering Antigravity Desktop App, VS Code, JetBrains/Zed, and{' '}
                          <code className="font-mono-tabular">agy</code> CLI.
                        </p>
                      </button>
                    </div>
                  </div>

                  {/* Workstation Auth Mode Selector (Preserves hardened allowPhase1StaticKeys=false) */}
                  <div className="space-y-2">
                    <p className="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
                      Workstation Authentication Policy
                    </p>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <button
                        type="button"
                        id="onboarding-auth-zero-exposure"
                        data-testid="onboarding-auth-zero-exposure"
                        onClick={() => setWorkstationAuthMode('zero_exposure')}
                        className={`rounded-xl border p-4 text-left transition-colors ${
                          workstationAuthMode === 'zero_exposure'
                            ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                            : 'border-line bg-card hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            Zero-Key Broker
                          </span>
                          <span className="rounded-md bg-positive-soft px-2 py-0.5 text-[10.5px] font-semibold text-positive">
                            Hardened
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                          Hardware-bound short-lived tokens with automatic rotation. Keeps Phase 1
                          static keys closed.
                        </p>
                      </button>

                      <button
                        type="button"
                        id="onboarding-auth-mtls"
                        data-testid="onboarding-auth-mtls"
                        disabled={deploymentProfile === 'government_citizen'}
                        onClick={() => setWorkstationAuthMode('mtls')}
                        className={`rounded-xl border p-4 text-left transition-colors ${
                          deploymentProfile === 'government_citizen'
                            ? 'cursor-not-allowed border-line bg-well/50 opacity-55'
                            : workstationAuthMode === 'mtls'
                              ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                              : 'border-line bg-card hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            Corporate mTLS
                          </span>
                          <span className="rounded-md bg-positive-soft px-2 py-0.5 text-[10.5px] font-semibold text-positive">
                            MDM Cert
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                          MDM-pushed X.509 workstation certificates with zero API keys and Phase 1
                          static keys closed.
                        </p>
                      </button>

                      <button
                        type="button"
                        id="onboarding-auth-phase1"
                        data-testid="onboarding-auth-phase1"
                        disabled={deploymentProfile === 'government_citizen'}
                        onClick={() => setWorkstationAuthMode('phase1')}
                        className={`rounded-xl border p-4 text-left transition-colors ${
                          deploymentProfile === 'government_citizen'
                            ? 'cursor-not-allowed border-line bg-well/50 opacity-55'
                            : workstationAuthMode === 'phase1'
                              ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                              : 'border-line bg-card hover:bg-surface-hover'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink-primary">
                            Phase 1 Static Keys
                          </span>
                          <span className="rounded-md bg-status-alert-bg px-2 py-0.5 text-[10.5px] font-semibold text-status-alert">
                            POC Only
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                          {deploymentProfile === 'government_citizen'
                            ? 'Disabled permanently under Government / Citizen profile.'
                            : 'Allow temporary personal API keys for pilot evaluation; close anytime in Ops Settings.'}
                        </p>
                      </button>
                    </div>
                  </div>

                  {workstationAuthMode === 'mtls' && status?.capabilities?.mtlsEnabled === false ? (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/60 p-3 text-xs text-status-alert"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <p className="leading-relaxed text-ink-secondary">
                        <strong className="font-semibold text-status-alert">
                          mTLS ALB not enabled yet:
                        </strong>{' '}
                        Activating with mTLS-only will disable Phase 1 key minting before the
                        external mTLS Load Balancer is configured. For initial workstation testing,
                        select <strong>Phase 1 Static Keys</strong> above and switch to mTLS later
                        in <strong>Gateway → Guardrails &amp; MDM</strong>.
                      </p>
                    </div>
                  ) : null}

                  {/* 1-Command OS Install & Downloadable MDM Bundle */}
                  {(() => {
                    const gwUrl =
                      status?.opsSettings?.gatewayPublicHost || 'https://agy-gateway.company.com';
                    const brokerUrl =
                      status?.capabilities?.brokerPublicUrl ||
                      `${controlPlaneOrigin}/api/v1/broker`;
                    const isMtls = workstationAuthMode === 'mtls';
                    const isZeroExposure = workstationAuthMode === 'zero_exposure';
                    const osCmd = isZeroExposure
                      ? distributionChannel === 'ide_extension'
                        ? `# Zero-terminal onboarding (recommended):\n# 1. Users sign in at ${developerPortalUrl}\n# 2. Install agy-connect.vsix in Antigravity IDE (Extensions -> Install from VSIX)\n# 3. Click "Connect Antigravity IDE (1-Click)" — zero static API keys stored on disk.`
                        : `# Zero-key-exposure local security helper (${installOs}):\n# 1. Users sign in at ${developerPortalUrl} and download agy-connect\n# 2. Run hardware-bound enrollment:\nagy-connect login --broker-url "${brokerUrl}" --gateway-url "${gwUrl}"`
                      : installOs === 'windows'
                        ? isMtls
                          ? `# Run in Administrator PowerShell (zero API key, zero login):\n.\\client\\setup\\setup_laptop_windows.ps1 -Mode mtls -GatewayUrl "${gwUrl}" -ClientCertPath .\\client.pem -ClientKeyPath .\\client.key`
                          : `# Testing / POC Only — run in PowerShell:\n.\\client\\setup\\setup_laptop_windows.ps1 -GatewayUrl "${gwUrl}" -ApiKey "<PASTE_PORTAL_KEY>"`
                        : isMtls
                          ? `# 1-command production mTLS install (macOS & Linux — zero API key, zero login):\nsudo bash client/setup/setup_laptop_unix.sh --mode mtls --gateway-url "${gwUrl}" --cert ./client.pem --key ./client.key`
                          : `# 1-command pilot testing install (macOS & Linux — zero sudo required):\nbash client/setup/setup_laptop_unix.sh --gateway-url "${gwUrl}" --api-key "<PASTE_PORTAL_KEY>"\n\n# Or configure CLI env vars manually:\n${agyCliSetupSnippet}`;

                    return (
                      <div className="overflow-hidden rounded-xl border border-border">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <Terminal className="h-3.5 w-3.5 text-accent" />
                            <span className="text-xs font-semibold text-ink-primary">
                              {isZeroExposure
                                ? 'Zero-Key-Exposure Workstation Onboarding'
                                : isMtls
                                  ? '1-Command mTLS Workstation Setup'
                                  : '1-Command Pilot Testing Setup'}
                            </span>
                            <div
                              role="tablist"
                              aria-label="Workstation operating system"
                              className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-card p-0.5"
                            >
                              {(['macos', 'linux', 'windows'] as const).map((os) => (
                                <button
                                  key={os}
                                  type="button"
                                  role="tab"
                                  aria-selected={installOs === os}
                                  onClick={() => setInstallOs(os)}
                                  className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                                    installOs === os
                                      ? 'bg-well text-ink'
                                      : 'text-mid hover:text-ink'
                                  }`}
                                >
                                  {os === 'macos' ? 'macOS' : os === 'linux' ? 'Linux' : 'Windows'}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            {!isZeroExposure ? (
                              <button
                                type="button"
                                id="btn-onboarding-download-mdm"
                                disabled={downloadingMdm}
                                onClick={async () => {
                                  setDownloadingMdm(true);
                                  try {
                                    const cfg = await getMdmConfig(
                                      isMtls ? 'mtls' : 'phase1',
                                      isMtls ? { os: installOs } : undefined,
                                    );
                                    const blob = new Blob([`${JSON.stringify(cfg, null, 2)}\n`], {
                                      type: 'application/json',
                                    });
                                    const url = URL.createObjectURL(blob);
                                    const a = document.createElement('a');
                                    a.href = url;
                                    a.download = `admin_settings.${isMtls ? 'mtls' : 'phase1'}.json`;
                                    a.click();
                                    URL.revokeObjectURL(url);
                                  } catch (err) {
                                    pushToast({
                                      variant: 'error',
                                      title: 'Download failed',
                                      description:
                                        err instanceof Error
                                          ? err.message
                                          : 'Unable to download admin_settings.json',
                                    });
                                  } finally {
                                    setDownloadingMdm(false);
                                  }
                                }}
                                className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                              >
                                <Download className="h-3 w-3" />
                                {downloadingMdm ? 'Preparing…' : 'Download admin_settings.json'}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              id="btn-copy-cli-setup"
                              onClick={() => {
                                void navigator.clipboard.writeText(osCmd);
                                setCopiedCliCmd(true);
                                window.setTimeout(() => setCopiedCliCmd(false), 1800);
                              }}
                              className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                            >
                              {copiedCliCmd ? (
                                <Check className="h-3 w-3 text-status-healthy" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              {copiedCliCmd ? 'Copied' : 'Copy Command'}
                            </button>
                          </div>
                        </div>

                        <div className="space-y-2.5 bg-paper p-4">
                          <pre
                            data-testid="onboarding-cli-snippet"
                            className="overflow-x-auto font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary"
                          >
                            {osCmd}
                          </pre>
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5 text-[11px] text-ink-muted">
                            <span className="flex items-center gap-1.5">
                              <KeyRound className="h-3 w-3" />
                              Admin Console / Portal:{' '}
                              <code
                                data-testid="onboarding-portal-url"
                                className="font-mono-tabular text-ink-secondary"
                              >
                                {isStandalone ? developerPortalUrl : ssoLandingUrl}
                              </code>
                            </span>
                            <button
                              type="button"
                              id="btn-copy-portal-url"
                              onClick={() => {
                                void navigator.clipboard.writeText(
                                  isStandalone ? developerPortalUrl : ssoLandingUrl,
                                );
                                setCopiedPortalUrl(true);
                                window.setTimeout(() => setCopiedPortalUrl(false), 1800);
                              }}
                              className="font-medium text-plot hover:underline"
                            >
                              {copiedPortalUrl ? 'URL Copied' : 'Copy Portal URL'}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </section>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => goToStep(3)}
                    className="ledger-btn-secondary"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Role Mapping
                  </button>
                  <button
                    type="button"
                    id="btn-onboarding-complete"
                    data-testid="btn-onboarding-complete"
                    disabled={completing}
                    onClick={() => void handleCompleteOnboarding()}
                    className="ledger-btn-primary px-5 py-2.5"
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    {completing
                      ? 'Activating Platform…'
                      : 'Complete Setup & Activate Platform'}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </main>
    </div>
  );
}
