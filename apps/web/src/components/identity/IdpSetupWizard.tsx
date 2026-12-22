import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuthMode,
  DiscoveredIdpGroup,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpProvider,
  IdpSourceConfig,
  IdpStatusSummary,
  IdpSyncPlannedAction,
  IdpSyncPlannedActionType,
  IdpSyncResult,
  OpsCapabilities,
  StagedIdpGroupMappingInput,
  UnmappedUserPolicy,
  UserRole,
} from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Database,
  Globe,
  Info,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  createIdpMapping,
  createIdpSource,
  deleteIdpMapping,
  previewCandidateIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpConfig,
  updateIdpMapping,
  updateIdpSource,
} from '../../api/client';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  formatAuthModeLabel,
  formatIdpProviderLabel,
  formatRoleLabel,
  formatSyncModeLabel,
} from '../../utils/format';
import { IdpLiveTestChecklist } from './IdpLiveTestChecklist';

export interface WizardBusinessUnitOption {
  buId: string;
  orgId?: string;
  name: string;
  teams: Array<{ teamId: string; name: string; active: boolean }>;
}

export interface WizardTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount?: number;
}

export interface IdpSetupWizardProps {
  open: boolean;
  mode: 'add' | 'edit';
  existingSource: IdpSourceConfig | null;
  initialStep?: 1 | 2 | 3 | 4;
  existingSources: IdpSourceConfig[];
  existingMappings: IdpGroupMapping[];
  capabilities: OpsCapabilities | null;
  businessUnits: WizardBusinessUnitOption[];
  allTeamsFlat: WizardTeamOption[];
  status: IdpStatusSummary | null;
  onClose: () => void;
  onApplied: () => Promise<void>;
}

type WizardStep = 1 | 2 | 3 | 4 | 5;

interface StagedMappingRow {
  localId: string;
  existingMappingId: string | null;
  idpGroupId: string;
  idpGroupName: string;
  teamId: string;
  assignedRole: UserRole;
  priority: string;
}

type DetailedSyncPreview = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

const WIZARD_STEPS: Array<{ step: WizardStep; label: string }> = [
  { step: 1, label: '1. Provider' },
  { step: 2, label: '2. Connection' },
  { step: 3, label: '3. Live Test' },
  { step: 4, label: '4. Groups & Policy' },
  { step: 5, label: '5. Review & Apply' },
];

const DOMAIN_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function defaultSourceNameForProvider(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Cloud Identity';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'generic_oidc':
      return 'Generic OIDC SSO';
    case 'saml_sso':
      return 'SAML 2.0 SSO';
    case 'standalone_local':
    case 'self_serve':
      return 'Standalone Local';
  }
}

function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function parseAllowedDomains(raw: string): { domains: string[]; invalid: string[] } {
  const parts = raw
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase().replace(/^@+/, ''))
    .filter(Boolean);
  const domains: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const d of parts) {
    if (seen.has(d)) continue;
    seen.add(d);
    if (d.length >= 3 && d.length <= 128 && DOMAIN_REGEX.test(d)) {
      domains.push(d);
    } else {
      invalid.push(d);
    }
  }
  return { domains, invalid };
}

function getProviderCompatibility(
  authMode: AuthMode | undefined,
  providerId: IdpProvider,
  isPrimarySelection: boolean,
): { blocked: boolean; warning: string | null } {
  if (!authMode || authMode === 'dev_open') {
    return { blocked: false, warning: null };
  }
  if (authMode === 'gcp_identity') {
    if (providerId === 'gcp_cloud_identity') return { blocked: false, warning: null };
    if (isStandaloneProvider(providerId)) {
      return {
        blocked: true,
        warning:
          'Incompatible with AUTH_MODE=gcp_identity (Cloud Run IAP disables local password login).',
      };
    }
    if (!isPrimarySelection) {
      return {
        blocked: false,
        warning:
          'Secondary source under AUTH_MODE=gcp_identity supports directory sync & OIDC linking alongside Google IAP.',
      };
    }
    return {
      blocked: true,
      warning:
        'Primary interactive SSO under AUTH_MODE=gcp_identity uses Google Cloud Identity; redeploy with AUTH_MODE=oidc_sso or add as Secondary IdP.',
    };
  }
  if (authMode === 'oidc_sso') {
    if (isStandaloneProvider(providerId)) {
      return {
        blocked: true,
        warning:
          'Incompatible with AUTH_MODE=oidc_sso — redeploy with AUTH_MODE=local_pilot for standalone local passwords.',
      };
    }
    return { blocked: false, warning: null };
  }
  if (authMode === 'local_pilot' || authMode === 'self_serve') {
    if (isStandaloneProvider(providerId)) return { blocked: false, warning: null };
    return {
      blocked: false,
      warning: `AUTH_MODE=${authMode} is active; redeploy with AUTH_MODE=oidc_sso or gcp_identity to enforce interactive SSO login.`,
    };
  }
  return { blocked: false, warning: null };
}

function formatPlannedActionTag(action: IdpSyncPlannedActionType): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'blocked' | 'alert';
} {
  switch (action) {
    case 'create':
      return { label: 'CREATE', tone: 'healthy' };
    case 'reactivate':
      return { label: 'REACTIVATE', tone: 'healthy' };
    case 'update':
      return { label: 'UPDATE', tone: 'cobalt' };
    case 'offboard':
      return { label: 'OFFBOARD', tone: 'blocked' };
    case 'skip_admin_suspended':
      return { label: 'PRESERVED (ADMIN)', tone: 'alert' };
    case 'link_identity':
      return { label: 'LINK IDENTITY', tone: 'cobalt' };
    case 'unlink_secondary_identity':
      return { label: 'UNLINK SECONDARY', tone: 'alert' };
    case 'conflict_flagged':
      return { label: 'CONFLICT FLAGGED', tone: 'alert' };
  }
}

function buildEntraAutoIssuer(tenantId: string): string {
  const clean = tenantId.trim();
  return clean ? `https://login.microsoftonline.com/${encodeURIComponent(clean)}/v2.0` : '';
}

export function IdpSetupWizard({
  open,
  mode,
  existingSource,
  initialStep,
  existingSources,
  existingMappings,
  capabilities,
  businessUnits,
  allTeamsFlat,
  status,
  onClose,
  onApplied,
}: IdpSetupWizardProps) {
  const { pushToast } = useToast();
  const [step, setStep] = useState<WizardStep>(1);

  // Step 1: Provider & Source Role
  const [provider, setProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [sourceName, setSourceName] = useState('Google Cloud Identity');
  const [sourceNameTouched, setSourceNameTouched] = useState(false);
  const [isPrimary, setIsPrimary] = useState(true);
  const [priority, setPriority] = useState('10');

  // Step 2: Connection Fields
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
  const [showThaidFields, setShowThaidFields] = useState(false);
  const [allowLocalSelfRegistration, setAllowLocalSelfRegistration] = useState(false);
  const [allowedDomainsInput, setAllowedDomainsInput] = useState('');
  const [stepError, setStepError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Step 3: Live Pre-Flight Test
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<IdpLiveTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testedFingerprint, setTestedFingerprint] = useState<string | null>(null);
  const [warningAcknowledged, setWarningAcknowledged] = useState(false);
  const [testUserEmail, setTestUserEmail] = useState('');
  const [sampleGroups, setSampleGroups] = useState('');
  const [discoveredGroups, setDiscoveredGroups] = useState<DiscoveredIdpGroup[]>([]);
  const autoTestedFingerprintRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);

  // Step 4: Staged Group Mappings, Access Policy & Candidate Dry-Run
  const [originalMappingsForSource, setOriginalMappingsForSource] = useState<IdpGroupMapping[]>([]);
  const [stagedMappings, setStagedMappings] = useState<StagedMappingRow[]>([]);
  const [unmappedUserPolicy, setUnmappedUserPolicy] = useState<UnmappedUserPolicy>('deny');
  const [defaultTeamId, setDefaultTeamId] = useState('');
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState('15');
  const [autoOffboardEnabled, setAutoOffboardEnabled] = useState(true);
  const [retireBootstrapAdmin, setRetireBootstrapAdmin] = useState(false);
  const [previewingSync, setPreviewingSync] = useState(false);
  const [syncPreview, setSyncPreview] = useState<DetailedSyncPreview | null>(null);
  const [syncPreviewError, setSyncPreviewError] = useState<string | null>(null);

  // Step 5: Apply
  const [runInitialSync, setRunInitialSync] = useState(false);
  const [runInitialSyncTouched, setRunInitialSyncTouched] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const authMode = capabilities?.authMode ?? status?.authMode;
  const serviceAccountEmail =
    testResult?.controlPlaneServiceAccountEmail ??
    status?.controlPlaneServiceAccountEmail ??
    capabilities?.controlPlaneServiceAccountEmail ??
    null;

  const oidcRedirectUri =
    status?.oidcRedirectUri ??
    (typeof window !== 'undefined'
      ? `${window.location.origin}/api/v1/auth/oidc/callback`
      : 'https://agy-console.example.com/api/v1/auth/oidc/callback');

  const teamById = useMemo(
    () => new Map(allTeamsFlat.map((t) => [t.teamId, t])),
    [allTeamsFlat],
  );

  const primaryOrgId = useMemo(
    () => businessUnits[0]?.orgId ?? existingMappings[0]?.orgId ?? 'org-enterprise',
    [businessUnits, existingMappings],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Hydrate wizard state cleanly only on closed -> open transitions
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;

    setStepError(null);
    setTestResult(null);
    setTestError(null);
    setTestedFingerprint(null);
    setWarningAcknowledged(false);
    setTestUserEmail('');
    setSampleGroups('');
    setDiscoveredGroups([]);
    setSyncPreview(null);
    setSyncPreviewError(null);
    setApplyError(null);
    setRunInitialSync(false);
    setRunInitialSyncTouched(false);
    autoTestedFingerprintRef.current = null;

    if (mode === 'edit' && existingSource) {
      const normalizedProvider: IdpProvider = isStandaloneProvider(existingSource.provider)
        ? 'standalone_local'
        : existingSource.provider;
      setProvider(normalizedProvider);
      setSourceName(existingSource.name);
      setSourceNameTouched(true);
      setIsPrimary(existingSource.isPrimary);
      setPriority(String(existingSource.priority));

      setGcpDomain(existingSource.gcpDomain ?? '');
      setGcpCustomerId(existingSource.gcpCustomerId ?? '');
      setGcpClientId(existingSource.gcpClientId ?? '');
      setEntraTenantId(existingSource.entraTenantId ?? '');
      setEntraClientId(existingSource.entraClientId ?? '');
      setEntraIssuerUrl(
        existingSource.entraIssuerUrl || buildEntraAutoIssuer(existingSource.entraTenantId ?? ''),
      );
      setOidcIssuerUrl(existingSource.oidcIssuerUrl ?? '');
      setOidcClientId(existingSource.oidcClientId ?? '');
      setOidcGroupsClaim(existingSource.oidcGroupsClaim || 'groups');
      setOidcScopes(existingSource.oidcScopes || 'openid email profile');
      setOidcAcrValues(existingSource.oidcAcrValues ?? '');
      setOidcCitizenIdClaim(existingSource.oidcCitizenIdClaim ?? '');
      setShowThaidFields(
        Boolean(
          existingSource.oidcCitizenIdClaim?.trim() ||
            existingSource.oidcAcrValues?.trim() ||
            (existingSource.oidcScopes ?? '').includes('pid'),
        ),
      );
      setAllowLocalSelfRegistration(Boolean(existingSource.allowLocalSelfRegistration));
      setAllowedDomainsInput((existingSource.allowedDomains ?? []).join(', '));

      setUnmappedUserPolicy(existingSource.unmappedUserPolicy ?? 'deny');
      setDefaultTeamId(existingSource.defaultTeamId ?? allTeamsFlat[0]?.teamId ?? '');
      setSyncIntervalMinutes(String(existingSource.syncIntervalMinutes ?? 15));
      setAutoOffboardEnabled(Boolean(existingSource.autoOffboardEnabled));
      setRetireBootstrapAdmin(Boolean(status?.bootstrapAdminRetired));

      const providerCount = existingSources.filter((s) => s.provider === existingSource.provider).length;
      const sourceMappings = existingMappings.filter((m) => {
        if (m.sourceId) return m.sourceId === existingSource.sourceId;
        return m.idpProvider === existingSource.provider && (existingSource.isPrimary || providerCount <= 1);
      });
      setOriginalMappingsForSource(sourceMappings);
      setStagedMappings(
        sourceMappings.map((m) => ({
          localId: m.mappingId,
          existingMappingId: m.mappingId,
          idpGroupId: m.idpGroupId,
          idpGroupName: m.idpGroupName,
          teamId: m.teamId,
          assignedRole: m.assignedRole,
          priority: String(m.priority),
        })),
      );

      setStep(initialStep ?? 2);
    } else {
      const addingAdditional = existingSources.length > 0;
      const hasGcpAlready = existingSources.some((s) => s.provider === 'gcp_cloud_identity');
      let defaultProv: IdpProvider = 'gcp_cloud_identity';
      if (authMode === 'local_pilot' || authMode === 'self_serve') {
        defaultProv = 'standalone_local';
      } else if (addingAdditional && hasGcpAlready) {
        defaultProv = 'entra_id';
      }

      setProvider(defaultProv);
      setSourceName(
        addingAdditional
          ? `${defaultSourceNameForProvider(defaultProv)} (Secondary)`
          : defaultSourceNameForProvider(defaultProv),
      );
      setSourceNameTouched(false);
      setIsPrimary(!addingAdditional);
      const maxExistingPriority = existingSources.reduce((acc, s) => Math.max(acc, s.priority), 10);
      setPriority(addingAdditional ? String(Math.min(1000, maxExistingPriority + 10)) : '10');

      setGcpDomain('');
      setGcpCustomerId('');
      setGcpClientId('');
      setEntraTenantId('');
      setEntraClientId('');
      setEntraIssuerUrl('');
      setOidcIssuerUrl('');
      setOidcClientId('');
      setOidcGroupsClaim('groups');
      setOidcScopes('openid email profile');
      setOidcAcrValues('');
      setOidcCitizenIdClaim('');
      setShowThaidFields(false);
      setAllowLocalSelfRegistration(false);
      setAllowedDomainsInput('');

      setUnmappedUserPolicy('deny');
      setDefaultTeamId(allTeamsFlat[0]?.teamId ?? '');
      setSyncIntervalMinutes('15');
      setAutoOffboardEnabled(true);
      setRetireBootstrapAdmin(Boolean(status?.bootstrapAdminRetired));
      setOriginalMappingsForSource([]);
      setStagedMappings([]);

      setStep(initialStep ?? 1);
    }
  }, [open, mode, existingSource, initialStep, existingSources, existingMappings, authMode, allTeamsFlat, status?.bootstrapAdminRetired]);

  // Close on Escape key when not applying
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !applying) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, applying, onClose]);

  const parsedAllowedDomains = useMemo(
    () => parseAllowedDomains(allowedDomainsInput),
    [allowedDomainsInput],
  );

  // Deterministic fingerprint of Step 1 + Step 2 fields to detect stale live tests
  const candidateFingerprint = useMemo(
    () =>
      JSON.stringify({
        provider,
        isPrimary,
        priority: priority.trim(),
        allowedDomains: parsedAllowedDomains.domains,
        gcpDomain: gcpDomain.trim(),
        gcpCustomerId: gcpCustomerId.trim(),
        gcpClientId: gcpClientId.trim(),
        entraTenantId: entraTenantId.trim(),
        entraClientId: entraClientId.trim(),
        entraIssuerUrl: entraIssuerUrl.trim(),
        oidcIssuerUrl: oidcIssuerUrl.trim(),
        oidcClientId: oidcClientId.trim(),
        oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
        oidcScopes: oidcScopes.trim() || 'openid email profile',
        oidcAcrValues: oidcAcrValues.trim(),
        oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
        allowLocalSelfRegistration,
      }),
    [
      provider,
      isPrimary,
      priority,
      parsedAllowedDomains.domains,
      gcpDomain,
      gcpCustomerId,
      gcpClientId,
      entraTenantId,
      entraClientId,
      entraIssuerUrl,
      oidcIssuerUrl,
      oidcClientId,
      oidcGroupsClaim,
      oidcScopes,
      oidcAcrValues,
      oidcCitizenIdClaim,
      allowLocalSelfRegistration,
    ],
  );

  const isTestStale = Boolean(testedFingerprint && testedFingerprint !== candidateFingerprint);

  // Reset warning acknowledgement whenever config changes after a test
  useEffect(() => {
    if (isTestStale) {
      setWarningAcknowledged(false);
    }
  }, [isTestStale]);

  // Default Step 5 initial sync checkbox when live directory API is verified
  useEffect(() => {
    if (!runInitialSyncTouched && testResult) {
      setRunInitialSync(testResult.directorySyncMode === 'directory_api_live');
    }
  }, [testResult, runInitialSyncTouched]);

  const buildStagedMappingInputs = useCallback((): StagedIdpGroupMappingInput[] => {
    return stagedMappings
      .filter((row) => row.idpGroupId.trim().length > 0 && row.teamId.trim().length > 0)
      .map((row) => {
        const team = teamById.get(row.teamId);
        return {
          ...(row.existingMappingId ? { mappingId: row.existingMappingId } : {}),
          ...(mode === 'edit' && existingSource ? { sourceId: existingSource.sourceId } : {}),
          idpProvider: provider,
          idpGroupId: row.idpGroupId.trim(),
          idpGroupName: row.idpGroupName.trim() || row.idpGroupId.trim(),
          orgId: primaryOrgId,
          buId: team?.buId ?? businessUnits[0]?.buId ?? '',
          teamId: row.teamId,
          assignedRole: row.assignedRole,
          priority: Math.max(1, Math.min(1000, Math.round(Number(row.priority) || 100))),
        };
      });
  }, [stagedMappings, teamById, mode, existingSource, provider, primaryOrgId, businessUnits]);

  const runLiveTest = useCallback(async () => {
    const fingerprintAtStart = candidateFingerprint;
    autoTestedFingerprintRef.current = fingerprintAtStart;
    setTesting(true);
    setTestError(null);
    setWarningAcknowledged(false);

    const parsedSampleGroups = sampleGroups
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    const trimmedTestEmail = testUserEmail.trim();
    const validTestEmail =
      trimmedTestEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedTestEmail)
        ? trimmedTestEmail
        : undefined;

    try {
      const res = await testIdpConnection({
        ...(mode === 'edit' && existingSource ? { sourceId: existingSource.sourceId } : {}),
        provider,
        gcpDomain: gcpDomain.trim(),
        gcpCustomerId: gcpCustomerId.trim(),
        gcpClientId: gcpClientId.trim(),
        entraTenantId: entraTenantId.trim(),
        entraClientId: entraClientId.trim(),
        entraIssuerUrl: entraIssuerUrl.trim(),
        oidcIssuerUrl: oidcIssuerUrl.trim(),
        oidcClientId: oidcClientId.trim(),
        oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
        oidcScopes: oidcScopes.trim() || 'openid email profile',
        oidcAcrValues: oidcAcrValues.trim(),
        oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
        allowLocalSelfRegistration,
        allowedDomains: parsedAllowedDomains.domains,
        unmappedUserPolicy,
        defaultTeamId: defaultTeamId || null,
        syncIntervalMinutes: Math.max(5, Math.min(1440, Math.round(Number(syncIntervalMinutes) || 15))),
        autoOffboardEnabled,
        stagedMappings: buildStagedMappingInputs(),
        ...(validTestEmail ? { testUserEmail: validTestEmail } : {}),
        ...(parsedSampleGroups.length > 0 ? { sampleGroups: parsedSampleGroups } : {}),
        persistStatus: false,
      });
      setTestResult(res);
      setTestedFingerprint(fingerprintAtStart);
      if (Array.isArray(res.discoveredGroups)) {
        setDiscoveredGroups(res.discoveredGroups);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Live connection test failed';
      setTestError(msg);
      setTestResult(null);
      setTestedFingerprint(null);
    } finally {
      setTesting(false);
    }
  }, [
    candidateFingerprint,
    sampleGroups,
    testUserEmail,
    mode,
    existingSource,
    provider,
    gcpDomain,
    gcpCustomerId,
    gcpClientId,
    entraTenantId,
    entraClientId,
    entraIssuerUrl,
    oidcIssuerUrl,
    oidcClientId,
    oidcGroupsClaim,
    oidcScopes,
    oidcAcrValues,
    oidcCitizenIdClaim,
    allowLocalSelfRegistration,
    parsedAllowedDomains.domains,
    unmappedUserPolicy,
    defaultTeamId,
    syncIntervalMinutes,
    autoOffboardEnabled,
    buildStagedMappingInputs,
  ]);

  // Auto-run live test upon entering Step 3 when no fresh result exists for current inputs
  useEffect(() => {
    if (!open || step !== 3 || testing) return;
    if ((!testResult || isTestStale) && autoTestedFingerprintRef.current !== candidateFingerprint) {
      void runLiveTest();
    }
  }, [open, step, testing, testResult, isTestStale, candidateFingerprint, runLiveTest]);

  function handleCopy(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }

  function handleSelectProvider(nextProvider: IdpProvider) {
    const compat = getProviderCompatibility(authMode, nextProvider, isPrimary);
    if (compat.blocked) return;
    setProvider(nextProvider);
    setStepError(null);
    if (!sourceNameTouched) {
      const isSecondary = !isPrimary && existingSources.length > 0;
      setSourceName(
        isSecondary
          ? `${defaultSourceNameForProvider(nextProvider)} (Secondary)`
          : defaultSourceNameForProvider(nextProvider),
      );
    }
  }

  function handleEntraTenantChange(nextTenant: string) {
    const prevAuto = buildEntraAutoIssuer(entraTenantId);
    setEntraTenantId(nextTenant);
    if (!entraIssuerUrl.trim() || entraIssuerUrl.trim() === prevAuto) {
      setEntraIssuerUrl(buildEntraAutoIssuer(nextTenant));
    }
  }

  function handleToggleThaidPreset() {
    if (!showThaidFields) {
      setOidcScopes('openid pid given_name family_name email');
      setOidcCitizenIdClaim('pid');
      setUnmappedUserPolicy('jit_default_team');
      setShowThaidFields(true);
      pushToast({
        variant: 'info',
        title: 'Applied ThaID / National Digital ID preset',
        description:
          'Pre-filled scopes ("openid pid given_name family_name email") and citizen claim ("pid").',
      });
    } else {
      setShowThaidFields(false);
    }
  }

  function validateStep1(): boolean {
    setStepError(null);
    if (sourceName.trim().length < 2) {
      setStepError('Enter a Source Display Name (at least 2 characters).');
      return false;
    }
    const compat = getProviderCompatibility(authMode, provider, isPrimary);
    if (compat.blocked) {
      setStepError(compat.warning ?? 'Selected provider is incompatible with current AUTH_MODE.');
      return false;
    }
    const prio = Number(priority);
    if (!Number.isFinite(prio) || prio < 1 || prio > 1000) {
      setStepError('Priority rank must be a whole number between 1 and 1000.');
      return false;
    }
    return true;
  }

  function validateStep2(): boolean {
    setStepError(null);
    if (parsedAllowedDomains.invalid.length > 0) {
      setStepError(
        `Invalid email domain(s): ${parsedAllowedDomains.invalid.join(', ')}. Use domain names like corp.example.com.`,
      );
      return false;
    }
    if (provider === 'entra_id') {
      const trimmedIssuer = entraIssuerUrl.trim();
      if (trimmedIssuer && !trimmedIssuer.startsWith('https://')) {
        setStepError('Microsoft Entra OIDC Issuer URL must begin with https://.');
        return false;
      }
    }
    if (provider === 'generic_oidc') {
      const trimmedIssuer = oidcIssuerUrl.trim();
      if (!trimmedIssuer) {
        setStepError('Enter your OIDC Issuer URL (https://...) before running the live test.');
        return false;
      }
      if (!trimmedIssuer.startsWith('https://')) {
        setStepError('OIDC Issuer URL must begin with https://.');
        return false;
      }
    }
    return true;
  }

  function validateStep4(): boolean {
    setStepError(null);
    if (!isStandaloneProvider(provider)) {
      for (const row of stagedMappings) {
        if (row.idpGroupId.trim().length < 2 || row.idpGroupName.trim().length < 2) {
          setStepError(
            'Every staged group mapping needs both a Group ID/email and a Display Label (min 2 characters).',
          );
          return false;
        }
        if (!row.teamId) {
          setStepError('Select a Target Team for every staged group mapping.');
          return false;
        }
      }
    }
    if (unmappedUserPolicy === 'jit_default_team' && !defaultTeamId && allTeamsFlat.length === 0) {
      setStepError('Create an active team before enabling JIT Default Team enrollment.');
      return false;
    }
    return true;
  }

  // Gate condition for Step 3 -> Step 4 & Step 5 Apply
  const liveTestPassedGate = Boolean(
    testResult &&
      !isTestStale &&
      testResult.canApply &&
      testResult.overallStatus !== 'failed' &&
      (testResult.overallStatus === 'passed' || warningAcknowledged),
  );

  function addStagedMapping(group?: DiscoveredIdpGroup) {
    const fallbackTeamId = defaultTeamId || allTeamsFlat[0]?.teamId || '';
    if (
      group &&
      stagedMappings.some((m) => m.idpGroupId.toLowerCase() === group.groupId.toLowerCase())
    ) {
      return;
    }
    setStagedMappings((prev) => [
      ...prev,
      {
        localId: makeLocalId('staged-map'),
        existingMappingId: null,
        idpGroupId: group?.groupId ?? '',
        idpGroupName: group?.displayName ?? '',
        teamId: fallbackTeamId,
        assignedRole: 'developer',
        priority: String((prev.length + 1) * 10),
      },
    ]);
  }

  function updateStagedMapping(localId: string, patch: Partial<StagedMappingRow>) {
    setStagedMappings((prev) =>
      prev.map((row) => (row.localId === localId ? { ...row, ...patch } : row)),
    );
  }

  function removeStagedMapping(localId: string) {
    setStagedMappings((prev) => prev.filter((row) => row.localId !== localId));
  }

  async function handlePreviewCandidateSync() {
    setSyncPreviewError(null);
    if (!validateStep4()) return;
    setPreviewingSync(true);
    try {
      const res = (await previewCandidateIdpSync({
        ...(mode === 'edit' && existingSource ? { sourceId: existingSource.sourceId } : {}),
        candidateConfig: {
          provider,
          activeProvider: provider,
          name: sourceName.trim(),
          enabled: true,
          isPrimary,
          priority: Math.max(1, Math.min(1000, Math.round(Number(priority) || 100))),
          allowedDomains: parsedAllowedDomains.domains,
          gcpDomain: gcpDomain.trim(),
          gcpCustomerId: gcpCustomerId.trim(),
          gcpClientId: gcpClientId.trim(),
          entraTenantId: entraTenantId.trim(),
          entraClientId: entraClientId.trim(),
          entraIssuerUrl: entraIssuerUrl.trim(),
          oidcIssuerUrl: oidcIssuerUrl.trim(),
          oidcClientId: oidcClientId.trim(),
          oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
          oidcScopes: oidcScopes.trim() || 'openid email profile',
          oidcAcrValues: oidcAcrValues.trim(),
          oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
          allowLocalSelfRegistration,
          unmappedUserPolicy,
          defaultTeamId: defaultTeamId || null,
          syncIntervalMinutes: Math.max(
            5,
            Math.min(1440, Math.round(Number(syncIntervalMinutes) || 15)),
          ),
          autoOffboardEnabled,
        },
        candidateMappings: buildStagedMappingInputs(),
      })) as DetailedSyncPreview;
      setSyncPreview(res);
    } catch (err) {
      setSyncPreview(null);
      setSyncPreviewError(
        err instanceof Error ? err.message : 'Unable to preview candidate directory sync diff',
      );
    } finally {
      setPreviewingSync(false);
    }
  }

  // Compute staged mapping diff summary for Step 5 review
  const stagedDiffSummary = useMemo(() => {
    const origById = new Map(originalMappingsForSource.map((m) => [m.mappingId, m]));
    const keptIds = new Set<string>();
    let added = 0;
    let updated = 0;

    for (const row of stagedMappings) {
      if (!row.existingMappingId) {
        added += 1;
        continue;
      }
      keptIds.add(row.existingMappingId);
      const orig = origById.get(row.existingMappingId);
      if (orig) {
        const nextPrio = Math.max(1, Math.min(1000, Math.round(Number(row.priority) || 100)));
        if (
          orig.idpGroupName !== row.idpGroupName.trim() ||
          orig.teamId !== row.teamId ||
          orig.assignedRole !== row.assignedRole ||
          orig.priority !== nextPrio
        ) {
          updated += 1;
        }
      }
    }

    const removed = originalMappingsForSource.filter((m) => !keptIds.has(m.mappingId)).length;
    return { added, updated, removed };
  }, [originalMappingsForSource, stagedMappings]);

  async function handleApplyWizard() {
    setApplyError(null);
    if (!liveTestPassedGate) {
      setApplyError('Complete a fresh Step 3 Live Connection Test before applying.');
      return;
    }
    if (!validateStep1() || !validateStep2() || !validateStep4()) {
      setApplyError('Please fix the validation errors before applying.');
      return;
    }

    setApplying(true);
    try {
      const numericPriority = Math.max(1, Math.min(1000, Math.round(Number(priority) || 100)));
      const numericInterval = Math.max(
        5,
        Math.min(1440, Math.round(Number(syncIntervalMinutes) || 15)),
      );
      const commonPayload = {
        name: sourceName.trim(),
        provider,
        enabled: true,
        isPrimary,
        priority: numericPriority,
        allowedDomains: parsedAllowedDomains.domains,
        gcpDomain: gcpDomain.trim(),
        gcpCustomerId: gcpCustomerId.trim(),
        gcpClientId: gcpClientId.trim(),
        entraTenantId: entraTenantId.trim(),
        entraClientId: entraClientId.trim(),
        entraIssuerUrl: entraIssuerUrl.trim(),
        oidcIssuerUrl: oidcIssuerUrl.trim(),
        oidcClientId: oidcClientId.trim(),
        oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
        oidcScopes: oidcScopes.trim() || 'openid email profile',
        oidcAcrValues: oidcAcrValues.trim(),
        oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
        allowLocalSelfRegistration,
        unmappedUserPolicy,
        defaultTeamId: defaultTeamId || null,
        syncIntervalMinutes: numericInterval,
        autoOffboardEnabled,
      };

      let saved: IdpSourceConfig;
      if (mode === 'edit' && existingSource) {
        saved = await updateIdpSource(existingSource.sourceId, {
          ...commonPayload,
          ...(testResult
            ? {
                lastLiveTestAt: testResult.testedAt,
                lastLiveTestStatus: testResult.overallStatus,
                lastLiveTestSummary: testResult.message.slice(0, 500),
              }
            : {}),
        });
      } else {
        saved = await createIdpSource(commonPayload);
        if (testResult) {
          saved = await updateIdpSource(saved.sourceId, {
            lastLiveTestAt: testResult.testedAt,
            lastLiveTestStatus: testResult.overallStatus,
            lastLiveTestSummary: testResult.message.slice(0, 500),
          });
        }
      }

      if (
        !isStandaloneProvider(provider) &&
        retireBootstrapAdmin !== Boolean(status?.bootstrapAdminRetired)
      ) {
        await updateIdpConfig({ bootstrapAdminRetired: retireBootstrapAdmin });
      }

      // Apply staged group mapping additions, updates & deletions
      if (!isStandaloneProvider(provider)) {
        const origById = new Map(originalMappingsForSource.map((m) => [m.mappingId, m]));
        const keptIds = new Set<string>();

        for (const row of stagedMappings) {
          const team = teamById.get(row.teamId);
          const resolvedBuId = team?.buId ?? businessUnits[0]?.buId ?? '';
          const nextPrio = Math.max(1, Math.min(1000, Math.round(Number(row.priority) || 100)));

          if (row.existingMappingId) {
            keptIds.add(row.existingMappingId);
            const orig = origById.get(row.existingMappingId);
            const changed =
              !orig ||
              orig.sourceId !== saved.sourceId ||
              orig.idpGroupName !== row.idpGroupName.trim() ||
              orig.teamId !== row.teamId ||
              orig.assignedRole !== row.assignedRole ||
              orig.priority !== nextPrio;
            if (changed) {
              await updateIdpMapping(row.existingMappingId, {
                sourceId: saved.sourceId,
                idpGroupName: row.idpGroupName.trim(),
                buId: resolvedBuId,
                teamId: row.teamId,
                assignedRole: row.assignedRole,
                priority: nextPrio,
              });
            }
          } else {
            await createIdpMapping({
              sourceId: saved.sourceId,
              idpProvider: provider,
              idpGroupId: row.idpGroupId.trim(),
              idpGroupName: row.idpGroupName.trim(),
              orgId: primaryOrgId,
              buId: resolvedBuId,
              teamId: row.teamId,
              assignedRole: row.assignedRole,
              priority: nextPrio,
            });
          }
        }

        for (const orig of originalMappingsForSource) {
          if (!keptIds.has(orig.mappingId)) {
            await deleteIdpMapping(orig.mappingId);
          }
        }
      }

      let syncNote = '';
      if (runInitialSync && !isStandaloneProvider(provider)) {
        try {
          const syncRes = await syncIdpSource(saved.sourceId);
          syncNote = ` Initial sync: ${syncRes.usersCreated} created, ${syncRes.usersUpdated} updated.`;
        } catch (syncErr) {
          syncNote = ` Source saved, but initial sync reported: ${syncErr instanceof Error ? syncErr.message : 'sync error'}.`;
        }
      }

      await onApplied();
      pushToast({
        variant: 'success',
        title:
          mode === 'edit'
            ? `Updated IdP "${saved.name}"`
            : `Connected IdP "${saved.name}"`,
        description: `${formatIdpProviderLabel(saved.provider)} verified and activated.${syncNote}`,
      });
      onClose();
    } catch (err) {
      setApplyError(
        err instanceof Error ? err.message : 'Unable to apply identity provider configuration',
      );
    } finally {
      setApplying(false);
    }
  }

  if (!open) return null;

  const isStandalone = isStandaloneProvider(provider);
  const showRoleSelector = mode === 'add' ? existingSources.length > 0 : existingSources.length > 1;
  const checksCount = testResult?.checks.length ?? 0;
  const passedChecksCount =
    testResult?.checks.filter((c) => c.status === 'pass').length ?? 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'edit' ? 'Configure Identity Provider' : 'Connect Identity Provider'}
      data-testid="idp-setup-wizard-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 backdrop-blur-[2px] sm:p-5 dark:bg-black/70"
      onClick={() => {
        if (!applying) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Modal Header */}
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[16px] font-semibold text-ink">
                {mode === 'edit'
                  ? `Configure IdP — ${existingSource?.name ?? sourceName}`
                  : 'Connect Identity Provider'}
              </h2>
              {authMode ? (
                <StatusTag
                  label={`AUTH: ${formatAuthModeLabel(authMode).toUpperCase()}`}
                  tone="cobalt"
                  mono
                />
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-mid">
              Changes are staged locally and live-tested before anything is written to the database
              or gateway.
            </p>
          </div>
          <button
            type="button"
            data-testid="idp-wizard-close"
            disabled={applying}
            onClick={onClose}
            aria-label="Close IdP setup wizard"
            className="rounded-md p-1.5 text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </header>

        {/* 5-Step Indicator Bar */}
        <nav
          aria-label="IdP setup wizard steps"
          className="grid grid-cols-2 gap-1.5 border-b border-line bg-paper/80 px-6 py-3 sm:grid-cols-5"
        >
          {WIZARD_STEPS.map((item) => {
            const isCurrent = step === item.step;
            const isComplete = item.step < step;
            const canJump =
              item.step < step ||
              (item.step === 2 && step === 1) ||
              (item.step >= 4 && liveTestPassedGate);

            return (
              <button
                key={item.step}
                type="button"
                data-testid={`idp-wizard-step-${item.step}`}
                disabled={!canJump && !isCurrent}
                onClick={() => {
                  if (isCurrent) return;
                  if (item.step < step) {
                    setStepError(null);
                    setStep(item.step);
                  } else if (item.step === 2 && validateStep1()) {
                    setStep(2);
                  } else if (item.step >= 4 && liveTestPassedGate) {
                    if (item.step === 5 && !validateStep4()) return;
                    setStep(item.step);
                  }
                }}
                className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                  isCurrent
                    ? 'border-plot bg-card font-semibold text-ink shadow-2xs ring-1 ring-plot/20'
                    : isComplete
                      ? 'border-status-healthy-border bg-positive-soft/45 font-medium text-ink hover:bg-positive-soft/75'
                      : 'border-line bg-card/70 text-muted disabled:cursor-not-allowed disabled:opacity-65'
                }`}
              >
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono-tabular text-[10.5px] font-semibold ${
                    isCurrent
                      ? 'bg-plot text-white'
                      : isComplete
                        ? 'bg-positive text-white'
                        : 'border border-line bg-paper text-muted'
                  }`}
                >
                  {isComplete ? <Check className="h-3 w-3" strokeWidth={2.25} /> : item.step}
                </span>
                <span className="truncate">{item.label.replace(/^\d+\.\s*/, '')}</span>
              </button>
            );
          })}
        </nav>

        {/* Scrollable Step Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {stepError ? (
            <div
              role="alert"
              data-testid="idp-wizard-step-error"
              className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span className="leading-relaxed">{stepError}</span>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 1: CHOOSE IDENTITY PROVIDER                                */}
          {/* =============================================================== */}
          {step === 1 ? (
            <div data-testid="idp-wizard-panel-1" className="space-y-5">
              <div>
                <h3 className="text-sm font-semibold text-ink">Choose Identity Provider</h3>
                <p className="mt-0.5 text-xs text-mid">
                  Select how users authenticate and how group memberships synchronize into teams and
                  budget pools.
                </p>
              </div>

              <div
                role="radiogroup"
                aria-label="Identity provider options"
                className="grid grid-cols-1 gap-3 sm:grid-cols-2"
              >
                {(
                  [
                    {
                      id: 'gcp_cloud_identity' as IdpProvider,
                      title: 'Google Cloud Identity',
                      badge: 'IAP / OIDC + Groups API',
                      desc: 'Authenticate Google Workspace accounts and sync live Google Groups via keyless Cloud Run ADC.',
                      icon: <Cloud className="h-4 w-4 text-plot" strokeWidth={1.75} />,
                    },
                    {
                      id: 'entra_id' as IdpProvider,
                      title: 'Microsoft Entra ID',
                      badge: 'OIDC PKCE + Graph API',
                      desc: 'Browser PKCE single sign-on and automated security group reconciliation via Microsoft Graph.',
                      icon: <Building2 className="h-4 w-4 text-plot" strokeWidth={1.75} />,
                    },
                    {
                      id: 'generic_oidc' as IdpProvider,
                      title: 'Generic OIDC (Okta / Ping / Keycloak / ThaID)',
                      badge: 'OIDC PKCE + Claims',
                      desc: 'Standards-compliant OIDC discovery with configurable group claims and national digital ID presets.',
                      icon: <Globe className="h-4 w-4 text-plot" strokeWidth={1.75} />,
                    },
                    {
                      id: 'standalone_local' as IdpProvider,
                      title: 'Standalone Local',
                      badge: 'Local DB · No IdP',
                      desc: 'Manage user accounts directly in PostgreSQL with scrypt passwords and HTTP-only signed sessions.',
                      icon: <Database className="h-4 w-4 text-mid" strokeWidth={1.75} />,
                    },
                  ] as const
                ).map((opt) => {
                  const selected =
                    opt.id === 'standalone_local'
                      ? isStandalone
                      : provider === opt.id;
                  const compat = getProviderCompatibility(authMode, opt.id, isPrimary);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`wizard-provider-card-${opt.id}`}
                      disabled={compat.blocked}
                      aria-disabled={compat.blocked}
                      onClick={() => handleSelectProvider(opt.id)}
                      className={`flex flex-col justify-between rounded-xl border p-4 text-left transition-colors ${
                        compat.blocked
                          ? 'cursor-not-allowed border-line bg-paper opacity-60'
                          : selected
                            ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                            : 'border-line bg-card hover:bg-surface-hover'
                      }`}
                    >
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-ink">
                            {opt.icon}
                            {opt.title}
                          </span>
                          <StatusTag
                            label={compat.blocked ? 'INCOMPATIBLE' : opt.badge}
                            tone={compat.blocked ? 'neutral' : selected ? 'cobalt' : 'neutral'}
                            mono
                          />
                        </div>
                        <p className="mt-2 text-xs leading-relaxed text-mid">{opt.desc}</p>
                      </div>
                      {compat.warning ? (
                        <p className="mt-2.5 text-[11px] leading-snug text-status-alert">
                          {compat.warning}
                        </p>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {/* Source Name & Multi-IdP Role/Priority */}
              <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-12">
                  <div className={showRoleSelector ? 'sm:col-span-6' : 'sm:col-span-12'}>
                    <label htmlFor="wizard-source-name" className="ledger-label">
                      Source Display Name
                    </label>
                    <input
                      id="wizard-source-name"
                      data-testid="wizard-source-name"
                      type="text"
                      required
                      minLength={2}
                      maxLength={120}
                      placeholder="e.g. Corporate Workspace or Subsidiary Entra ID"
                      value={sourceName}
                      onChange={(e) => {
                        setSourceName(e.target.value);
                        setSourceNameTouched(true);
                      }}
                      className="ledger-input"
                    />
                    <p className="ledger-hint">
                      Displayed in the Identity console and multi-IdP sign-in selector.
                    </p>
                  </div>

                  {showRoleSelector ? (
                    <>
                      <div className="sm:col-span-4">
                        <label htmlFor="wizard-source-role" className="ledger-label">
                          Source Role
                        </label>
                        <select
                          id="wizard-source-role"
                          data-testid="wizard-source-role"
                          value={isPrimary ? 'primary' : 'secondary'}
                          onChange={(e) => {
                            const nextIsPrimary = e.target.value === 'primary';
                            setIsPrimary(nextIsPrimary);
                            if (nextIsPrimary && Number(priority) > 10) {
                              setPriority('10');
                            } else if (!nextIsPrimary && Number(priority) <= 10) {
                              setPriority('20');
                            }
                          }}
                          className="ledger-input"
                        >
                          <option value="primary">Primary IdP</option>
                          <option value="secondary">Secondary / Subsidiary IdP</option>
                        </select>
                        <p className="ledger-hint">
                          Primary IdP wins precedence ties &amp; default sign-in.
                        </p>
                      </div>
                      <div className="sm:col-span-2">
                        <label htmlFor="wizard-source-priority" className="ledger-label">
                          Priority Rank
                        </label>
                        <input
                          id="wizard-source-priority"
                          data-testid="wizard-source-priority"
                          type="number"
                          min="1"
                          max="1000"
                          value={priority}
                          onChange={(e) => setPriority(e.target.value)}
                          className="ledger-input font-mono-tabular"
                        />
                        <p className="ledger-hint">Lower = higher.</p>
                      </div>
                    </>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 2: PROVIDER CONNECTION & CONTEXTUAL SETUP GUIDE            */}
          {/* =============================================================== */}
          {step === 2 ? (
            <div
              data-testid="idp-wizard-panel-2"
              className="grid grid-cols-1 gap-5 lg:grid-cols-12"
            >
              {/* Left Column: Selected Provider Fields ONLY */}
              <div className="space-y-4 lg:col-span-7">
                <div>
                  <h3 className="text-sm font-semibold text-ink">
                    {formatIdpProviderLabel(provider)} Connection
                  </h3>
                  <p className="mt-0.5 text-xs text-mid">
                    Enter connection identifiers for <strong>{sourceName}</strong>. No secrets are
                    stored in the browser or PostgreSQL.
                  </p>
                </div>

                {provider === 'gcp_cloud_identity' ? (
                  <div className="space-y-4 rounded-xl border border-line bg-paper p-4">
                    <div>
                      <label htmlFor="wizard-gcp-domain" className="ledger-label">
                        Workspace / Cloud Identity Domain
                      </label>
                      <input
                        id="wizard-gcp-domain"
                        data-testid="wizard-gcp-domain"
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
                      <label htmlFor="wizard-gcp-customer-id" className="ledger-label">
                        Directory Customer ID
                      </label>
                      <input
                        id="wizard-gcp-customer-id"
                        data-testid="wizard-gcp-customer-id"
                        type="text"
                        placeholder="C01234567"
                        value={gcpCustomerId}
                        onChange={(e) => setGcpCustomerId(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">
                        Found in Google Admin Console → Account → Account settings.
                      </p>
                    </div>
                    <div>
                      <label htmlFor="wizard-gcp-client-id" className="ledger-label">
                        OAuth 2.0 Client ID (Optional)
                      </label>
                      <input
                        id="wizard-gcp-client-id"
                        data-testid="wizard-gcp-client-id"
                        type="text"
                        placeholder="123456789012-abc.apps.googleusercontent.com"
                        value={gcpClientId}
                        onChange={(e) => setGcpClientId(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">
                        Required only for direct browser OIDC SSO (leave blank when using Cloud Run
                        IAP).
                      </p>
                    </div>
                  </div>
                ) : provider === 'entra_id' ? (
                  <div className="space-y-4 rounded-xl border border-line bg-paper p-4">
                    <div>
                      <label htmlFor="wizard-entra-tenant" className="ledger-label">
                        Microsoft Entra Tenant ID
                      </label>
                      <input
                        id="wizard-entra-tenant"
                        data-testid="wizard-entra-tenant"
                        type="text"
                        placeholder="00000000-0000-0000-0000-000000000000"
                        value={entraTenantId}
                        onChange={(e) => handleEntraTenantChange(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">
                        Directory (tenant) UUID from Microsoft Entra admin center.
                      </p>
                    </div>
                    <div>
                      <label htmlFor="wizard-entra-client" className="ledger-label">
                        Application (Client) ID
                      </label>
                      <input
                        id="wizard-entra-client"
                        data-testid="wizard-entra-client"
                        type="text"
                        placeholder="11111111-1111-1111-1111-111111111111"
                        value={entraClientId}
                        onChange={(e) => setEntraClientId(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">Enterprise App Registration client UUID.</p>
                    </div>
                    <div>
                      <label htmlFor="wizard-entra-issuer" className="ledger-label">
                        OIDC Issuer URL (Auto-Derived)
                      </label>
                      <input
                        id="wizard-entra-issuer"
                        data-testid="wizard-entra-issuer"
                        type="url"
                        placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                        value={entraIssuerUrl}
                        onChange={(e) => setEntraIssuerUrl(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">
                        Automatically populated from your Tenant ID; override only for sovereign
                        clouds.
                      </p>
                    </div>
                  </div>
                ) : provider === 'generic_oidc' ? (
                  <div className="space-y-4 rounded-xl border border-line bg-paper p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">OIDC Discovery &amp; Claims</span>
                      <button
                        type="button"
                        data-testid="wizard-thaid-preset-toggle"
                        onClick={handleToggleThaidPreset}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          showThaidFields
                            ? 'border-plot bg-blue-1/70 text-blue-5'
                            : 'border-accent-border bg-card text-blue-5 hover:bg-blue-1/50'
                        }`}
                      >
                        <Sparkles className="h-3 w-3" strokeWidth={1.75} />
                        {showThaidFields
                          ? 'ThaID / National ID Fields Shown'
                          : 'Apply ThaID / National Digital ID Preset'}
                      </button>
                    </div>

                    <div>
                      <label htmlFor="wizard-oidc-issuer" className="ledger-label">
                        OIDC Issuer URL
                      </label>
                      <input
                        id="wizard-oidc-issuer"
                        data-testid="wizard-oidc-issuer"
                        type="url"
                        placeholder="https://idp.company.example.com/oauth2/default"
                        value={oidcIssuerUrl}
                        onChange={(e) => setOidcIssuerUrl(e.target.value)}
                        className="ledger-input font-mono-tabular"
                      />
                      <p className="ledger-hint">
                        Public HTTPS issuer serving{' '}
                        <code className="font-mono-tabular">/.well-known/openid-configuration</code>.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wizard-oidc-client" className="ledger-label">
                          OIDC Client ID
                        </label>
                        <input
                          id="wizard-oidc-client"
                          data-testid="wizard-oidc-client"
                          type="text"
                          placeholder="0oa1bcdef234567890"
                          value={oidcClientId}
                          onChange={(e) => setOidcClientId(e.target.value)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                      <div>
                        <label htmlFor="wizard-oidc-groups-claim" className="ledger-label">
                          Groups Claim Name
                        </label>
                        <input
                          id="wizard-oidc-groups-claim"
                          data-testid="wizard-oidc-groups-claim"
                          type="text"
                          placeholder="groups"
                          value={oidcGroupsClaim}
                          onChange={(e) => setOidcGroupsClaim(e.target.value)}
                          className="ledger-input font-mono-tabular"
                        />
                      </div>
                    </div>

                    {showThaidFields ? (
                      <div className="space-y-3 border-t border-line pt-3">
                        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                          <div className="sm:col-span-2">
                            <label htmlFor="wizard-oidc-scopes" className="ledger-label">
                              OIDC Scopes
                            </label>
                            <input
                              id="wizard-oidc-scopes"
                              data-testid="wizard-oidc-scopes"
                              type="text"
                              placeholder="openid pid given_name family_name email"
                              value={oidcScopes}
                              onChange={(e) => setOidcScopes(e.target.value)}
                              className="ledger-input font-mono-tabular"
                            />
                          </div>
                          <div>
                            <label htmlFor="wizard-oidc-citizen-claim" className="ledger-label">
                              Citizen ID Claim
                            </label>
                            <input
                              id="wizard-oidc-citizen-claim"
                              data-testid="wizard-oidc-citizen-claim"
                              type="text"
                              placeholder="pid"
                              value={oidcCitizenIdClaim}
                              onChange={(e) => setOidcCitizenIdClaim(e.target.value)}
                              className="ledger-input font-mono-tabular"
                            />
                          </div>
                        </div>
                        <div>
                          <label htmlFor="wizard-oidc-acr" className="ledger-label">
                            ACR Values (Optional · IAL Level)
                          </label>
                          <input
                            id="wizard-oidc-acr"
                            data-testid="wizard-oidc-acr"
                            type="text"
                            placeholder="e.g. ial2.3"
                            value={oidcAcrValues}
                            onChange={(e) => setOidcAcrValues(e.target.value)}
                            className="ledger-input font-mono-tabular"
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-xl border border-line bg-paper p-4 text-xs">
                    <label className="flex items-center gap-2.5 font-semibold text-ink">
                      <input
                        id="wizard-local-self-reg"
                        data-testid="wizard-local-self-reg"
                        type="checkbox"
                        checked={allowLocalSelfRegistration}
                        onChange={(e) => setAllowLocalSelfRegistration(e.target.checked)}
                        className="h-4 w-4 accent-plot"
                      />
                      Allow developer self-registration
                    </label>
                    <p className="leading-relaxed text-mid">
                      When unchecked, sign-in shows email and password only and accounts are
                      provisioned by administrators.
                    </p>
                  </div>
                )}

                {/* Allowed Email Domains (Multi-IdP Domain Isolation) */}
                {!isStandalone ? (
                  <div className="rounded-xl border border-line bg-paper p-4 space-y-2">
                    <label htmlFor="wizard-allowed-domains" className="ledger-label">
                      Allowed Email Domains (Optional, comma-separated)
                    </label>
                    <input
                      id="wizard-allowed-domains"
                      data-testid="wizard-allowed-domains"
                      type="text"
                      placeholder="e.g. corp.example.com, subsidiary.example.com"
                      value={allowedDomainsInput}
                      onChange={(e) => setAllowedDomainsInput(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                    <p className="ledger-hint">
                      Restricts which email domains this IdP source may authenticate or sync. Leave
                      blank to accept all domains returned by the provider.
                    </p>
                    {parsedAllowedDomains.domains.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {parsedAllowedDomains.domains.map((dom) => (
                          <span
                            key={dom}
                            className="rounded-md border border-blue-2 bg-blue-1/50 px-2 py-0.5 font-mono-tabular text-[11px] text-blue-5"
                          >
                            @{dom}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {parsedAllowedDomains.invalid.length > 0 ? (
                      <p className="text-[11px] font-medium text-status-blocked">
                        Invalid format: {parsedAllowedDomains.invalid.join(', ')}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Right Column: Contextual Setup Guide Card */}
              <aside className="lg:col-span-5">
                <div className="rounded-xl border border-line bg-paper p-4 space-y-3.5">
                  <div className="flex items-center gap-2">
                    <Info className="h-4 w-4 shrink-0 text-plot" strokeWidth={1.75} />
                    <h4 className="text-xs font-semibold text-ink">
                      Setup Guide — {formatIdpProviderLabel(provider)}
                    </h4>
                  </div>

                  {provider === 'gcp_cloud_identity' ? (
                    <div className="space-y-3 text-xs leading-relaxed text-mid">
                      <ol className="list-decimal space-y-2 pl-4">
                        <li>
                          Locate your <strong className="text-ink">Customer ID</strong> (
                          <code className="font-mono-tabular">C0xxxxxxx</code>) in Google Admin
                          Console under <em>Account → Account settings</em>.
                        </li>
                        <li>
                          Assign the <strong className="text-ink">Groups Reader</strong> admin role
                          to the Control Plane service account below to enable keyless live group
                          discovery and automated offboarding.
                        </li>
                        <li>
                          If using direct browser OIDC instead of Cloud Run IAP, register the OIDC
                          Redirect URI on your Google OAuth 2.0 Web Client.
                        </li>
                      </ol>

                      <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                            Control Plane Service Account
                          </span>
                          {serviceAccountEmail ? (
                            <button
                              type="button"
                              data-testid="wizard-copy-sa-email"
                              onClick={() => handleCopy('sa', serviceAccountEmail)}
                              className="inline-flex items-center gap-1 rounded border border-line bg-paper px-2 py-0.5 text-[10.5px] font-medium text-plot hover:border-plot"
                            >
                              {copiedKey === 'sa' ? (
                                <Check className="h-3 w-3 text-positive" strokeWidth={2} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.75} />
                              )}
                              {copiedKey === 'sa' ? 'Copied' : 'Copy'}
                            </button>
                          ) : null}
                        </div>
                        <code className="block break-all font-mono-tabular text-[11px] text-ink">
                          {serviceAccountEmail ??
                            'Auto-detected via Cloud Run metadata server'}
                        </code>
                      </div>

                      <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                            OIDC Redirect URI (Optional)
                          </span>
                          <button
                            type="button"
                            data-testid="wizard-copy-redirect-uri"
                            onClick={() => handleCopy('redirect', oidcRedirectUri)}
                            className="inline-flex items-center gap-1 rounded border border-line bg-paper px-2 py-0.5 text-[10.5px] font-medium text-plot hover:border-plot"
                          >
                            {copiedKey === 'redirect' ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={2} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedKey === 'redirect' ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <code className="block break-all font-mono-tabular text-[11px] text-ink">
                          {oidcRedirectUri}
                        </code>
                      </div>
                    </div>
                  ) : provider === 'entra_id' ? (
                    <div className="space-y-3 text-xs leading-relaxed text-mid">
                      <ol className="list-decimal space-y-2 pl-4">
                        <li>
                          Create a Microsoft Entra <strong className="text-ink">App Registration</strong>{' '}
                          (Web platform) and paste the Redirect URI below.
                        </li>
                        <li>
                          Store the client secret in Secret Manager (
                          <code className="font-mono-tabular text-ink">agy-oidc-client-secret</code>)
                          or per-source secret map.
                        </li>
                        <li>
                          For live directory sync, grant admin-consented Microsoft Graph Application
                          permissions:{' '}
                          <code className="font-mono-tabular text-ink">GroupMember.Read.All</code>{' '}
                          and <code className="font-mono-tabular text-ink">User.Read.All</code>.
                        </li>
                      </ol>

                      <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                            OIDC Redirect URI
                          </span>
                          <button
                            type="button"
                            data-testid="wizard-copy-redirect-uri"
                            onClick={() => handleCopy('redirect', oidcRedirectUri)}
                            className="inline-flex items-center gap-1 rounded border border-line bg-paper px-2 py-0.5 text-[10.5px] font-medium text-plot hover:border-plot"
                          >
                            {copiedKey === 'redirect' ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={2} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedKey === 'redirect' ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <code className="block break-all font-mono-tabular text-[11px] text-ink">
                          {oidcRedirectUri}
                        </code>
                      </div>
                    </div>
                  ) : provider === 'generic_oidc' ? (
                    <div className="space-y-3 text-xs leading-relaxed text-mid">
                      <ol className="list-decimal space-y-2 pl-4">
                        <li>
                          Register an OAuth 2.0 / OIDC Authorization Code + PKCE client in Okta,
                          Ping, Keycloak, or DOPA ThaID using the Redirect URI below.
                        </li>
                        <li>
                          Include group memberships in the{' '}
                          <code className="font-mono-tabular text-ink">
                            {oidcGroupsClaim || 'groups'}
                          </code>{' '}
                          ID token or userinfo claim.
                        </li>
                        <li>
                          For ThaID / National Digital ID, the{' '}
                          <code className="font-mono-tabular text-ink">pid</code> claim is hashed
                          with HMAC-SHA256 so raw national IDs are never stored.
                        </li>
                      </ol>

                      <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                            OIDC Redirect URI
                          </span>
                          <button
                            type="button"
                            data-testid="wizard-copy-redirect-uri"
                            onClick={() => handleCopy('redirect', oidcRedirectUri)}
                            className="inline-flex items-center gap-1 rounded border border-line bg-paper px-2 py-0.5 text-[10.5px] font-medium text-plot hover:border-plot"
                          >
                            {copiedKey === 'redirect' ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={2} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedKey === 'redirect' ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <code className="block break-all font-mono-tabular text-[11px] text-ink">
                          {oidcRedirectUri}
                        </code>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5 text-xs leading-relaxed text-mid">
                      <p>
                        Standalone Local mode stores scrypt password hashes in PostgreSQL and signs
                        HTTP-only browser session cookies using{' '}
                        <code className="font-mono-tabular text-ink">SESSION_SECRET</code>.
                      </p>
                      <p>
                        Step 3 will verify session signing secret readiness and active org
                        administrator coverage before activation.
                      </p>
                    </div>
                  )}
                </div>
              </aside>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 3: LIVE PRE-FLIGHT TEST (REQUIRED BEFORE APPLY)            */}
          {/* =============================================================== */}
          {step === 3 ? (
            <div data-testid="idp-wizard-panel-3" className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">
                    Live Pre-Flight Connection Test
                  </h3>
                  <p className="mt-0.5 text-xs text-mid">
                    Running live OIDC discovery, JWKS validation, directory permissions, and lockout
                    checks against your unsaved candidate configuration.
                  </p>
                </div>
                {!testResult && !testing ? (
                  <button
                    type="button"
                    data-testid="wizard-run-live-test-btn"
                    onClick={() => void runLiveTest()}
                    className="ledger-btn-primary"
                  >
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Run Live Test
                  </button>
                ) : null}
              </div>

              {testError ? (
                <div
                  role="alert"
                  data-testid="wizard-live-test-error"
                  className="flex items-start justify-between gap-3 rounded-lg border border-status-blocked-border bg-status-blocked-bg/65 p-3.5 text-xs text-status-blocked"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                    <div>
                      <p className="font-semibold">Live pre-flight test request failed</p>
                      <p className="mt-0.5 text-ink">{testError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void runLiveTest()}
                    className="ledger-btn-secondary h-7 shrink-0 px-2.5 text-[11px]"
                  >
                    Retry
                  </button>
                </div>
              ) : null}

              <IdpLiveTestChecklist
                result={testResult}
                loading={testing}
                stale={isTestStale}
                onRerun={() => void runLiveTest()}
                testUserEmail={testUserEmail}
                onTestUserEmailChange={setTestUserEmail}
                sampleGroups={sampleGroups}
                onSampleGroupsChange={setSampleGroups}
                showUserTester
              />

              {/* Explicit warning acknowledgment gate */}
              {testResult &&
              !isTestStale &&
              testResult.overallStatus === 'warning' &&
              testResult.canApply ? (
                <label
                  data-testid="wizard-warning-ack-label"
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/45 p-3.5 text-xs text-ink"
                >
                  <input
                    id="wizard-ack-warning"
                    data-testid="wizard-ack-warning"
                    type="checkbox"
                    checked={warningAcknowledged}
                    onChange={(e) => setWarningAcknowledged(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-plot"
                  />
                  <span className="leading-relaxed">
                    <strong>Acknowledge warning and continue</strong> — e.g. operate in JIT Claims
                    mode until live directory API permissions are granted.
                  </span>
                </label>
              ) : null}

              {/* Critical failure helper */}
              {testResult &&
              !isTestStale &&
              (testResult.overallStatus === 'failed' || !testResult.canApply) ? (
                <div
                  data-testid="wizard-critical-failure-note"
                  className="flex items-center gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/55 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                  <span>
                    Fix critical failures above (or return to Step 2 Connection) and re-run live
                    test to continue.
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 4: MAP LIVE GROUPS, ACCESS POLICY & CANDIDATE DRY-RUN      */}
          {/* =============================================================== */}
          {step === 4 ? (
            <div data-testid="idp-wizard-panel-4" className="space-y-5">
              {!liveTestPassedGate ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-4 py-3 text-xs text-ink">
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-status-alert" strokeWidth={1.75} />
                    A fresh Step 3 live connection test is required before applying changes.
                  </span>
                  <button
                    type="button"
                    onClick={() => setStep(3)}
                    className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                  >
                    Run Live Test (Step 3)
                  </button>
                </div>
              ) : null}

              {/* Group Mapping Staging Section (External Providers) */}
              {!isStandalone ? (
                <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold text-ink">
                        IdP Group → Team &amp; Role Mappings (Staged Locally)
                      </h3>
                      <p className="text-[11.5px] text-mid">
                        Click a discovered live group to add a rule, or enter any group ID / email.
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="wizard-add-mapping-row"
                      onClick={() => addStagedMapping()}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                      Add Mapping Rule
                    </button>
                  </div>

                  {/* Discovered Live Groups 1-Click Chips */}
                  {discoveredGroups.length > 0 ? (
                    <div
                      data-testid="wizard-discovered-group-chips"
                      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-card p-3"
                    >
                      <span className="mr-1 text-[11px] font-medium text-muted">
                        Live groups ({discoveredGroups.length}):
                      </span>
                      {discoveredGroups.slice(0, 16).map((group) => {
                        const alreadyStaged = stagedMappings.some(
                          (m) => m.idpGroupId.toLowerCase() === group.groupId.toLowerCase(),
                        );
                        return (
                          <button
                            key={group.groupId}
                            type="button"
                            disabled={alreadyStaged}
                            onClick={() => addStagedMapping(group)}
                            title={group.groupId}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                              alreadyStaged
                                ? 'border-status-healthy-border bg-positive-soft/60 text-positive cursor-default'
                                : 'border-line bg-paper text-ink hover:border-plot hover:text-plot'
                            }`}
                          >
                            {alreadyStaged ? (
                              <Check className="h-3 w-3" strokeWidth={2} />
                            ) : (
                              <Plus className="h-3 w-3 text-plot" strokeWidth={2} />
                            )}
                            <span className="max-w-[160px] truncate font-medium">
                              {group.displayName}
                            </span>
                            {typeof group.memberCount === 'number' ? (
                              <span className="font-mono-tabular text-[10px] text-muted">
                                ({group.memberCount})
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                      {discoveredGroups.length > 16 ? (
                        <span className="font-mono-tabular text-[11px] text-muted">
                          +{discoveredGroups.length - 16} more
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Staged Mapping Rows */}
                  {stagedMappings.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-line bg-card px-4 py-5 text-center text-xs text-muted">
                      No group mappings staged yet. Add a rule above, or choose JIT Default Team
                      below.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {stagedMappings.map((row) => (
                        <div
                          key={row.localId}
                          data-testid={`wizard-staged-mapping-${row.localId}`}
                          className="grid grid-cols-1 gap-2 rounded-lg border border-line bg-card p-3 sm:grid-cols-12 sm:items-end"
                        >
                          <div className="sm:col-span-3">
                            <label
                              htmlFor={`wizard-map-group-id-${row.localId}`}
                              className="ledger-label"
                            >
                              Group ID / Email
                            </label>
                            <input
                              id={`wizard-map-group-id-${row.localId}`}
                              aria-label="Staged group ID or email"
                              type="text"
                              disabled={Boolean(row.existingMappingId)}
                              placeholder="ai-eng@company.com"
                              value={row.idpGroupId}
                              onChange={(e) =>
                                updateStagedMapping(row.localId, { idpGroupId: e.target.value })
                              }
                              className="ledger-input font-mono-tabular text-xs"
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label
                              htmlFor={`wizard-map-group-name-${row.localId}`}
                              className="ledger-label"
                            >
                              Display Label
                            </label>
                            <input
                              id={`wizard-map-group-name-${row.localId}`}
                              aria-label="Staged group display label"
                              type="text"
                              placeholder="Engineering Platform"
                              value={row.idpGroupName}
                              onChange={(e) =>
                                updateStagedMapping(row.localId, { idpGroupName: e.target.value })
                              }
                              className="ledger-input text-xs"
                            />
                          </div>
                          <div className="sm:col-span-3">
                            <label
                              htmlFor={`wizard-map-team-${row.localId}`}
                              className="ledger-label"
                            >
                              Target Team
                            </label>
                            <select
                              id={`wizard-map-team-${row.localId}`}
                              aria-label="Staged mapping target team"
                              value={row.teamId}
                              onChange={(e) =>
                                updateStagedMapping(row.localId, { teamId: e.target.value })
                              }
                              className="ledger-input text-xs"
                            >
                              {allTeamsFlat.map((t) => (
                                <option key={t.teamId} value={t.teamId}>
                                  {t.name} ({t.buName})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="sm:col-span-2">
                            <label
                              htmlFor={`wizard-map-role-${row.localId}`}
                              className="ledger-label"
                            >
                              Role
                            </label>
                            <select
                              id={`wizard-map-role-${row.localId}`}
                              aria-label="Staged mapping role"
                              value={row.assignedRole}
                              onChange={(e) =>
                                updateStagedMapping(row.localId, {
                                  assignedRole: e.target.value as UserRole,
                                })
                              }
                              className="ledger-input text-xs"
                            >
                              <option value="developer">Developer</option>
                              <option value="team_manager">Team Manager</option>
                              <option value="bu_admin">BU Admin</option>
                              <option value="finops_viewer">FinOps Viewer</option>
                              <option value="org_admin">Org Admin</option>
                            </select>
                          </div>
                          <div className="flex items-center justify-end gap-1 sm:col-span-1">
                            <button
                              type="button"
                              aria-label="Remove staged mapping"
                              onClick={() => removeStagedMapping(row.localId)}
                              className="rounded-lg border border-line bg-card p-2 text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {/* Access Policy (4-field section + guarded bootstrap retirement) */}
              <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                <h3 className="text-xs font-semibold text-ink">Access Policy &amp; Sync Cadence</h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="wizard-unmapped-policy" className="ledger-label">
                      Unmapped User Policy
                    </label>
                    <select
                      id="wizard-unmapped-policy"
                      data-testid="wizard-unmapped-policy"
                      value={unmappedUserPolicy}
                      onChange={(e) =>
                        setUnmappedUserPolicy(e.target.value as UnmappedUserPolicy)
                      }
                      className="ledger-input"
                    >
                      <option value="deny">Strict: Deny unmapped users</option>
                      <option value="jit_default_team">JIT Auto-Enroll into Default Team</option>
                    </select>
                  </div>

                  <div>
                    <label htmlFor="wizard-default-team" className="ledger-label">
                      Default Fallback Team
                    </label>
                    <select
                      id="wizard-default-team"
                      data-testid="wizard-default-team"
                      value={defaultTeamId}
                      onChange={(e) => setDefaultTeamId(e.target.value)}
                      className="ledger-input"
                    >
                      <option value="">— Auto-select first active team —</option>
                      {allTeamsFlat.map((t) => (
                        <option key={t.teamId} value={t.teamId}>
                          {t.name} ({t.buName})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="wizard-sync-interval" className="ledger-label">
                      Sync Interval (Minutes)
                    </label>
                    <input
                      id="wizard-sync-interval"
                      data-testid="wizard-sync-interval"
                      type="number"
                      min="5"
                      max="1440"
                      value={syncIntervalMinutes}
                      onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>

                  <div className="flex flex-col justify-center gap-2 pt-1 sm:pt-4">
                    <label className="flex items-center gap-2 text-xs font-medium text-ink">
                      <input
                        id="wizard-auto-offboard"
                        data-testid="wizard-auto-offboard"
                        type="checkbox"
                        checked={autoOffboardEnabled}
                        onChange={(e) => setAutoOffboardEnabled(e.target.checked)}
                        className="h-4 w-4 accent-plot"
                      />
                      Auto-Offboard on group removal
                    </label>

                    {!isStandalone && isPrimary ? (
                      <div>
                        <label className="flex items-center gap-2 text-xs font-medium text-ink">
                          <input
                            id="wizard-retire-bootstrap"
                            data-testid="wizard-retire-bootstrap"
                            type="checkbox"
                            disabled={!status?.adminSsoVerified && !retireBootstrapAdmin}
                            checked={retireBootstrapAdmin}
                            onChange={(e) => setRetireBootstrapAdmin(e.target.checked)}
                            className="h-4 w-4 accent-plot disabled:cursor-not-allowed"
                          />
                          Retire Bootstrap Admin Password
                        </label>
                        {!status?.adminSsoVerified && !retireBootstrapAdmin ? (
                          <p className="mt-0.5 pl-6 text-[11px] text-muted">
                            Sign in once as an Org Admin via SSO first to unlock retirement safely.
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Candidate Dry-Run Sync Preview */}
              {!isStandalone ? (
                <div className="rounded-xl border border-line bg-paper p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold text-ink">
                        Pre-Apply Sync Diff Preview (Dry Run)
                      </h3>
                      <p className="text-[11.5px] text-mid">
                        Simulate how your staged configuration and mappings affect users before
                        committing any writes.
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="wizard-preview-sync-diff-btn"
                      disabled={previewingSync}
                      onClick={() => void handlePreviewCandidateSync()}
                      className="ledger-btn-secondary h-8 px-3 text-xs"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${previewingSync ? 'animate-spin' : ''}`}
                        strokeWidth={1.75}
                      />
                      {previewingSync ? 'Simulating…' : 'Preview Sync Diff (Dry Run)'}
                    </button>
                  </div>

                  {syncPreviewError ? (
                    <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/65 px-3 py-2 text-xs text-status-blocked">
                      {syncPreviewError}
                    </div>
                  ) : null}

                  {syncPreview ? (
                    <div data-testid="wizard-sync-preview-result" className="space-y-3">
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                        <div className="rounded-lg border border-line bg-card p-2.5">
                          <span className="block text-[10px] font-semibold uppercase text-muted">
                            Creates
                          </span>
                          <p className="mt-0.5 font-mono-tabular text-base font-semibold text-positive">
                            {syncPreview.plannedCreates ?? 0}
                          </p>
                        </div>
                        <div className="rounded-lg border border-line bg-card p-2.5">
                          <span className="block text-[10px] font-semibold uppercase text-muted">
                            Updates
                          </span>
                          <p className="mt-0.5 font-mono-tabular text-base font-semibold text-plot">
                            {syncPreview.plannedUpdates ?? 0}
                          </p>
                        </div>
                        <div className="rounded-lg border border-line bg-card p-2.5">
                          <span className="block text-[10px] font-semibold uppercase text-muted">
                            Offboards
                          </span>
                          <p className="mt-0.5 font-mono-tabular text-base font-semibold text-status-blocked">
                            {syncPreview.plannedOffboards ?? 0}
                          </p>
                        </div>
                        <div className="rounded-lg border border-line bg-card p-2.5">
                          <span className="block text-[10px] font-semibold uppercase text-muted">
                            Secondary Unlinks
                          </span>
                          <p className="mt-0.5 font-mono-tabular text-base font-semibold text-status-alert">
                            {syncPreview.secondaryIdentitiesUnlinked ?? 0}
                          </p>
                        </div>
                        <div className="rounded-lg border border-line bg-card p-2.5">
                          <span className="block text-[10px] font-semibold uppercase text-muted">
                            Conflicts
                          </span>
                          <p className="mt-0.5 font-mono-tabular text-base font-semibold text-status-alert">
                            {syncPreview.conflictsFlagged ?? 0}
                          </p>
                        </div>
                      </div>

                      {syncPreview.warning ? (
                        <p className="rounded-lg border border-status-alert-border bg-status-alert-bg/45 px-3 py-2 text-xs text-ink">
                          {syncPreview.warning}
                        </p>
                      ) : null}

                      {syncPreview.plannedActions && syncPreview.plannedActions.length > 0 ? (
                        <div className="overflow-hidden rounded-lg border border-line bg-card">
                          <div className="overflow-x-auto">
                            <table className="w-full min-w-[480px] border-collapse text-left text-xs">
                              <thead>
                                <tr>
                                  <th className="ledger-th">User</th>
                                  <th className="ledger-th">Action</th>
                                  <th className="ledger-th">Team / Role</th>
                                  <th className="ledger-th">Reason</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line">
                                {syncPreview.plannedActions.slice(0, 8).map((act, idx) => {
                                  const badge = formatPlannedActionTag(act.action);
                                  const targetTeam = act.toTeam
                                    ? (teamById.get(act.toTeam)?.name ?? act.toTeam)
                                    : '—';
                                  return (
                                    <tr key={`${act.email}-${act.action}-${idx}`}>
                                      <td className="px-3 py-2 font-mono-tabular text-[11px] text-ink">
                                        {act.email}
                                      </td>
                                      <td className="px-3 py-2 whitespace-nowrap">
                                        <StatusTag label={badge.label} tone={badge.tone} mono />
                                      </td>
                                      <td className="px-3 py-2 text-mid">
                                        {targetTeam}
                                        {act.toRole ? ` · ${formatRoleLabel(act.toRole)}` : ''}
                                      </td>
                                      <td className="px-3 py-2 font-mono-tabular text-[10.5px] text-muted">
                                        {act.reason}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          {syncPreview.plannedActions.length > 8 ? (
                            <p className="border-t border-line bg-paper px-3 py-1.5 font-mono-tabular text-[11px] text-muted">
                              +{syncPreview.plannedActions.length - 8} more planned actions
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <p className="text-xs text-muted">
                          Mode: {formatSyncModeLabel(syncPreview.syncMode)} · Zero user changes
                          planned.
                        </p>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 5: REVIEW DIFF & SAFE APPLY                                */}
          {/* =============================================================== */}
          {step === 5 ? (
            <div data-testid="idp-wizard-panel-5" className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-ink">Review &amp; Safe Apply</h3>
                <p className="mt-0.5 text-xs text-mid">
                  Confirm your verified identity source settings before saving to the Control Plane.
                </p>
              </div>

              {applyError ? (
                <div
                  role="alert"
                  data-testid="wizard-apply-error"
                  className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                  <span>{applyError}</span>
                </div>
              ) : null}

              {/* Verification Stamp */}
              {testResult && !isTestStale ? (
                <div
                  data-testid="wizard-review-verification-stamp"
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs ${
                    testResult.overallStatus === 'passed'
                      ? 'border-status-healthy-border bg-positive-soft/45'
                      : 'border-status-alert-border bg-status-alert-bg/45'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {testResult.overallStatus === 'passed' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={2} />
                    ) : (
                      <AlertTriangle
                        className="h-4 w-4 shrink-0 text-status-alert"
                        strokeWidth={2}
                      />
                    )}
                    <span className="font-semibold text-ink">
                      {testResult.overallStatus === 'passed'
                        ? 'Live Pre-Flight Verification Passed'
                        : 'Live Pre-Flight Passed with Acknowledged Warnings'}
                    </span>
                  </div>
                  <span className="font-mono-tabular text-[11px] text-mid">
                    {passedChecksCount}/{checksCount} checks passed · {discoveredGroups.length} live
                    group{discoveredGroups.length === 1 ? '' : 's'}
                  </span>
                </div>
              ) : null}

              {/* Review Summary Card */}
              <div className="rounded-xl border border-line bg-paper p-5 space-y-4 text-xs">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Identity Source
                    </p>
                    <p className="mt-1 font-semibold text-ink">{sourceName}</p>
                    <p className="text-mid">{formatIdpProviderLabel(provider)}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Role &amp; Precedence
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {isPrimary ? 'Primary IdP' : 'Secondary / Subsidiary IdP'}
                    </p>
                    <p className="font-mono-tabular text-mid">Priority #{priority}</p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Connection Target
                    </p>
                    <p className="mt-1 break-all font-mono-tabular text-ink">
                      {provider === 'gcp_cloud_identity'
                        ? gcpDomain.trim() || gcpCustomerId.trim() || 'Google Workspace'
                        : provider === 'entra_id'
                          ? entraTenantId.trim() || entraIssuerUrl.trim() || '—'
                          : provider === 'generic_oidc'
                            ? oidcIssuerUrl.trim() || '—'
                            : 'Local PostgreSQL'}
                    </p>
                    {parsedAllowedDomains.domains.length > 0 ? (
                      <p className="mt-0.5 font-mono-tabular text-[11px] text-mid">
                        Domains: {parsedAllowedDomains.domains.map((d) => `@${d}`).join(', ')}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 border-t border-line pt-4 sm:grid-cols-3">
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Access Policy
                    </p>
                    <p className="mt-1 text-ink">
                      {unmappedUserPolicy === 'deny'
                        ? 'Deny unmapped users'
                        : 'JIT enroll into Default Team'}
                    </p>
                    <p className="text-mid">
                      Fallback:{' '}
                      {defaultTeamId
                        ? (teamById.get(defaultTeamId)?.name ?? defaultTeamId)
                        : 'First active team'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Sync &amp; Offboarding
                    </p>
                    <p className="mt-1 font-mono-tabular text-ink">
                      Every {syncIntervalMinutes} min
                    </p>
                    <p className="text-mid">
                      Auto-Offboard: {autoOffboardEnabled ? 'Enabled' : 'Disabled'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Staged Group Mappings
                    </p>
                    {isStandalone ? (
                      <p className="mt-1 text-mid">Not applicable in Local Mode</p>
                    ) : (
                      <>
                        <p className="mt-1 font-mono-tabular font-semibold text-ink">
                          {stagedMappings.length} total rule{stagedMappings.length === 1 ? '' : 's'}
                        </p>
                        <p className="font-mono-tabular text-mid">
                          +{stagedDiffSummary.added} added · ~{stagedDiffSummary.updated} updated ·{' '}
                          -{stagedDiffSummary.removed} removed
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Optional Initial Sync Trigger */}
              {!isStandalone ? (
                <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-line bg-card px-4 py-3 text-xs font-medium text-ink">
                  <input
                    id="wizard-run-initial-sync"
                    data-testid="wizard-run-initial-sync"
                    type="checkbox"
                    checked={runInitialSync}
                    onChange={(e) => {
                      setRunInitialSyncTouched(true);
                      setRunInitialSync(e.target.checked);
                    }}
                    className="h-4 w-4 accent-plot"
                  />
                  <span>
                    Run initial live Directory Sync immediately after applying
                    {testResult?.directorySyncMode === 'directory_api_live' ? (
                      <span className="ml-1.5 font-normal text-positive">
                        (Live Directory API verified)
                      </span>
                    ) : null}
                  </span>
                </label>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Sticky Footer Actions */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-paper px-6 py-3.5">
          <div>
            {step > 1 ? (
              <button
                type="button"
                data-testid="idp-wizard-back-btn"
                disabled={applying}
                onClick={() => {
                  setStepError(null);
                  setStep((prev) => Math.max(1, prev - 1) as WizardStep);
                }}
                className="ledger-btn-secondary"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
                Back
              </button>
            ) : (
              <button
                type="button"
                disabled={applying}
                onClick={onClose}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            {step === 1 ? (
              <button
                type="button"
                data-testid="idp-wizard-next-1"
                onClick={() => {
                  if (validateStep1()) setStep(2);
                }}
                className="ledger-btn-primary"
              >
                Next: Connection
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 2 ? (
              <button
                type="button"
                data-testid="idp-wizard-next-2"
                onClick={() => {
                  if (validateStep2()) setStep(3);
                }}
                className="ledger-btn-primary"
              >
                Next: Live Test
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 3 ? (
              <button
                type="button"
                data-testid="idp-wizard-next-3"
                disabled={!liveTestPassedGate || testing}
                onClick={() => {
                  setStepError(null);
                  setStep(4);
                }}
                className="ledger-btn-primary"
              >
                Next: Groups &amp; Policy
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 4 ? (
              <button
                type="button"
                data-testid="idp-wizard-next-4"
                disabled={!liveTestPassedGate}
                onClick={() => {
                  if (validateStep4()) setStep(5);
                }}
                className="ledger-btn-primary"
              >
                Next: Review &amp; Apply
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 5 ? (
              <button
                type="button"
                id="btn-wizard-apply-idp"
                data-testid="btn-wizard-apply-idp"
                disabled={applying || !liveTestPassedGate}
                onClick={() => void handleApplyWizard()}
                className="ledger-btn-primary"
              >
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                {applying ? 'Applying & Activating…' : 'Apply & Activate IdP'}
              </button>
            ) : null}
          </div>
        </footer>
      </div>
    </div>
  );
}
